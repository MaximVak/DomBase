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
  const workspace = createWorkforceService(db, access, { secret, fieldKey, now: () => Date.parse("2026-12-17T20:00:00Z") });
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
  const dates = { start: "2026-12-16", end: "2026-12-16" };
  const [person] = await db.insert(schema.employees).values({ name: "Outside shift example", roleId: f.roleA.id, pinHash: newToken() }).returning();
  await db.insert(schema.employeeRoles).values({ employeeId: person.id, roleId: f.roleA.id });
  await db.insert(schema.wageRates).values({ employeeId: person.id, roleId: f.roleA.id, basis: "hourly", amountCents: 2400,
    effectiveDate: dates.start, recordedByAccountId: f.owner.id });
  const [published] = await db.insert(schema.schedulePublications).values({ version: 936, publishedByAccountId: f.owner.id }).returning();
  const [shift] = await db.insert(schema.shifts).values({ employeeId: person.id, roleId: f.roleA.id, date: dates.start,
    startTime: "09:00", endTime: "17:00", publicationId: published.id }).returning();
  const start = "2026-12-16T16:56:00.000Z", end = "2026-12-17T01:04:00.000Z";
  const scheduledStart = "2026-12-16T17:00:00.000Z", scheduledEnd = "2026-12-17T01:00:00.000Z";
  const raw = await db.insert(schema.clockEvents).values([
    { eventType: "in", occurredAt: start, clockDetails: { california: true, scheduledStart, scheduledShift: {
      status: "matched", shiftId: shift.id, roleId: f.roleA.id, publicationId: published.id, startsAt: scheduledStart, endsAt: scheduledEnd,
    } } },
    { eventType: "break", occurredAt: "2026-12-16T18:30:00.000Z", clockDetails: { breakKind: "rest" } },
    { eventType: "break_end", occurredAt: "2026-12-16T18:40:00.000Z" },
    { eventType: "break", occurredAt: "2026-12-16T20:00:00.000Z", clockDetails: { breakKind: "meal" } },
    { eventType: "break_end", occurredAt: "2026-12-16T20:30:00.000Z" },
    { eventType: "break", occurredAt: "2026-12-16T23:00:00.000Z", clockDetails: { breakKind: "rest" } },
    { eventType: "break_end", occurredAt: "2026-12-16T23:10:00.000Z" },
    { eventType: "out", occurredAt: end },
  ].map(event => ({ ...event, employeeId: person.id, roleName: f.roleA.name, shiftId: shift.id, source: "system" }))).returning();
  const params = new URLSearchParams(dates);
  const read = async (actor = owner) => (await ok(await call("timesheet-review?" + params, actor))).items.find(item => item.firstEventId === raw[0].id);
  const body = ({ key, version }, early, late, reason = "Confirmed the employee was off duty outside the scheduled shift.") => ({
    id: newToken(), period: dates, action: "review_outside_shift", targets: [{ key, version }], early, late, reason,
  });
  const submit = (value, actor = owner) => call("timesheet-review", actor, value);
  const off = { kind: "off-duty" }, worked = { kind: "worked" };
  const exportRoute = "accountant-export?" + params;
  const readExport = async (selection, actor = owner) => ok(await call(exportRoute, actor, selection));
  const exportHours = async () => (await readExport()).rows.find(row => row.employeeId === person.id).total;
  const report = async (name, actor = owner) => ok(await call(`reports-${name}?` + params, actor));
  assert.equal((await report("overview")).labor.estimatedCents, 18320);
  assert.equal((await report("labor")).totals.estimatedCents, 18320);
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
  assert.equal(await exportHours(), 7.63);
  assert.ok((await readExport()).earlyCheckIns.some(entry => entry.eventId === raw[0].id));
  const [legacy] = await db.insert(schema.timesheetLockEvents).values({ targetKey: reviewed.key, employeeId: person.id, roleId: f.roleA.id,
    startDate: dates.start, endDate: dates.end, startsAt: start, endsAt: end, actorAccountId: f.owner.id, action: "lock",
    createdAt: "2026-12-02T21:00:00.000Z" }).returning();
  await db.update(schema.locationSettings).set({ reviewedPayEffectiveDate: dates.start, reviewedPayActivatedAt: "2026-12-02T22:00:00.000Z" });
  await assert.rejects(db.update(schema.locationSettings).set({ reviewedPayEffectiveDate: "2026-12-17" }), /cutoff|Failed query/);
  assert.equal(await exportHours(), 7.63);
  assert.equal((await report("overview")).labor.estimatedCents, 18320);
  assert.equal((await report("labor")).totals.estimatedCents, 18320);
  assert.equal((await read()).outsideShift.canReview, false);
  assert.equal((await readExport()).reviewedPayFrom, dates.start);
  assert.equal((await call(exportRoute, owner, { scheduledStartIds: [raw[0].id] })).status, 409);
  const locksBefore = await ok(await call("timesheet-locks?" + params, owner));
  await ok(await call("timesheet-locks", owner, { id: newToken(), range: dates, targets: [legacy.targetKey], action: "unlock", revision: locksBefore.revision }));
  assert.equal(await exportHours(), 7.5);
  const snapshot = await ok(await call("state?" + params, owner));
  assert.deepEqual(snapshot.reviewedPay.byClockIn[raw[0].id], { paidStart: scheduledStart, paidEnd: scheduledEnd });
  const { accountantCells } = await loadServerModule("workforce/accountant-report.ts");
  const cells = accountantCells(await readExport()).find(row => row[0] === person.name);
  assert.deepEqual(cells.slice(3), [7.5, 0, 0, 0, 7.5]);
  await t.test("MCP keeps recorded work distinct from reviewed paid work and logs only the operation", async () => {
    const { handleMcp } = await loadServerModule("mcp/server.ts");
    const key = newToken();
    const url = new URL("/mcp", origin), now = Date.parse("2026-12-17T20:00:00Z");
    const request = new Request(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_timesheet_hours", arguments: { ...dates, employeeId: person.id } } }) });
    const result = (await ok(await handleMcp(db, request, url, { key, secret, now }))).result;
    const [hours] = result.structuredContent.employees;
    assert.equal(hours.recordedWorkedSeconds, 458 * 60);
    assert.equal(hours.reviewedPaidWorkSeconds, (await exportHours()) * 3600);
    assert.equal(hours.paidLeaveSeconds, 0);
    assert.equal(hours.needsReview, false);
    const rows = await db.select().from(schema.auditLog).where(eq(schema.auditLog.action, "mcp.request"));
    assert.equal(rows.length, 1);
    const [{ actorAccountId, employeeId, entityId, metadata, createdAt }] = rows;
    assert.deepEqual({ actorAccountId, employeeId, entityId, metadata, createdAt }, {
      actorAccountId: null, employeeId: null, entityId: "get_timesheet_hours", metadata: {}, createdAt: new Date(now).toISOString(),
    });
    assert.ok(!JSON.stringify(rows).includes(key));
  });
  await t.test("Reports price reviewed pay while keeping recorded hours and attendance", async () => {
    const [overview, labor, hours, attendance] = await Promise.all(["overview", "labor", "hours", "attendance"].map(name => report(name)));
    assert.equal(overview.labor.estimatedCents, 18000);
    assert.equal(labor.totals.estimatedCents, 18000);
    assert.equal(labor.totals.totalCents, 18000);
    assert.deepEqual(labor.roles.map(row => [row.role, row.totalCents]), [[f.roleA.name, 18000]]);
    assert.deepEqual(labor.departments.map(row => [row.id, row.totalCents]), [[f.roleA.departmentId, 18000]]);
    assert.equal(overview.time.workedSeconds, 458 * 60);
    assert.equal(hours.totals.workedSeconds, 458 * 60);
    const clocks = attendance.shifts.find(row => row.shiftId === shift.id);
    assert.deepEqual([clocks.arrivalSeconds, clocks.departureSeconds], [-240, 240]);
    assert.equal((await call("reports-labor?" + params, manager)).status, 403);
  });
  await db.update(schema.shifts).set({ startTime: "09:15", endTime: "17:30" }).where(eq(schema.shifts.id, shift.id));
  assert.deepEqual((await read()).outsideShift, reviewed.outsideShift);
  await ok(await submit(body(await read(), { kind: "partial", offDutyMinutes: 2 }, worked, "Confirmed two minutes of preparation and four minutes of closing work.")));
  const amended = await read();
  assert.equal(amended.outsideShift.decision.paidStart, "2026-12-16T16:58:00.000Z");
  assert.equal(amended.outsideShift.decision.paidEnd, end);
  assert.deepEqual(amended.outsideShift.paidHours, { regular: 7.6, overtime: 0, doubleTime: 0 });
  const lockState = await ok(await call("timesheet-locks?" + params, owner));
  await ok(await call("timesheet-locks", owner, { id: newToken(), range: dates, targets: [amended.key], action: "lock", revision: lockState.revision }));
  assert.equal((await read()).outsideShift.canReview, false);
  assert.equal((await submit(body(amended, off, off))).status, 409);
  assert.equal(await exportHours(), 7.6);
  await db.insert(schema.accountPermissions).values([
    { accountId: f.generalManager.id, permission: "exports.timesheets", allowed: true },
    { accountId: f.generalManager.id, permission: "wages.read", allowed: false },
  ]).onConflictDoUpdate({ target: [schema.accountPermissions.accountId, schema.accountPermissions.permission], set: { allowed: sql`excluded.allowed` } });
  const accountant = await login(f.generalManager.email);
  assert.equal((await report("overview", accountant)).labor, undefined);
  assert.equal((await call("reports-labor?" + params, accountant)).status, 403);
  const workweek = new URLSearchParams({ start: "2026-12-14", end: "2026-12-20" });
  const scopedState = await ok(await call("state?" + workweek, accountant));
  assert.deepEqual(scopedState.state.employees.find(employee => employee.id === person.id).wageRates, []);
  assert.deepEqual(scopedState.reviewedPay.classifications[`clock-${raw[0].id}-${dates.start}`], { regular: 7.6, ot: 0, doubleOt: 0 });
  assert.deepEqual(await readExport(undefined, accountant), await readExport());
  assert.equal((await db.select().from(schema.timesheetOutsideShiftReviews)).length, 2);
  await assert.rejects(db.run(sql`DELETE FROM timesheet_outside_shift_reviews`), /append-only|Failed query/);
  assert.deepEqual(await db.select().from(schema.clockEvents).where(eq(schema.clockEvents.employeeId, person.id)).orderBy(schema.clockEvents.id), raw);
});

test("reviewed pay preserves a prior date in a mixed workweek and uses the saved cutoff", async () => {
  const { buildTimeCards, timeCardEvents } = await loadServerModule("app/timesheets-model.ts");
  const at = (date, time) => new Date(date + "T" + time + ":00Z").toISOString();
  const base = { employees: [{ id: 1, name: "Synthetic worker", role: "Example role", wage: "", active: true }],
    shifts: [], adjustments: [], pto: [], start: "2026-08-03", end: "2026-08-09", now: Date.parse("2026-08-10T12:00:00Z"),
    timeZone: "UTC", rounding: "actual", weekStart: 1, mandatoryMealBreak: true, mealBreakAfterHours: 5 };
  const eventsFor = (date, start, end, breakMinutes, id) => timeCardEvents({ employeeId: 1, role: "Example role",
    date, start, end, breakMinutes, timeZone: "UTC", nextDay: false, note: "", eventIds: [] }, id);
  const { firstFullPayPeriodAfter } = await loadServerModule("team/rules.ts");
  const day = "2026-08-04";
  assert.equal(firstFullPayPeriodAfter("2026-12-02", { payPeriod: "semimonthly", anchorDate: "2026-11-12" }), "2026-12-16");
  assert.equal(firstFullPayPeriodAfter("2026-12-02", { payPeriod: "monthly", anchorDate: "2026-11-12" }), "2027-01-01");
  assert.equal(firstFullPayPeriodAfter("2026-12-02", { payPeriod: "weekly", anchorDate: "2026-11-02" }), "2026-12-07");
  const events = [...eventsFor("2026-08-03", "08:00", "19:00", 0, 1), ...eventsFor(day, "08:00", "18:00", 30, 3)];
  const input = { ...base, events };
  const recorded = buildTimeCards(input);
  const reviewed = buildTimeCards({ ...input, reviewedPay: { effectiveDate: day, byClockIn: {
    1: { paidStart: at("2026-08-03", "09:00"), paidEnd: at("2026-08-03", "18:00") },
    3: { paidStart: at(day, "09:00"), paidEnd: at(day, "17:00") },
  } } });
  assert.deepEqual(reviewed[0], recorded[0]);
  const after = reviewed[1];
  assert.equal(after.metrics.actual, 9.5);
  assert.deepEqual([after.metrics.paid, after.metrics.regular, after.metrics.ot], [7.5, 7.5, 0]);
  assert.deepEqual([after.start, after.end], [recorded[1].start, recorded[1].end]);
  const restEvents = [...eventsFor(day, "08:55", "09:10", 0, 10),
    { id: 12, employeeId: 1, type: "break", at: at(day, "08:56"), clockDetails: { breakKind: "rest" } },
    { id: 13, employeeId: 1, type: "break_end", at: at(day, "08:58") }];
  const [withRest] = buildTimeCards({ ...base, events: restEvents, reviewedPay: { effectiveDate: day, byClockIn: {
    10: { paidStart: at(day, "09:00"), paidEnd: at(day, "09:10") },
  } } });
  assert.equal(withRest.metrics.paid * 60, 12);
});
