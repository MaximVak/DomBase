import type { TimesheetEvent } from "../app/timesheets-model";

export type PaidBounds = { paidStart: string; paidEnd: string };
export type ReviewedPay = {
  effectiveDate: string;
  byClockIn: Record<number, PaidBounds>;
  classifications?: Record<string, { regular: number | null; ot: number | null; doubleOt: number | null }>;
};
export type OutsideShift = {
  scheduledStart: string; scheduledEnd: string;
  earlyMs: number; lateMs: number; earlyWorkReported: boolean;
};
export const outsideShiftChoices = ["worked", "off-duty", "partial"] as const;
export type OutsideShiftChoice = { kind: typeof outsideShiftChoices[number]; offDutyMinutes?: number };

export function timeOutsideShift(events: readonly TimesheetEvent[]): OutsideShift | undefined {
  const first = events[0], last = events.at(-1);
  const shift = first?.clockDetails?.scheduledShift;
  if (first?.type !== "in" || last?.type !== "out" || shift?.status !== "matched" ||
    events.some(event => event.assistedStatus === "pending" || (event.automatic && !event.assistedStatus))) return;
  const start = Date.parse(first.at), end = Date.parse(last.at);
  const scheduledStart = Date.parse(shift.startsAt), scheduledEnd = Date.parse(shift.endsAt);
  if (!(start < end && scheduledStart < scheduledEnd)) return;
  const earlyMs = Math.max(0, Math.min(scheduledStart, end) - start);
  const lateMs = Math.max(0, end - Math.max(scheduledEnd, start));
  if (earlyMs || lateMs) return { scheduledStart: shift.startsAt, scheduledEnd: shift.endsAt, earlyMs, lateMs,
    earlyWorkReported: first.clockDetails?.earlyWork === true };
}

export function reviewedPaidBounds(start: string, end: string, outside: OutsideShift,
  early: OutsideShiftChoice | null, late: OutsideShiftChoice | null): PaidBounds | undefined {
  const excluded = (choice: OutsideShiftChoice | null, available: number) => {
    if (!available) return choice === null ? 0 : NaN;
    if (choice?.kind === "worked") return 0;
    if (choice?.kind === "off-duty") return available;
    const ms = (choice?.offDutyMinutes ?? 0) * 60_000;
    return Number.isSafeInteger(ms) && ms > 0 && ms < available ? ms : NaN;
  };
  const earlyOff = excluded(early, outside.earlyMs), lateOff = excluded(late, outside.lateMs);
  if ((outside.earlyWorkReported && earlyOff !== 0) || !Number.isFinite(earlyOff + lateOff)) return;
  return { paidStart: new Date(Date.parse(start) + earlyOff).toISOString(), paidEnd: new Date(Date.parse(end) - lateOff).toISOString() };
}
