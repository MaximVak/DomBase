import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import * as schema from "../db/schema";
import { AuthError, isLoopback, json, readAuthBody } from "../auth/http";
import { dummyHash, newToken, tokenHash, tokenIsValid } from "../auth/crypto";
import { kioskCookie, readKioskCookie, registeredDevice } from "./device";
import type { RegisteredDevice } from "./device";
import { atomicBatch } from "./database";
import type { KioskOperatorDatabase } from "./database";
import { KioskRateLimitError, devicePinLockouts, pinAttemptLimits, attemptBudget, exactKeys, pinIsValid, pinLookup, releaseAttempt, verifyPin } from "./security";
import { clockDraft, eventAllowed, makeReplayTicket, readReplayTicket, syncClock } from "./replay";
import type { ClockDraft } from "./replay";
import { clockIdleSeconds } from "./idle";
import { offlineDeviceTag, prepareOfflineAuthorization, prepareOfflineReplay } from "./offline";
import { clockPolicy, kioskBreakView, resolveBreakDetails, workplaceDate } from "./break-actions";
import { nextDate } from "../workforce/time";
import { clockEntryUnlocked } from "../workforce/timesheet-lock-guards";
import { assistedOutPolicyGuard, insertAssistance, isAutomaticRecovery, planAssistance, shiftBounds } from "./assistance";
import type { ClockDetails, ScheduledShiftEvidence } from "./break-rules";
import { accountantEarlyWindowMs } from "./break-rules";
import type { DocumentBucket } from "../documents/types";
import { clockPhotoGrant, kioskPhotosEnabled, saveClockPhoto } from "./clock-photo";
import { employeeNotificationAllowed } from "../workforce/notification-preferences";

type Person = { interaction: typeof schema.kioskInteractions.$inferSelect; employee: typeof schema.employees.$inferSelect };
type ClockInCandidate = { shift: typeof schema.shifts.$inferSelect; start: number; end: number };
type Approval = { accountId: number; sessionVersion: number; credentialRevision: string };
const clockSeconds = (interaction: Person["interaction"]) => Math.round((Date.parse(interaction.expiresAt) - Date.parse(interaction.createdAt)) / 1000);
const expired = () => new AuthError(401, "Enter your employee PIN again.");
const approvalUnavailable = () => new AuthError(409, "This approval request is no longer available. Enter your employee PIN again.");
const maxApprovalMs = 5 * 60_000;

function selectClockInShift(candidates: ClockInCandidate[], time: number, date: string, allowance: number) {
  const matching = candidates.filter(candidate => time >= candidate.start - allowance && time < candidate.end);
  const upcoming = candidates.find(candidate => candidate.shift.date === date && time < candidate.start - allowance);
  const upcomingCount = upcoming ? candidates.filter(candidate => candidate.shift.date === date && candidate.start === upcoming.start).length : 0;
  return { ready: matching[0], upcoming, matchingCount: matching.length, upcomingCount };
}

export function createKioskService(db: KioskOperatorDatabase, options: { secret: string; now?: () => number; bucket?: DocumentBucket }) {
  if (options.secret.length < 32) throw new Error("Kiosk configuration is unavailable.");
  const now = options.now ?? Date.now;
  const stamp = () => new Date(now()).toISOString();
  async function deviceFor(request: Request) {
    const url = new URL(request.url);
    if (url.protocol !== "https:" && !isLoopback(url.hostname)) throw new AuthError(403, "HTTPS is required.");
    const device = await registeredDevice(db, request.headers.get("cookie"), url, now());
    if (!device) throw new AuthError(401, "This tablet needs registration. Ask a manager.");
    return device;
  }
  function activeDevice(device: RegisteredDevice) {
    return sql`EXISTS (SELECT 1 FROM device_sessions ds JOIN kiosk_devices kd ON kd.id = ds.device_id
      WHERE ds.id = ${device.session.id} AND ds.revoked_at IS NULL AND kd.revoked_at IS NULL AND ds.expires_at > ${stamp()})`;
  }
  function activePerson(device: RegisteredDevice, person: Person) {
    return sql`${activeDevice(device)} AND EXISTS (SELECT 1 FROM kiosk_interactions ki JOIN employees e ON e.id = ki.employee_id
      WHERE ki.id = ${person.interaction.id} AND ki.device_session_id = ${device.session.id} AND ki.ended_at IS NULL
      AND ki.expires_at > ${stamp()} AND ki.pin_version = e.pin_version AND e.active = 1 AND e.terminated = 0 AND e.pin_lookup IS NOT NULL)`;
  }
  async function personFor(request: Request, device: RegisteredDevice): Promise<Person> {
    const token = readKioskCookie(request.headers.get("cookie"), new URL(request.url), "person");
    if (!tokenIsValid(token)) throw expired();
    const [person] = await db.select({ interaction: schema.kioskInteractions, employee: schema.employees }).from(schema.kioskInteractions)
      .innerJoin(schema.employees, eq(schema.employees.id, schema.kioskInteractions.employeeId))
      .where(and(eq(schema.kioskInteractions.tokenHash, tokenHash(token)), eq(schema.kioskInteractions.deviceSessionId, device.session.id),
        isNull(schema.kioskInteractions.endedAt), sql`${schema.kioskInteractions.expiresAt} > ${stamp()}`,
        eq(schema.kioskInteractions.pinVersion, schema.employees.pinVersion), eq(schema.employees.active, true), eq(schema.employees.terminated, false),
        sql`${schema.employees.pinLookup} IS NOT NULL`)).limit(1);
    if (!person) throw expired();
    return person;
  }
  async function rolesFor(employeeId: number) {
    return db.select({ id: schema.roles.id, name: schema.roles.name }).from(schema.employeeRoles)
      .innerJoin(schema.roles, eq(schema.roles.id, schema.employeeRoles.roleId))
      .innerJoin(schema.departments, eq(schema.departments.id, schema.roles.departmentId))
      .where(and(eq(schema.employeeRoles.employeeId, employeeId), eq(schema.employeeRoles.active, true),
        eq(schema.roles.archived, false), eq(schema.departments.archived, false))).orderBy(schema.roles.id);
  }
  async function lastEvent(employeeId: number) {
    const [event] = await db.select().from(schema.clockEvents).where(eq(schema.clockEvents.employeeId, employeeId)).orderBy(desc(schema.clockEvents.id)).limit(1);
    return event ?? null;
  }
  async function clockInCandidates(employeeId: number, roleIds: number[], date: string, zone: string) {
    const shifts = await db.select().from(schema.shifts).where(and(eq(schema.shifts.shiftType, "work"),
      eq(schema.shifts.employeeId, employeeId), inArray(schema.shifts.roleId, roleIds), isNull(schema.shifts.archivedAt),
      sql`${schema.shifts.publicationId} IS NOT NULL`, sql`${schema.shifts.date} BETWEEN date(${date}, '-1 day') AND ${nextDate(date)}`));
    return shifts.flatMap(shift => {
      try { return [{ shift, ...shiftBounds(shift, zone) }]; }
      catch { return []; }
    }).sort((a, b) => a.start - b.start);
  }
  async function scheduledShiftEvidence(candidate: ClockInCandidate | undefined, matchCount: number, checkPublicationsSince?: number): Promise<ScheduledShiftEvidence> {
    if (!candidate || candidate.shift.publicationId === null || candidate.shift.roleId === null) return { status: "missing" };
    if (matchCount !== 1) return { status: "ambiguous" };
    // A replay or a backdated report may arrive after a publication changed
    // the available matches. Keep that clock time but leave the schedule for review.
    if (checkPublicationsSince !== undefined && await db.get(sql`SELECT 1 FROM schedule_publications
      WHERE julianday(published_at) >= julianday(${new Date(checkPublicationsSince).toISOString()}) LIMIT 1`)) return { status: "unverified" };
    return { status: "matched", shiftId: candidate.shift.id, publicationId: candidate.shift.publicationId, roleId: candidate.shift.roleId,
      startsAt: new Date(candidate.start).toISOString(), endsAt: new Date(candidate.end).toISOString() };
  }
  async function clockInSchedule(employeeId: number, roleIds: number[], time: number) {
    if (!roleIds.length) return;
    const policy = await clockPolicy(db);
    const date = workplaceDate(time, policy.zone);
    const allowance = policy.earlyClockInMinutes * 60000;
    const candidates = await clockInCandidates(employeeId, roleIds, date, policy.zone);
    const { ready, upcoming } = selectClockInShift(candidates, time, date, allowance);
    const preferred = ready ?? upcoming;
    if (!preferred) return;
    const notes = roleIds.flatMap(roleId => {
      const { ready, upcoming } = selectClockInShift(candidates.filter(candidate => candidate.shift.roleId === roleId), time, date, allowance);
      const text = (ready ?? upcoming)?.shift.notes?.trim();
      return text ? [{ roleId, text }] : [];
    });
    if (notes.length) return { roleId: preferred.shift.roleId, notes };
  }
  async function lock(device: RegisteredDevice) {
    await atomicBatch(db, [
      db.update(schema.kioskInteractions).set({ endedAt: stamp() }).where(and(eq(schema.kioskInteractions.deviceSessionId, device.session.id), isNull(schema.kioskInteractions.endedAt))),
      db.update(schema.kioskApprovalSessions).set({ usedAt: stamp() }).where(and(eq(schema.kioskApprovalSessions.deviceSessionId, device.session.id), isNull(schema.kioskApprovalSessions.usedAt))),
    ]);
  }
  async function signIn(request: Request, device: RegisteredDevice, pin: unknown, queue: boolean, breaks: boolean, offline: boolean) {
    if (!pinIsValid(pin)) throw new AuthError(401, "Invalid employee PIN.");
    const lookup = pinLookup(options.secret, pin);
    const deviceAttempt = await attemptBudget(db, options.secret, `employee-device:${device.device.id}`, pinAttemptLimits.employeeDevice, now());
    const pinAttempt = await attemptBudget(db, options.secret, `employee-pin:${lookup}`, pinAttemptLimits.pin, now());
    const [employee] = await db.select().from(schema.employees).where(eq(schema.employees.pinLookup, lookup)).limit(1);
    const valid = await verifyPin(options.secret, pin, employee?.pinHash ?? dummyHash);
    if (!valid || !employee?.active || employee.terminated) throw new AuthError(401, "Invalid employee PIN.");
    // Bounded person sessions never inherit the persistent device lifetime.
    const seconds = await clockIdleSeconds(db);
    const token = newToken(); const id = newToken(); const expiresAt = new Date(now() + seconds * 1000).toISOString();
    const results = await atomicBatch(db, [
      db.update(schema.kioskInteractions).set({ endedAt: stamp() }).where(and(eq(schema.kioskInteractions.deviceSessionId, device.session.id), isNull(schema.kioskInteractions.endedAt))),
      sql`INSERT INTO kiosk_interactions (id, device_session_id, employee_id, pin_version, token_hash, expires_at, created_at)
        SELECT ${id}, ${device.session.id}, id, pin_version, ${tokenHash(token)}, ${expiresAt}, ${stamp()}
        FROM employees WHERE id = ${employee.id} AND active = 1 AND terminated = 0 AND pin_hash = ${employee.pinHash}
        AND pin_version = ${employee.pinVersion} AND ${activeDevice(device)}`,
    ]);
    if (results[1].meta.changes !== 1) throw expired();
    await releaseAttempt(db, deviceAttempt); await releaseAttempt(db, pinAttempt);
    const [event, roles, photos] = await Promise.all([lastEvent(employee.id), rolesFor(employee.id), options.bucket && breaks ? kioskPhotosEnabled(db) : false]);
    const at = now();
    const [breakView, assist, schedule] = breaks ? await Promise.all([
      kioskBreakView(db, employee.id, event, at), assistanceView(employee.id, event),
      !event || event.eventType === "out" ? clockInSchedule(employee.id, roles.map(role => role.id), at) : undefined,
    ]) : [];
    return json({ employee: { id: employee.id, name: employee.name }, roles, state: event?.eventType ?? "out", expiresAt,
      ...(breaks ? { breakView, serverTime: at, assist } : {}),
      ...(schedule ? { clockInSchedule: schedule } : {}),
      ...(photos ? { clockInPhotos: true } : {}),
      ...(offline ? { offline: prepareOfflineAuthorization(options.secret, device, employee.id, employee.pinVersion, event?.id ?? 0, now(), seconds) } : {}),
      ...(queue ? { replay: { ticket: makeReplayTicket(options.secret, device, id, event?.id ?? 0), serverTime: now() } } : {}),
    }, 200, { "Set-Cookie": kioskCookie(new URL(request.url), "person", token, seconds) });
  }
  async function assistanceView(employeeId: number, event: typeof schema.clockEvents.$inferSelect | null) {
    const time = now();
    const policy = await clockPolicy(db);
    const active = event && event.eventType !== "out";
    const assistedOut = policy.assistedClockOut && !policy.breakWaivers;
    const recovery = assistedOut && event?.automatic && event.eventType === "out" && time - Date.parse(event.occurredAt) <= 36 * 3600000
      && !await db.get(sql`SELECT 1 FROM assisted_clock_reports WHERE event_id=${event.id}`);
    const reminder = active && policy.clockOutReminders && (await db.get<{ id: string }>(sql`SELECT id FROM notifications WHERE employee_id=${employeeId} AND in_app=1
      AND ${employeeNotificationAllowed(sql`${employeeId}`, "clockOut", "inApp")}
      AND NOT EXISTS (SELECT 1 FROM employee_settings WHERE employee_id=${employeeId} AND send_location_alerts=0)
      AND source_key LIKE 'clock-out-%' AND event_target_id=${event.shiftId ? "clock-attendance-" + event.shiftId : ""} AND occurred_at >= COALESCE((
        SELECT occurred_at FROM clock_events WHERE employee_id=${employeeId} AND event_type='in' ORDER BY id DESC LIMIT 1),'') LIMIT 1`));
    const date = workplaceDate(time, policy.zone);
    const shifts = !active && policy.assistedClockIn ? await db.select().from(schema.shifts).where(and(
      eq(schema.shifts.employeeId, employeeId), eq(schema.shifts.shiftType, "work"), isNull(schema.shifts.archivedAt),
      sql`${schema.shifts.publicationId} IS NOT NULL AND ${schema.shifts.date} BETWEEN date(${date},'-1 day') AND ${date}`)) : [];
    const eligible = shifts.some(shift => {
      try { const window = shiftBounds(shift, policy.zone); return time >= window.start + policy.lateMinutes * 60000 && time < window.end; }
      catch { return false; }
    });
    return { in: eligible, out: assistedOut && (!!active || !!recovery),
      recovery: !!recovery, reminder: !!reminder, date };
  }
  function approvalActor(approval: Approval, roleId: number | null): SQL {
    return sql`EXISTS (SELECT 1 FROM accounts a JOIN manager_approval_credentials mc ON mc.account_id = a.id
      WHERE a.id = ${approval.accountId} AND a.session_version = ${approval.sessionVersion} AND a.login_enabled = 1
      AND a.disabled_at IS NULL AND mc.revision = ${approval.credentialRevision} AND mc.revision <> 'legacy-unenrolled'
      AND (a.access_level = 'owner' OR (a.access_level IN ('general_manager', 'manager')
        AND NOT EXISTS (SELECT 1 FROM account_permissions ap WHERE ap.account_id = a.id AND ap.permission = 'kiosk.approve' AND ap.allowed = 0)))
      AND (a.access_level IN ('owner', 'general_manager') OR EXISTS (
        SELECT 1 FROM department_managers dm JOIN departments d ON d.id = dm.department_id JOIN roles r ON r.department_id = d.id
        WHERE dm.account_id = a.id AND r.id = ${roleId} AND r.archived = 0 AND d.archived = 0)))`;
  }
  async function commitClock(device: RegisteredDevice, person: Person, pending: typeof schema.kioskClockRequests.$inferSelect, approval?: Approval) {
    const time = stamp();
    const assistance = pending.clockDetails?.assistance;
    const unlocked = clockEntryUnlocked(person.employee.id, pending.eventType === "in" ? 0 : pending.previousEventId ?? 0, pending.createdAt, assistance?.requestedAt);
    const guard = sql`${activePerson(device, person)} AND EXISTS (SELECT 1 FROM kiosk_clock_requests cr
      WHERE cr.id = ${pending.id} AND cr.interaction_id = ${person.interaction.id} AND cr.completed_at IS NULL
      AND cr.cancelled_at IS NULL AND cr.expires_at > ${time})
      AND NOT EXISTS (SELECT 1 FROM kiosk_clock_replays WHERE interaction_id = ${person.interaction.id})
      AND COALESCE((SELECT MAX(id) FROM clock_events WHERE employee_id = ${person.employee.id}), 0) = ${pending.previousEventId ?? 0}
      AND (${pending.eventType !== "in" ? 1 : 0} = 1 OR EXISTS (SELECT 1 FROM employee_roles er JOIN roles r ON r.id = er.role_id
        JOIN departments d ON d.id = r.department_id WHERE er.employee_id = ${person.employee.id} AND er.role_id = ${pending.roleId}
        AND er.active = 1 AND r.archived = 0 AND d.archived = 0))
      AND (${pending.eventType !== "in" || pending.requiresApproval ? 1 : 0} = 1 OR EXISTS (SELECT 1 FROM shifts s
        WHERE s.shift_type = 'work' AND s.id = ${pending.shiftId} AND s.employee_id = ${person.employee.id} AND s.role_id = ${pending.roleId}
        AND s.publication_id IS NOT NULL AND s.archived_at IS NULL))
      AND ${unlocked}
      AND ${pending.requiresApproval ? (approval ? approvalActor(approval, pending.roleId) : sql`0 = 1`) : sql`1 = 1`}
      AND ${assistance && pending.eventType === "out" ? assistedOutPolicyGuard : sql`1 = 1`}`;
    if (assistance?.targetEventId) {
      const [saved] = await atomicBatch(db, [
        insertAssistance(assistance, pending.id, pending.createdAt, pending.explanation,
          sql`id=${assistance.targetEventId} AND employee_id=${person.employee.id} AND event_type='out' AND automatic=1`, guard),
        sql`INSERT INTO audit_log (employee_id,device_id,action,entity_type,entity_id)
          SELECT ${person.employee.id},${device.device.id},'kiosk.assisted_out_reported','clock_event',${String(assistance.targetEventId)} WHERE changes()=1`,
        sql`UPDATE kiosk_clock_requests SET completed_at=${time} WHERE id=${pending.id} AND changes()=1`,
        sql`UPDATE kiosk_interactions SET ended_at=${time} WHERE id=${person.interaction.id} AND changes()=1`,
      ]);
      if (saved.meta.changes !== 1) {
        if (!await db.get(sql`SELECT 1 WHERE ${unlocked}`)) throw new AuthError(409, "This time is locked. Ask a manager to review your clock report.");
        throw new AuthError(422, "This automatic clock-out already has a report or is unavailable.");
      }
      return { recorded: true, eventType: pending.eventType, assistance: assistance.status };
    }
    const result = await atomicBatch(db, [
      sql`INSERT INTO clock_events (employee_id, event_type, occurred_at, shift_id, role_name, explanation, source, device_id, recorded_by_account_id, received_at, idempotency_key, clock_details)
        SELECT ${person.employee.id}, ${pending.eventType}, ${pending.createdAt}, ${pending.shiftId}, ${pending.roleName}, ${pending.explanation}, 'kiosk', ${device.device.id}, ${approval?.accountId ?? null}, ${time}, ${pending.id}, ${pending.clockDetails ? JSON.stringify(pending.clockDetails) : null}
        WHERE ${guard}`,
      ...(approval ? [sql`INSERT INTO kiosk_approval_sessions (id, device_session_id, account_id, session_version, credential_revision, token_hash, action, target_id, expires_at, used_at, created_at)
        SELECT ${newToken()}, ${device.session.id}, ${approval.accountId}, ${approval.sessionVersion}, ${approval.credentialRevision}, ${tokenHash(newToken())}, ${`clock.${pending.eventType}`}, ${pending.id}, ${new Date(now() + 60000).toISOString()}, ${time}, ${time} WHERE changes() = 1`] : []),
      sql`INSERT INTO audit_log (actor_account_id, employee_id, device_id, action, entity_type, entity_id)
        SELECT ${approval?.accountId ?? null}, ${person.employee.id}, ${device.device.id}, ${approval ? "kiosk.clock_approved" : "kiosk.clock_recorded"}, 'clock_request', ${pending.id} WHERE changes() = 1`,
      sql`UPDATE kiosk_clock_requests SET completed_at = ${time} WHERE id = ${pending.id} AND changes() = 1 AND completed_at IS NULL`,
      sql`UPDATE kiosk_interactions SET ended_at = ${time} WHERE id = ${person.interaction.id} AND changes() = 1`,
      ...(assistance ? [insertAssistance(assistance, pending.id, pending.createdAt, pending.explanation,
        sql`idempotency_key=${pending.id}`, sql`changes()=1`)] : []),
    ]);
    if (result[0].meta.changes !== 1) {
      if (!await db.get(sql`SELECT 1 WHERE ${unlocked}`)) throw new AuthError(409, "This time is locked. Ask a manager to review your clock report.");
      throw new AuthError(409, "The clock or access changed. Enter your PIN and try again.");
    }
    return { recorded: true, eventType: pending.eventType, ...(assistance ? { assistance: assistance.status } : {}),
      ...(!assistance && pending.eventType === "in" ? { photoEventId: result[0].meta.last_row_id } : {}) };
  }
  async function planClock(employeeId: number, previous: typeof schema.clockEvents.$inferSelect | null, draft: ClockDraft, clockTime: number, online = false) {
    const policy = await clockPolicy(db);
    const details: ClockDetails | null = await resolveBreakDetails(db, employeeId, previous, draft, clockTime, policy);
    if (draft.eventType !== "in") {
      const [shift] = draft.details?.assisted && previous?.shiftId ? await db.select().from(schema.shifts).where(eq(schema.shifts.id, previous.shiftId)) : [];
      const assistance = await planAssistance(db, employeeId, previous, draft, clockTime, policy, shift ?? null);
      return { roleId: null, roleName: previous?.roleName ?? "", shift: null, requiresApproval: false, details: assistance ? { ...details, california: true as const, assistance } : details };
    }
    const roleId = draft.roleId!;
    const role = (await rolesFor(employeeId)).find(role => role.id === roleId);
    if (!role) throw new AuthError(403, "Choose one of your active job roles.");
    const date = workplaceDate(clockTime, policy.zone);
    const candidates = await clockInCandidates(employeeId, [roleId], date, policy.zone);
    const { ready, upcoming, matchingCount, upcomingCount } = selectClockInShift(candidates, clockTime, date, policy.earlyClockInMinutes * 60000);
    if (draft.details?.assisted) {
      const assistance = await planAssistance(db, employeeId, previous, draft, clockTime, policy, ready?.shift ?? null);
      const scheduledShift = await scheduledShiftEvidence(ready, matchingCount, assistance ? Date.parse(assistance.requestedAt) : clockTime);
      return { roleId, roleName: role.name, shift: ready?.shift ?? null, requiresApproval: false, details: { california: true as const, assistance, scheduledShift } };
    }
    if (ready) {
      const early = ready.start - clockTime;
      const scheduledStart = online && matchingCount === 1 && !draft.details?.worked && early > 0 && early <= accountantEarlyWindowMs
        ? new Date(ready.start).toISOString() : undefined;
      const scheduledShift = await scheduledShiftEvidence(ready, matchingCount, online ? undefined : clockTime);
      return { roleId, roleName: role.name, shift: ready.shift, requiresApproval: false,
        details: { ...details, scheduledShift, ...(scheduledStart ? { scheduledStart } : {}) } };
    }
    if (upcoming && policy.blockEarlyClockIn && !draft.details?.worked) throw new AuthError(422, "It is too early to clock in.");
    const scheduledShift = await scheduledShiftEvidence(upcoming, upcomingCount, online ? undefined : clockTime);
    return { roleId, roleName: role.name, shift: upcoming?.shift ?? null,
      requiresApproval: !upcoming || policy.blockEarlyClockIn, details: { ...details, scheduledShift } };
  }
  async function prepareClock(device: RegisteredDevice, person: Person, body: Record<string, unknown>) {
    exactKeys(body, ["eventType", "roleId", "explanation", "ticket", "details", "offline", "photo"]);
    const draft = clockDraft(body);
    const previous = await lastEvent(person.employee.id);
    const ticket = body.ticket === undefined ? null : readReplayTicket(options.secret, device, body.ticket);
    if (ticket && ticket.interactionId !== person.interaction.id) throw expired();
    if ((!eventAllowed(previous?.eventType ?? null, draft.eventType, !!draft.details?.assisted) && !isAutomaticRecovery(previous, draft)) || (ticket && ticket.previousId !== (previous?.id ?? 0))) throw new AuthError(409, "Your clock status changed. Enter your PIN again.");
    const actionAt = now();
    const plan = await planClock(person.employee.id, previous, draft, actionAt, true);
    const shiftId = draft.eventType === "in" ? plan.shift?.id ?? null : previous?.shiftId ?? null;
    const requiresApproval = plan.requiresApproval;
    const approvalReason = requiresApproval ? plan.shift ? "Early work needs manager approval." : "Clock-in is outside a published shift. A manager must approve it." : "";
    const expiresAt = requiresApproval ? new Date(actionAt + clockSeconds(person.interaction) * 1000).toISOString() : person.interaction.expiresAt;
    const id = ticket?.interactionId ?? newToken();
    const result = await atomicBatch(db, [
      db.update(schema.kioskClockRequests).set({ cancelledAt: stamp() }).where(and(eq(schema.kioskClockRequests.interactionId, person.interaction.id), eq(schema.kioskClockRequests.requiresApproval, false), isNull(schema.kioskClockRequests.completedAt), isNull(schema.kioskClockRequests.cancelledAt), sql`id <> ${id}`)),
      sql`INSERT INTO kiosk_clock_requests (id, interaction_id, event_type, role_id, shift_id, role_name, previous_event_id, explanation, requires_approval, approval_reason, expires_at, created_at, action_details, clock_details)
        SELECT ${id}, ${person.interaction.id}, ${draft.eventType}, ${plan.roleId}, ${shiftId}, ${plan.roleName}, ${previous?.id ?? null}, ${draft.explanation}, ${requiresApproval ? 1 : 0}, ${approvalReason}, ${expiresAt}, ${new Date(actionAt).toISOString()}, ${draft.details ? JSON.stringify(draft.details) : null}, ${plan.details ? JSON.stringify(plan.details) : null}
        WHERE ${activePerson(device, person)} AND NOT EXISTS (SELECT 1 FROM kiosk_clock_replays WHERE interaction_id = ${person.interaction.id})
        AND NOT EXISTS (SELECT 1 FROM kiosk_clock_requests WHERE interaction_id = ${person.interaction.id}
          AND requires_approval = 1)
        ON CONFLICT (id) DO NOTHING`,
      ...(requiresApproval ? [sql`UPDATE kiosk_interactions SET expires_at = ${expiresAt} WHERE id = ${person.interaction.id} AND changes() = 1`] : []),
    ]);
    if (result[1].meta.changes !== 1) throw expired();
    const [pending] = await db.select().from(schema.kioskClockRequests).where(eq(schema.kioskClockRequests.id, id));
    return pending;
  }
  async function approvalActivity(device: RegisteredDevice, person: Person, body: Record<string, unknown>) {
    exactKeys(body, ["requestId"]);
    if (!tokenIsValid(body.requestId)) throw approvalUnavailable();
    const idle = (await clockIdleSeconds(db)) * 1000;
    const at = now();
    const time = new Date(at).toISOString();
    const oldest = new Date(at - maxApprovalMs).toISOString();
    const [pending] = await db.select().from(schema.kioskClockRequests).where(eq(schema.kioskClockRequests.id, body.requestId));
    if (!pending || pending.interactionId !== person.interaction.id || pending.createdAt <= oldest) throw approvalUnavailable();
    const expiresAt = new Date(Math.min(at + idle, Date.parse(pending.createdAt) + maxApprovalMs)).toISOString();
    const [extended] = await atomicBatch(db, [
      sql`UPDATE kiosk_clock_requests SET expires_at = MAX(expires_at, ${expiresAt}) WHERE id = ${pending.id}
        AND interaction_id = ${person.interaction.id} AND requires_approval = 1 AND completed_at IS NULL
        AND cancelled_at IS NULL AND expires_at > ${time} AND ${activePerson(device, person)}`,
      sql`UPDATE kiosk_interactions SET expires_at = (SELECT expires_at FROM kiosk_clock_requests WHERE id = ${pending.id})
        WHERE id = ${person.interaction.id} AND changes() = 1`,
    ]);
    if (extended.meta.changes !== 1) throw approvalUnavailable();
    return json({ renewed: true });
  }
  async function approve(device: RegisteredDevice, person: Person, body: Record<string, unknown>) {
    exactKeys(body, ["requestId", "pin", "offline", "photo"]);
    if (!tokenIsValid(body.requestId) || !pinIsValid(body.pin)) throw new AuthError(401, "Invalid manager approval PIN.");
    const [pending] = await db.select().from(schema.kioskClockRequests).where(and(eq(schema.kioskClockRequests.id, body.requestId), eq(schema.kioskClockRequests.interactionId, person.interaction.id), eq(schema.kioskClockRequests.requiresApproval, true), isNull(schema.kioskClockRequests.completedAt), isNull(schema.kioskClockRequests.cancelledAt), sql`${schema.kioskClockRequests.expiresAt} > ${stamp()}`)).limit(1);
    if (!pending) throw approvalUnavailable();
    const lookup = pinLookup(options.secret, body.pin);
    const deviceAttempt = await attemptBudget(db, options.secret, `approval-device:${device.device.id}`, pinAttemptLimits.approvalDevice, now());
    const pinAttempt = await attemptBudget(db, options.secret, `approval-pin:${lookup}`, pinAttemptLimits.pin, now());
    const [credential] = await db.select().from(schema.managerApprovalCredentials).where(eq(schema.managerApprovalCredentials.pinLookup, lookup));
    const valid = await verifyPin(options.secret, body.pin, credential?.pinHash ?? dummyHash);
    if (!valid || !credential || credential.revision === "legacy-unenrolled") throw new AuthError(401, "Invalid manager approval PIN.");
    const [account] = await db.select().from(schema.accounts).where(eq(schema.accounts.id, credential.accountId));
    if (!account) throw new AuthError(401, "Invalid manager approval PIN.");
    const approval = { accountId: account.id, sessionVersion: account.sessionVersion, credentialRevision: credential.revision };
    const eligible = await db.get(sql`SELECT 1 AS allowed WHERE ${approvalActor(approval, pending.roleId)}`);
    if (!eligible) throw new AuthError(403, "This manager cannot approve this clock request.");
    const result = await commitClock(device, person, pending, approval);
    await releaseAttempt(db, deviceAttempt); await releaseAttempt(db, pinAttempt);
    return result;
  }
  async function handle(request: Request) {
    try {
      const url = new URL(request.url); const action = url.pathname.slice("/api/kiosk/".length);
      if (!["status", "pin", "lock", "clock", "approve", "approval-activity", "sync", "offline-sync", "clock-photo"].includes(action)) throw new AuthError(404, "Not found.");
      const device = await deviceFor(request);
      if (action === "status" && request.method === "GET") return json({ registered: true, deviceName: device.device.name, ...(url.searchParams.get("offline") === "1" ? { offlineDevice: offlineDeviceTag(options.secret, device) } : {}), ...await devicePinLockouts(db, options.secret, device.device.id, now()) });
      if (request.method !== "POST") return json({ error: "Method not allowed." }, 405, { Allow: action === "status" ? "GET" : "POST" });
      if (action === "clock-photo") return await saveClockPhoto(db, options.bucket, device, options.secret, request, now());
      const body = await readAuthBody(request);
      if (action === "lock") { exactKeys(body, []); await lock(device); return json({ locked: true }, 200, { "Set-Cookie": kioskCookie(url, "person", "", 0) }); }
      if (action === "pin") { exactKeys(body, ["pin", "queue", "breaks", "offline"]); return await signIn(request, device, body.pin, body.queue === true, body.breaks === true, body.offline === true); }
      if (action === "sync") return json(await syncClock(db, device, activeDevice(device), options.secret, now(), body, lastEvent, planClock));
      if (action === "offline-sync") {
        const { forceReview, ...entry } = await prepareOfflineReplay(db, device, activeDevice(device), options.secret, now(), body);
        return json(await syncClock(db, device, activeDevice(device), options.secret, now(), entry, lastEvent, planClock, forceReview));
      }
      const person = await personFor(request, device);
      if (action === "approval-activity") return await approvalActivity(device, person, body);
      let result;
      if (action === "approve") result = await approve(device, person, body);
      else if (action === "clock") {
        const pending = await prepareClock(device, person, body);
        if (pending.requiresApproval) {
          const at = now();
          const hardExpiresInMs = Date.parse(pending.createdAt) + maxApprovalMs - at;
          const token = readKioskCookie(request.headers.get("cookie"), url, "person");
          return json({ approvalRequired: true, requestId: pending.id, reason: pending.approvalReason,
            idleMs: clockSeconds(person.interaction) * 1000, expiresInMs: Date.parse(pending.expiresAt) - at, hardExpiresInMs }, 202,
          { "Set-Cookie": kioskCookie(url, "person", token, Math.max(1, Math.ceil(hardExpiresInMs / 1000))) });
        }
        result = await commitClock(device, person, pending);
      } else throw new AuthError(405, "Method not allowed.");
      const latest = body.offline === true && !result.assistance ? await lastEvent(person.employee.id).catch(() => null) : null;
      const offline = latest ? prepareOfflineAuthorization(options.secret, device, person.employee.id, person.employee.pinVersion, latest.id, now(),
        action === "approve" ? await clockIdleSeconds(db) : clockSeconds(person.interaction)) : undefined;
      const { photoEventId, ...recorded } = result;
      const photoGrant = body.photo === true && photoEventId && options.bucket && await kioskPhotosEnabled(db).catch(() => false)
        ? clockPhotoGrant(options.secret, device, photoEventId, now()) : undefined;
      return json({ ...recorded, ...(photoGrant ? { photoGrant } : {}), ...(offline ? { offline, offlineState: latest?.eventType } : {}) }, 200, { "Set-Cookie": kioskCookie(url, "person", "", 0) });
    } catch (error) {
      if (error instanceof KioskRateLimitError) return json({ error: error.message, retryAfterSeconds: error.retryAfterSeconds, limitScope: error.limitScope }, error.status, { "Retry-After": String(error.retryAfterSeconds) });
      if (error instanceof AuthError) return json({ error: error.message }, error.status);
      console.error("Kiosk request failed.");
      return json({ error: "The time clock is unavailable. Nothing is confirmed until you see a success message. Try again." }, 503);
    }
  }
  return { handle };
}
