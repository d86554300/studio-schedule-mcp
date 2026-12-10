// OAuth 2.1 authorization server for MCP clients, delegating identity to Google Sign-In.
//
// Fully stateless (fits scale-to-zero hosting): client registrations, authorization codes,
// access tokens and refresh tokens are all signed JWTs. Only emails in the allowlist get in.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { OAuth2Client } from "google-auth-library";
import { InvalidGrantError, InvalidTokenError, InvalidRequestError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 30 * 24 * 60 * 60; // 30 days
const CODE_TTL = 5 * 60; // 5 minutes
const LOGIN_TTL = 10 * 60; // 10 minutes to finish the Google login

const sha256 = (s) => createHash("sha256").update(s).digest("base64url");

export function createAuth({ secret, publicUrl, allowedEmails, identity }) {
  if (!secret || secret.length < 32) throw new Error("AUTH_SECRET must have at least 32 characters");
  const key = new TextEncoder().encode(secret);
  const issuer = publicUrl.href;
  const mcpUrl = new URL("/mcp", publicUrl).href;
  const callbackUrl = new URL("/oauth/google/callback", publicUrl).href;
  const allowed = new Set(allowedEmails.map((e) => e.trim().toLowerCase()).filter(Boolean));
  const usedCodes = new Map(); // best-effort single-use codes (per instance)

  const sign = (payload, ttl) =>
    new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setIssuer(issuer).setIssuedAt().setExpirationTime(`${ttl}s`).sign(key);

  async function verify(token, typ) {
    try {
      const { payload } = await jwtVerify(token, key, { issuer, algorithms: ["HS256"] });
      if (payload.typ !== typ) throw new Error("wrong token type");
      return payload;
    } catch {
      return null;
    }
  }

  const isAllowed = (email) => allowed.has((email || "").toLowerCase());

  async function issueTokens({ email, cid }) {
    const access_token = await sign({ typ: "access", sub: email, cid, aud: mcpUrl }, ACCESS_TTL);
    const refresh_token = await sign({ typ: "refresh", sub: email, cid, jti: randomUUID() }, REFRESH_TTL);
    return { access_token, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token };
  }

  // Client registration (RFC 7591) without a database: the client_id is a signed JWT carrying
  // the client's metadata, and the client_secret is derived from it with an HMAC.
  const secretFor = (clientId) => createHmac("sha256", key).update(clientId).digest("base64url");

  const clientsStore = {
    async getClient(clientId) {
      const meta = await verify(clientId, "client");
      if (!meta) return undefined;
      const { typ, iss, iat, exp, jti, ...client } = meta;
      return {
        ...client,
        client_id: clientId,
        ...(client.token_endpoint_auth_method === "none" ? {} : { client_secret: secretFor(clientId) }),
      };
    },
    async registerClient(info) {
      const { client_id, client_secret, client_secret_expires_at, ...meta } = info;
      const id = await sign({ ...meta, typ: "client", jti: randomUUID() }, 10 * 365 * 24 * 60 * 60);
      const isPublic = meta.token_endpoint_auth_method === "none";
      return {
        ...meta,
        client_id: id,
        ...(isPublic ? {} : { client_secret: secretFor(id), client_secret_expires_at: 0 }),
      };
    },
  };

  const provider = {
    clientsStore,

    // Step 1: the MCP client sends the user here; we park the request in a signed state and go to Google.
    async authorize(client, params, res) {
      if (params.resource && params.resource.href.replace(/\/$/, "") !== mcpUrl) {
        throw new InvalidRequestError("Unknown resource");
      }
      const login = await sign(
        {
          typ: "login",
          cid: sha256(client.client_id),
          redirect_uri: params.redirectUri,
          code_challenge: params.codeChallenge,
          client_state: params.state ?? null,
        },
        LOGIN_TTL
      );
      res.redirect(302, identity.authUrl({ state: login, redirectUri: callbackUrl }));
    },

    async challengeForAuthorizationCode(client, code) {
      const c = await verify(code, "code");
      if (!c || c.cid !== sha256(client.client_id)) throw new InvalidGrantError("Invalid authorization code");
      return c.code_challenge;
    },

    async exchangeAuthorizationCode(client, code, _verifier, redirectUri) {
      const c = await verify(code, "code");
      if (!c || c.cid !== sha256(client.client_id)) throw new InvalidGrantError("Invalid authorization code");
      if (redirectUri && redirectUri !== c.redirect_uri) throw new InvalidGrantError("redirect_uri mismatch");
      if (usedCodes.has(c.jti)) throw new InvalidGrantError("Authorization code already used");
      usedCodes.set(c.jti, c.exp);
      for (const [jti, exp] of usedCodes) if (exp * 1000 < Date.now()) usedCodes.delete(jti);
      if (!isAllowed(c.sub)) throw new InvalidGrantError("User is not allowed");
      return issueTokens({ email: c.sub, cid: c.cid });
    },

    // Refresh re-checks the allowlist, so removing an email cuts access within one hour.
    async exchangeRefreshToken(client, refreshToken) {
      const r = await verify(refreshToken, "refresh");
      if (!r || r.cid !== sha256(client.client_id)) throw new InvalidGrantError("Invalid refresh token");
      if (!isAllowed(r.sub)) throw new InvalidGrantError("User is not allowed");
      return issueTokens({ email: r.sub, cid: r.cid });
    },

    async verifyAccessToken(token) {
      const a = await verify(token, "access");
      if (!a || a.aud !== mcpUrl) throw new InvalidTokenError("Invalid access token");
      if (!isAllowed(a.sub)) throw new InvalidTokenError("User is not allowed");
      return {
        token,
        clientId: a.cid,
        scopes: [],
        expiresAt: a.exp,
        resource: new URL(mcpUrl),
        extra: { email: a.sub },
      };
    },
  };

  // Step 2: Google sends the user back here. Check who they are, then hand an authorization code
  // back to the MCP client (ChatGPT / Claude), which exchanges it at /token.
  async function googleCallback(req, res) {
    const login = await verify(String(req.query.state || ""), "login");
    if (!login) return res.status(400).send("Login expired or invalid. Please start again from your AI app.");

    const back = (params) => {
      const url = new URL(login.redirect_uri);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      if (login.client_state) url.searchParams.set("state", login.client_state);
      return res.redirect(302, url.href);
    };

    if (req.query.error) return back({ error: "access_denied", error_description: "Google sign-in was cancelled" });

    let person;
    try {
      person = await identity.exchange({ code: String(req.query.code || ""), redirectUri: callbackUrl });
    } catch (e) {
      console.error("Google sign-in failed:", e.message);
      return back({ error: "server_error", error_description: "Google sign-in failed" });
    }
    if (!person.emailVerified || !isAllowed(person.email)) {
      console.warn(`Denied sign-in for ${person.email}`);
      return back({ error: "access_denied", error_description: "This Google account is not allowed" });
    }

    const code = await sign(
      {
        typ: "code",
        jti: randomUUID(),
        sub: person.email.toLowerCase(),
        cid: login.cid,
        redirect_uri: login.redirect_uri,
        code_challenge: login.code_challenge,
      },
      CODE_TTL
    );
    console.log(`Signed in: ${person.email}`);
    back({ code });
  }

  return { provider, googleCallback, mcpUrl: new URL(mcpUrl) };
}

/** Real Google Sign-In (OpenID Connect). */
export function googleIdentity({ clientId, clientSecret }) {
  const oauth = new OAuth2Client({ clientId, clientSecret });
  return {
    authUrl: ({ state, redirectUri }) =>
      oauth.generateAuthUrl({ redirect_uri: redirectUri, scope: ["openid", "email"], state, prompt: "select_account" }),
    async exchange({ code, redirectUri }) {
      const { tokens } = await oauth.getToken({ code, redirect_uri: redirectUri });
      const ticket = await oauth.verifyIdToken({ idToken: tokens.id_token, audience: clientId });
      const p = ticket.getPayload();
      return { email: p.email, emailVerified: p.email_verified === true };
    },
  };
}

/** Fake identity provider for automated tests: "logs in" as the email passed in TEST_LOGIN_EMAIL. */
export function fakeIdentity({ email }) {
  return {
    authUrl: ({ state, redirectUri }) => `${redirectUri}?code=fake&state=${encodeURIComponent(state)}`,
    async exchange() {
      return { email, emailVerified: true };
    },
  };
}
