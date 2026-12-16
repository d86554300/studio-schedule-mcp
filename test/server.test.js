// End-to-end tests: boot the real server (in-memory store, fake Google login) and walk the full
// OAuth flow an MCP client like ChatGPT or Claude performs, then call the tools.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const REDIRECT = "https://chatgpt.example/callback";
const servers = [];

const serverEnv = (port, loginEmail, extraEnv = {}) => ({
  ...process.env,
  PORT: String(port),
  PUBLIC_URL: `http://localhost:${port}`,
  STORE: "memory",
  AUTH_SECRET: "test-secret-".padEnd(48, "x"),
  ALLOWED_EMAILS: "owner@example.com,dev@example.com",
  TEST_LOGIN_EMAIL: loginEmail,
  ...extraEnv,
});

function startServer(port, loginEmail, extraEnv) {
  const base = `http://localhost:${port}`;
  const proc = spawn("node", ["src/server.js"], { env: serverEnv(port, loginEmail, extraEnv), stdio: ["ignore", "pipe", "inherit"] });
  servers.push(proc);
  return new Promise((resolve) => proc.stdout.on("data", (d) => String(d).includes("listening") && resolve({ base, proc })));
}

function stopServer(proc) {
  return new Promise((resolve) => {
    if (proc.exitCode !== null) return resolve();
    proc.once("exit", resolve);
    proc.kill();
  });
}

/** Calls the MCP endpoint with a bearer token and returns the HTTP status. */
async function mcpStatus(base, accessToken) {
  const r = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "status-check", version: "1.0.0" } },
    }),
  });
  await r.body?.cancel();
  return r.status;
}

/** Full login: authorize + exchange the code. Returns everything a client would keep. */
async function login(base) {
  const a = await authorize(base);
  const t = await token(a.asMeta, a.client, {
    grant_type: "authorization_code", code: a.final.searchParams.get("code"), code_verifier: a.verifier, redirect_uri: REDIRECT,
  });
  assert.equal(t.status, 200);
  return { ...a, tokens: t.body };
}

/** Runs discovery → registration → authorize → callback and returns the final redirect URL. */
async function authorize(base, authMethod = "client_secret_post") {
  const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
  const asMeta = await (await fetch(`${prm.authorization_servers[0].replace(/\/$/, "")}/.well-known/oauth-authorization-server`)).json();

  const reg = await fetch(asMeta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test client", redirect_uris: [REDIRECT], token_endpoint_auth_method: authMethod }),
  });
  assert.equal(reg.status, 201);
  const client = await reg.json();

  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const url = new URL(asMeta.authorization_endpoint);
  Object.entries({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    resource: prm.resource,
  }).forEach(([k, v]) => url.searchParams.set(k, v));

  const toGoogle = await fetch(url, { redirect: "manual" }); // → Google (fake: straight to our callback)
  const back = await fetch(toGoogle.headers.get("location"), { redirect: "manual" }); // → client redirect_uri
  return { asMeta, client, verifier, final: new URL(back.headers.get("location")) };
}

async function token(asMeta, client, params) {
  const r = await fetch(asMeta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: client.client_id, ...(client.client_secret ? { client_secret: client.client_secret } : {}), ...params }),
  });
  return { status: r.status, body: await r.json() };
}

let allowedBase, deniedBase;
before(async () => {
  allowedBase = (await startServer(18080, "owner@example.com")).base;
  deniedBase = (await startServer(18081, "stranger@example.com")).base;
});
after(() => servers.forEach((p) => p.kill()));

test("MCP endpoint requires a token and points clients to the auth metadata", async () => {
  const r = await fetch(`${allowedBase}/mcp`, { method: "POST" });
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), /resource_metadata=.*oauth-protected-resource/);

  const bad = await fetch(`${allowedBase}/mcp`, { method: "POST", headers: { Authorization: "Bearer not-a-token" } });
  assert.equal(bad.status, 401);
});

test("Google account outside the allowlist is denied", async () => {
  const { final } = await authorize(deniedBase);
  assert.equal(final.searchParams.get("error"), "access_denied");
  assert.equal(final.searchParams.get("code"), null);
  assert.equal(final.searchParams.get("state"), "xyz");
});

test("full OAuth flow, tool calls and refresh for an allowed user", async () => {
  const { asMeta, client, verifier, final } = await authorize(allowedBase);
  assert.equal(final.searchParams.get("state"), "xyz");
  const code = final.searchParams.get("code");
  assert.ok(code);

  // Wrong PKCE verifier is rejected
  const wrong = await token(asMeta, client, { grant_type: "authorization_code", code, code_verifier: "x".repeat(43), redirect_uri: REDIRECT });
  assert.equal(wrong.status, 400);

  const ok = await token(asMeta, client, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.access_token && ok.body.refresh_token);

  // Codes are single-use
  const replay = await token(asMeta, client, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: REDIRECT });
  assert.equal(replay.status, 400);

  // Use the access token as a real MCP client
  const mcp = new Client({ name: "test", version: "1.0.0" });
  await mcp.connect(
    new StreamableHTTPClientTransport(new URL(`${allowedBase}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${ok.body.access_token}` } },
    })
  );
  const names = (await mcp.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "cancel_appointment", "check_schedule", "create_appointment", "reschedule_appointment", "search_appointments",
  ]);

  const created = await mcp.callTool({
    name: "create_appointment",
    arguments: { date: "2026-12-12", start_time: "14:00", duration_min: 90, client: "Ana Souza", service: "Social makeup", price: 180 },
  });
  assert.ok(!created.isError);
  const id = created.content[0].text.match(/AP-[0-9A-F]{6}/)[0];

  const clash = await mcp.callTool({
    name: "create_appointment",
    arguments: { date: "2026-12-12", start_time: "15:00", client: "Bia", service: "Hairstyle" },
  });
  assert.ok(clash.isError);
  assert.match(clash.content[0].text, /conflict/);

  const day = await mcp.callTool({ name: "check_schedule", arguments: { date: "2026-12-12" } });
  assert.match(day.content[0].text, /Ana Souza/);

  const moved = await mcp.callTool({ name: "reschedule_appointment", arguments: { id, new_time: "10:00" } });
  assert.match(moved.content[0].text, /10:00-11:30/);

  const found = await mcp.callTool({ name: "search_appointments", arguments: { client: "ana" } });
  assert.match(found.content[0].text, /Ana Souza/);

  const cancelled = await mcp.callTool({ name: "cancel_appointment", arguments: { id, reason: "client called off" } });
  assert.match(cancelled.content[0].text, /cancelled/);
  await mcp.close();

  // Refresh token gives a new access token
  const refreshed = await token(asMeta, client, { grant_type: "refresh_token", refresh_token: ok.body.refresh_token });
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.body.access_token);
});

test("a token from one client cannot be refreshed by another client", async () => {
  const a = await authorize(allowedBase);
  const t = await token(a.asMeta, a.client, {
    grant_type: "authorization_code", code: a.final.searchParams.get("code"), code_verifier: a.verifier, redirect_uri: REDIRECT,
  });
  const b = await authorize(allowedBase);
  const stolen = await token(b.asMeta, b.client, { grant_type: "refresh_token", refresh_token: t.body.refresh_token });
  assert.equal(stolen.status, 400);
});

test("public clients (PKCE only, no client secret) are supported", async () => {
  const a = await authorize(allowedBase, "none");
  assert.equal(a.client.client_secret, undefined);
  const t = await token(a.asMeta, a.client, {
    grant_type: "authorization_code", code: a.final.searchParams.get("code"), code_verifier: a.verifier, redirect_uri: REDIRECT,
  });
  assert.equal(t.status, 200);
  assert.ok(t.body.access_token);
});

// ---------- Persistent auth state (issue #3) ----------
// These servers keep auth state in a file, so it survives a restart like the Sheets tab does in production.

test("a used code stays used after a restart, and a login in progress survives the restart", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "auth-e2e-")), "state.jsonl");
  const port = 18082;
  let { base, proc } = await startServer(port, "owner@example.com", { AUTH_STATE_FILE: file });

  const used = await authorize(base);
  const usedCode = used.final.searchParams.get("code");
  const exchange = (a, code) =>
    token(a.asMeta, a.client, { grant_type: "authorization_code", code, code_verifier: a.verifier, redirect_uri: REDIRECT });
  assert.equal((await exchange(used, usedCode)).status, 200);

  const pending = await authorize(base); // the user is mid-login when the deploy happens

  await stopServer(proc);
  ({ base, proc } = await startServer(port, "owner@example.com", { AUTH_STATE_FILE: file }));

  const replay = await exchange(used, usedCode);
  assert.equal(replay.status, 400);
  assert.equal(replay.body.error, "invalid_grant");

  const resumed = await exchange(pending, pending.final.searchParams.get("code"));
  assert.equal(resumed.status, 200, "a code issued before the restart can still be used once");
  await stopServer(proc);
});

test("revoking a token at /revoke signs out that login only", async () => {
  const meta = await (await fetch(`${allowedBase}/.well-known/oauth-authorization-server`)).json();
  assert.ok(meta.revocation_endpoint);

  const phone = await login(allowedBase);
  const laptop = await login(allowedBase);

  // Refresh once, so the phone holds tokens from the same login but a different refresh token.
  const refreshed = await token(phone.asMeta, phone.client, { grant_type: "refresh_token", refresh_token: phone.tokens.refresh_token });
  assert.equal(refreshed.status, 200);

  // Another client can't revoke the phone's token: the call answers 200 but changes nothing.
  const other = await fetch(meta.revocation_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: laptop.client.client_id, client_secret: laptop.client.client_secret, token: phone.tokens.refresh_token }),
  });
  assert.equal(other.status, 200);
  assert.equal(await mcpStatus(allowedBase, phone.tokens.access_token), 200);

  const r = await fetch(meta.revocation_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: phone.client.client_id,
      client_secret: phone.client.client_secret,
      token: phone.tokens.refresh_token,
      token_type_hint: "refresh_token",
    }),
  });
  assert.equal(r.status, 200);

  // Every token of that login is dead: the original and the refreshed ones.
  for (const rt of [phone.tokens.refresh_token, refreshed.body.refresh_token]) {
    const again = await token(phone.asMeta, phone.client, { grant_type: "refresh_token", refresh_token: rt });
    assert.equal(again.status, 400);
    assert.equal(again.body.error, "invalid_grant");
  }
  assert.equal(await mcpStatus(allowedBase, phone.tokens.access_token), 401);
  assert.equal(await mcpStatus(allowedBase, refreshed.body.access_token), 401);

  // The laptop's login is untouched.
  assert.equal(await mcpStatus(allowedBase, laptop.tokens.access_token), 200);
  const laptopRefresh = await token(laptop.asMeta, laptop.client, { grant_type: "refresh_token", refresh_token: laptop.tokens.refresh_token });
  assert.equal(laptopRefresh.status, 200);
});

test("the revoke script signs a user out of every login, and they can sign in again", async () => {
  const file = join(mkdtempSync(join(tmpdir(), "auth-e2e-")), "state.jsonl");
  const { base, proc } = await startServer(18083, "owner@example.com", { AUTH_STATE_FILE: file });
  const a = await login(base);
  const b = await login(base);

  execFileSync("node", ["scripts/revoke.js", "--user", "OWNER@example.com"], { env: { ...process.env, AUTH_STATE_FILE: file } });

  for (const s of [a, b]) {
    const r = await token(s.asMeta, s.client, { grant_type: "refresh_token", refresh_token: s.tokens.refresh_token });
    assert.equal(r.status, 400);
    assert.equal(await mcpStatus(base, s.tokens.access_token), 401);
  }

  // Tokens are compared by issue time in whole seconds: a login in the next second is new.
  await new Promise((r) => setTimeout(r, 1100));
  const fresh = await login(base);
  assert.equal(await mcpStatus(base, fresh.tokens.access_token), 200);
  await stopServer(proc);
});
