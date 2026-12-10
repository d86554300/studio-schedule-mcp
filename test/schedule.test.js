import { test } from "node:test";
import assert from "node:assert/strict";
import { findConflicts, freeSlots, toMinutes } from "../src/schedule.js";

const base = [
  { id: "A", date: "2026-12-12", start_time: "09:00", end_time: "10:00", professional: "Owner", status: "confirmed" },
  { id: "B", date: "2026-12-12", start_time: "14:00", end_time: "15:30", professional: "Owner", status: "confirmed" },
  { id: "C", date: "2026-12-12", start_time: "09:00", end_time: "10:00", professional: "Ana", status: "confirmed" },
  { id: "D", date: "2026-12-12", start_time: "11:00", end_time: "12:00", professional: "Owner", status: "cancelled" },
];

test("detects overlap with the same professional (case-insensitive)", () => {
  const c = findConflicts(base, { date: "2026-12-12", start: toMinutes("09:30"), end: toMinutes("10:30"), professional: "owner" });
  assert.deepEqual(c.map((x) => x.id), ["A"]);
});

test("back-to-back appointments are not a conflict", () => {
  const c = findConflicts(base, { date: "2026-12-12", start: toMinutes("10:00"), end: toMinutes("11:00"), professional: "Owner" });
  assert.equal(c.length, 0);
});

test("cancelled appointments and other professionals do not block", () => {
  const c = findConflicts(base, { date: "2026-12-12", start: toMinutes("11:00"), end: toMinutes("12:00"), professional: "Owner" });
  assert.equal(c.length, 0);
});

test("lists free slots that fit the service duration", () => {
  const slots = freeSlots(base, {
    date: "2026-12-12", professional: "Owner", duration: 60, opening: "08:00", closing: "16:00", step: 30,
  });
  assert.deepEqual(slots, ["08:00", "10:00", "10:30", "11:00", "11:30", "12:00", "12:30", "13:00"]);
});
