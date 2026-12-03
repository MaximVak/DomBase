import type { ClockEvent, TimeCardNote } from "./model";

const scheduleReviewNotes = {
  missing: "No published shift matched this clock-in. Review the schedule.",
  ambiguous: "More than one published shift matched this clock-in. Review the schedule.",
  unverified: "The published shift at the time of clock-in could not be verified. Review the original schedule.",
};

export function timeCardNotes(events: Pick<ClockEvent, "carriedNotes" | "explanation" | "noteAuthor" | "clockDetails">[]): TimeCardNote[] {
  const notes = new Map<string, TimeCardNote>();
  for (const event of events) {
    for (const note of event.carriedNotes ?? []) notes.set(`${note.author}:${note.text}`, note);
    if (event.explanation) {
      const note: TimeCardNote = { author: event.noteAuthor ?? "recorded", text: event.explanation };
      notes.set(`${note.author}:${note.text}`, note);
    }
    const schedule = event.clockDetails?.scheduledShift;
    if (schedule && schedule.status !== "matched") {
      const note: TimeCardNote = { author: "recorded", text: scheduleReviewNotes[schedule.status] };
      notes.set(`${note.author}:${note.text}`, note);
    }
  }
  return [...notes.values()];
}
