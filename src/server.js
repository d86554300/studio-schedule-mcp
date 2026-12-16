// HTTP entry point: OAuth (Google Sign-In) + the MCP endpoint, protected by Bearer tokens.
import express from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { createAuth, fakeIdentity, googleIdentity } from "./auth.js";
import { readCredentials } from "./credentials.js";
import { createMcpServer } from "./mcp.js";
import { createMemoryStore, createSheetsStore } from "./store.js";
import { createAuthStateFromEnv } from "./authStateFromEnv.js";

const env = process.env;

function required(name) {
  if (!env[name]) {
    console.error(`Missing required env var ${name}. See .env.example.`);
    process.exit(1);
  }
  return env[name];
}

// ---------- Storage ----------
const store =
  env.STORE === "memory"
    ? createMemoryStore()
    : createSheetsStore({
        spreadsheetId: required("SPREADSHEET_ID"),
        tab: env.SHEET_TAB || "Schedule",
        credentials: readCredentials(env),
      });

// Used codes and revoked logins: a hidden tab in the same spreadsheet (see authState.js).
const { kind: authStateKind, store: authState } = createAuthStateFromEnv(env);

// ---------- Auth ----------
const publicUrl = new URL(required("PUBLIC_URL"));

let identity;
if (env.TEST_LOGIN_EMAIL) {
  if (env.NODE_ENV === "production") {
    console.error("TEST_LOGIN_EMAIL is for automated tests only and cannot be used in production.");
    process.exit(1);
  }
  identity = fakeIdentity({ email: env.TEST_LOGIN_EMAIL });
} else {
  identity = googleIdentity({ clientId: required("GOOGLE_CLIENT_ID"), clientSecret: required("GOOGLE_CLIENT_SECRET") });
}

const { provider, googleCallback, mcpUrl } = createAuth({
  secret: required("AUTH_SECRET"),
  publicUrl,
  allowedEmails: required("ALLOWED_EMAILS").split(/[,;]/), // ";" also accepted (handy with gcloud flags)
  identity,
  state: authState,
});

const config = {
  tz: env.STUDIO_TZ || "America/Fortaleza",
  opening: env.OPENING_TIME || "08:00",
  closing: env.CLOSING_TIME || "20:00",
  step: Number(env.SLOT_STEP_MIN || 30),
  defaultProfessional: env.DEFAULT_PROFESSIONAL || "Owner",
};

// ---------- HTTP ----------
const app = express();
// Number of reverse proxies in front of the app (Cloud Run = 1); used for per-IP rate limiting.
app.set("trust proxy", Number(env.TRUST_PROXY_HOPS ?? 1));

app.get("/health", (_req, res) => res.json({ ok: true }));

// Standard OAuth endpoints: discovery metadata, /register, /authorize, /token (rate limited by the SDK).
app.use(
  mcpAuthRouter({
    provider,
    issuerUrl: publicUrl,
    resourceServerUrl: mcpUrl,
    resourceName: "Studio Schedule",
    scopesSupported: [],
  })
);
app.get("/oauth/google/callback", googleCallback);

const requireAuth = requireBearerAuth({
  verifier: provider,
  resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  expectedResource: mcpUrl,
});

app.post("/mcp", requireAuth, express.json({ limit: "1mb" }), async (req, res) => {
  const user = req.auth.extra.email;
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
});
app.all("/mcp", (_req, res) => res.status(405).set("Allow", "POST").json({ error: "Method not allowed" }));

const port = Number(env.PORT || 8080);
app.listen(port, () => console.log(`studio-schedule-mcp listening on port ${port} (${publicUrl.href}, auth state: ${authStateKind})`));
