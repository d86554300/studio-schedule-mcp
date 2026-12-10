// HTTP entry point: receives MCP calls from ChatGPT/Claude and only lets key holders through.
import express from "express";
import { timingSafeEqual } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { createMcpServer } from "./mcp.js";
import { createMemoryStore, createSheetsStore } from "./store.js";

const env = process.env;
const MIN_KEY_LENGTH = 32;

// ACCESS_KEYS="owner:long-random-key-1,leonardo:long-random-key-2"
const keys = (env.ACCESS_KEYS || "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean)
  .map((s) => {
    const [user, ...rest] = s.split(":");
    return { user: user.trim(), key: rest.join(":").trim() };
  })
  .filter((k) => k.user && k.key.length >= MIN_KEY_LENGTH);

if (!keys.length) {
  console.error(`ACCESS_KEYS is empty or keys are too short (min ${MIN_KEY_LENGTH} chars). Exiting.`);
  process.exit(1);
}

/** Constant-time lookup of the user that owns a key. */
function userForKey(candidate) {
  if (!candidate) return null;
  const b = Buffer.from(candidate);
  for (const k of keys) {
    const a = Buffer.from(k.key);
    if (a.length === b.length && timingSafeEqual(a, b)) return k.user;
  }
  return null;
}

function readCredentials() {
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return undefined;
  const json = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  return JSON.parse(json);
}

if (env.STORE !== "memory" && !env.SPREADSHEET_ID) {
  console.error("Set SPREADSHEET_ID (or STORE=memory for local testing).");
  process.exit(1);
}

const store =
  env.STORE === "memory"
    ? createMemoryStore()
    : createSheetsStore({
        spreadsheetId: env.SPREADSHEET_ID,
        tab: env.SHEET_TAB || "Schedule",
        credentials: readCredentials(),
      });

const config = {
  tz: env.STUDIO_TZ || "America/Fortaleza",
  opening: env.OPENING_TIME || "08:00",
  closing: env.CLOSING_TIME || "20:00",
  step: Number(env.SLOT_STEP_MIN || 30),
  defaultProfessional: env.DEFAULT_PROFESSIONAL || "Owner",
};

// Basic brute-force protection: 10 failed attempts per IP locks it out for 15 minutes.
const WINDOW_MS = 15 * 60 * 1000;
const failures = new Map();
const isBlocked = (ip) => {
  const f = failures.get(ip);
  return f && f.count >= 10 && Date.now() - f.since < WINDOW_MS;
};
const recordFailure = (ip) => {
  const f = failures.get(ip);
  if (!f || Date.now() - f.since > WINDOW_MS) failures.set(ip, { count: 1, since: Date.now() });
  else f.count++;
};

const app = express();
app.set("trust proxy", true);
app.use(express.json({ limit: "1mb" }));

app.get("/health", (_req, res) => res.json({ ok: true }));

// The key can come in the path (/mcp/<key>, for ChatGPT) or as "Authorization: Bearer <key>" (Claude Code, etc.).
async function handleMcp(req, res) {
  const ip = req.ip;
  if (isBlocked(ip)) return res.status(429).json({ error: "Too many attempts, try again later." });

  const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  const user = userForKey(req.params.key || bearer);
  if (!user) {
    recordFailure(ip);
    return res.status(401).json({ error: "Unauthorized" });
  }

  if (req.method !== "POST") {
    return res.status(405).set("Allow", "POST").json({ error: "Method not allowed" });
  }

  try {
    // Stateless mode: a fresh server + transport per request, no session to keep.
    const server = createMcpServer({ store, user, config });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      transport.close();
      server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
    // Audit log without client data.
    console.log(`${new Date().toISOString()} user=${user} method=${req.body?.method ?? ""} tool=${req.body?.params?.name ?? ""}`);
  } catch (e) {
    console.error("MCP error:", e.message);
    if (!res.headersSent) res.status(500).json({ error: "Internal error" });
  }
}

app.all("/mcp/:key", handleMcp);
app.all("/mcp", handleMcp);

const port = Number(env.PORT || 8080);
app.listen(port, () => console.log(`studio-schedule-mcp listening on port ${port} (${keys.length} user(s))`));
