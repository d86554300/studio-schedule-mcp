// Fires many bookings at the same time against the in-memory store and checks that only one wins.
// The store is wrapped to add a small delay to every read and write, like the Google Sheets API,
// so the "read, check, write" race actually happens when there is no lock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/mcp.js";
import { createMemoryStore } from "../src/store.js";

const config = { tz: "America/Sao_Paulo", opening: "08:00", closing: "20:00", step: 30, defaultProfessional: "Maria" };
const N = 10;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const noLock = { run: (_keys, fn) => fn() };
const DELAY = 20; // ms per store call, roughly a fast Sheets API round trip

function slowStore() {
  const store = createMemoryStore();
  return {
    list: async () => { await sleep(DELAY); return store.list(); },
    insert: async (a) => { await sleep(DELAY); return store.insert(a); },
    update: async (id, f) => { await sleep(DELAY); return store.update(id, f); },
  };
}

// The HTTP server builds a new MCP server for every request, so each call here gets its own
// server and client too. They only share the store (and, by default, the lock that comes with it).
async function call(store, name, args, extra = {}) {
  const server = createMcpServer({ store, user: "test@example.com", config, ...extra });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    return await client.callTool({ name, arguments: args });
  } finally {
    await client.close();
  }
}

const booking = (i) => ({ date: "2026-12-12", start_time: "14:00", client: `Client ${i}`, service: "makeup" });
const active = async (store) => (await store.list()).filter((a) => a.status !== "cancelled");

test("without the lock, parallel bookings for the same slot double-book (shows the bug)", async () => {
  const store = slowStore();
  await Promise.all(Array.from({ length: N }, (_, i) => call(store, "create_appointment", booking(i), { lock: noLock })));
  assert.ok((await active(store)).length > 1, "expected the race to produce more than one booking");
});

test("with the lock, N parallel bookings for the same slot produce exactly one", async () => {
  const store = slowStore();
  const results = await Promise.all(Array.from({ length: N }, (_, i) => call(store, "create_appointment", booking(i))));

  assert.equal((await active(store)).length, 1);
  assert.equal(results.filter((r) => !r.isError).length, 1);
  const rejected = results.filter((r) => r.isError);
  assert.equal(rejected.length, N - 1);
  for (const r of rejected) assert.match(r.content[0].text, /Time conflict/);
});

test("bookings on different dates are not blocked by each other", async () => {
  const store = slowStore();
  const dates = ["2026-12-12", "2026-12-13", "2026-12-14"];
  const results = await Promise.all(
    dates.map((date, i) => call(store, "create_appointment", { ...booking(i), date }))
  );
  assert.ok(results.every((r) => !r.isError));
  assert.equal((await active(store)).length, 3);
});

test("two appointments rescheduled into the same free slot at once: only one moves", async () => {
  const store = slowStore();
  const a = await call(store, "create_appointment", { ...booking(1), date: "2026-12-12", start_time: "09:00" });
  const b = await call(store, "create_appointment", { ...booking(2), date: "2026-12-13", start_time: "09:00" });
  const idOf = (r) => r.content[0].text.match(/AP-[0-9A-F]+/)[0];

  // Different old dates, same new date: each call locks its own old date plus 2026-12-14.
  const results = await Promise.all([
    call(store, "reschedule_appointment", { id: idOf(a), new_date: "2026-12-14", new_time: "15:00" }),
    call(store, "reschedule_appointment", { id: idOf(b), new_date: "2026-12-14", new_time: "15:00" }),
  ]);

  assert.equal(results.filter((r) => !r.isError).length, 1);
  const onTarget = (await active(store)).filter((x) => x.date === "2026-12-14" && x.start_time === "15:00");
  assert.equal(onTarget.length, 1);
});

test("a booking and a reschedule racing for the same slot: only one wins", async () => {
  const store = slowStore();
  const existing = await call(store, "create_appointment", { ...booking(1), date: "2026-12-12", start_time: "09:00" });
  const id = existing.content[0].text.match(/AP-[0-9A-F]+/)[0];

  const results = await Promise.all([
    call(store, "reschedule_appointment", { id, new_date: "2026-12-15", new_time: "10:00" }),
    call(store, "create_appointment", { ...booking(2), date: "2026-12-15", start_time: "10:00" }),
  ]);

  assert.equal(results.filter((r) => !r.isError).length, 1);
  const onTarget = (await active(store)).filter((x) => x.date === "2026-12-15" && x.start_time === "10:00");
  assert.equal(onTarget.length, 1);
});
