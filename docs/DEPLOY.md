# Deploy guide

```mermaid
flowchart LR
    A[1. Spreadsheet] --> B[2. Service account]
    B --> C[3. Access keys]
    C --> D[4. Cloud Run]
    D --> E[5. Connect ChatGPT / Claude]
```

## 1. Create the spreadsheet

1. Create a new Google Sheet and rename the first tab to `Schedule`.
2. Copy the ID from the URL: `docs.google.com/spreadsheets/d/<SPREADSHEET_ID>/edit`.
3. You don't need to add headers: the server writes them on first use.

## 2. Create a Google service account

1. In Google Cloud Console, create (or pick) a project and enable the **Google Sheets API**.
2. Go to *IAM & Admin → Service Accounts → Create*. No roles needed.
3. Share the spreadsheet with the service account email (`...@...iam.gserviceaccount.com`) as **Editor**.

On Cloud Run you can run the service *as* this account and skip key files entirely (recommended). For other hosts, create a JSON key and pass it base64-encoded in `GOOGLE_SERVICE_ACCOUNT_JSON`.

## 3. Generate access keys

One key per person:

```bash
openssl rand -hex 32   # owner
openssl rand -hex 32   # leonardo
```

`ACCESS_KEYS=owner:<key1>,leonardo:<key2>`

## 4. Deploy to Cloud Run

```bash
gcloud run deploy studio-schedule-mcp \
  --source . \
  --region southamerica-east1 \
  --allow-unauthenticated \
  --service-account <SERVICE_ACCOUNT_EMAIL> \
  --set-env-vars SPREADSHEET_ID=<ID>,SHEET_TAB=Schedule,DEFAULT_PROFESSIONAL=Owner \
  --set-secrets ACCESS_KEYS=studio-access-keys:latest
```

- `--allow-unauthenticated` is needed because ChatGPT can't send Google IAM tokens; the app enforces its own keys.
- Store `ACCESS_KEYS` in Secret Manager (`studio-access-keys`) instead of plain env vars.
- Check it's alive: `curl https://<service-url>/health`.

Any Docker host (Render, Railway, Fly.io) also works with the included `Dockerfile`.

## 5. Connect the AI clients

### ChatGPT (web, Plus/Pro or higher)

1. *Settings → Apps → Advanced settings →* turn on **Developer mode**.
2. Go to *Plugins → + → Add custom MCP server*.
3. URL: `https://<service-url>/mcp/<owner-key>` · Authentication: **No authentication** (the key in the URL is the credential).
4. In a chat, type `@` and pick the app.

> Write actions on Plus/Pro may vary by plan and rollout. Test `create_appointment` right after connecting.

### Claude

- **claude.ai / mobile:** *Settings → Connectors → Add custom connector* with `https://<service-url>/mcp/<leonardo-key>`.
- **Claude Code:**

```bash
claude mcp add --transport http studio-schedule https://<service-url>/mcp \
  --header "Authorization: Bearer <leonardo-key>"
```

## Back-filling existing appointments

Paste the existing bookings (notes, WhatsApp messages, screenshots) into the chat and ask:

> "Register all of these appointments in the schedule. Skip and list any that conflict."

The assistant calls `create_appointment` for each one, with the same conflict checks.
