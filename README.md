# Studio Schedule MCP

A private **Model Context Protocol (MCP)** server that lets a small beauty studio (makeup & hairstyling, Fortaleza, Brazil) manage its appointments by simply chatting with **ChatGPT** or **Claude**. Google Sheets is the database.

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
    AI -->|MCP tool call| S[Studio Schedule MCP<br/>Node.js]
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
    actor L as Owner
    participant AI as ChatGPT / Claude
    participant M as MCP server
    participant G as Google Sheets
    L->>AI: "Book Ana Saturday 2pm, makeup"
    AI->>M: create_appointment(date, start_time, ...)
    M->>M: validate key → user
    M->>G: read rows
    M->>M: overlap check (same professional, active status)
    alt conflict
        M-->>AI: error + conflicting appointment
        AI-->>L: "2pm is taken, 3:30pm is free"
    else free
        M->>G: append row (created_by, created_at)
        M-->>AI: AP-1A2B3C confirmed
        AI-->>L: "Done, Ana is booked"
    end
```

## Access control (internal use only)

This is an MVP for a single business, so access is restricted to named users with long random keys.

```mermaid
flowchart TD
    R[Incoming request] --> B{IP locked out?<br/>10 failures / 15 min}
    B -- yes --> X1[429]
    B -- no --> K{Key in path<br/>or Bearer header?}
    K -- no / unknown --> X2[401 + count failure]
    K -- valid --> U[Resolve user<br/>e.g. owner]
    U --> T[Run tool]
    T --> A[Audit log: user + tool<br/>no client data]
```

- Keys are configured as `user:key` pairs (`ACCESS_KEYS`), minimum 32 characters, compared in constant time.
- ChatGPT custom connectors only support OAuth or no auth, so the key goes in the URL path (`/mcp/<key>`). Clients that support headers use `Authorization: Bearer <key>`.
- Every row records `created_by` / `updated_by`, so you always know who booked what.
- Revoking someone = removing their pair from `ACCESS_KEYS` and redeploying.

## Architecture decisions

| Decision | Why |
|---|---|
| **Google Sheets as database** | The owner can open, filter and fix data herself. Zero cost, zero migration for an MVP. |
| **Stateless Streamable HTTP** | One server + transport per request: no session storage, scales to zero on Cloud Run. |
| **Business rules in `schedule.js`** | Pure functions, easy to unit-test, independent of storage. |
| **Pluggable store** | `memory` for tests, `sheets` for production; swapping to Postgres later only touches `store.js`. |
| **Soft cancel** | Cancelled rows stay as history for no-show / cancellation metrics. |

## Project structure

```text
src/
  server.js     HTTP entry point, auth, rate limiting
  mcp.js        MCP server and tool definitions (zod schemas)
  schedule.js   Scheduling rules: conflicts, free slots
  store.js      Google Sheets and in-memory storage
test/
  schedule.test.js   Unit tests for the rules
  server.test.js     End-to-end test with a real MCP client
docs/DEPLOY.md       Step-by-step deploy and client setup
```

## Run locally

```bash
npm install
npm test        # unit + end-to-end tests
npm run dev     # in-memory store, key = 40 zeros
```

Then point any MCP client (e.g. MCP Inspector) to `http://localhost:8080/mcp/0000000000000000000000000000000000000000`.

## Deploy

See [docs/DEPLOY.md](docs/DEPLOY.md) for Google Sheets setup, Cloud Run deploy and how to connect ChatGPT and Claude.

## Known limitations & roadmap

- [ ] Two simultaneous bookings for the same slot could both pass the check (acceptable at this volume; fix with a lock or a real DB).
- [ ] Keys in the URL can show up in hosting request logs: move to OAuth (Google sign-in with an email allowlist).
- [ ] Service catalog with default durations and prices.
- [ ] WhatsApp reminders the day before (via n8n).
- [ ] Reuse the same server from the studio's WhatsApp customer-service bot.

## License

MIT
