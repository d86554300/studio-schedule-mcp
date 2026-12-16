// Picks the auth state backend from environment variables. Shared by the server and the
// revoke script, so both always read and write the same place.
import { createFileAuthStateStore, createMemoryAuthStateStore, createSheetsAuthStateStore } from "./authState.js";
import { readCredentials } from "./credentials.js";

export function createAuthStateFromEnv(env) {
  if (env.AUTH_STATE_FILE) {
    if (env.NODE_ENV === "production") {
      console.warn("AUTH_STATE_FILE is for local use: on Cloud Run the disk is lost on every restart.");
    }
    return { kind: "file", store: createFileAuthStateStore({ path: env.AUTH_STATE_FILE }) };
  }
  if (env.STORE === "memory") return { kind: "memory", store: createMemoryAuthStateStore() };
  if (!env.SPREADSHEET_ID) throw new Error("Missing SPREADSHEET_ID (or set AUTH_STATE_FILE for local use)");
  return {
    kind: "sheets",
    store: createSheetsAuthStateStore({
      spreadsheetId: env.SPREADSHEET_ID,
      tab: env.AUTH_SHEET_TAB || "_auth",
      credentials: readCredentials(env),
    }),
  };
}
