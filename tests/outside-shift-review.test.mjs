import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import { configPath, projectRoot, runLocalDb } from "../scripts/local-db.mjs";
import { loadServerModule } from "../scripts/server-runtime.mjs";
import { cookiesOf } from "./support/kiosk-fixture.mjs";
import { fieldKey, seedWorkforceFixture } from "./support/workforce-fixture.mjs";

test("outside-shift reviews preserve original clocks and deduct actual meals", { timeout: 120000 }, async t => {
  await mkdir(join(projectRoot, ".wrangler"), { recursive: true });
  const statePath = await mkdtemp(join(projectRoot, ".wrangler/outside-shift-review-"));
  let platform;
  t.after(async () => {
    try { await platform?.dispose(); }
    finally { await rm(statePath, { recursive: true, force: true }); }
  });
  await runLocalDb("migrate", [], statePath);
  const { getPlatformProxy } = await import("wrangler");
  platform = await getPlatformProxy({ configPath, persist: { path: join(statePath, "v3") }, remoteBindings: false, envFiles: [] });
  const schema = await loadServerModule("db/schema.ts");
  const { createAuthService, createAccessService, createWorkforceService, newToken } = await loadServerModule("tests/support/workforce-runtime.ts");
  const db = drizzle(platform.env.DB, { schema });
  const secret = randomBytes(32).toString("hex");
  const password = randomBytes(24).toString("base64url");
  const f = await seedWorkforceFixture(db, schema, loadServerModule, password);
  const auth = createAuthService(db, { secret });
  const access = createAccessService(db, auth);
  const workspace = createWorkforceService(db, access, { secret, fieldKey, now: () => Date.parse("2026-11-10T20:00:00Z") });
  const origin = "http://localhost:3000";
  const request = (service, path, cookie, body) => service.handle(new Request(origin + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { Cookie: cookie, ...(body === undefined ? {} : { Origin: origin, "Content-Type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }));
  const call = (path, cookie, body) => request(workspace, "/api/workspace/" + path, cookie, body);
  const ok = async response => { assert.equal(response.status, 200); return response.json(); };
  async function login(email) {
    const response = await request(auth, "/api/auth/login", "", { email, password });
    await ok(response);
    return cookiesOf(response)[0];
  }
  const [owner, manager] = await Promise.all([login(f.owner.email), login(f.manager.email)]);
  const dates = { start: "2026-11-09", end: "2026-11-09" };
  const [person] = await db.insert(schema.employees).values({ name: "Outside shift example", roleId: f.roleA.id, pinHash: newToken() }).returning();
  await db.insert(schema.employeeRoles).values({ employeeId: person.id, roleId: f.roleA.id });
  const [published] = await db.insert(schema.schedulePublications).values({ version: 936, publishedByAccountId: f.owner.id }).returning();
  const [shift] = await db.insert(schema.shifts).values({ employeeId: person.id, roleId: f.roleA.id, date: dates.start,
    startTime: "09:00", endTime: "17:00", publicationId: published.id }).returning();
  const start = "2026-11-09T16:56:00.000Z", end = "2026-11-10T01:04:00.000Z";
  const scheduledStart = "2026-11-09T17:00:00.000Z", scheduledEnd = "2026-11-10T01:00:00.000Z";
  const raw = await db.insert(schema.clockEvents).values([
    { eventType: "in", occurredAt: start, clockDetails: { california: true, scheduledShift: {
      status: "matched", shiftId: shift.id, roleId: f.roleA.id, publicationId: published.id, startsAt: scheduledStart, endsAt: scheduledEnd,
    } } },
    { eventType: "break", occurredAt: "2026-11-09T20:00:00.000Z", clockDetails: { breakKind: "meal" } },
    { eventType: "break_end", occurredAt: "2026-11-09T20:30:00.000Z" },
    { eventType: "out", occurredAt: end },
  ].map(event => ({ ...event, employeeId: person.id, roleName: f.roleA.name, shiftId: shift.id, source: "system" }))).returning();
  const params = new URLSearchParams(dates);
  const read = async (actor = owner) => (await ok(await call("timesheet-review?" + params, actor))).items.find(item => item.firstEventId === raw[0].id);
  const body = ({ key, version }, early, late, reason = "Confirmed the employee was off duty outside the scheduled shift.") => ({
    id: newToken(), period: dates, action: "review_outside_shift", targets: [{ key, version }], early, late, reason,
  });
  const submit = (value, actor = owner) => call("timesheet-review", actor, value);
  const off = { kind: "off-duty" }, worked = { kind: "worked" };
  const exportHours = async () => (await ok(await call("accountant-export?" + params, owner))).rows.find(row => row.employeeId === person.id).total;
  assert.equal(await exportHours(), 7.63);
  const item = await read();
  assert.deepEqual([item.start, item.end, item.outsideShift.scheduledStart, item.outsideShift.scheduledEnd], [start, end, scheduledStart, scheduledEnd]);
  assert.deepEqual([item.outsideShift.earlyMs, item.outsideShift.lateMs, item.workedMinutes], [240000, 240000, 458]);
  assert.equal(item.status, "needs-review");
  assert.equal(item.allowedAction, undefined);
  assert.equal((await read(manager)).outsideShift.canReview, false);
  assert.equal((await submit(body(item, off, off), manager)).status, 403);
  assert.equal((await submit(body(item, off, off, "   "))).status, 400);
  assert.equal((await submit(body(item, { kind: "partial", offDutyMinutes: 4 }, off))).status, 422);
  assert.equal((await submit(body(item, null, off))).status, 422);
  const originalDecision = body(item, off, off);
  await ok(await submit(originalDecision));
  await ok(await submit(originalDecision));
  assert.equal((await submit(body(item, worked, worked))).status, 409);
  const reviewed = await read();
  assert.deepEqual([reviewed.outsideShift.decision.paidStart, reviewed.outsideShift.decision.paidEnd], [scheduledStart, scheduledEnd]);
  assert.deepEqual(reviewed.outsideShift.paidHours, { regular: 7.5, overtime: 0, doubleTime: 0 });
  await db.update(schema.shifts).set({ startTime: "09:15", endTime: "17:30" }).where(eq(schema.shifts.id, shift.id));
  assert.deepEqual((await read()).outsideShift, reviewed.outsideShift);
  await ok(await submit(body(await read(), { kind: "partial", offDutyMinutes: 2 }, worked, "Confirmed two minutes of preparation and four minutes of closing work.")));
  const amended = await read();
  assert.equal(amended.outsideShift.decision.paidStart, "2026-11-09T16:58:00.000Z");
  assert.equal(amended.outsideShift.decision.paidEnd, end);
  assert.deepEqual(amended.outsideShift.paidHours, { regular: 7.6, overtime: 0, doubleTime: 0 });
  const lockState = await ok(await call("timesheet-locks?" + params, owner));
  await ok(await call("timesheet-locks", owner, { id: newToken(), range: dates, targets: [amended.key], action: "lock", revision: lockState.revision }));
  assert.equal((await read()).outsideShift.canReview, false);
  assert.equal((await submit(body(amended, off, off))).status, 409);
  assert.equal(await exportHours(), 7.63);
  assert.equal((await db.select().from(schema.timesheetOutsideShiftReviews)).length, 2);
  await assert.rejects(db.run(sql`DELETE FROM timesheet_outside_shift_reviews`), /append-only|Failed query/);
  assert.deepEqual(await db.select().from(schema.clockEvents).where(eq(schema.clockEvents.employeeId, person.id)).orderBy(schema.clockEvents.id), raw);
});
