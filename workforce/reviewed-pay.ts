import { and, eq, lte, sql } from "drizzle-orm";
import { workDate } from "../app/timesheets-model";
import { rateKey } from "../auth/crypto";
import { AuthError } from "../auth/http";
import * as s from "../db/schema";
import { plusDays } from "../team/rules";
import type { WageRate } from "../team/rules";
import { canonical } from "./contract";
import type { ReadContext, Database } from "./context";
import type { ClockEvent } from "./model";
import { timeOutsideShift } from "./outside-shift";
import type { ReviewedPay } from "./outside-shift";
import type { WorkspacePeriod } from "./period";
import { activeTimesheetLock } from "./timesheet-lock-guards";
import { timesheetCardKey } from "./timesheet-lock-types";

type ReviewIdentity = { key: string; clockVersion: string };
type ReviewedPayPolicy = { effectiveDate: string; activatedAt: string };

export const clockReviewFacts = (events: readonly ClockEvent[]) =>
  events.map(event => [event.id, event.type, event.at, event.automatic, event.assistedStatus, event.clockDetails]);

export function outsideShiftClockVersion(secret: string, key: string, role: string, facts: ReturnType<typeof clockReviewFacts>) {
  return rateKey(secret, canonical([key, role, facts]));
}

export function outsideShiftDecisionQuery(db: Database, candidates: Iterable<ReviewIdentity>) {
  const review = s.timesheetOutsideShiftReviews;
  const keys = JSON.stringify([...candidates].map(({ key, clockVersion }) => [key, clockVersion]));
  return db.select({ review, actor: s.accounts.displayName }).from(review)
    .innerJoin(s.accounts, eq(s.accounts.id, review.actorAccountId))
    .where(sql`(${review.targetKey}, ${review.clockVersion}) IN (
      SELECT json_extract(value,'$[0]'), json_extract(value,'$[1]') FROM json_each(${keys}))
      AND NOT EXISTS (SELECT 1 FROM timesheet_outside_shift_reviews newer
        WHERE newer.target_key = ${review.targetKey} AND newer.clock_version = ${review.clockVersion} AND newer.id > ${review.id})`);
}

export async function readReviewedPay(db: Database, ctx: ReadContext, options: {
  events: ClockEvent[]; timeZone: string; period: WorkspacePeriod; policy: ReviewedPayPolicy; secret: string; revision: number;
}): Promise<ReviewedPay> {
  const { policy, period } = options;
  const result: ReviewedPay = { effectiveDate: policy.effectiveDate, byClockIn: {} };
  if (period.end < policy.effectiveDate) return result;

  const sessions = new Map<number, ClockEvent[]>();
  const candidates = new Map<string, ReviewIdentity & { first: ClockEvent; last: ClockEvent }>();
  for (const event of options.events) {
    if (event.type === "in") {
      sessions.set(event.employeeId, [event]);
      continue;
    }
    const session = sessions.get(event.employeeId);
    if (!session) continue;
    session.push(event);
    if (event.type !== "out") continue;
    sessions.delete(event.employeeId);
    const first = session[0];
    if (!first.role || !timeOutsideShift(session) || workDate(first.at, options.timeZone) < policy.effectiveDate) continue;
    const key = timesheetCardKey(first.employeeId, first.id, first.cardId);
    candidates.set(key, { key, clockVersion: outsideShiftClockVersion(options.secret, key, first.role, clockReviewFacts(session)), first, last: event });
  }
  if (!candidates.size) return result;

  const [decisions, locks, [stamp]] = await db.batch([
    outsideShiftDecisionQuery(db, candidates.values()),
    db.select({ key: sql<string>`l.target_key`, employee: sql<number | null>`l.employee_id`,
      start: sql<string>`l.starts_at`, end: sql<string>`l.ends_at` }).from(sql`timesheet_lock_events l`)
      .where(sql`${activeTimesheetLock} AND julianday(l.created_at) <= julianday(${policy.activatedAt})
        AND ((l.employee_id IS NULL AND l.start_date <= ${plusDays(period.end, 2)} AND l.end_date >= ${policy.effectiveDate})
          OR l.target_key IN (SELECT value FROM json_each(${JSON.stringify([...candidates.keys()])})))`),
    db.select({ revision: s.workforceState.revision }).from(s.workforceState).where(ctx.activeActor()),
  ]);
  if (!stamp) throw new AuthError(401, "Sign in to view reviewed paid hours.");
  if (stamp.revision !== options.revision) throw new AuthError(409, "Timesheets changed. Refresh before viewing reviewed paid hours.");
  for (const { review } of decisions) {
    const candidate = candidates.get(review.targetKey)!;
    if (locks.some(lock => lock.key === candidate.key || (lock.employee === null &&
      Date.parse(lock.start) < Date.parse(candidate.last.at) && Date.parse(lock.end) > Date.parse(candidate.first.at)))) continue;
    result.byClockIn[candidate.first.id] = { paidStart: review.paidStart, paidEnd: review.paidEnd };
  }
  return result;
}

export async function readPayrollWageRates(db: Database, ctx: ReadContext, end: string) {
  const rows = await db.select({ id: s.wageRates.id, employeeId: s.wageRates.employeeId, roleId: s.wageRates.roleId,
    role: s.roles.name, basis: s.wageRates.basis, effectiveDate: s.wageRates.effectiveDate, amountCents: s.wageRates.amountCents,
    overtimeExempt: s.wageRates.overtimeExempt })
    .from(s.wageRates).leftJoin(s.roles, eq(s.wageRates.roleId, s.roles.id))
    .where(and(lte(s.wageRates.effectiveDate, end), ctx.activeActor(), ctx.employeeFilter(s.wageRates.employeeId)));
  const rates = new Map<number, WageRate[]>();
  for (const { employeeId, role, ...rate } of rows) {
    const entries = rates.get(employeeId) ?? [];
    entries.push({ ...rate, role: role ?? "" });
    rates.set(employeeId, entries);
  }
  return rates;
}
