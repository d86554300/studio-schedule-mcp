// MCP server definition and scheduling tools.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { lockFor } from "./lock.js";
import { findConflicts, freeSlots, localNow, newId, summarize, toMinutes, toTime } from "./schedule.js";

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM (24h)");
const DURATION = z.number().int().min(15).max(600);

const ok = (text) => ({ content: [{ type: "text", text }] });
const fail = (text) => ({ content: [{ type: "text", text }], isError: true });

// `lock` serializes writes per date so that "read, check for conflicts, write" happens as one step.
// It defaults to one lock shared by everything that uses the same store; tests can inject another.
export function createMcpServer({ store, user, config, lock = lockFor(store) }) {
  const { tz, opening, closing, step, defaultProfessional } = config;
  const server = new McpServer({ name: "studio-schedule", version: "1.0.0" });
  const pro = (p) => (p && p.trim()) || defaultProfessional;

  server.registerTool(
    "check_schedule",
    {
      title: "Check day schedule",
      description:
        `Shows the appointments of a given date and the free start times for a service. ` +
        `Business hours ${opening}-${closing}, time zone ${tz}. Today is ${localNow(tz).slice(0, 10)}.`,
      inputSchema: {
        date: DATE.describe("Date, YYYY-MM-DD"),
        professional: z.string().optional().describe(`Professional (default: ${defaultProfessional})`),
        duration_min: DURATION.optional().describe("Service length in minutes (default 60)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ date, professional, duration_min }) => {
      const list = await store.list();
      const p = pro(professional);
      const duration = duration_min ?? 60;
      const ofDay = list
        .filter((a) => a.date === date && a.status !== "cancelled")
        .sort((a, b) => a.start_time.localeCompare(b.start_time));
      const slots = freeSlots(list, { date, professional: p, duration, opening, closing, step });
      return ok(
        `Schedule for ${date}:\n` +
          (ofDay.length ? ofDay.map(summarize).join("\n") : "(no appointments)") +
          `\n\nFree slots for ${p} (${duration} min): ` +
          (slots.length ? slots.join(", ") : "none")
      );
    }
  );

  server.registerTool(
    "search_appointments",
    {
      title: "Search appointments",
      description: "Searches appointments by client name or phone and/or by date range.",
      inputSchema: {
        client: z.string().optional().describe("Part of the client's name"),
        phone: z.string().optional().describe("Part of the phone number"),
        from: DATE.optional().describe("Start date, YYYY-MM-DD"),
        to: DATE.optional().describe("End date, YYYY-MM-DD"),
        include_cancelled: z.boolean().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ client, phone, from, to, include_cancelled }) => {
      const digits = (s) => (s || "").replace(/\D/g, "");
      const results = (await store.list())
        .filter((a) => include_cancelled || a.status !== "cancelled")
        .filter((a) => !client || a.client.toLowerCase().includes(client.toLowerCase()))
        .filter((a) => !phone || digits(a.phone).includes(digits(phone)))
        .filter((a) => !from || a.date >= from)
        .filter((a) => !to || a.date <= to)
        .sort((a, b) => (a.date + a.start_time).localeCompare(b.date + b.start_time))
        .slice(0, 100);
      return ok(results.length ? results.map(summarize).join("\n") : "No appointments found.");
    }
  );

  server.registerTool(
    "create_appointment",
    {
      title: "Create appointment",
      description:
        "Saves a new appointment to the spreadsheet. Rejected if it overlaps another active appointment " +
        "of the same professional. Also used to back-fill existing appointments not yet recorded.",
      inputSchema: {
        date: DATE,
        start_time: TIME,
        duration_min: DURATION.optional().describe("Default 60"),
        client: z.string().min(2),
        phone: z.string().optional(),
        service: z.string().min(2).describe("e.g. social makeup, hairstyle, bridal"),
        professional: z.string().optional(),
        price: z.number().nonnegative().optional().describe("Price in BRL"),
        status: z.enum(["confirmed", "pending"]).optional().describe("Default: confirmed"),
        notes: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async (a) => {
      const start = toMinutes(a.start_time);
      const end = start + (a.duration_min ?? 60);
      if (end > 24 * 60) return fail("The appointment would end after midnight.");
      const p = pro(a.professional);
      // Hold the date's lock from the read to the write, so a parallel booking for the same day
      // waits and then sees this one.
      return lock.run([a.date], async () => {
        const list = await store.list();
        const clash = findConflicts(list, { date: a.date, start, end, professional: p });
        if (clash.length) {
          return fail(`Time conflict with:\n${clash.map(summarize).join("\n")}\nNothing was saved.`);
        }
        const appt = {
          id: newId(),
          date: a.date,
          start_time: a.start_time,
          end_time: toTime(end),
          client: a.client.trim(),
          phone: a.phone ?? "",
          service: a.service.trim(),
          professional: p,
          price: a.price != null ? String(a.price) : "",
          status: a.status ?? "confirmed",
          notes: a.notes ?? "",
          created_by: user,
          created_at: localNow(tz),
          updated_by: "",
          updated_at: "",
        };
        await store.insert(appt);
        return ok(`Appointment created:\n${summarize(appt)}`);
      });
    }
  );

  server.registerTool(
    "reschedule_appointment",
    {
      title: "Reschedule appointment",
      description: "Changes the date and/or time of an existing appointment (by ID), checking for conflicts.",
      inputSchema: {
        id: z.string().describe("Appointment ID, e.g. AP-1A2B3C"),
        new_date: DATE.optional(),
        new_time: TIME.optional(),
        duration_min: DURATION.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
    async ({ id, new_date, new_time, duration_min }) => {
      // First read only finds the current date, so we know which dates to lock.
      const before = (await store.list()).find((a) => a.id === id);
      if (!before) return fail(`Appointment ${id} not found.`);
      const date = new_date ?? before.date;

      // Lock the old date (the slot being freed) and the new date (the slot being taken).
      return lock.run([before.date, date], async () => {
        // Read again inside the lock: the data may have changed while we waited.
        const list = await store.list();
        const current = list.find((a) => a.id === id);
        if (!current) return fail(`Appointment ${id} not found.`);
        if (current.date !== before.date) {
          return fail("This appointment was changed by someone else at the same time. Please try again.");
        }
        if (current.status === "cancelled") return fail("This appointment is cancelled.");
        const start = toMinutes(new_time ?? current.start_time);
        const duration = duration_min ?? toMinutes(current.end_time) - toMinutes(current.start_time);
        const clash = findConflicts(list, {
          date, start, end: start + duration, professional: current.professional, ignoreId: id,
        });
        if (clash.length) return fail(`Time conflict with:\n${clash.map(summarize).join("\n")}`);
        const updated = await store.update(id, {
          date,
          start_time: toTime(start),
          end_time: toTime(start + duration),
          updated_by: user,
          updated_at: localNow(tz),
        });
        return ok(`Rescheduled:\n${summarize(updated)}`);
      });
    }
  );

  server.registerTool(
    "cancel_appointment",
    {
      title: "Cancel appointment",
      description: "Marks an appointment as cancelled. The row stays in the spreadsheet as history.",
      inputSchema: {
        id: z.string(),
        reason: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
    },
    async ({ id, reason }) => {
      const current = (await store.list()).find((a) => a.id === id);
      if (!current) return fail(`Appointment ${id} not found.`);
      const updated = await store.update(id, {
        status: "cancelled",
        notes: [current.notes, reason && `cancelled: ${reason}`].filter(Boolean).join(" | "),
        updated_by: user,
        updated_at: localNow(tz),
      });
      return ok(`Cancelled:\n${summarize(updated)}`);
    }
  );

  return server;
}
