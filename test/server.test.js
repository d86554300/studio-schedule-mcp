// End-to-end test: boots the server with the in-memory store and talks to it as a real MCP client.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const PORT = 18080;
const KEY = "test-key-".padEnd(40, "x");
let proc;

before(async () => {
  proc = spawn("node", ["src/server.js"], {
    env: { ...process.env, PORT: String(PORT), STORE: "memory", ACCESS_KEYS: `tester:${KEY}` },
    stdio: ["ignore", "pipe", "inherit"],
  });
  await new Promise((resolve) => proc.stdout.on("data", (d) => String(d).includes("listening") && resolve()));
});
after(() => proc.kill());

async function connect(url, requestInit) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit }));
  return client;
}

test("rejects requests without a key or with a wrong key", async () => {
  assert.equal((await fetch(`http://localhost:${PORT}/mcp`, { method: "POST" })).status, 401);
  assert.equal((await fetch(`http://localhost:${PORT}/mcp/wrong-key`, { method: "POST" })).status, 401);
});

test("full flow: create, conflict, check, reschedule, search, cancel", async () => {
  const c = await connect(`http://localhost:${PORT}/mcp/${KEY}`);
  const names = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "cancel_appointment", "check_schedule", "create_appointment", "reschedule_appointment", "search_appointments",
  ]);

  const created = await c.callTool({
    name: "create_appointment",
    arguments: { date: "2026-12-12", start_time: "14:00", duration_min: 90, client: "Ana Souza", service: "Social makeup", price: 180 },
  });
  assert.ok(!created.isError);
  const id = created.content[0].text.match(/AP-[0-9A-F]{6}/)[0];

  const clash = await c.callTool({
    name: "create_appointment",
    arguments: { date: "2026-12-12", start_time: "15:00", client: "Bia", service: "Hairstyle" },
  });
  assert.ok(clash.isError);
  assert.match(clash.content[0].text, /conflict/);

  const day = await c.callTool({ name: "check_schedule", arguments: { date: "2026-12-12" } });
  assert.match(day.content[0].text, /Ana Souza/);
  assert.doesNotMatch(day.content[0].text, /14:00, 14:30/);

  const moved = await c.callTool({ name: "reschedule_appointment", arguments: { id, new_time: "10:00" } });
  assert.match(moved.content[0].text, /10:00-11:30/);

  const found = await c.callTool({ name: "search_appointments", arguments: { client: "ana" } });
  assert.match(found.content[0].text, /Ana Souza/);

  const cancelled = await c.callTool({ name: "cancel_appointment", arguments: { id, reason: "client called off" } });
  assert.match(cancelled.content[0].text, /cancelled/);
  await c.close();
});

test("accepts the key via the Authorization header", async () => {
  const c = await connect(`http://localhost:${PORT}/mcp`, { headers: { Authorization: `Bearer ${KEY}` } });
  assert.equal((await c.listTools()).tools.length, 5);
  await c.close();
});
