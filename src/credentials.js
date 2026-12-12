// Service account JSON from the environment (raw or base64). Undefined = Application Default
// Credentials, e.g. the service's own identity on Cloud Run.
export function readCredentials(env) {
  const raw = env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!raw) return undefined;
  const json = raw.trim().startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  return JSON.parse(json);
}
