import { and, eq, gt, isNull, sql } from "drizzle-orm";
import { permissionCatalog, type Permission, type PermissionMap } from "../access/policy";
import { AuthError } from "../auth/http";
import * as s from "../db/schema";
import { workplaceDate } from "../kiosk/break-actions";
import { defaultPayCalendar, periodFor } from "../team/rules";
import { timestamp } from "../workforce/clock-projection";
import type { Database, ReadContext } from "../workforce/context";
import { offsetDate, workspacePeriod, type WorkspacePeriod } from "../workforce/period";
import { publishedShift } from "../workforce/published-shifts";
import { readReportsAttendance, readReportsHours, readTimesheetWorkTotals, type ReportHours } from "../workforce/reports-overview";
import { zonedTimestamp } from "../workforce/time";
import * as v from "../workforce/validation";

type Args = Record<string, unknown>;
type Reader = { db: Database; now: number; secret: string };
const allowed = new Set<Permission>(["schedule.read", "timesheets.read", "reports.read"]);
const permissions = Object.freeze(Object.fromEntries(permissionCatalog.map(({ id }) => [id, allowed.has(id)]))) as PermissionMap;
// Built only after the transport authenticates the integration key. It is not a
// dashboard actor and cannot be passed to workforce mutation handlers.
const readContext: ReadContext = {
  account: null, allDepartments: true, departmentIds: [], permissions,
  activeActor: () => sql`1 = 1`, employeeFilter: () => sql`1 = 1`, roleFilter: () => sql`1 = 1`,
  requirePermission(permission) { if (!permissions[permission]) throw new AuthError(403, "This read is unavailable."); },
};

async function readCalendar(db: Database, now: number) {
  const [[site], [saved]] = await db.batch([
    db.select({ timeZone: s.business.timeZone }).from(s.business).where(eq(s.business.id, 1)).limit(1),
    db.select({ payPeriod: s.teamSettings.payPeriod, anchorDate: s.teamSettings.anchorDate }).from(s.teamSettings).limit(1),
  ]);
  if (!site) throw new AuthError(503, "The workplace calendar is unavailable.");
  const today = workplaceDate(now, site.timeZone), company = saved ?? defaultPayCalendar;
  return { timeZone: site.timeZone, today, payPeriod: periodFor(today, company.payPeriod, company.anchorDate) };
}

function dates(args: Args, fallback: WorkspacePeriod) {
  const period = args.start === undefined && args.end === undefined ? fallback : workspacePeriod({ start: args.start, end: args.end });
  if (period.start < "0002-01-01" || period.end > "9998-12-31" || period.end > offsetDate(period.start, 30)) {
    throw new AuthError(400, "Choose a date range of at most 31 days.");
  }
  return period;
}

const pageSize = (args: Args) => args.limit === undefined ? 50 : v.integer(args.limit, 1, 100);
const afterId = (args: Args) => args.afterId === undefined ? 0 : v.integer(args.afterId, 0);
const employeeId = (args: Args) => args.employeeId === undefined ? undefined : v.integer(args.employeeId);
const day = (date: string) => ({ start: date, end: date });
const reportUrl = (period?: WorkspacePeriod) => {
  const url = new URL("https://dombase.invalid/");
  if (period) { url.searchParams.set("start", period.start); url.searchParams.set("end", period.end); }
  return url;
};

function keyPage<T>(rows: T[], limit: number, key: (row: T) => number) {
  const items = rows.slice(0, limit);
  return { items, nextAfterId: rows.length > limit ? key(items[items.length - 1]) : null };
}

const roleLabel = sql<string>`COALESCE(NULLIF(${s.shifts.roleName}, ''), ${s.roles.name}, '')`;
async function readTeam({ db }: Reader, args: Args) {
  const includeInactive = args.includeInactive === undefined ? false : v.boolean(args.includeInactive);
  const limit = pageSize(args);
  const rows = await db.select({ id: s.employees.id, name: s.employees.name, active: s.employees.active, terminated: s.employees.terminated,
    primaryRole: s.roles.name, department: s.departments.name }).from(s.employees)
    .leftJoin(s.roles, eq(s.roles.id, s.employees.roleId)).leftJoin(s.departments, eq(s.departments.id, s.roles.departmentId))
    .where(and(gt(s.employees.id, afterId(args)), includeInactive ? undefined : and(eq(s.employees.active, true), eq(s.employees.terminated, false))))
    .orderBy(s.employees.id).limit(limit + 1);
  const page = keyPage(rows, limit, row => row.id);
  const ids = JSON.stringify(page.items.map(row => row.id));
  const jobs = await db.select({ employeeId: s.employeeRoles.employeeId, role: s.roles.name, department: s.departments.name }).from(s.employeeRoles)
    .innerJoin(s.roles, eq(s.roles.id, s.employeeRoles.roleId)).leftJoin(s.departments, eq(s.departments.id, s.roles.departmentId))
    .where(and(eq(s.employeeRoles.active, true), eq(s.roles.archived, false), sql`${s.employeeRoles.employeeId} IN (SELECT value FROM json_each(${ids}))`))
    .orderBy(s.roles.id);
  const byPerson = Map.groupBy(jobs, row => row.employeeId);
  return { employees: page.items.map(row => ({ ...row, jobs: (byPerson.get(row.id) ?? []).map(({ role, department }) => ({ role, department })) })), nextAfterId: page.nextAfterId };
}

async function readSchedule({ db, now }: Reader, args: Args) {
  const { today, timeZone } = await readCalendar(db, now);
  const period = dates(args, day(offsetDate(today, 1)));
  const kind = args.kind === undefined ? "work" : v.oneOf(args.kind, ["work", "day_off", "open"]);
  const limit = pageSize(args), cursor = afterId(args), person = employeeId(args);
  if (kind === "open") {
    if (person !== undefined) throw new AuthError(400, "Open shifts have no employee assignment.");
    const rows = await db.select({ id: s.openShifts.id, date: s.openShifts.date, startTime: s.openShifts.startTime, endTime: s.openShifts.endTime,
      role: s.roles.name, department: s.departments.name }).from(s.openShifts).innerJoin(s.roles, eq(s.roles.id, s.openShifts.roleId))
      .leftJoin(s.departments, eq(s.departments.id, s.roles.departmentId)).where(and(gt(s.openShifts.id, cursor), isNull(s.openShifts.archivedAt),
        isNull(s.openShifts.filledShiftId), sql`${s.openShifts.date} BETWEEN ${period.start} AND ${period.end}`)).orderBy(s.openShifts.id).limit(limit + 1);
    const page = keyPage(rows, limit, row => row.id);
    return { period, timeZone, kind, shifts: page.items, nextAfterId: page.nextAfterId };
  }
  const beginsInRange = sql`${s.shifts.date} BETWEEN ${period.start} AND ${period.end}`;
  const inRange = kind === "work" ? sql`(${beginsInRange} OR (${s.shifts.date} = ${offsetDate(period.start, -1)}
    AND ${s.shifts.endTime} <= ${s.shifts.startTime} AND ${s.shifts.endTime} > '00:00'))` : beginsInRange;
  const rows = await db.select({ id: s.shifts.id, employeeId: s.shifts.employeeId, name: s.employees.name, date: s.shifts.date,
    startTime: s.shifts.startTime, endTime: s.shifts.endTime, role: roleLabel, department: s.departments.name }).from(s.shifts)
    .innerJoin(s.employees, eq(s.employees.id, s.shifts.employeeId)).leftJoin(s.roles, eq(s.roles.id, s.shifts.roleId))
    .leftJoin(s.departments, eq(s.departments.id, s.roles.departmentId)).where(and(publishedShift, gt(s.shifts.id, cursor),
      eq(s.shifts.shiftType, kind), inRange, person === undefined ? undefined : eq(s.shifts.employeeId, person))).orderBy(s.shifts.id).limit(limit + 1);
  const page = keyPage(rows, limit, row => row.id);
  return { period, timeZone, kind, shifts: page.items.map(row => ({ ...row,
    endDate: kind === "work" && row.endTime <= row.startTime ? offsetDate(row.date, 1) : row.date })), nextAfterId: page.nextAfterId };
}

async function readPunches({ db, now }: Reader, args: Args) {
  const { today, timeZone } = await readCalendar(db, now);
  const period = dates(args, day(today)), limit = pageSize(args), person = employeeId(args);
  const start = new Date(zonedTimestamp(period.start, "00:00", timeZone)).toISOString();
  const end = new Date(zonedTimestamp(offsetDate(period.end, 1), "00:00", timeZone)).toISOString();
  const rows = await db.select({ id: s.clockEvents.id, employeeId: s.clockEvents.employeeId, name: s.employees.name, type: s.clockEvents.eventType,
    recordedAt: s.clockEvents.occurredAt, role: s.clockEvents.roleName, shiftId: s.clockEvents.shiftId, automatic: s.clockEvents.automatic }).from(s.clockEvents)
    .innerJoin(s.employees, eq(s.employees.id, s.clockEvents.employeeId)).where(and(gt(s.clockEvents.id, afterId(args)),
      person === undefined ? undefined : eq(s.clockEvents.employeeId, person),
      sql`julianday(${s.clockEvents.occurredAt}) >= julianday(${start}) AND julianday(${s.clockEvents.occurredAt}) < julianday(${end})`))
    .orderBy(s.clockEvents.id).limit(limit + 1);
  const page = keyPage(rows, limit, row => row.id);
  return { period, timeZone, punches: page.items.map(row => ({ ...row, recordedAt: timestamp(row.recordedAt) })), nextAfterId: page.nextAfterId };
}

async function readLeave({ db, now }: Reader, args: Args) {
  const { payPeriod, timeZone } = await readCalendar(db, now);
  const period = dates(args, payPeriod), limit = pageSize(args), person = employeeId(args);
  const rows = await db.select({ id: s.ptoRequests.id, employeeId: s.ptoRequests.employeeId, name: s.employees.name,
    startDate: s.ptoRequests.startDate, endDate: s.ptoRequests.endDate, startTime: s.ptoRequests.startTime, endTime: s.ptoRequests.endTime,
    status: s.ptoRequests.status, compensation: s.ptoRequests.compensation }).from(s.ptoRequests)
    .innerJoin(s.employees, eq(s.employees.id, s.ptoRequests.employeeId)).where(and(isNull(s.ptoRequests.archivedAt), gt(s.ptoRequests.id, afterId(args)),
      person === undefined ? undefined : eq(s.ptoRequests.employeeId, person),
      sql`${s.ptoRequests.startDate} <= ${period.end} AND ${s.ptoRequests.endDate} >= ${period.start}`)).orderBy(s.ptoRequests.id).limit(limit + 1);
  const page = keyPage(rows, limit, row => row.id);
  return { period, timeZone, requests: page.items, nextAfterId: page.nextAfterId };
}

async function readTimesheets({ db, now, secret }: Reader, args: Args) {
  const { payPeriod, timeZone } = await readCalendar(db, now);
  const period = dates(args, payPeriod), limit = pageSize(args), cursor = afterId(args), person = employeeId(args);
  const report = await readTimesheetWorkTotals(db, readContext, reportUrl(period), { fieldKey: "", secret, now });
  if (report.timeZone !== timeZone) throw new AuthError(409, "The workplace calendar changed. Retry the request.");
  const page = keyPage(report.employees.filter(row => row.employeeId > cursor && (person === undefined || person === row.employeeId)), limit, row => row.employeeId);
  return { period: report.period, timeZone, employees: page.items.map(row => ({
    employeeId: row.employeeId, name: row.name, recordedWorkedSeconds: row.recordedWorkedSeconds,
    reviewedPaidWorkSeconds: row.reviewedPaidWorkSeconds, paidLeaveSeconds: row.paidLeaveSeconds, needsReview: row.needsReview,
  })), nextAfterId: page.nextAfterId };
}

const reportPeriod = (args: Args) => args.start === undefined && args.end === undefined ? undefined : dates(args, day("2000-01-01"));
function reportHours(row: ReportHours) {
  return { scheduledSeconds: row.scheduledSeconds, workedSeconds: row.workedSeconds, varianceSeconds: row.varianceSeconds,
    paidLeaveSeconds: row.paidLeaveSeconds, needsReview: row.needsReview };
}

async function readHoursReport({ db, now, secret }: Reader, args: Args) {
  const limit = pageSize(args), cursor = afterId(args);
  const report = await readReportsHours(db, readContext, reportUrl(reportPeriod(args)), { fieldKey: "", secret, now });
  const page = keyPage(report.team.filter(row => row.id > cursor).sort((a, b) => a.id - b.id), limit, row => row.id);
  return { period: report.period, location: report.location, totals: reportHours(report.totals),
    days: report.days.map(row => ({ date: row.date, ...reportHours(row) })),
    employees: page.items.map(row => ({ employeeId: row.id, name: row.name, ...reportHours(row) })), nextAfterId: page.nextAfterId };
}

async function readAttendanceReport({ db, now, secret }: Reader, args: Args) {
  const limit = pageSize(args), cursor = afterId(args);
  const report = await readReportsAttendance(db, readContext, reportUrl(reportPeriod(args)), { fieldKey: "", secret, now });
  const page = keyPage(report.shifts.filter(row => row.shiftId > cursor).sort((a, b) => a.shiftId - b.shiftId), limit, row => row.shiftId);
  const { onTime, late, noShows, punctualityRate } = report.totals;
  return { period: report.period, location: report.location, timeZone: report.zone, lateMinutes: report.lateMinutes,
    totals: { onTime, late, noShows, punctualityRate }, shifts: page.items.map(row => ({ shiftId: row.shiftId,
      employeeId: row.employeeId, name: row.name, role: row.role, date: row.date, scheduledStart: row.scheduledStart,
      scheduledEnd: row.scheduledEnd, overnight: row.overnight, clockIn: row.clockIn, clockOut: row.clockOut,
      arrivalSeconds: row.arrivalSeconds, departureSeconds: row.departureSeconds, status: row.status })), nextAfterId: page.nextAfterId };
}

const date = { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Workplace date, YYYY-MM-DD" };
const paging = { limit: { type: "integer", minimum: 1, maximum: 100 }, afterId: { type: "integer", minimum: 0 } };
const range = { start: date, end: date, ...paging };
const personRange = { ...range, employeeId: { type: "integer", minimum: 1 } };
function tool(name: string, description: string, properties: Record<string, object>, read: (reader: Reader, args: Args) => Promise<object>) {
  return { spec: { name, description, inputSchema: { type: "object", properties, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } },
  read(reader: Reader, value: unknown) {
    const args = value === undefined ? {} : v.object(value);
    v.keys(args, Object.keys(properties));
    return read(reader, args);
  } };
}

export const tools = [
  tool("list_team", "Read the team roster and job assignments. Defaults to active employees. Follow nextAfterId for all rows.",
    { ...paging, includeInactive: { type: "boolean" } }, readTeam),
  tool("list_published_schedule", "Who works tomorrow? Call without dates for tomorrow in the workplace timezone. Reads published work, including overnight carryover. Specify both dates for a range, or kind for day off or open shifts. Follow nextAfterId.",
    { ...personRange, kind: { type: "string", enum: ["work", "day_off", "open"] } }, readSchedule),
  tool("list_clock_punches", "Read original recorded clock and break punches, including punches later corrected in Timesheets. Defaults to today. Follow nextAfterId.", personRange, readPunches),
  tool("get_timesheet_hours", "How many hours did each employee work? Defaults to the current company pay period. Use recordedWorkedSeconds for worked time. Reviewed paid work and paid leave are separate. Rows needing review exclude incomplete work from the totals. Follow nextAfterId for all employees.", personRange, readTimesheets),
  tool("list_time_off", "Read time-off dates and request status without reasons or notes. Defaults to the current company pay period. Follow nextAfterId.", personRange, readLeave),
  tool("get_hours_report", "Read Reports Scheduled vs. Actual time totals and employee breakdown. Defaults to the workplace workweek. Follow nextAfterId for all employees.", range, readHoursReport),
  tool("get_attendance_report", "Read Reports punctuality totals and attendance by published shift. Defaults to the workplace workweek. Follow nextAfterId for all shifts.", range, readAttendanceReport),
];
