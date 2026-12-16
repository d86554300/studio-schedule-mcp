# Studio Schedule MCP

[![CI](https://github.com/d86554300/studio-schedule-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/d86554300/studio-schedule-mcp/actions/workflows/ci.yml)

A private **Model Context Protocol (MCP)** server that lets a small beauty studio (makeup & hairstyling, Fortaleza, Brazil) manage its appointments by chatting with **ChatGPT** or **Claude**, from a phone. Google Sheets is the database, and access is restricted to an allowlist of Google accounts.

> **Real-world case.** The studio owner had no central schedule: bookings lived in WhatsApp chats, notebooks and memory. She runs the business from her phone and already talks to an AI assistant every day. Instead of asking her to learn a new app, this project plugs scheduling into the assistant she already uses.

```text
"Book Ana on Saturday at 2pm, social makeup, 90 minutes, R$180"
→ checks for conflicts → writes the row to the spreadsheet → confirms with the appointment ID
```

**Status:** MVP, deployed on Google Cloud Run and tested end to end as a custom connector in Claude. Built to validate whether the owner adopts it before investing in anything bigger.

---

## Why MCP?

MCP is an open standard that lets AI assistants call external tools. One server works in ChatGPT, Claude, Claude Code, Cursor and any other MCP client, so the business logic is written once and the chat app does the language understanding.

```mermaid
flowchart LR
    U[Studio owner<br/>on her phone] -->|natural language| AI[ChatGPT / Claude]
    AI -->|MCP tool call + Bearer token| S[Studio Schedule MCP<br/>Node.js on Cloud Run]
    S -->|read / write rows| G[(Google Sheets)]
    S -->|result text| AI
    AI -->|answer| U
```

## Tools exposed

| Tool | Type | What it does |
|---|---|---|
| `check_schedule` | read | Appointments of a day + free start times for a given service length |
| `search_appointments` | read | Find by client name, phone or date range (up to 100 results) |
| `create_appointment` | write | Adds an appointment, rejecting overlaps for the same professional |
| `reschedule_appointment` | write | Moves an appointment to a new date/time, re-checking conflicts |
| `cancel_appointment` | write | Soft-cancels: the row is kept as history, with the reason in the notes |

Inputs are validated with zod schemas (`YYYY-MM-DD` dates, 24h `HH:MM` times, 15 to 600 minute durations). Read tools carry `readOnlyHint` and `cancel_appointment` carries `destructiveHint`, so clients such as ChatGPT and Claude can run reads freely and ask the user before a write.

## How a booking flows

```mermaid
sequenceDiagram
    actor O as Owner
    participant AI as ChatGPT / Claude
    participant M as MCP server
    participant G as Google Sheets
    O->>AI: "Book Ana Saturday 2pm, makeup"
    AI->>M: create_appointment(date, start_time, ...)
    M->>M: verify token → user email
    M->>G: read rows
    M->>M: overlap check (same professional, active status)
    alt conflict
        M-->>AI: error + conflicting appointment
        AI-->>O: "2pm is taken, 3:30pm is free"
    else free
        M->>G: append row (created_by = email)
        M-->>AI: AP-1A2B3C confirmed
        AI-->>O: "Done, Ana is booked"
    end
```

## Authentication: Sign in with Google + allowlist

The server implements the [MCP authorization spec](https://modelcontextprotocol.io/specification/latest/basic/authorization) (OAuth 2.1 with PKCE and dynamic client registration), so ChatGPT and Claude run the login on their own. Identity is delegated to Google; only emails in `ALLOWED_EMAILS` get a token.

```mermaid
sequenceDiagram
    actor U as User
    participant C as ChatGPT / Claude
    participant M as MCP server
    participant G as Google
    C->>M: POST /mcp (no token)
    M-->>C: 401 + where to find auth metadata
    C->>M: discover metadata, POST /register
    C->>M: GET /authorize (PKCE challenge)
    M-->>U: redirect to Google Sign-In
    U->>G: chooses account
    G-->>M: /oauth/google/callback
    M->>M: verify ID token, email in allowlist?
    alt not allowed
        M-->>C: access_denied
    else allowed
        M-->>C: authorization code
        C->>M: POST /token (code + PKCE verifier)
        M-->>C: access token (1h) + refresh token (30d)
        C->>M: POST /mcp with Bearer token
    end
```

**Stateless tokens, tiny persistent state.** Client registrations, authorization codes and tokens are all signed JWTs (HS256, `AUTH_SECRET`), so nothing is stored per token. This fits scale-to-zero hosting like Cloud Run, where memory is lost between requests. The few facts a JWT can't carry live in a hidden `_auth` tab of the same spreadsheet: authorization codes already used, revoked logins and per-user sign-outs. It survives restarts and deploys, costs nothing, and needs no new cloud service.

| Concern | How it is handled |
|---|---|
| Who can get in | Google-verified email must be in `ALLOWED_EMAILS` (plus test users on the Google consent screen, see [DEPLOY](docs/DEPLOY.md)) |
| Removing someone | Delete the email and redeploy: the allowlist is checked on every request, so existing tokens stop working at once |
| Lost device or leaked token | `npm run revoke -- --user <email>` signs that person out everywhere within 30 s, no redeploy. Clients can also sign out a single login at `/revoke` (RFC 7009) |
| Stolen code | PKCE (S256) required; codes are short-lived (5 min) and single-use, even across restarts |
| Token reuse across apps | Tokens are bound to the client that requested them and to the `/mcp` audience |
| Brute force | Auth endpoints are rate-limited (MCP SDK) |
| Accountability | Every row records `created_by` / `updated_by` with the user's email |
| Emergency sign-out of everyone | Rotate `AUTH_SECRET` |

## Data and privacy

- The spreadsheet holds client names and phone numbers. It is private and shared only with the service account and the owner.
- The hidden `_auth` tab holds only login ids, the emails of signed-out users and timestamps, never a token.
- The server logs who called which tool and when (`user`, `method`, `tool`), never client data.
- No secrets live in the repository: real values go in environment variables and Google Secret Manager. `.env.example` lists the names only.

## Architecture decisions

| Decision | Why |
|---|---|
| **Google Sheets as database** | The owner can open, filter and fix data herself. Zero cost, zero migration for an MVP. |
| **Google Sign-In instead of API keys** | No secrets in URLs, per-person access, revocable by editing one variable. |
| **Stateless Streamable HTTP + JWTs** | No session or token storage; scales to zero on Cloud Run. |
| **Auth state in a hidden sheet tab** | Used codes and revocations must survive restarts. A tab in the existing sheet is free and needs no new setup; Firestore would be the next step for more than one instance (see `src/authState.js`). |
| **Business rules in `schedule.js`** | Pure functions, easy to unit-test, independent of storage. |
| **Pluggable store & identity** | In-memory store and fake Google login for tests; Sheets and real Google in production. |
| **Soft cancel** | Cancelled rows stay as history for no-show and cancellation metrics. |

## Project structure

```text
src/
  server.js     HTTP entry point: OAuth routes + protected /mcp endpoint
  auth.js       OAuth provider: Google Sign-In, allowlist, JWTs, revocation
  authState.js  Used codes and revoked logins: Sheets tab, file (local) or memory (tests)
  mcp.js        MCP server and tool definitions (zod schemas)
  schedule.js   Scheduling rules: conflicts, free slots
  store.js      Google Sheets and in-memory storage
test/
  schedule.test.js   Unit tests for the rules
  authState.test.js  Same contract tests for every auth state backend
  server.test.js     End-to-end: full OAuth flow, tool calls, restart and revocation
scripts/revoke.js    Admin tool: sign a user or one login out
docs/DEPLOY.md       Step-by-step deploy and client setup
```

## Run locally

Requires Node.js 20 or newer.

```bash
npm install
npm test        # unit + end-to-end tests (fake Google login, in-memory store)
npm run dev     # local server on :8080, auto-signs in as dev@example.com
```

Test it with the MCP Inspector: `npx @modelcontextprotocol/inspector`, transport *Streamable HTTP*, URL `http://localhost:8080/mcp`.

`npm run dev` uses an in-memory store and a fake login (`TEST_LOGIN_EMAIL`). The server refuses to start with the fake login when `NODE_ENV=production`.

CI runs `npm test` on every push and pull request (GitHub Actions).

## Configuration

All settings are environment variables. See [`.env.example`](.env.example) for the template; never commit real values.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `PUBLIC_URL` | yes | | Public HTTPS URL of the service, no trailing path |
| `GOOGLE_CLIENT_ID` | yes | | OAuth client (Web application) for Google Sign-In |
| `GOOGLE_CLIENT_SECRET` | yes (secret) | | Secret of that OAuth client |
| `ALLOWED_EMAILS` | yes | | Google accounts that may sign in, separated by `,` or `;` |
| `AUTH_SECRET` | yes (secret) | | JWT signing key, at least 32 characters. Changing it signs everyone out |
| `SPREADSHEET_ID` | yes | | ID of the Google Sheet |
| `SHEET_TAB` | no | `Schedule` | Tab name inside the spreadsheet |
| `AUTH_SHEET_TAB` | no | `_auth` | Hidden tab for used login codes and revocations, created on first use |
| `AUTH_STATE_FILE` | no | | Local development only: keep auth state in this file instead of the sheet |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | no (secret) | | Service account key, raw or base64. Leave empty on Cloud Run |
| `STUDIO_TZ` | no | `America/Fortaleza` | Studio time zone |
| `OPENING_TIME` / `CLOSING_TIME` | no | `08:00` / `20:00` | Business hours used for free slots |
| `SLOT_STEP_MIN` | no | `30` | Granularity of suggested start times |
| `DEFAULT_PROFESSIONAL` | no | `Owner` | Professional used when none is given |
| `TRUST_PROXY_HOPS` | no | `1` | Reverse proxies in front of the app (Cloud Run = 1), used for rate limiting |

## Deploy

See [docs/DEPLOY.md](docs/DEPLOY.md) for Google Cloud setup, the Cloud Run deploy and how to connect ChatGPT and Claude.

```mermaid
flowchart LR
    A[Spreadsheet] --> B[GCP project]
    B --> C[Service account]
    C --> D[Google Sign-In client]
    D --> E[Cloud Run]
    E --> F[Connect ChatGPT / Claude]
```

## Running cost: staying in the free tier

The goal is to run this for **R$0 a month**. A studio makes a few dozen tool calls a day, far below Google Cloud's always-free limits (as listed by Google in December 2026):

| Service | Free per month | This project's use |
|---|---|---|
| Cloud Run (request-based billing) | 2 million requests, 180,000 vCPU-seconds, 360,000 GB-seconds | A few thousand short requests |
| Cloud Build (`gcloud run deploy --source`) | 2,500 build-minutes (`e2-standard-2`) | A couple of minutes per deploy |
| Artifact Registry | 0.5 GB storage | One small Node image per deploy |
| Secret Manager | 6 active secret versions, 10,000 accesses | 2 secrets |
| Google Sheets API | No charge, quota-limited | Well within quota |

Things that keep it free:

- Keep the default **request-based billing** and **minimum instances = 0** (scale to zero). Do not set `--min-instances`.
- Keep `--max-instances 1`: it caps cost and keeps single-use codes reliable.
- Delete old images in Artifact Registry now and then, since every deploy adds one.
- Disable old secret versions after rotating `AUTH_SECRET`, so you stay under 6 active versions.
- Set a **budget alert** (for example R$5) on the billing account, so any surprise shows up early.

The free tier is counted per billing account, so other projects on the same account share it. Free-tier limits can change; check Google's [free features page](https://docs.cloud.google.com/free/docs/free-cloud-features) before relying on these numbers.

## Known limitations & roadmap

- [ ] Two simultaneous bookings for the same slot could both pass the check (acceptable at this volume; fix with a lock or a real DB).
- [x] Single-use codes and revocations persist across restarts (hidden `_auth` tab).
- [x] Token revocation: `/revoke` endpoint and `npm run revoke`.
- [ ] Google Sheets has no transactions, so the code check is only atomic inside one instance: keep `--max-instances 1`, or move auth state to Firestore before scaling out.
- [ ] Every call reads the whole sheet; fine for thousands of rows, not for years of history.
- [ ] ChatGPT write actions depend on the user's plan and feature rollout; Claude works today.
- [ ] Service catalog with default durations and prices.
- [ ] WhatsApp reminders the day before (via n8n).
- [ ] Reuse the same server from the studio's WhatsApp customer-service bot.

## License

MIT
