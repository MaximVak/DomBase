"use client";

// Named scrolling regions need focus so keyboard users can scroll the ledger and totals.
/* eslint jsx-a11y/no-noninteractive-tabindex: ["error", { "roles": ["region", "tabpanel"] }] */

import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { defaultPayCalendar, retainedThrough } from "../team/rules";
import type { PayCalendar } from "../team/rules";
import { buildDayRows, roundedClockLabel, sortDayRows, TimesheetsDay } from "./timesheets-day";
import type { DaySort } from "./timesheets-day";
import { calendarPresetRange, TimesheetsCalendar } from "./timesheets-calendar";
import type { TimesheetDateRange } from "./timesheets-calendar";
import { TimesheetsSummary } from "./timesheets-summary";
import { RecordedTimeCardNotes, TimeCardEditor } from "./time-card-editor";
import { ClockInPhoto } from "./time-card-photo";
import { addDays, buildTimeCards, defaultTimesheetColumns, holidayColumns, timesheetColumns, timesheetCsv, timeCardBounds, timeCardReviews, totalMetrics, validateTimeCard, weekStartFor, workDate, workTime, workTimestamp } from "./timesheets-model";
import type { BreakPremiumPolicy, ColumnId, Rounding, TimeCard, TimeCardDraft, TimeCardEdit, TimesheetAdjustment, TimesheetEmployee, TimesheetEvent, TimesheetPto, TimesheetShift } from "./timesheets-model";
import type { HolidayPolicy, OvertimePolicy } from "./schedule-enforcement";
import type { WorkweekScope } from "./timesheets-overtime";
import { timeCardNotes } from "../workforce/timecard-notes";
import type { ReviewedPay } from "../workforce/outside-shift";
import type { ReviewItem } from "../workforce/timesheet-review-types";
import { TimesheetReviewPanel } from "./timesheet-review-panel";
import { timesheetCardKey } from "../workforce/timesheet-lock-types";
import { reviewBatchLimit } from "../workforce/timesheet-review-types";
import { LockHistoryEntry, TimesheetLockIcon, useTimesheetLocks } from "./timesheet-locks";
import type { HoursRoundingMinutes, PublishedTimesheetShift } from "../workforce/model";
import { displayMetricKey, formatTimesheetMetric, schedulePreviewLabel, schedulePreviewNote } from "./timesheets-display";
import type { ClockDisplay, HoursDisplay } from "./timesheets-display";
import { TimesheetDisplayControls, useTimesheetDisplay } from "./timesheets-display-controls";

type Props = {
  onPeriodChange?: (period: { start: string; end: string }) => void;
  workspaceRevision?: number;
  displayAccountId?: number;
  publishedSchedule?: PublishedTimesheetShift[];
  scheduleRoundingMinutes?: HoursRoundingMinutes;
  canLockCards?: boolean;
  canLockOwnCard?: boolean;
  onLocksSaved?: () => Promise<void>;
  payCalendar?: PayCalendar;
  reviewedPay?: ReviewedPay;
  onOutsideReviewSaved?: () => Promise<void>;
  employees: TimesheetEmployee[]; events: TimesheetEvent[]; shifts: TimesheetShift[]; adjustments: TimesheetAdjustment[]; pto: TimesheetPto[];
  departments: { id: number; name: string; roles: string[] }[]; history: TimeCardEdit[]; today: string; now: number;
  manager: boolean; canEdit?: boolean; canExport?: boolean; canManagePayrollIds?: boolean; onEditingChange?: (editing: boolean) => void; activeEmployeeId: number; weekStart: number; rounding: Rounding; roundingControl: ReactNode;
  mandatoryMealBreak: boolean; mealBreakAfterHours: number; mealBreakMinutes?: number;
  breakPremiumPolicy?: BreakPremiumPolicy; timeZone?: string;
  overtimePolicy?: OvertimePolicy; holidayPolicy?: HolidayPolicy; overtimeScope?: WorkweekScope;
  onSaveCard: (draft: TimeCardDraft) => boolean | void | Promise<boolean | void>; onAdjust: (employeeId: number, date: string, hours: number) => void;
  onDeleteCard?: (draft: TimeCardDraft) => Promise<boolean>;
  summary?: boolean; onSummaryChange?: (summary: boolean) => void; onPayrollId?: (employeeId: number, payrollId: string) => Promise<boolean>;
  onAddTeamMember?: () => void; onSettings: () => void; onBreakSettings?: () => void; locationName?: string;
};
const dayDateLabel = (date: string) => new Date(`${date}T12:00:00`).toLocaleDateString("en-US", { weekday: "long", month: "short", day: "2-digit", year: "numeric" });
const dateLabel = (date: string, long = false) => new Date(`${date}T12:00:00`).toLocaleDateString("en-US", long ? { month: "short", day: "numeric", year: "numeric" } : { weekday: "short", month: "short", day: "numeric" });
const clockLabel = (value?: string, timeZone?: string) => value ? new Date(value).toLocaleTimeString("en-US", { timeZone, hour: "numeric", minute: "2-digit" }).replace(/\s/g, "").toLowerCase() : "Open";
const cardCount = (cards: TimeCard[]) => new Set(cards.filter(card => card.start).map(card => card.eventIds[0])).size;
const initials = (name: string) => name.split(/\s+/).map(part => part[0]).slice(0, 2).join("");
const premiumColumns: ColumnId[] = ["mealPremium", "restPremium", "premiumPay"];
const roundingColumns: ColumnId[] = ["roundedCard", "roundedHours"];
const printColumns: ColumnId[] = ["regular", "ot", "doubleOt", "pto", "paid", "wages"];
function download(name: string, rows: string[][]) {
  const url = URL.createObjectURL(new Blob([timesheetCsv(rows)], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a"); link.href = url; link.download = name; document.body.appendChild(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function Chevron({ up = false }: { up?: boolean }) { return <svg className={up ? "ts-chevron up" : "ts-chevron"} width="16" height="16" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>; }
function CalendarIcon() { return <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2" fill="none" stroke="currentColor" strokeWidth="2" /><path d="M3 10h18M8 3v4M16 3v4" stroke="currentColor" strokeWidth="2" /></svg>; }

export function TimesheetsPanel(props: Props) {
  const canEdit = props.manager && (props.canEdit ?? true);
  const canExport = props.canExport ?? props.manager;
  const { preference, update: changeDisplay } = useTimesheetDisplay(props.displayAccountId);
  const scheduleDisplay = preference.clock === "schedule";
  const displayControls = <TimesheetDisplayControls preference={preference} onChange={changeDisplay} />;
  const metricKey = (column: string) => displayMetricKey(column, preference.clock);
  const metricLabel = (column: ColumnId, value: number | null | undefined) => formatTimesheetMetric(column, value, preference.hours);
  const columnTitle = (id: ColumnId) => id === "roundedHours" && scheduleDisplay ? schedulePreviewLabel : timesheetColumns.find(column => column.id === id)?.label ?? id;
  const [localSummary, setSummary] = useState(false);
  const summary = props.summary ?? localSummary;
  const [period, setPeriod] = useState<"day" | "period">("period");
  const [day, setDay] = useState(props.today);
  const [periodSelection, setPeriodSelection] = useState<"current" | "previous" | TimesheetDateRange>("current");
  const payCalendar = props.payCalendar ?? defaultPayCalendar;
  const range = typeof periodSelection === "string" ? calendarPresetRange(periodSelection, props.today, payCalendar) : periodSelection;
  const [menu, setMenu] = useState<"date" | "filters" | "view" | "tools" | null>(null);
  const [roles, setRoles] = useState<string[]>([]);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("first");
  const [daySort, setDaySort] = useState<DaySort>("first");
  const [groupBy, setGroupBy] = useState<"member" | "date" | "role" | "department">("member");
  const [columns, setColumns] = useState<ColumnId[]>([...defaultTimesheetColumns, ...holidayColumns]);
  const [columnOrder, setColumnOrder] = useState<ColumnId[]>(timesheetColumns.map(column => column.id));
  const [dragColumn, setDragColumn] = useState<ColumnId | null>(null);
  const [showEmpty, setShowEmpty] = useState(false);
  const [collapsed, setCollapsed] = useState<string[]>([]);
  const [reviewExpanded, setReviewExpanded] = useState(false);
  const reviewId = useId();
  const [dialog, setDialog] = useState<"help" | "history" | "card" | null>(null);
  const [inspectingCard, setInspectingCard] = useState<TimeCard | null>(null);
  const [draft, setDraft] = useState<TimeCardDraft | null>(null);
  const hasDraft = draft !== null;
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [cardPending, setCardPending] = useState(false);
  const cardSaving = useRef(false);
  const restoreDeleteFocus = useRef(false);
  const draftEvents = draft ? props.events.filter(event => draft.eventIds.includes(event.id)) : [];
  const deleteStart = draftEvents.find(event => event.type === "in");
  const canDeleteCard = Boolean(canEdit && props.onDeleteCard && deleteStart && draftEvents.some(event => event.type === "out"));
  const [formError, setFormError] = useState("");
  const [headerSort, setHeaderSort] = useState<{ column: string; direction: number } | null>(null);
  const [printMode, setPrintMode] = useState("detail");
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const dateButtonRef = useRef<HTMLButtonElement>(null);
  const modalRef = useRef<HTMLDivElement>(null);
  const ledgerScrollRef = useRef<HTMLDivElement>(null);
  const totalsScrollRef = useRef<HTMLDivElement>(null);
  const start = period === "day" ? day : range.start, end = period === "day" ? day : range.end;
  const accountantExport = canExport && props.overtimeScope?.companyWide ? <a className="ts-text-button" target="_blank" rel="noopener noreferrer"
    href={`/timesheets/accountant-export?${new URLSearchParams({ start, end })}`}>Accountant export</a> : null;
  const locks = useTimesheetLocks(props.manager && props.workspaceRevision !== undefined, start, end, props.workspaceRevision, props.onLocksSaved);
  const periodLocks = locks.data?.active.filter(lock => lock.employeeId === null) ?? [];
  const lockedKeys = new Set(locks.data?.active.filter(lock => lock.employeeId !== null).map(lock => lock.targetKey));
  const periodContainsDate = (date: string) => periodLocks.some(lock => lock.startDate <= date && lock.endDate >= date);
  const periodContainsCard = (card: TimeCard) => periodLocks.some(lock => card.start && card.end
    ? lock.startsAt < card.end && lock.endsAt > card.start : lock.startDate <= card.date && lock.endDate >= card.date);
  const lockKeys = new Map(props.events.filter(event => event.type === "in")
    .map(event => [event.id, timesheetCardKey(event.employeeId, event.id, event.cardId)]));
  const preliminaryReports = new Set(props.events.filter(event => event.assistedStatus === "pending").map(event => event.id));
  const lockKey = (card: TimeCard) => lockKeys.get(card.eventIds[0]);
  const cardIsLocked = (card: TimeCard) => lockedKeys.has(lockKey(card) ?? "") || periodContainsCard(card);
  const displayedPeriodLocks = periodLocks.filter(lock => lock.startDate <= end && lock.endDate >= start);
  const lockButtonsDisabled = !locks.data || Boolean(locks.loadError) || locks.saving || end > addDays(start, 30);
  let addDate = start > props.today ? props.today : start;
  while (addDate < end && addDate < props.today && periodContainsDate(addDate)) addDate = addDays(addDate, 1);
  const canAdd = canEdit && !periodContainsDate(addDate);
  const draftKey = deleteStart ? lockKeys.get(deleteStart.id) : undefined;
  const draftBounds = draft ? timeCardBounds(draft) : undefined;
  const draftLocked = Boolean(draft && (lockedKeys.has(draftKey ?? "") || periodContainsDate(draft.date) || periodLocks.some(lock =>
    draftBounds && Date.parse(lock.startsAt) < draftBounds.end && Date.parse(lock.endsAt) > draftBounds.start)));
  const lockHistory = locks.data?.history ?? [];
  const onPeriodChange = props.onPeriodChange;
  const showBreakPremiums = Boolean(props.breakPremiumPolicy?.companyWide);
  const needFullWeek = Boolean(props.overtimeScope?.companyWide || showBreakPremiums);
  const dataStart = needFullWeek ? weekStartFor(start, props.weekStart) : start;
  const dataEnd = needFullWeek ? addDays(weekStartFor(end, props.weekStart), 6) : end;
  useEffect(() => { if (dataStart && dataEnd && dataEnd >= dataStart) onPeriodChange?.({ start: dataStart, end: dataEnd }); }, [dataStart, dataEnd, onPeriodChange]);
  const cards = useMemo(() => buildTimeCards({ ...props, employees: props.employees.filter(employee => props.manager || employee.id === props.activeEmployeeId), start, end,
    schedulePreview: scheduleDisplay ? { shifts: props.publishedSchedule ?? [], minutes: props.scheduleRoundingMinutes ?? 15 } : undefined,
  }), [props, start, end, scheduleDisplay]);
  const reviewedPayFrom = props.reviewedPay && end >= props.reviewedPay.effectiveDate ? props.reviewedPay.effectiveDate : undefined;
  const editedPay = draft?.eventIds.length ? cards.find(card => card.eventIds[0] === draft.eventIds[0] && card.paidBounds) : undefined;
  const reviewedWindow = editedPay?.paidBounds ? `${clockLabel(editedPay.paidBounds.paidStart, props.timeZone)}–${clockLabel(editedPay.paidBounds.paidEnd, props.timeZone)}` : undefined;
  const members = props.employees.filter(employee => (props.manager || employee.id === props.activeEmployeeId) && (!employee.terminated || !employee.terminationDate || start <= retainedThrough(employee.terminationDate, props.weekStart, payCalendar.payPeriod, payCalendar.anchorDate) || cards.some(card => card.employeeId === employee.id)));
  const memberById = new Map(members.map(member => [member.id, member]));
  const visibleCards = cards.filter(card => (!roles.length || roles.includes(card.role)) && (memberById.get(card.employeeId)?.name.toLowerCase().includes(search.toLowerCase())));
  const reviews = timeCardReviews(visibleCards);
  const needsReview = reviews.length;
  const showRoundedClock = props.rounding !== "actual";
  const showPreviewHours = scheduleDisplay || showRoundedClock;
  const showHoliday = Boolean(props.holidayPolicy?.holidayPayEnabled);
  const availableColumns = columnOrder.filter(id => (showHoliday || !holidayColumns.some(column => column === id)) && (showBreakPremiums || !premiumColumns.includes(id))
    && (id !== "roundedCard" || showRoundedClock && !scheduleDisplay) && (id !== "roundedHours" || showPreviewHours));
  const activeColumns = availableColumns.filter(id => columns.includes(id));
  const ledgerWidths = [215, ...activeColumns.map(id => id === "role" ? 120 : id === "card" || id === "roundedCard" ? 170 : id === "issues" ? 130 : 95), 45];
  const ledgerMinWidth = ledgerWidths.reduce((sum, width) => sum + width, 0);
  const ledgerColumns = <colgroup>{ledgerWidths.map((width, index) => <col key={index} style={{ width }} />)}</colgroup>;
  const roleAssignments = new Set(visibleCards.filter(card => card.start || card.adjustment).map(card => `${card.employeeId}:${card.eventIds[0] ?? card.id}:${card.role}`)).size;
  function syncLedgerScroll(source: HTMLDivElement, target: HTMLDivElement | null) { if (target && target.scrollLeft !== source.scrollLeft) target.scrollLeft = source.scrollLeft; }
  const allRoles = [...new Set([...props.departments.flatMap(department => department.roles), ...members.map(member => member.role), ...cards.map(card => card.role)])].filter(Boolean);
  const departmentByRole = new Map(props.departments.flatMap(department => department.roles.map(role => [role, department] as const)));
  const groupLabel = (role: string) => groupBy === "department" ? departmentByRole.get(role)?.name || "Unassigned department" : role || "Unassigned role";
  const byJob = groupBy === "role" || groupBy === "department";
  const groups = new Map<string, { name: string; employee?: TimesheetEmployee; cards: TimeCard[] }>();
  for (const card of visibleCards) {
    const employee = memberById.get(card.employeeId);
    const key = groupBy === "department" ? String(departmentByRole.get(card.role)?.id ?? 0) : groupBy === "role" ? card.role : groupBy === "date" ? card.date : String(card.employeeId);
    if (!groups.has(key)) groups.set(key, { name: byJob ? groupLabel(card.role) : groupBy === "date" ? dateLabel(card.date) : employee?.name ?? "Team member", employee: groupBy === "member" ? employee : undefined, cards: [] });
    groups.get(key)?.cards.push(card);
  }
  if (showEmpty && groupBy === "member") {
    for (const employee of members) if (!groups.has(String(employee.id)) && employee.name.toLowerCase().includes(search.toLowerCase()) && (!roles.length || roles.includes(employee.role))) groups.set(String(employee.id), { name: employee.name, employee, cards: [] });
  }
  const orderedGroups = [...groups.entries()].sort(([, a], [, b]) => {
    if (headerSort && !["date", "role", "card", "issues", "wage"].includes(headerSort.column)) { const key = metricKey(headerSort.column); const order = (totalMetrics(a.cards)[key] ?? 0) - (totalMetrics(b.cards)[key] ?? 0); if (order) return order * headerSort.direction; }
    if (sort === "hours") return (totalMetrics(b.cards).paid ?? 0) - (totalMetrics(a.cards).paid ?? 0) || a.name.localeCompare(b.name);
    const name = (value: string) => sort === "last" ? value.split(" ").slice(-1)[0] : value;
    return name(a.name).localeCompare(name(b.name), undefined, { sensitivity: "base" });
  });
  const allCollapsed = orderedGroups.length > 0 && orderedGroups.every(([key]) => collapsed.includes(key));
  const history = props.history.filter(edit => edit.date >= start && edit.date <= end && memberById.has(edit.employeeId));
  const totals = totalMetrics(visibleCards);
  const printMetrics: ColumnId[] = [...printColumns, ...(showBreakPremiums ? premiumColumns : []), ...(showPreviewHours ? ["roundedHours" as const] : []), ...(showHoliday ? holidayColumns : [])];
  const dayShifts = props.shifts.filter(shift => !roles.length || roles.includes(shift.role || memberById.get(shift.employeeId)?.role || ""));
  const dayEmployees = members.filter(member => member.name.toLowerCase().includes(search.toLowerCase()) && (!roles.length || roles.includes(member.role) || visibleCards.some(card => card.employeeId === member.id)));
  const managedReview = props.manager && props.workspaceRevision !== undefined;
  const dayRows = sortDayRows(buildDayRows({ ...props, shifts: dayShifts, employees: dayEmployees, cards: visibleCards, date: day, showEmpty }), daySort, day, props.timeZone)
    .map(row => managedReview ? { ...row, issues: row.issues.filter(issue => issue !== "No-Show") } : row);
  const dayGroups = byJob && period === "day" ? [...new Set(dayRows.flatMap(row => [...row.cards.map(card => groupLabel(card.role)), ...row.scheduled.map(shift => groupLabel(shift.role || row.employee.role)),
    ...(!row.cards.length && !row.scheduled.length ? [groupLabel(row.employee.role)] : [])]))].sort().map(label => {
    const rows = dayRows.flatMap(row => {
      const cards = row.cards.filter(card => groupLabel(card.role) === label);
      const shifts = row.scheduled.filter(shift => groupLabel(shift.role || row.employee.role) === label);
      if (!cards.length && !shifts.length && (row.cards.length || row.scheduled.length || groupLabel(row.employee.role) !== label)) return [];
      return buildDayRows({ ...props, employees: [row.employee], cards, shifts, date: day, showEmpty: true })
        .map(grouped => managedReview ? { ...grouped, issues: grouped.issues.filter(issue => issue !== "No-Show") } : grouped);
    });
    return { label, rows };
  }) : undefined;
  const dayIssues = dayRows.reduce((count, row) => count + row.issues.length, 0);
  function openDayCard(card: TimeCard, button: HTMLButtonElement) {
    if (canEdit && !cardIsLocked(card)) editCard(card, button);
    else { setInspectingCard(card); openDialog("card", button); }
  }
  function canToggleCard(card: TimeCard) {
    return props.canLockCards && (props.canLockOwnCard || card.employeeId !== props.activeEmployeeId) && !!lockKey(card) && !periodContainsCard(card);
  }
  function canLockCard(card: TimeCard) {
    return canToggleCard(card) && !!card.start && !!card.end && !cardIsLocked(card) && !card.eventIds.some(id => preliminaryReports.has(id));
  }
  function lockCardControl(card: TimeCard) {
    const locked = cardIsLocked(card);
    const key = lockKey(card);
    const name = memberById.get(card.employeeId)?.name ?? "team member";
    if (key && (canLockCard(card) || locked && canToggleCard(card))) {
      const label = locked ? "Unlock" : "Lock";
      return <button type="button" className="ts-lock-link" disabled={lockButtonsDisabled} aria-label={`${label} ${name} time card on ${dateLabel(card.date)}`}
        onClick={() => void locks.save(locked ? "unlock" : "lock", [key])}><TimesheetLockIcon />{locked ? "Unlock" : "Lock"}</button>;
    }
    return locked ? <span className="ts-lock-label"><TimesheetLockIcon />Locked</span> : null;
  }
  function lockGroupControl(name: string, groupCards: TimeCard[]) {
    const keys = [...new Set(groupCards.filter(canLockCard).flatMap(card => lockKey(card) ?? []))];
    return keys.length ? <button type="button" className="ts-lock-link" disabled={lockButtonsDisabled || keys.length > reviewBatchLimit}
      aria-label={`Lock all time cards for ${name}`} onClick={() => void locks.save("lock", keys)}>Lock All</button> : null;
  }
  function openReviewItem(item: ReviewItem, button: HTMLButtonElement) {
    if (item.kind === "no-show" && canAdd && !periodContainsDate(item.date)) {
      newCard(item.employeeId, button);
      setDraft(current => current ? { ...current, date: item.date, role: item.role || current.role } : current);
      return true;
    }
    const card = cards.find(card => card.employeeId === item.employeeId && card.eventIds[0] === item.firstEventId);
    if (!card) return false;
    openDayCard(card, button);
    return true;
  }
  function resolveDayIssue(button: HTMLButtonElement) {
    const row = dayRows.find(row => row.issues.length);
    if (!row) return;
    const card = row.cards.find(card => card.issues.length) ?? row.cards[0];
    if (card) editCard(card, button); else newCard(row.employee.id, button);
  }

  useEffect(() => {
    if (!menu) return;
    const pointer = (event: PointerEvent) => { if (event.target instanceof Element && !event.target.closest(".ts-menu-anchor")) setMenu(null); };
    const key = (event: KeyboardEvent) => { if (event.key === "Escape") { setMenu(null); triggerRef.current?.focus(); } };
    document.addEventListener("pointerdown", pointer); document.addEventListener("keydown", key);
    return () => { document.removeEventListener("pointerdown", pointer); document.removeEventListener("keydown", key); };
  }, [menu]);
  useEffect(() => {
    if (!dialog && !hasDraft) return;
    const element = modalRef.current;
    const focusable = () => Array.from(element?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea, summary, [href]') ?? []).filter(element => element.getClientRects().length > 0);
    const first = restoreDeleteFocus.current ? element?.querySelector<HTMLButtonElement>(".ts-card-delete") : focusable()[0];
    first?.focus();
    restoreDeleteFocus.current = false;
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !cardSaving.current) {
        if (confirmDelete) { restoreDeleteFocus.current = true; setConfirmDelete(false); setFormError(""); }
        else { setDialog(null); setDraft(null); triggerRef.current?.focus(); }
      }
      if (event.key === "Tab") { const items = focusable(), first = items[0], last = items[items.length - 1]; if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); } }
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [dialog, hasDraft, confirmDelete]);

  const onEditingChange = props.onEditingChange;
  useEffect(() => { onEditingChange?.(Boolean(draft)); return () => onEditingChange?.(false); }, [draft, onEditingChange]);

  function toggleMenu(value: typeof menu, button: HTMLButtonElement) { triggerRef.current = button; setMenu(menu === value ? null : value); }
  function openDialog(value: typeof dialog, button: HTMLButtonElement) { triggerRef.current = button; setMenu(null); setDialog(value); }
  function closeDialog() { setDraft(null); setDialog(null); setConfirmDelete(false); triggerRef.current?.focus(); }
  function newCard(employeeId?: number, button?: HTMLButtonElement) {
    if (!canAdd) return;
    if (button) triggerRef.current = button;
    setDraft({ employeeId: employeeId ?? 0, date: addDate, start: "", end: "", nextDay: false, breakMinutes: 0, breaks: [], role: members.find(member => member.id === employeeId)?.role ?? "", note: "", eventIds: [], timeZone: props.timeZone }); setFormError("");
  }
  function editCard(card: TimeCard, button: HTMLButtonElement) {
    if (!canEdit) return;
    if (cardIsLocked(card)) { setInspectingCard(card); openDialog("card", button); return; }
    triggerRef.current = button;
    const original = props.events.filter(event => card.eventIds.includes(event.id));
    const startEvent = original.find(event => event.type === "in"), endEvent = original.find(event => event.type === "out");
    if (!startEvent) { newCard(card.employeeId, button); setDraft(current => current ? { ...current, date: card.date, role: card.role } : current); return; }
    const endAt = endEvent?.at ?? new Date(props.now).toISOString();
    const date = workDate(startEvent.at, props.timeZone);
    const breaks = original.filter(event => event.type === "break").map(event => {
      const breakEnd = original.find(other => other.type === "break_end" && other.at >= event.at)?.at;
      const confirmEnd = !breakEnd && endEvent?.automatic === true;
      return { id: event.id, start: workTime(event.at, props.timeZone, true), end: confirmEnd ? "" : workTime(breakEnd ?? endAt, props.timeZone, true), confirmEnd,
        kind: event.clockDetails?.breakKind, nextDay: workDate(event.at, props.timeZone) !== date };
    });
    setDraft({ employeeId: card.employeeId, date, start: workTime(startEvent.at, props.timeZone, true), end: workTime(endAt, props.timeZone, true),
      nextDay: workDate(endAt, props.timeZone) !== date, breakMinutes: 0, breaks, role: card.role, note: "", eventIds: card.eventIds, cardId: startEvent.cardId ?? startEvent.id, timeZone: props.timeZone });
    setFormError("");
  }
  async function saveCard(event: FormEvent) {
    event.preventDefault(); if (!draft || !canEdit || draftLocked || cardSaving.current) return;
    if (props.breakPremiumPolicy && !draft.confirmBreakRecord) {
      setFormError("Confirm the worked time and breaks before saving.");
      return;
    }
    const error = validateTimeCard(draft, props.events, props.now);
    if (error) { setFormError(error); return; }
    cardSaving.current = true;
    setCardPending(true);
    try {
      const saved = await props.onSaveCard(draft);
      if (saved === false) { setFormError("The save was not confirmed. Check the shared-data message above."); return; }
      closeDialog();
    } finally { cardSaving.current = false; setCardPending(false); }
  }
  async function deleteCard() {
    if (!draft || !deleteStart || !canDeleteCard || draftLocked || !props.onDeleteCard || cardSaving.current) return;
    cardSaving.current = true;
    setCardPending(true);
    try {
      const saved = await props.onDeleteCard({ ...draft, date: workDate(deleteStart.at, props.timeZone) });
      if (!saved) { setFormError("The deletion was not confirmed. Check the shared-data message above."); return; }
      closeDialog();
      requestAnimationFrame(() => { if (!triggerRef.current?.isConnected) dateButtonRef.current?.focus(); });
    } finally { cardSaving.current = false; setCardPending(false); }
  }
  function moveColumn(from: ColumnId, to: ColumnId) { if (from === to) return; setColumnOrder(order => { const next = order.filter(id => id !== from); next.splice(next.indexOf(to), 0, from); return next; }); }
  function exportCards() {
    if (!canExport) return;
    const exportColumns = columnOrder.filter(id => (showHoliday || !holidayColumns.some(column => column === id)) && (showBreakPremiums || !premiumColumns.includes(id)) && (showRoundedClock || !roundingColumns.includes(id))
      && (columns.includes(id) || premiumColumns.includes(id)));
    download(`timesheets-${start}-${end}.csv`, [["Team member", "Date", ...exportColumns.map(id => timesheetColumns.find(column => column.id === id)?.label ?? id)], ...visibleCards.map(card => [memberById.get(card.employeeId)?.name ?? "", card.date, ...exportColumns.map(column => plainCell(card, column, "actual", "decimal"))])]); setMenu(null);
  }
  function plainCell(card: TimeCard, column: ColumnId, clock: ClockDisplay = preference.clock, hours: HoursDisplay = preference.hours) {
    if (column === "role") return card.role;
    if (column === "wage") return card.wageLabel ?? (memberById.get(card.employeeId)?.wage || "—");
    if (column === "roundedCard") return roundedClockLabel(card, props.timeZone);
    if (column === "roundedHours" && !(clock === "schedule" ? card.scheduleEnd : card.roundedEnd)) return "—";
    if (column === "card") {
      if (!card.start) return card.adjustment ? "Manual adjustment" : (card.metrics.pto ?? 0) ? "Paid time off" : "No time card";
      const first = clock === "schedule" ? card.scheduleStart ?? card.start : card.start;
      const last = clock === "schedule" ? card.scheduleEnd ?? card.end : card.end;
      const start = Math.max(Date.parse(first), workTimestamp(card.date, "00:00", props.timeZone));
      const end = last && Math.min(Date.parse(last), workTimestamp(addDays(card.date, 1), "00:00", props.timeZone));
      if (end && end <= start) return "—";
      const endLabel = end ? clockLabel(new Date(end).toISOString(), props.timeZone) : card.date < props.today ? "12:00am (+1)" : "Open";
      const overnight = last && workDate(last, props.timeZone) > card.date;
      return `${clockLabel(new Date(start).toISOString(), props.timeZone)} – ${endLabel}${overnight ? " (+1)" : ""}`;
    }
    if (column === "issues") return card.issues.join("; ") || "—";
    return formatTimesheetMetric(column, card.metrics[displayMetricKey(column, clock)], hours);
  }
  function print(value: string) { if (!canExport) return; setPrintMode(value); setCollapsed([]); setMenu(null); setTimeout(() => window.print(), 50); }
  function sortCards(rows: TimeCard[]) {
    if (!headerSort) return rows;
    return [...rows].sort((a, b) => { const column = headerSort.column, key = metricKey(column); const order = column === "date" ? a.date.localeCompare(b.date) : ["role", "card", "roundedCard", "issues", "wage"].includes(column) ? plainCell(a, column as ColumnId).localeCompare(plainCell(b, column as ColumnId)) : (a.metrics[key] ?? 0) - (b.metrics[key] ?? 0); return order * headerSort.direction; });
  }
  const columnHeader = (id: string, label: string) => <button type="button" onClick={() => setHeaderSort(current => ({ column: id, direction: current?.column === id ? -current.direction : 1 }))}>{label}<span aria-hidden="true">{headerSort?.column === id ? headerSort.direction === 1 ? "↑" : "↓" : "↑↓"}</span></button>;
  const renderCell = (card: TimeCard, column: ColumnId) => {
    if (column === "card") return <button className="ts-card-link" type="button" onClick={event => canEdit ? editCard(card, event.currentTarget) : (setInspectingCard(card), openDialog("card", event.currentTarget))} title={[card.start && `Clock-in: ${card.start}`, card.end && `Clock-out: ${card.end}`, ...card.notes].filter(Boolean).join("\n") || undefined}>{plainCell(card, column)}{card.notes.length ? <span className="ts-note-count" aria-label={`${card.notes.length} notes`}>{card.notes.length}</span> : null}</button>;
    if (column === "issues") return card.issues.length ? <div className="ts-issues">{card.issues.map(issue => <span key={issue}>{issue}</span>)}</div> : "—";
    return <span className={["ot", "doubleOt"].includes(column) && (card.metrics[column] ?? 0) > 0 ? "ts-overtime" : undefined}>{plainCell(card, column)}</span>;
  };

  const groupingControl = <label className="ts-view-setting"><span>Group by</span><select value={period === "day" && groupBy === "date" ? "member" : groupBy}
    onChange={event => { setGroupBy(event.target.value as typeof groupBy); setCollapsed([]); }}>
    <option value="member">Team member</option><option value="role">Role</option><option value="department">Department</option>
    {period === "period" && <option value="date">Date</option>}
  </select></label>;

  const dateControl = <div className="ts-menu-anchor ts-date-anchor"><button ref={dateButtonRef} type="button" className="ts-date-button" aria-expanded={menu === "date"} onClick={event => toggleMenu("date", event.currentTarget)}><CalendarIcon />{period === "day" ? dayDateLabel(start) : dateLabel(start, true)}{start !== end ? ` – ${dateLabel(end, true)}` : ""}<Chevron /></button>
          {menu === "date" ? <TimesheetsCalendar key={`${payCalendar.payPeriod}:${payCalendar.anchorDate}`} start={start} end={end} today={props.today} payCalendar={payCalendar} singleDay={period === "day"}
            onCancel={() => { setMenu(null); triggerRef.current?.focus(); }}
            onApply={(value, preset) => {
              if (value.start !== value.end) setPeriodSelection(preset === "current" || preset === "previous" ? preset : value);
              setDay(value.start);
              setPeriod(value.start === value.end ? "day" : "period");
              setReviewExpanded(false);
              setMenu(null);
              triggerRef.current?.focus();
            }} /> : null}
        </div>;
  if (summary) return <TimesheetsSummary
    employees={members.filter(member => visibleCards.some(card => card.employeeId === member.id) || (showEmpty && (!roles.length || roles.includes(member.role)) && member.name.toLowerCase().includes(search.toLowerCase())))}
    canExport={canExport} showBreakPremiums={showBreakPremiums} showHoliday={showHoliday} cards={visibleCards} dateControl={dateControl} start={start} end={end} reviewedPayFrom={reviewedPayFrom}
    rounding={props.rounding} clockDisplay={preference.clock} hoursDisplay={preference.hours} displayControl={displayControls} accountantExport={accountantExport} filtered={Boolean(roles.length || search)}
    onBack={() => { setSummary(false); setMenu(null); props.onSummaryChange?.(false); setTimeout(() => triggerRef.current?.focus(), 0); }}
    onEditingChange={onEditingChange}
    onPayrollId={props.manager && props.canManagePayrollIds !== false ? props.onPayrollId : undefined}
  />;

  return <section className={period === "day" ? "timesheets-panel ts-day-panel" : "timesheets-panel ts-pay-period-panel"} aria-label="Timesheets" data-print-mode={printMode}>
    <div className="ts-topline"><span className="ts-period-caption">{period === "period" ? "Pay period" : "Daily time cards"}<small>{cardCount(visibleCards)} {cardCount(visibleCards) === 1 ? "time card" : "time cards"} · {orderedGroups.length} {groupBy === "member" ? orderedGroups.length === 1 ? "team member" : "team members" : "groups"}</small></span><div className="ts-period-tabs" role="group" aria-label="Timesheet period"><button type="button" className={period === "day" ? "active" : ""} aria-pressed={period === "day"} onClick={() => { setPeriod("day"); setReviewExpanded(false); setMenu(null); }}>Day</button><button type="button" className={period === "period" ? "active" : ""} aria-pressed={period === "period"} onClick={() => { setPeriod("period"); setMenu(null); }}>Pay period</button></div><span className="ts-total-caption">{metricLabel("paid", totals.paid)}<small>Total paid hours</small></span></div>
    <div className="ts-toolbar">
      <div className="ts-toolbar-main">
        {period === "day" ? <div className="ts-day-date-navigation"><button type="button" aria-label="Previous day" onClick={() => { setDay(addDays(day, -1)); setMenu(null); }}>‹</button>{dateControl}<button type="button" aria-label="Next day" onClick={() => { setDay(addDays(day, 1)); setMenu(null); }}>›</button></div> : dateControl}
        {period === "period" ? <>
        <div className="ts-menu-anchor"><button className="ts-menu-trigger" type="button" aria-expanded={menu === "filters"} onClick={event => toggleMenu("filters", event.currentTarget)}>Filters{roles.length ? <span className="ts-filter-count">{roles.length}</span> : null}<Chevron /></button>
          {menu === "filters" ? <div className="ts-popover ts-filter-popover"><span>Filter by roles</span><details className="ts-nested-select"><summary>{roles.length ? `${roles.length} roles selected` : "Select roles"}<Chevron /></summary><div className="ts-option-list">{props.departments.map(department => <div key={department.id}><strong>{department.name || "Department not set"}</strong>{department.roles.filter(role => allRoles.includes(role)).map(role => <label key={role}><input type="checkbox" checked={roles.includes(role)} onChange={() => setRoles(current => current.includes(role) ? current.filter(value => value !== role) : [...current, role])} />{role}</label>)}</div>)}{allRoles.filter(role => !props.departments.some(department => department.roles.includes(role))).map(role => <label key={role}><input type="checkbox" checked={roles.includes(role)} onChange={() => setRoles(current => current.includes(role) ? current.filter(value => value !== role) : [...current, role])} />{role}</label>)}{!allRoles.length ? <p>No roles available</p> : null}</div></details>{roles.length ? <button className="ts-text-button" type="button" onClick={() => setRoles([])}>Clear filters</button> : null}</div> : null}
        </div>
        </> : null}
        <div className="ts-menu-anchor"><button className="ts-menu-trigger" type="button" aria-expanded={menu === "view"} onClick={event => toggleMenu("view", event.currentTarget)}>View<Chevron /></button>
          {menu === "view" ? <div className={period === "day" ? "ts-popover ts-view-popover ts-day-view-popover" : "ts-popover ts-view-popover"}><label className="ts-search"><svg width="24" height="24" viewBox="0 0 24 24" aria-hidden="true"><circle cx="10" cy="10" r="6" fill="none" stroke="currentColor" strokeWidth="2.5" /><path d="m15 15 6 6" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" /></svg><input aria-label="Search team members" placeholder="Search team members…" value={search} onChange={event => setSearch(event.target.value)} /></label>{period === "day" ? <div className="ts-view-setting"><span>Sort by</span><details className="ts-nested-select ts-day-sort"><summary aria-label="Sort by">{daySort === "first" ? "First Name" : daySort === "last" ? "Last Name" : "Start time"}<Chevron /></summary><div className="ts-day-sort-options" role="menu" aria-label="Sort team members">{([{ id: "first", label: "First Name" }, { id: "last", label: "Last Name" }, { id: "start", label: "Start time" }] as const).map(option => <button type="button" role="menuitemradio" aria-checked={daySort === option.id} key={option.id} onClick={event => { setDaySort(option.id); const details = event.currentTarget.closest("details"); details?.removeAttribute("open"); details?.querySelector("summary")?.focus(); }} onKeyDown={event => { if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return; event.preventDefault(); const buttons = Array.from(event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>("button") ?? []); const index = buttons.indexOf(event.currentTarget); buttons[event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus(); }}>{option.label}{daySort === option.id ? <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 12 5 5L20 6" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" /></svg> : null}</button>)}</div></details>{groupingControl}</div> : <><label className="ts-view-setting"><span>Sort by</span><select value={sort} onChange={event => setSort(event.target.value)}><option value="first">First Name</option><option value="last">Last Name</option><option value="hours">Most hours</option></select></label>{groupingControl}<div className="ts-view-setting"><span>Visible columns</span><details className="ts-nested-select ts-columns-select"><summary>{activeColumns.length}/{availableColumns.length} Columns<Chevron /></summary><div className="ts-option-list ts-column-list">{availableColumns.map((id, index) => <div className={columns.includes(id) ? "ts-column-option selected" : "ts-column-option"} key={id} onDragOver={event => event.preventDefault()} onDrop={event => { event.preventDefault(); if (dragColumn) moveColumn(dragColumn, id); setDragColumn(null); }}><label><input type="checkbox" checked={columns.includes(id)} onChange={() => setColumns(current => current.includes(id) ? current.filter(value => value !== id) : [...current, id])} />{columnTitle(id)}</label><span className="ts-column-move"><button type="button" disabled={index === 0} aria-label={`Move ${id} column left`} onClick={() => moveColumn(id, availableColumns[index - 1])}>↑</button><button type="button" disabled={index === availableColumns.length - 1} aria-label={`Move ${id} column right`} onClick={() => { const next = [...columnOrder]; const a = next.indexOf(id), b = next.indexOf(availableColumns[index + 1]); [next[a], next[b]] = [next[b], next[a]]; setColumnOrder(next); }}>↓</button><button className="ts-drag-handle" type="button" draggable onDragStart={() => setDragColumn(id)} onDragEnd={() => setDragColumn(null)} aria-label={`Drag to reorder ${id} column`}>⠿</button></span></div>)}</div></details></div><div className="ts-view-footer"><button type="button" aria-pressed={showEmpty} onClick={() => setShowEmpty(value => !value)}>Show team members without hours<span aria-hidden="true">{showEmpty ? "◉" : "◎"}</span></button><button type="button" onClick={() => setCollapsed(allCollapsed ? [] : orderedGroups.map(([key]) => key))}>{allCollapsed ? "Expand" : "Collapse"} all rows<span aria-hidden="true">↕</span></button><button type="button" className="ts-text-button" onClick={() => { setColumns([...defaultTimesheetColumns, ...holidayColumns]); setColumnOrder(timesheetColumns.map(column => column.id)); setHeaderSort(null); }}>Reset columns</button></div></>}</div> : null}
        </div>
      </div>
      {period === "day" ? props.manager && !managedReview ? <button type="button" className="ts-day-resolve" disabled={!dayIssues} onClick={event => resolveDayIssue(event.currentTarget)}><svg viewBox="0 0 24 24" width="17" height="17" aria-hidden="true"><path d="M12 3 1 21h22Z" fill="currentColor" /><path d="M12 9v5m0 3v1" stroke="#fff" strokeWidth="2" /></svg>{dayIssues ? `Resolve ${dayIssues} ${dayIssues === 1 ? "issue" : "issues"}` : "No issues"}</button> : null : <>
      <div className="ts-toolbar-actions"><div className="ts-rounding">{props.roundingControl}</div><div className="ts-menu-anchor ts-tools-anchor"><button className="ts-menu-trigger" type="button" aria-expanded={menu === "tools"} onClick={event => toggleMenu("tools", event.currentTarget)}>Tools<Chevron /></button>
        {menu === "tools" ? <div className="ts-popover ts-tools-popover"><details className="ts-print-select"><summary>Print timesheets<Chevron /></summary><button type="button" disabled={!canExport} onClick={() => print("detail")}>Detailed time cards</button><button type="button" disabled={!canExport} onClick={() => print("summary")}>Summary by team member</button></details><button type="button" disabled={!canExport} onClick={exportCards}>Download time cards</button>{props.manager ? <button type="button" onClick={event => openDialog("history", event.currentTarget)}>Time card edit history</button> : null}{props.manager ? <button type="button" disabled title="Email delivery is not connected">Email time card edit history<small>Not available yet</small></button> : null}<div className="ts-menu-divider" /><button type="button" disabled title="Tip Manager is not available in this prototype">Enable Tip Manager<small>Not available yet</small></button><div className="ts-menu-divider" /><button type="button" onClick={event => openDialog("help", event.currentTarget)}>Get to know Timesheets</button>{props.manager ? <button type="button" onClick={() => { setMenu(null); props.onSettings(); }}>Settings</button> : null}</div> : null}
      </div>{canAdd ? <button className="ts-add-button" type="button" onClick={event => newCard(undefined, event.currentTarget)}>Add time card</button> : null}<button type="button" className="ts-primary" onClick={event => { triggerRef.current = event.currentTarget; setMenu(null); setSummary(true); props.onSummaryChange?.(true); }}>View summary</button></div></>}

    </div>
    <div className="ts-display-strip">{displayControls}{accountantExport}</div>
    {(displayedPeriodLocks.length || period === "period" && locks.data?.canLockPeriod || locks.loadError || locks.feedback) ? <div className="ts-lock-bar">
      {displayedPeriodLocks.map(lock => <div key={lock.id} className="ts-lock-group">
        <span className="ts-lock-label"><TimesheetLockIcon />Pay period locked · {dateLabel(lock.startDate, true)} – {dateLabel(lock.endDate, true)}</span>
        {props.canLockCards && props.overtimeScope?.companyWide ? <button type="button" className="ts-lock-link" disabled={locks.saving || Boolean(locks.loadError)}
          onClick={() => void locks.save("unlock", [], { start: lock.startDate, end: lock.endDate })}>Unlock pay period</button> : null}
      </div>)}
      {period === "period" && locks.data?.canLockPeriod && !displayedPeriodLocks.length ? <button type="button" className="secondary-action" disabled={lockButtonsDisabled}
        onClick={() => { if (window.confirm("Lock this company pay period? Unlock it before adding, changing, or deleting time.")) void locks.save("lock", []); }}>Lock pay period</button> : null}
      {locks.loadError ? <p role="alert">{locks.loadError} <button type="button" className="ts-lock-link" onClick={locks.retry}>Retry</button></p> : null}
      {locks.feedback ? <p role={locks.feedback.error ? "alert" : "status"}>{locks.feedback.text}</p> : null}
    </div> : null}
    {managedReview && props.workspaceRevision !== undefined ? <TimesheetReviewPanel key={`${start}:${end}`} start={start} end={end}
      timeZone={props.timeZone} daily={period === "day"} revision={props.workspaceRevision} canManage={canEdit} search={search}
      grouping={groupBy} roles={roles} onOpenCard={openReviewItem} onOutsideReviewSaved={props.onOutsideReviewSaved} /> : null}
    {period === "day" ? <TimesheetsDay rows={dayRows} groups={dayGroups} date={day} now={props.now} manager={canAdd} timeZone={props.timeZone} clockDisplay={preference.clock} hoursDisplay={preference.hours} onOpenCard={openDayCard} onAdd={newCard} lockControl={lockCardControl} groupLockControl={lockGroupControl} /> : <>
    {!managedReview ? <>
    <div className="ts-review-bar"><button type="button" aria-expanded={reviewExpanded} aria-controls={reviewId} onClick={() => setReviewExpanded(value => !value)}><Chevron up={reviewExpanded} />Needs review<span className={needsReview ? "ts-review-count" : "ts-review-count is-clear"}>{needsReview}</span></button>{roles.length || search ? <span className="ts-filter-caption">Filtered results</span> : null}{showRoundedClock && !scheduleDisplay ? <span className="ts-rounding-caption">{props.rounding}-minute clock preview</span> : null}</div>
    <div className="ts-review-cards" id={reviewId} hidden={!reviewExpanded} role="region" aria-label="Time cards needing review">{reviews.map(review => {
      const member = memberById.get(review.employeeId);
      const dates = dateLabel(review.startDate).replace(",", "") + (review.endDate !== review.startDate ? ` – ${dateLabel(review.endDate).replace(",", "")}` : "");
      return <button type="button" className="ts-review-card" key={review.key} aria-label={`Review ${member?.name ?? "Team member"} time card on ${dates}: ${review.issues.join(", ")}`} onClick={event => openDayCard(review.card, event.currentTarget)}><span className="ts-review-person"><span className="ts-review-avatar" aria-hidden="true">{initials(member?.name ?? "?")}</span><strong>{member?.name ?? "Team member"}</strong></span><span className="ts-review-date">{dates}, {metricLabel("actual", review.workedMinutes / 60)}{preference.hours === "decimal" ? " hr" : ""}</span><span className="ts-review-issues">{review.issues.map(issue => <span key={issue}><svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true"><path d="m7 2 10 0 5 5v10l-5 5H7l-5-5V7Z" fill="currentColor" /><path d="M12 7v6m0 3v1" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" /></svg>{issue === "Missing breaks" ? "1 Missed Break" : issue}</span>)}</span></button>;
    })}{!reviews.length ? <p className="ts-review-clear">No time cards need review{roles.length || search ? " for these filters" : ""}.</p> : null}</div></> : null}
    <div className="ts-table-scroll" tabIndex={0} role="region" aria-label="Time card ledger" ref={ledgerScrollRef} onScroll={event => syncLedgerScroll(event.currentTarget, totalsScrollRef.current)}><table className="ts-table ts-period-ledger" style={{ minWidth: ledgerMinWidth }}>{ledgerColumns}<thead><tr><th scope="col" aria-sort={headerSort?.column === "date" ? headerSort.direction === 1 ? "ascending" : "descending" : "none"}>{columnHeader("date", groupBy === "member" ? "Date" : "Team member / Date")}</th>{activeColumns.map(id => <th key={id} scope="col" aria-sort={headerSort?.column === id ? headerSort.direction === 1 ? "ascending" : "descending" : "none"}>{columnHeader(id, columnTitle(id))}</th>)}<th scope="col" className="ts-actions-column"><span className="sr-only">Actions</span></th></tr></thead>{orderedGroups.map(([key, group]) => {
      const groupTotals = totalMetrics(group.cards), isCollapsed = collapsed.includes(key);
      return <tbody className="ts-member-group" key={key}><tr className="ts-group-row"><th scope="row"><button className="ts-group-toggle" type="button" aria-expanded={!isCollapsed} onClick={() => setCollapsed(current => current.includes(key) ? current.filter(value => value !== key) : [...current, key])}><Chevron up={!isCollapsed} />{group.employee ? <span className="ts-avatar">{initials(group.name)}</span> : null}<strong>{group.name}</strong></button>{lockGroupControl(group.name, group.cards)}</th>{activeColumns.map((id, index) => <td key={id} data-column={id}>{id === "card" ? <strong>{cardCount(group.cards)} {cardCount(group.cards) === 1 ? "Time Card" : "Time Cards"}</strong> : id === "issues" ? null : id === "role" || id === "wage" ? index === 0 && !columns.includes("card") ? `${group.cards.length} rows` : null : <strong className={["ot", "doubleOt"].includes(id) && (groupTotals[id] ?? 0) > 0 ? "ts-overtime" : undefined}>{metricLabel(id, groupTotals[metricKey(id)])}</strong>}</td>)}<td>{canAdd && group.employee ? <button type="button" className="ts-more-button" aria-label={`Add time card for ${group.name}`} title="Add time card" onClick={event => newCard(group.employee?.id, event.currentTarget)}>⋮</button> : null}</td></tr>{!isCollapsed ? <>{sortCards(group.cards).map(card => <tr className="ts-card-row" key={card.id}><td>{groupBy === "member" ? dateLabel(card.date) : <><strong className="ts-cell-member">{memberById.get(card.employeeId)?.name}</strong><span>{dateLabel(card.date)}</span></>}{lockCardControl(card)}</td>{activeColumns.map(id => <td className={["role", "card", "issues"].includes(id) ? "ts-text-cell" : "ts-numeric-cell"} key={id}>{renderCell(card, id)}</td>)}<td>{canEdit && !cardIsLocked(card) ? <button className="ts-row-edit" type="button" onClick={event => editCard(card, event.currentTarget)} aria-label={`Edit ${memberById.get(card.employeeId)?.name} time card on ${dateLabel(card.date)}`}>Edit</button> : null}</td></tr>)}{!group.cards.length ? <tr className="ts-empty-member"><td colSpan={activeColumns.length + 2}>No hours recorded in this period.</td></tr> : null}{canAdd && group.employee ? <tr className="ts-add-row"><td colSpan={activeColumns.length + 2}><button type="button" onClick={event => newCard(group.employee?.id, event.currentTarget)}><span aria-hidden="true">＋</span>Add time card</button></td></tr> : null}</> : null}</tbody>;
    })}{props.manager && props.onAddTeamMember ? <tbody className="ts-add-member-row"><tr><td colSpan={activeColumns.length + 2}><button type="button" onClick={props.onAddTeamMember}><span aria-hidden="true">＋</span>Add team member</button></td></tr></tbody> : null}</table>{!orderedGroups.length ? <div className="ts-empty-state"><CalendarIcon /><h3>No time cards in this period</h3><p>{roles.length || search ? "Try clearing the filters or choosing another date range." : "Choose another period, show team members without hours, or add a time card."}</p><button type="button" className="ts-text-button" onClick={() => { setShowEmpty(true); setReviewExpanded(false); setRoles([]); setSearch(""); }}>Show all team members</button></div> : null}</div></>}

    <table className="ts-print-summary"><caption>Timesheet summary · {dateLabel(start, true)} – {dateLabel(end, true)}</caption><thead><tr><th>Team member</th>{printMetrics.map(id => <th key={id}>{columnTitle(id)}</th>)}</tr></thead><tbody>{members.filter(member => visibleCards.some(card => card.employeeId === member.id)).map(member => { const total = totalMetrics(visibleCards.filter(card => card.employeeId === member.id)); return <tr key={member.id}><th>{member.name}</th>{printMetrics.map(id => <td key={id}>{metricLabel(id, total[metricKey(id)])}</td>)}</tr>; })}</tbody></table>
    <div className="ts-table-footnote">{showHoliday ? <p>Holiday pay shows worked hours already included in regular or overtime totals. The estimated holiday premium is shown separately from estimated wages.</p> : null}{scheduleDisplay ? <p>{schedulePreviewNote}</p> : showRoundedClock ? <p>Rounded hours compare closed time cards.</p> : null}{reviewedPayFrom ? <p>Paid hours use approved outside-shift reviews from {dateLabel(reviewedPayFrom, true)}. Break premiums are shown separately.</p> : null}{props.breakPremiumPolicy && <p>{showBreakPremiums ? "Break premium estimates use recorded hourly wages. Review other regular-rate compensation before payroll." : "Company-wide Timesheets combines each employee’s work across departments to calculate premiums."}</p>}{period === "day" ? "The time card shows recorded clock times and meals." : preference.hours === "decimal" ? "Hours shown in decimals · Wage and overtime estimates" : "Hours and minutes · Wage and overtime estimates"} <button type="button" onClick={event => openDialog("help", event.currentTarget)} aria-label="About timesheet estimates">ⓘ</button></div>
    {period === "period" ? <div className="ts-totals-ribbon" tabIndex={0} role="region" aria-label="Timesheet totals ribbon" ref={totalsScrollRef} onScroll={event => syncLedgerScroll(event.currentTarget, ledgerScrollRef.current)}><table className="ts-table ts-period-ledger ts-totals-table" style={{ minWidth: ledgerMinWidth }} aria-label="Combined timesheet totals">{ledgerColumns}<tbody><tr><th scope="row">{roles.length || search ? "Filtered totals" : "Totals"}</th>{activeColumns.map(id => <td key={id} data-column={id} aria-label={`${columnTitle(id)}: ${id === "role" ? `${roleAssignments} roles` : id === "card" ? `${cardCount(visibleCards)} time cards` : id === "issues" || id === "wage" ? "" : metricLabel(id, totals[metricKey(id)])}`}>{id === "role" ? <span title="Role assignments on worked time cards">{roleAssignments} {roleAssignments === 1 ? "Role" : "Roles"}</span> : id === "card" ? `${cardCount(visibleCards)} ${cardCount(visibleCards) === 1 ? "Time Card" : "Time Cards"}` : id === "issues" || id === "wage" ? null : metricLabel(id, totals[metricKey(id)])}</td>)}<td /></tr></tbody></table></div> : null}
    {(dialog || draft) ? <div className="ts-modal-backdrop"><div className={draft && !confirmDelete ? "ts-modal ts-card-modal" : "ts-modal"} role="dialog" aria-modal="true" aria-labelledby="ts-dialog-title" ref={modalRef}>{!draft ? <div className="ts-modal-heading"><div><p>{dateLabel(start, true)}{end !== start ? ` – ${dateLabel(end, true)}` : ""}</p><h2 id="ts-dialog-title">{dialog === "history" ? "Time card edit history" : dialog === "card" ? "Time card details" : "About Timesheets"}</h2></div><button type="button" onClick={closeDialog} aria-label="Close timesheet dialog">×</button></div> : null}
      {draft && confirmDelete ? <div className="ts-help ts-card-delete-confirmation">
        <h2 id="ts-dialog-title">Delete this time card?</h2>
        <p>{memberById.get(draft.employeeId)?.name} · {dateLabel(deleteStart ? workDate(deleteStart.at, props.timeZone) : draft.date, true)}</p>
        <p>Its hours will be removed from Timesheets. The original punches and deletion history will be kept.</p>
        {formError ? <p className="ts-form-error" role="alert">{formError}</p> : null}
        <div className="ts-modal-actions">
          <button type="button" disabled={cardPending} onClick={() => { restoreDeleteFocus.current = true; setConfirmDelete(false); setFormError(""); }}>Keep time card</button>
          <button type="button" className="ts-card-delete" disabled={cardPending} onClick={() => void deleteCard()}>Confirm deletion</button>
        </div>
      </div> : draft ? <TimeCardEditor
        draft={draft}
        employees={members}
        roles={allRoles}
        locationName={props.locationName ?? "DomBase"}
        today={props.today}
        now={props.now}
        error={draftLocked ? "This time card or pay period is locked. Unlock it before saving." : formError}
        pending={cardPending}
        locked={draftLocked}
        lockHistory={draftKey ? lockHistory.filter(entry => entry.targetKey === draftKey) : []}
        notes={timeCardNotes(draftEvents)}
        reviewedWindow={reviewedWindow}
        photoEventId={deleteStart?.photoEventId}
        confirmBreakRecord={Boolean(props.breakPremiumPolicy)}
        history={draft.eventIds.length ? props.history.filter(edit => edit.employeeId === draft.employeeId && (edit.cardId !== undefined ? edit.cardId === draft.cardId : edit.date === draft.date)) : []}
        onChange={value => { setDraft(value); setFormError(""); }}
        onSubmit={saveCard}
        onClose={closeDialog}
        onDelete={canDeleteCard && !draftLocked ? () => { setFormError(""); setConfirmDelete(true); } : undefined}
        onBreakSettings={() => { closeDialog(); (props.onBreakSettings ?? props.onSettings)(); }}
        onAdjust={draft.eventIds.length && !draftLocked ? () => {
          const hours = cards.filter(card => card.employeeId === draft.employeeId && card.date === draft.date).reduce((total, card) => total + (card.metrics.actual ?? 0), 0);
          props.onAdjust(draft.employeeId, draft.date, hours);
          closeDialog();
        } : undefined}
      /> : dialog === "card" && inspectingCard ? <div className="ts-help"><h3>{dateLabel(inspectingCard.date)} · {inspectingCard.role}</h3><p>{scheduleDisplay ? "Recorded time · " : ""}{plainCell(inspectingCard, "card", "actual")}</p><div className="ts-summary-metrics"><div><span>Actual hours</span><strong>{metricLabel("actual", inspectingCard.metrics.actual)}</strong></div><div><span>Meal breaks</span><strong>{metricLabel("breaks", inspectingCard.metrics.breaks)}</strong></div><div><span>Paid hours</span><strong>{metricLabel("paid", inspectingCard.metrics.paid)}</strong></div></div>{inspectingCard.issues.map(issue => <p key={issue}>{issue}</p>)}{inspectingCard.notes.map((note, index) => <p key={index}>{note}</p>)}
        {inspectingCard.paidBounds ? <p>Reviewed work window {clockLabel(inspectingCard.paidBounds.paidStart, props.timeZone)}–{clockLabel(inspectingCard.paidBounds.paidEnd, props.timeZone)}</p> : null}
        {inspectingCard.photoEventId ? <ClockInPhoto key={inspectingCard.photoEventId} eventId={inspectingCard.photoEventId} /> : null}
        {cardIsLocked(inspectingCard) ? <p>{periodContainsCard(inspectingCard) ? "This pay period is locked. Unlock the pay period to edit this card." : "This time card is locked. Unlock it to edit."}</p> : null}
        {lockHistory.some(entry => entry.targetKey === lockKey(inspectingCard)) ? <details><summary>Lock history</summary>{lockHistory.filter(entry => entry.targetKey === lockKey(inspectingCard)).map(entry => <article key={entry.id}><LockHistoryEntry entry={entry} /></article>)}</details> : null}
        <div className="ts-modal-actions"><button type="button" className="ts-primary" onClick={closeDialog}>Done</button></div></div> : dialog === "history" ? <><p className="ts-form-note">Saved additions, edits, locks and unlocks in this period.</p><div className="ts-edit-history">{lockHistory.map(entry => <article key={`lock:${entry.id}`}>
        <strong>{entry.employeeId === null ? "Company pay period" : memberById.get(entry.employeeId)?.name ?? "Team member"} · {dateLabel(entry.startDate)}</strong><LockHistoryEntry entry={entry} />
      </article>)}{[...history].reverse().map(edit => <article key={edit.id}><strong>{memberById.get(edit.employeeId)?.name} · {dateLabel(edit.date)}</strong><small>{new Date(edit.at).toLocaleString()} · {edit.actor}</small><p>{edit.before || "New time card"} → {edit.after}</p>{edit.notes?.length ? <RecordedTimeCardNotes notes={edit.notes} /> : null}</article>)}{!history.length && !lockHistory.length ? <p>No time card edits recorded in this period.</p> : null}</div><div className="ts-modal-actions"><button type="button" disabled={!canExport || !history.length && !lockHistory.length} onClick={() => download(`time-card-history-${start}-${end}.csv`, [["Team member", "Date", "Edited at", "Edited by", "Before", "After"], ...history.map(edit => [memberById.get(edit.employeeId)?.name ?? "", edit.date, edit.at, edit.actor, edit.before, edit.after]),
        ...lockHistory.map(entry => [entry.employeeId === null ? "Company pay period" : memberById.get(entry.employeeId)?.name ?? "", entry.startDate, entry.at, entry.actor, entry.action === "lock" ? "Unlocked" : "Locked", entry.action === "lock" ? "Locked" : "Unlocked"])])}>Download edit history</button><button type="button" className="ts-primary" onClick={closeDialog}>Done</button></div></> : <div className="ts-help"><p>Review hours by day or select your pay-period dates. Expand a team member to see clock times, breaks, issues, and paid time off. Filters select roles; View changes the team search, grouping, and columns.</p><p>Rounded to schedule can align a nearby punch to its published shift. The saved time-clock increment determines how close a punch must be. Pay and break checks use recorded time.</p><p>Overtime estimates use the saved rules and the entire workweek. Multi-rate overtime uses a workweek weighted rate from recorded wages. Salaried estimates allocate wages to the recorded time cards. Scheduled hours show the full scheduled interval.</p><p>Qualified OT, tips, and FFCRA columns display a dash because these amounts are not recorded. Estimates do not include payroll deductions or special pay rules.</p><p>To fix a missing clock-out or break, open the card and update its times. Employee accounts can view only their own cards. Tools provides printing, CSV downloads, edit history, and time-clock settings.</p><div className="ts-modal-actions"><button type="button" className="ts-primary" onClick={closeDialog}>Got it</button></div></div>}
    </div></div> : null}
  </section>;
}
