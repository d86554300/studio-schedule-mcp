# Deploy guide

```mermaid
flowchart LR
    A[1. Spreadsheet] --> B[2. Google Cloud project]
    B --> C[3. Service account]
    C --> D[4. Google Sign-In client]
    D --> E[5. Cloud Run]
    E --> F[6. Connect ChatGPT / Claude]
```

## 1. Create the spreadsheet

1. Create a new Google Sheet and rename the first tab to `Schedule`.
2. Copy the ID from the URL: `docs.google.com/spreadsheets/d/<SPREADSHEET_ID>/edit`.
3. No need to add headers: the server writes them on first use.

## 2. Google Cloud project

Create (or pick) a project and enable the **Google Sheets API** and **Cloud Run API**.

## 3. Service account (spreadsheet access)

1. *IAM & Admin → Service Accounts → Create*. No roles needed.
2. Share the spreadsheet with the service account email (`...@...iam.gserviceaccount.com`) as **Editor**.

On Cloud Run the service runs *as* this account, so no key file is needed.

## 4. Google Sign-In client (user login)

1. *APIs & Services → OAuth consent screen*: user type **External**, app name "Studio Schedule", scopes `openid` and `email`.
2. Keep the app in **Testing** mode and add the allowed people as **test users**. This is a second gate on top of `ALLOWED_EMAILS`.
3. *Credentials → Create credentials → OAuth client ID → Web application*.
4. Authorized redirect URI: `https://<service-url>/oauth/google/callback`. You'll know the service URL after the first deploy; deploy once, then come back and add it.
5. Copy the client ID and client secret.

```mermaid
flowchart LR
    subgraph G1["Gate 1: Google"]
        T[Test users on the consent screen]
    end
    subgraph G2["Gate 2: this server"]
        A[ALLOWED_EMAILS]
    end
    U[Person signs in] --> T --> A --> OK[Access to the schedule]
```

## 5. Deploy to Cloud Run

Store secrets in Secret Manager:

```bash
openssl rand -hex 32 | gcloud secrets create studio-auth-secret --data-file=-
printf '%s' '<GOOGLE_CLIENT_SECRET>' | gcloud secrets create studio-google-client-secret --data-file=-
```

Deploy:

```bash
gcloud run deploy studio-schedule-mcp \
  --source . \
  --region southamerica-east1 \
  --allow-unauthenticated \
  --max-instances 1 \
  --service-account <SERVICE_ACCOUNT_EMAIL> \
  --set-env-vars NODE_ENV=production,PUBLIC_URL=https://<service-url>,SPREADSHEET_ID=<ID>,SHEET_TAB=Schedule,GOOGLE_CLIENT_ID=<CLIENT_ID>,ALLOWED_EMAILS=owner@example.com;dev@example.com,DEFAULT_PROFESSIONAL=Owner \
  --set-secrets AUTH_SECRET=studio-auth-secret:latest,GOOGLE_CLIENT_SECRET=studio-google-client-secret:latest
```

- `ALLOWED_EMAILS` accepts `,` or `;` as separator; use `;` inside the `gcloud` flag, since `gcloud` itself splits on commas.
- `--allow-unauthenticated` is required because ChatGPT and Claude can't send Google IAM tokens; the app enforces its own OAuth.
- `--max-instances 1` keeps single-use authorization codes reliable: the hidden `_auth` tab survives restarts, but Google Sheets has no transactions, so two instances could both accept the same code in the same instant (see README roadmap).
- On first sign-in the server adds a hidden `_auth` tab to the spreadsheet for used login codes and revocations. The service account already has Editor access, so there is nothing to set up. Don't edit or delete it unless you mean to sign someone out (see below).
- Check it's alive: `curl https://<service-url>/health` and `curl https://<service-url>/.well-known/oauth-authorization-server`.

Any Docker host (Render, Railway, Fly.io) also works with the included `Dockerfile`.

## 6. Connect the AI clients

### ChatGPT (web)

1. *Settings → Apps → Advanced settings →* turn on **Developer mode**.
2. *Plugins → + → Add custom MCP server*.
3. URL: `https://<service-url>/mcp` · Authentication: **OAuth**.
4. ChatGPT opens the Google login. Sign in with an allowed account.
5. In a chat, type `@` and pick the app.

> Write actions on Plus/Pro may vary by plan and rollout. Test `create_appointment` right after connecting.

### Claude

- **claude.ai / mobile:** *Settings → Connectors → Add custom connector* with `https://<service-url>/mcp`, then *Connect* and sign in with Google.
- **Claude Code:**

```bash
claude mcp add --transport http studio-schedule https://<service-url>/mcp
# then run /mcp inside Claude Code and choose "Authenticate"
```

## Managing access

| Task | How |
|---|---|
| Give someone access | Add their email to `ALLOWED_EMAILS` (and as a test user on the consent screen), then deploy |
| Remove someone | Remove their email and deploy the new revision; their token stops working on the next request |
| Sign someone out now (lost phone, leaked token) | `npm run revoke -- --user <email>` (see below). Takes effect within 30 seconds, no deploy. They can sign in again; also remove the email to block them for good |
| Sign out one login only | `npm run revoke -- --grant <id>`, with the grant id from the `Tokens issued: <email> grant=<id>` line in the Cloud Run logs |
| Sign everyone out | Add a new version of `studio-auth-secret` and redeploy |

### Running the revoke script

Run it from your computer, with the same spreadsheet the service uses:

```bash
gcloud auth application-default login --scopes=https://www.googleapis.com/auth/cloud-platform,https://www.googleapis.com/auth/spreadsheets
gcloud auth application-default set-quota-project <PROJECT_ID>
SPREADSHEET_ID=<ID> npm run revoke -- --user someone@example.com
```

Your own Google account needs edit access to the spreadsheet (as the owner, it has). No script at hand? Add a row to the hidden `_auth` tab by hand: `user` | `someone@example.com` | the current time in ISO format (e.g. `2026-12-12T18:00:00Z`) | empty.

## Back-filling existing appointments

Paste the existing bookings (notes, WhatsApp messages, screenshots) into the chat and ask:

> "Register all of these appointments in the schedule. Skip and list any that conflict."

The assistant calls `create_appointment` for each one, with the same conflict checks.
