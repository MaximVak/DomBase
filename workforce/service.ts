import { readManagerExchanges, decideManagerExchange } from "./shift-exchanges";
import { readOpenClaimRequests, decideOpenClaim } from "./open-shift-claims";
import { openShiftDraftChange } from "./open-shift-drafts";
import { eq, sql } from "drizzle-orm";
import * as s from "../db/schema";
import { AuthError, json, readAuthBody } from "../auth/http";
import { rateKey, tokenIsValid } from "../auth/crypto";
import type { createAccessService } from "../access/service";
import { WorkspaceTransaction } from "./transaction";
import { workspaceSnapshot } from "./snapshot";
import { departmentChange, employeeChange } from "./records";
import type { RecordContext } from "./records";
import { scheduleChange } from "./schedule";
import { frequentShifts } from "./shift-suggestions";
import { readSchedulePreferences, saveSchedulePreferences } from "../self/schedule-notifications";
import { publicationPreview } from "./schedule-publication";
import { scheduleTools } from "./schedule-tools";
import { readScheduleConflicts } from "./conflicts";
import { readSchedulePrint } from "./schedule-print";
import { readAccountantReport } from "./accountant-export";
import { readReportsAttendance, readReportsHours, readReportsLabor, readReportsOverview } from "./reports-overview";
import { timeOffChange } from "./time-off";
import { handleManagerTimeOff } from "./manager-time-off";
import { managerLeaveScope, readLeaveBalances } from "./leave-balances";
import { conversationChange } from "./messages";
import { timecardChange } from "./timecards";
import { settingsChange } from "./settings";
import { readClockPhoto } from "./clock-photos";
import type { DocumentBucket } from "../documents/types";
import { canonical, equal } from "./contract";
import type { Change, WorkspaceData, Entity } from "./contract";
import type { Database } from "./context";
import * as v from "./validation";
import { requestPeriod, workspacePeriod } from "./period";
import { runClockMaintenance } from "./maintenance";
import { createAttendanceNotices, readAttendance } from "./attendance";
import { readAssistedClocks, decideAssistedClock } from "./assisted-clock";
import { handleTimesheetReview } from "./timesheet-review";
import { handleTimesheetLocks } from "./timesheet-locks";
import { dashboardNotificationFlags, handleNotificationPreferences, managerNotificationAccess } from "./notification-preferences";

const entities: Entity[] = ["employee", "department", "schedule-event", "schedule-draft", "schedule-publish", "open-shift-draft", "timecard", "hours-adjustment", "pto-request", "pto-policy", "availability", "conversation", "settings", "business", "notifications"];
function currentRecord(view: WorkspaceData, change: Change, employeeKey: number): unknown {
  const collections = { employee: view.state.employees, department: view.state.departments, "schedule-event": view.state.scheduleEvents, "hours-adjustment": view.state.hoursAdjustments, "pto-request": view.state.ptoRequests, "pto-policy": view.state.ptoPolicies, availability: view.state.availabilityRequests, conversation: view.state.conversations };
  if (change.entity in collections) return collections[change.entity as keyof typeof collections].find(row => row.id === change.id) ?? null;
  if (change.entity === "schedule-draft" || change.entity === "schedule-publish") return view.state.scheduleDraftsByManager[employeeKey] ?? null;
  if (change.entity === "open-shift-draft") return view.openSchedule?.draft ?? null;
  if (change.entity === "settings") return { ...view.settings, hoursRoundingMinutes: view.state.hoursRoundingMinutes };
  if (change.entity === "business") return view.basicInfo;
  if (change.entity === "notifications") return { opened: view.opened[employeeKey] ?? [], dismissed: view.dismissed[employeeKey] ?? [] };
  if (change.entity === "timecard") {
    const after = v.object(change.after); const ids = v.list(after.eventIds, 100).map(id => v.integer(id));
    return { events: view.state.clockEvents.filter(event => ids.includes(event.id)) };
  }
  throw new AuthError(400, "Unknown operation.");
}
export function createWorkforceService(db: Database, access: ReturnType<typeof createAccessService>, options: { emailEnabled?: boolean; smsEnabled?: boolean; managerEmailEnabled?: boolean; secret: string; fieldKey: string; now?: () => number; stagingAccountantFixtureIds?: string; bucket?: DocumentBucket }) {
  const now = options.now ?? Date.now;
  if (options.secret.length < 32) throw new Error("Workspace configuration unavailable.");
  async function handle(request: Request) {
    try {
      const ctx = await access.workspaceContext(request);
      const url = new URL(request.url);
      const action = url.pathname.slice("/api/workspace/".length);
      if (action === "timesheet-review") return await handleTimesheetReview(db, ctx, request, { ...options, now: now() });
      if (action === "timesheet-locks") return await handleTimesheetLocks(db, ctx, request, { ...options, now: now() });
      if (action === "clock-photo") return await readClockPhoto(db, ctx, request, options.bucket);
      if (action === "time-off") return await handleManagerTimeOff(db, ctx, request, options.secret, now());
      if (action === "leave-balances") {
        ctx.requirePermission("time_off.read");
        if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, { Allow: "GET" });
        if (url.search) throw new AuthError(400, "Leave balances use the current department access.");
        return json(await readLeaveBalances(db, managerLeaveScope(ctx), now()));
      }
      if (action === "attendance" || action === "assisted-clocks") {
        if (url.search) throw new AuthError(400, "Attendance does not accept employee selectors.");
        if (request.method === "GET") return json(action === "attendance" ? await readAttendance(db, ctx, now()) : await readAssistedClocks(db, ctx));
        if (action === "assisted-clocks" && request.method === "POST") return json(await decideAssistedClock(db, ctx, await readAuthBody(request, 4096), now()));
        return json({ error: "Method not allowed." }, 405, { Allow: action === "attendance" ? "GET" : "GET, POST" });
      }
      if (action === "schedule-print") {
        if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, { Allow: "GET" });
        return json(await readSchedulePrint(db, ctx, url, options.fieldKey, now()));
      }
      if (action === "accountant-export") {
        if (request.method !== "GET" && request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
        return json(await readAccountantReport(db, ctx, request, options.fieldKey, options.secret, now(), options.stagingAccountantFixtureIds));
      }
      if (action === "reports-overview" || action === "reports-hours" || action === "reports-attendance" || action === "reports-labor") {
        if (request.method !== "GET") return json({ error: "Method not allowed." }, 405, { Allow: "GET" });
        const readReport = { "reports-overview": readReportsOverview, "reports-hours": readReportsHours,
          "reports-attendance": readReportsAttendance, "reports-labor": readReportsLabor }[action];
        return json(await readReport(db, ctx, url, { fieldKey: options.fieldKey, secret: options.secret, now: now() }));
      }
      if (action === "shift-exchanges") {
        if (request.method === "GET") return json(await readManagerExchanges(db, ctx, url, options));
        if (request.method === "POST") { if (url.search) throw new AuthError(400, "Choose request options in the body."); const body = await readAuthBody(request, 4096); return json(await decideManagerExchange(db, ctx, body, options), 200, body.action === "decide" ? { "X-Schedule-Dispatch": "1" } : {}); }
        return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
      }
      if (action === "open-shifts") {
        if (request.method === "GET") return json(await readOpenClaimRequests(db, ctx, url));
        if (request.method === "POST") { if (url.search) throw new AuthError(400, "Choose request options in the body."); const body = await readAuthBody(request, 4096); return json(await decideOpenClaim(db, ctx, body, options), 200, body.action === "decide" ? { "X-Schedule-Dispatch": "1" } : {}); }
        return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
      }
      if (action === "schedule-preferences") {
        if (url.search) throw new AuthError(400, "Preferences do not accept employee selectors.");
        const guard = sql`${ctx.activeActor()} AND EXISTS (SELECT 1 FROM employees e WHERE e.id=${ctx.account.employeeId ?? -1} AND e.active=1 AND e.terminated=0)`;
        const own = { account: ctx.account, guard, contextToken: rateKey(options.secret, `schedule-preferences:${ctx.account.id}:${ctx.account.employeeId}:${ctx.sessionId}`) };
        if (request.method === "GET") return json(await readSchedulePreferences(db, own));
        if (request.method === "POST") return json(await saveSchedulePreferences(db, own, await readAuthBody(request, 4096), options.secret, now()));
        return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
      }
      if (action === "notification-preferences") {
        const p = ctx.permissions;
        return await handleNotificationPreferences(db, {
          account: ctx.account, guard: ctx.activeActor(), contextToken: rateKey(options.secret, `notification-preferences:${ctx.account.id}:${ctx.account.employeeId}:${ctx.sessionId}`),
          manager: managerNotificationAccess(p),
        }, request, options.secret, now(), !!options.smsEnabled, !!options.managerEmailEnabled);
      }
      if (action === "publish-preview") {
        if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
        if (url.search) throw new AuthError(400, "Choose publication options in the request body.");
        ctx.requirePermission("schedule.read"); ctx.requirePermission("schedule.manage");
        const body = await readAuthBody(request, 4096); v.keys(body, ["revision", "options"]);
        const values = v.object(body.options), period = values.period === null || values.period === undefined ? workspacePeriod(undefined, now()) : workspacePeriod(values.period, now());
        const view = await workspaceSnapshot(db, ctx, options.fieldKey, period);
        if (v.integer(body.revision, 0) !== view.revision) throw new AuthError(409, "Shared data changed. Close and reload before reviewing publication.");
        const roles = await db.select({ id: s.roles.id, name: s.roles.name, departmentId: s.roles.departmentId, archived: s.roles.archived }).from(s.roles);
        return json(await publicationPreview({ db, ctx, view, roles, tx: new WorkspaceTransaction(db, ctx, "preview", new Date(now()).toISOString()), fieldKey: options.fieldKey, today: "", publicationSecret: options.secret, emailEnabled: options.emailEnabled, smsEnabled: options.smsEnabled }, values));
      }
      if (action === "schedule-tools") {
        if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
        if (url.search) throw new AuthError(400, "Choose schedule tools in the request body.");
        return json(await scheduleTools(db, ctx, await readAuthBody(request, 16384), options));
      }
      if (action === "schedule-conflicts") {
        if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
        if (url.search) throw new AuthError(400, "Choose the warning dates in the request body.");
        return json(await readScheduleConflicts(db, ctx, await readAuthBody(request, 256 * 1024)));
      }
      if (action === "frequent-shifts" && request.method === "GET") return json(await frequentShifts(db, ctx, url));
      if (action === "state" && request.method === "GET") {
        const at = now();
        const [view, notificationFlags] = await Promise.all([
          workspaceSnapshot(db, ctx, options.fieldKey, requestPeriod(url, at), { payroll: { secret: options.secret, now: at, dashboard: true } }),
          dashboardNotificationFlags(db, ctx.account.id),
        ]);
        return json({ ...view, notificationFlags, scheduleDelivery: { emailConfigured: !!options.emailEnabled, smsConfigured: !!options.smsEnabled } });
      }
      if (action === "maintenance" && request.method === "POST") {
        ctx.requirePermission("timesheets.manage");
        if (!ctx.allDepartments) throw new AuthError(403, "This action requires company-wide time management.");
        const body = await readAuthBody(request); v.keys(body, []);
        const time = now();
        await createAttendanceNotices(db, time).catch(() => console.error("Clock notices are temporarily unavailable."));
        return json({ recorded: await runClockMaintenance(db, time) });
      }
      if (action !== "commit") throw new AuthError(404, "Not found.");
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
      const body = await readAuthBody(request, 2 * 1024 * 1024); v.keys(body, ["id", "revision", "employeeVersions", "changes", "period"]);
      if (!tokenIsValid(body.id)) throw new AuthError(400, "Invalid save identifier.");
      const period = workspacePeriod(body.period, now());
      const revision = v.integer(body.revision, 0); const id = body.id;
      const changes = v.list(body.changes, 100).map(value => {
        const op = v.object(value); v.keys(op, ["entity", "id", "before", "after"]);
        return { entity: v.oneOf(op.entity, entities), id: v.integer(op.id), before: op.before ?? null, after: op.after ?? null } satisfies Change;
      });
      if (!changes.length) throw new AuthError(400, "No changes to save.");
      if (changes.filter(change => change.entity === "timecard").length > 1) throw new AuthError(400, "Save one time card at a time.");
      if (new Set(changes.map(change => `${change.entity}:${change.id}`)).size !== changes.length) throw new AuthError(400, "Duplicate save operation.");
      const hash = rateKey(options.secret, canonical(body));
      const minimal = request.headers.get("prefer") === "return=minimal";
      const [previous] = await db.select().from(s.workforceCommits).where(eq(s.workforceCommits.id, id)).limit(1);
      if (previous) {
        if (previous.accountId !== ctx.account.id || previous.bodyHash !== hash) throw new AuthError(409, "This save identifier is already in use.");
        return minimal ? json({ saved: true, id, revision: previous.revision }, 200, { "Preference-Applied": "return=minimal" }) : json({ ...await workspaceSnapshot(db, ctx, options.fieldKey, period), scheduleDelivery: { emailConfigured: !!options.emailEnabled, smsConfigured: !!options.smsEnabled } });
      }
      const view = await workspaceSnapshot(db, ctx, options.fieldKey, period);
      if (revision !== view.revision) throw new AuthError(409, "Someone else saved changes. Reload the latest data and try again.");
      const employeeKey = ctx.account.employeeId ?? -ctx.account.id; const versions = v.object(body.employeeVersions);
      for (const change of changes) {
        if (!equal(change.before, currentRecord(view, change, employeeKey))) throw new AuthError(409, "This record changed or is outside your access. Reload before saving.");
        if (change.entity === "employee" && change.before && versions[String(change.id)] !== view.employeeVersions[change.id]) throw new AuthError(409, "Employee access or data changed. Reload before saving.");
        if (change.after && !["timecard", "schedule-draft", "schedule-publish", "open-shift-draft", "settings", "business", "notifications"].includes(change.entity) && v.object(change.after).id !== change.id) throw new AuthError(400, "Record identifier does not match.");
      }
      const stamp = new Date(now()).toISOString(); const tx = new WorkspaceTransaction(db, ctx, id, stamp);
      const roles = await db.select({ id: s.roles.id, name: s.roles.name, departmentId: s.roles.departmentId, archived: s.roles.archived }).from(s.roles);
      const r: RecordContext = { db, ctx, tx, view, roles, publicationSecret: options.secret, emailEnabled: options.emailEnabled, smsEnabled: options.smsEnabled, fieldKey: options.fieldKey, today: new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(now())) };
      const order = (entity: Entity) => entity === "department" ? 0 : entity === "employee" ? 1 : entity === "pto-policy" ? 2 : 3;
      for (const change of [...changes].sort((a, b) => order(a.entity) - order(b.entity))) {
        if (change.entity === "department") await departmentChange(r, change);
        else if (change.entity === "employee") await employeeChange(r, change);
        else if (change.entity === "open-shift-draft") await openShiftDraftChange(r, change);
        else if (["schedule-event", "schedule-draft", "schedule-publish"].includes(change.entity)) await scheduleChange(r, change);
        else if (["pto-policy", "pto-request", "availability"].includes(change.entity)) await timeOffChange(r, change);
        else if (change.entity === "conversation") await conversationChange(r, change);
        else if (["timecard", "hours-adjustment"].includes(change.entity)) await timecardChange(r, change);
        else await settingsChange(r, change);
      }
      if (!await tx.commit(revision, hash, [...new Set(changes.map(change => change.entity))])) throw new AuthError(409, "Your access or this workspace changed. Reload before saving.");
      // Reload is a separate request: compiling/projecting a second full snapshot
      // here can exceed the hosted Worker's CPU budget after an already committed save.
      return minimal ? json({ saved: true, id, revision: revision + 1 }, 200, { "Preference-Applied": "return=minimal" }) : json({ ...await workspaceSnapshot(db, ctx, options.fieldKey, period), scheduleDelivery: { emailConfigured: !!options.emailEnabled, smsConfigured: !!options.smsEnabled } });
    } catch (error) {
      if (error instanceof AuthError) return json({ error: error.message }, error.status);
      // Never log a request, SQL parameter, message, private field or credential.
      // Log only allowlisted failure categories, never SQL/parameters or private input.
      const cause = error instanceof Error ? error.cause : undefined;
      const detail = [error instanceof Error ? error.message : "", cause instanceof Error ? cause.message : ""].join(" ");
      const kind = ["CHECK constraint failed", "FOREIGN KEY constraint failed", "UNIQUE constraint failed", "NOT NULL constraint failed", "too many SQL variables", "too many API requests", "no such table", "no such column", "SQLITE_BUSY", "D1_TYPE_ERROR", "Invalid array length", "Invalid time value"].find(value => detail.toLowerCase().includes(value.toLowerCase())) ?? "unclassified";
      console.error("Shared workspace request failed.", { kind, code: detail.match(/\b(?:SQLITE_[A-Z_]+|D1_[A-Z_]+)\b/)?.[0] ?? "unknown" });
      return json({ error: "Could not confirm the save or load the workspace. Reload the latest data before trying again." }, 503);
    }
  }
  return { handle };
}
