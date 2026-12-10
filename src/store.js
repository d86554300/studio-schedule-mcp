// Appointment storage: Google Sheets (production) or in-memory (local tests).
import { google } from "googleapis";

export const COLUMNS = [
  "id",
  "date",
  "start_time",
  "end_time",
  "client",
  "phone",
  "service",
  "professional",
  "price",
  "status",
  "notes",
  "created_by",
  "created_at",
  "updated_by",
  "updated_at",
];

const columnLetter = (n) => String.fromCharCode("A".charCodeAt(0) + n - 1);
const LAST_COL = columnLetter(COLUMNS.length);

function rowToObject(row) {
  const obj = {};
  COLUMNS.forEach((c, i) => (obj[c] = row[i] ?? ""));
  return obj;
}
const objectToRow = (obj) => COLUMNS.map((c) => obj[c] ?? "");

// ---------- Google Sheets ----------
export function createSheetsStore({ spreadsheetId, tab, credentials }) {
  const auth = new google.auth.GoogleAuth({
    credentials, // when undefined, falls back to Application Default Credentials (e.g. Cloud Run)
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  const sheets = google.sheets({ version: "v4", auth });
  let headerReady = false;

  async function ensureHeader() {
    if (headerReady) return;
    const r = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!A1:${LAST_COL}1` });
    const current = r.data.values?.[0] ?? [];
    if (current.join("|") !== COLUMNS.join("|")) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${tab}!A1:${LAST_COL}1`,
        valueInputOption: "RAW",
        requestBody: { values: [COLUMNS] },
      });
    }
    headerReady = true;
  }

  return {
    async list() {
      await ensureHeader();
      const r = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!A2:${LAST_COL}` });
      return (r.data.values ?? []).filter((row) => row[0]).map(rowToObject);
    },
    async insert(appt) {
      await ensureHeader();
      await sheets.spreadsheets.values.append({
        spreadsheetId,
        range: `${tab}!A:${LAST_COL}`,
        valueInputOption: "RAW",
        insertDataOption: "INSERT_ROWS",
        requestBody: { values: [objectToRow(appt)] },
      });
      return appt;
    },
    async update(id, fields) {
      await ensureHeader();
      const ids = await sheets.spreadsheets.values.get({ spreadsheetId, range: `${tab}!A2:A` });
      const idx = (ids.data.values ?? []).findIndex((row) => row[0] === id);
      if (idx === -1) return null;
      const rowNum = idx + 2;
      const range = `${tab}!A${rowNum}:${LAST_COL}${rowNum}`;
      const current = await sheets.spreadsheets.values.get({ spreadsheetId, range });
      const updated = { ...rowToObject(current.data.values?.[0] ?? []), ...fields };
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range,
        valueInputOption: "RAW",
        requestBody: { values: [objectToRow(updated)] },
      });
      return updated;
    },
  };
}

// ---------- In-memory (tests only) ----------
export function createMemoryStore() {
  const rows = [];
  return {
    async list() {
      return rows.map((r) => ({ ...r }));
    },
    async insert(appt) {
      rows.push({ ...appt });
      return appt;
    },
    async update(id, fields) {
      const i = rows.findIndex((r) => r.id === id);
      if (i === -1) return null;
      rows[i] = { ...rows[i], ...fields };
      return { ...rows[i] };
    },
  };
}
