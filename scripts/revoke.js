// Admin tool: sign someone out without waiting for their tokens to expire.
//
//   npm run revoke -- --user someone@example.com   # every login of this user, on every device
//   npm run revoke -- --grant <grant id>           # one login (the id is in the "Tokens issued" log line)
//
// Writes to the same place as the server: the hidden auth tab of SPREADSHEET_ID (or AUTH_STATE_FILE
// locally). Uses GOOGLE_SERVICE_ACCOUNT_JSON or Application Default Credentials.
// The person can sign in again afterwards; to block them for good, also remove them from ALLOWED_EMAILS.
import { parseArgs } from "node:util";
import { TTL } from "../src/auth.js";
import { createAuthStateFromEnv } from "../src/authStateFromEnv.js";

const usage = "Usage: npm run revoke -- --user <email> | --grant <grant id>";
let values;
try {
  ({ values } = parseArgs({ options: { user: { type: "string" }, grant: { type: "string" } } }));
} catch (e) {
  console.error(`${e.message}\n${usage}`);
  process.exit(1);
}
if (Boolean(values.user) === Boolean(values.grant)) {
  console.error(usage);
  process.exit(1);
}

const { kind, store } = createAuthStateFromEnv(process.env);
const expiresAt = Math.floor(Date.now() / 1000) + TTL.REFRESH_TTL;
if (values.user) {
  await store.put({ kind: "user", key: values.user, expiresAt });
  console.log(`Signed out ${values.user.toLowerCase()} on every device (auth state: ${kind}).`);
} else {
  await store.put({ kind: "grant", key: values.grant, expiresAt });
  console.log(`Revoked grant ${values.grant} (auth state: ${kind}).`);
}
