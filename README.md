# Studio Schedule MCP

A private **Model Context Protocol (MCP)** server that lets a small beauty studio (makeup & hairstyling, Fortaleza, Brazil) manage its appointments by simply chatting with **ChatGPT** or **Claude**. Google Sheets is the database and access is restricted to an allowlist of Google accounts.

> **Real-world case.** The studio owner had no central schedule: bookings lived in WhatsApp chats, notebooks and memory. Instead of forcing a new app on her, this project plugs scheduling into the AI assistant she already uses every day.

```text
"Book Ana on Saturday at 2pm, social makeup, 90 minutes, R$180"
→ checks for conflicts → writes the row to the spreadsheet → confirms with the appointment ID
```

---

## Why MCP?

MCP is an open standard that lets AI assistants call external tools. One server works in ChatGPT, Claude, Claude Code, Cursor and any other MCP client, so the business logic is written once.

```mermaid
flowchart LR
    U[Studio owner] -->|natural language| AI[ChatGPT / Claude]
    AI -->|MCP tool call + Bearer token| S[Studio Schedule MCP<br/>Node.js]
    S -->|read / write rows| G[(Google Sheets)]
    S -->|result text| AI
    AI -->|answer| U
```

## Tools exposed

| Tool | Type | What it does |
|---|---|---|
| `check_schedule` | read | Appointments of a day + free slots for a given service length |
| `search_appointments` | read | Find by client name, phone or date range |
| `create_appointment` | write | Adds an appointment, rejecting overlaps for the same professional |
| `reschedule_appointment` | write | Moves an appointment to a new date/time, re-checking conflicts |
| `cancel_appointment` | write | Soft-cancels (row is kept as history) |

Read tools carry `readOnlyHint`, so clients like ChatGPT know they are safe; write tools ask the user for confirmation.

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

The server implements the [MCP authorization spec](https://modelcontextprotocol.io/specification/latest/basic/authorization) (OAuth 2.1 with PKCE and dynamic client registration), so ChatGPT and Claude handle the login on their own. Identity is delegated to Google; only emails in `ALLOWED_EMAILS` get a token.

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
| Who can get in | Google-verified email must be in `ALLOWED_EMAILS` |
| Removing someone | Delete the email and redeploy: existing tokens are refused on the next request |
| Lost device or leaked token | `npm run revoke -- --user <email>` signs that person out everywhere within 30 s, no redeploy. Clients can also sign out a single login at `/revoke` (RFC 7009) |
| Stolen code | PKCE (S256) required; codes are short-lived (5 min) and single-use, even across restarts |
| Token reuse across apps | Tokens are bound to the client that requested them and to the `/mcp` audience |
| Brute force | Auth endpoints are rate-limited (MCP SDK) |
| Accountability | Every row records `created_by` / `updated_by` with the user's email |
| Emergency sign-out of everyone | Rotate `AUTH_SECRET` |

## Architecture decisions

| Decision | Why |
|---|---|
| **Google Sheets as database** | The owner can open, filter and fix data herself. Zero cost, zero migration for an MVP. |
| **Google Sign-In instead of API keys** | No secrets in URLs, per-person access, revocable by editing one variable. |
| **Stateless Streamable HTTP + JWTs** | No session or token storage; scales to zero on Cloud Run. |
| **Auth state in a hidden sheet tab** | Used codes and revocations must survive restarts. A tab in the existing sheet is free and needs no new setup; Firestore would be the next step for more than one instance (see `src/authState.js`). |
| **Business rules in `schedule.js`** | Pure functions, easy to unit-test, independent of storage. |
| **Pluggable store & identity** | In-memory store and fake Google login for tests; Sheets and real Google in production. |
| **Soft cancel** | Cancelled rows stay as history for no-show / cancellation metrics. |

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

```bash
npm install
npm test        # unit + end-to-end tests (fake Google login, in-memory store)
npm run dev     # local server on :8080, auto-signs in as dev@example.com
```

Test it with the MCP Inspector: `npx @modelcontextprotocol/inspector`, transport *Streamable HTTP*, URL `http://localhost:8080/mcp`.

## Deploy

See [docs/DEPLOY.md](docs/DEPLOY.md) for Google Cloud setup, Cloud Run deploy and how to connect ChatGPT and Claude.

## Known limitations & roadmap

- [ ] Two simultaneous bookings for the same slot could both pass the check (acceptable at this volume; fix with a lock or a real DB).
- [x] Single-use codes and revocations persist across restarts (hidden `_auth` tab).
- [x] Token revocation: `/revoke` endpoint and `npm run revoke`.
- [ ] Google Sheets has no transactions, so the code check is only atomic inside one instance: keep `--max-instances 1`, or move auth state to Firestore before scaling out.
- [ ] Service catalog with default durations and prices.
- [ ] WhatsApp reminders the day before (via n8n).
- [ ] Reuse the same server from the studio's WhatsApp customer-service bot.

## License

MIT
