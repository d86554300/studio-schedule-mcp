// Scheduling business rules, independent of where data is stored.
import { randomBytes } from "node:crypto";

export const ACTIVE_STATUSES = ["confirmed", "pending"];

export const toMinutes = (hhmm) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
};
export const toTime = (min) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

export const newId = () => "AP-" + randomBytes(3).toString("hex").toUpperCase();

/** Current local time in the studio's time zone, e.g. "2026-12-10 11:54". */
export function localNow(tz) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date());
}

const sameProfessional = (a, b) => (a || "").trim().toLowerCase() === (b || "").trim().toLowerCase();

/** Active appointments that overlap the requested interval for the same professional. */
export function findConflicts(list, { date, start, end, professional, ignoreId }) {
  return list.filter(
    (a) =>
      a.id !== ignoreId &&
      a.date === date &&
      ACTIVE_STATUSES.includes(a.status) &&
      sameProfessional(a.professional, professional) &&
      toMinutes(a.start_time) < end &&
      start < toMinutes(a.end_time)
  );
}

/** Free start times on a given day for a service lasting `duration` minutes. */
export function freeSlots(list, { date, professional, duration, opening, closing, step }) {
  const slots = [];
  for (let s = toMinutes(opening); s + duration <= toMinutes(closing); s += step) {
    if (findConflicts(list, { date, start: s, end: s + duration, professional }).length === 0) {
      slots.push(toTime(s));
    }
  }
  return slots;
}

export function summarize(a) {
  return (
    `${a.id} | ${a.date} ${a.start_time}-${a.end_time} | ${a.client}` +
    (a.phone ? ` (${a.phone})` : "") +
    ` | ${a.service} | ${a.professional} | ${a.status}` +
    (a.price ? ` | R$ ${a.price}` : "") +
    (a.notes ? ` | notes: ${a.notes}` : "")
  );
}
