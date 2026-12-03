import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { projectRoot, runLocalDb } from "../scripts/local-db.mjs";
import { loadServerModule } from "../scripts/server-runtime.mjs";
import { seedWorkforceFixture } from "./support/workforce-fixture.mjs";

const key = () => randomBytes(32).toString("base64url");
const dayAfter = date => new Date(Date.parse(`${date}T12:00:00Z`) + 86400000).toISOString().slice(0, 10);
const dateIn = zone => new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format();

async function startMcpWorker(t, token) {
  const stateRoot = join(projectRoot, ".wrangler");
  await mkdir(stateRoot, { recursive: true });
  const statePath = await mkdtemp(join(stateRoot, "mcp-app-"));
  let worker;
  t.after(async () => {
    try { await worker?.dispose(); }
    finally { await rm(statePath, { recursive: true, force: true }); }
  });
  await runLocalDb("migrate", [], statePath);
  const { Miniflare } = createRequire(import.meta.resolve("wrangler"))("miniflare");
  const buildRoot = join(projectRoot, "dist/server");
  const config = JSON.parse(await readFile(join(buildRoot, "wrangler.json"), "utf8"));
  const files = await readdir(buildRoot, { recursive: true });
  // The build contains dynamic imports, so give Miniflare the complete JS module set.
  const modules = [config.main, ...files.filter(path => path !== config.main && /\.m?js$/.test(path))]
    .map(path => ({ type: "ESModule", path: join(buildRoot, path) }));

  // Run the built Worker without Wrangler's development proxy or file watchers.
  worker = new Miniflare({ modules, modulesRoot: buildRoot, host: "127.0.0.1", port: 0, cf: false,
    compatibilityDate: config.compatibility_date, compatibilityFlags: config.compatibility_flags,
    d1Databases: Object.fromEntries(config.d1_databases.map(db => [db.binding, db.database_id])),
    d1Persist: join(statePath, "v3", "d1"), bindings: {
      DOMBASE_MCP_KEY: token, AUTH_RATE_LIMIT_SECRET: "isolated-mcp-verification-secret-at-least-32-characters",
    },
  });
  const db = drizzle(await worker.getD1Database("DB"));
  return { db, url: new URL("/mcp", await worker.ready) };
}

test("built MCP Worker serves only authenticated, allowlisted DomBase reads", { timeout: 120000 }, async t => {
  const token = key(), timeZone = "America/Los_Angeles", today = dateIn(timeZone), tomorrow = dayAfter(today);
  const { db, url } = await startMcpWorker(t, token);
  const s = await loadServerModule("db/schema.ts");
  const f = await seedWorkforceFixture(db, s, loadServerModule, key());
  await db.update(s.employees).set({ email: "private-mcp@example.test", payrollId: "MCP_PRIVATE_PAYROLL" }).where(eq(s.employees.id, f.a.id));
  const [pub] = await db.insert(s.schedulePublications).values({ version: 1, publishedByAccountId: f.owner.id }).returning();
  const addShift = (date, startTime, endTime, publicationId, notes) => ({ employeeId: f.a.id, roleId: f.roleA.id, date,
    startTime, endTime, publicationId, notes });
  const [dayShift, carryover] = await db.insert(s.shifts).values([
    addShift(tomorrow, "09:00", "17:00", pub.id, "MCP_PRIVATE_SHIFT"), addShift(today, "22:00", "06:00", pub.id, ""),
    addShift(tomorrow, "12:00", "15:00", null, "MCP_PRIVATE_UNPUBLISHED"),
    { ...addShift(tomorrow, "14:00", "16:00", pub.id, ""), archivedAt: "2026-11-20T00:00:00Z" },
  ]).returning();
  await db.insert(s.clockEvents).values([
    { employeeId: f.a.id, eventType: "in", occurredAt: "2026-11-18T17:00:00Z", explanation: "MCP_PRIVATE_CLOCK_NOTE", source: "system" },
    { employeeId: f.a.id, eventType: "out", occurredAt: "2026-11-19T01:00:00Z", source: "system" },
  ]);
  await db.insert(s.ptoRequests).values({ employeeId: f.a.id, compensation: "paid", category: "sick", status: "approved",
    startDate: "2026-11-19", endDate: "2026-11-19", reason: "sick_emergency", explanation: "MCP_PRIVATE_LEAVE_REASON" });

  const send = (body, authorization = `Bearer ${token}`, extra = {}) => fetch(url, { method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: authorization, ...extra },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const rpc = (method, params, id = 1) => ({ jsonrpc: "2.0", id, method, params });
  const notify = { jsonrpc: "2.0", method: "notifications/initialized" };
  assert.equal((await send(rpc("tools/list"), "")).status, 401);
  assert.equal((await send(rpc("tools/list"), `Bearer ${key()}`)).status, 401);
  const foreignOrigin = await send(rpc("tools/list"), `Bearer ${token}`, { Origin: "https://example.test" });
  assert.equal(foreignOrigin.status, 403);
  assert.equal((await foreignOrigin.json()).error.code, -32600);
  assert.equal((await fetch(url, { headers: { Authorization: `Bearer ${token}` } })).status, 405);
  assert.equal((await send(rpc("tools/list"), `Bearer ${token}`, { "MCP-Protocol-Version": "1900-01-01" })).status, 400);
  const initialized = await (await send(rpc("initialize", { protocolVersion: "2025-11-25" }))).json();
  assert.equal(initialized.result.protocolVersion, "2025-11-25");
  assert.equal((await send(notify)).status, 202);
  const list = await (await send(rpc("tools/list"))).json();
  assert.equal(list.result.tools.length, 7);
  assert.ok(list.result.tools.every(tool => tool.annotations.readOnlyHint));
  assert.equal((await (await send(rpc("tools/call", { name: "publish_schedule" }))).json()).error.code, -32602);
  assert.equal((await (await send(rpc("tools/call", { name: "get_labor_cost" }))).json()).error.code, -32602);
  const data = async (name, args = {}) => {
    const response = await send(rpc("tools/call", { name, arguments: args }));
    assert.equal(response.status, 200);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const { result } = await response.json();
    assert.ok(!result.isError, JSON.stringify(result));
    assert.doesNotMatch(JSON.stringify(result), /MCP_PRIVATE|private-mcp@example\.test|"(?:wages|amountCents|estimatedCents|premiumPay|payrollId|ssnEncrypted|objectKey|explanation|notes)"/i);
    return result.structuredContent;
  };
  const [team, schedule, punches, hours, leave, hoursReport, attendance] = await Promise.all([
    data("list_team"), data("list_published_schedule", { limit: 1 }),
    data("list_clock_punches", { start: "2026-11-18", end: "2026-11-18" }),
    data("get_timesheet_hours", { start: "2026-11-18", end: "2026-11-18" }),
    data("list_time_off", { start: "2026-11-19", end: "2026-11-19" }),
    data("get_hours_report", { start: "2026-11-18", end: "2026-11-18" }), data("get_attendance_report"),
  ]);
  assert.ok(team.employees.some(row => row.id === f.a.id));
  assert.deepEqual(schedule.period, { start: tomorrow, end: tomorrow });
  assert.equal(schedule.timeZone, timeZone);
  assert.equal(schedule.nextAfterId, dayShift.id);
  const next = await data("list_published_schedule", { afterId: schedule.nextAfterId });
  assert.deepEqual([...schedule.shifts, ...next.shifts].map(shift => shift.id), [dayShift.id, carryover.id]);
  assert.equal(next.shifts[0].endDate, tomorrow);
  assert.equal(next.nextAfterId, null);
  assert.deepEqual(punches.punches.map(row => row.type), ["in", "out"]);
  assert.equal(hours.employees.find(row => row.employeeId === f.a.id).recordedWorkedSeconds, 28800);
  assert.equal(hoursReport.totals.workedSeconds, 28800);
  assert.equal(leave.requests[0].status, "approved");
  assert.equal(typeof attendance.totals.onTime, "number");
  assert.equal((await (await send(rpc("tools/call", { name: "list_team", arguments: { fields: ["ssn"] } }))).json()).result.isError, true);
  assert.equal((await (await send(rpc("tools/call", { name: "list_clock_punches", arguments: { start: "2026-11-18" } }))).json()).result.isError, true);
});
