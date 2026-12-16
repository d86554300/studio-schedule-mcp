// Auth state that must survive restarts: used authorization codes, revoked logins ("grants")
// and per-user sign-out cutoffs. Tokens stay stateless JWTs; this store only keeps the few
// facts a JWT cannot carry by itself ("this code was already used", "this login was revoked").
//
// Every record is { kind, key, createdAt, expiresAt } with times in epoch seconds:
//   - kind "code":  key = authorization code jti. Present = code already used (replay protection).
//   - kind "grant": key = grant id of one login (one device/app). Present = revoked.
//   - kind "user":  key = lower-cased email. Tokens issued at or before createdAt are revoked.
// Records expire once every token they could affect has expired, so the store stays small.
// Only ids, emails and timestamps are stored, never a token itself.
//
// Backends share one small interface (AuthStateStore):
//   get(kind, key)       -> newest live record or undefined
//   put(record)          -> add a record
//   addIfAbsent(record)  -> add only if no live record with the same kind+key; true if added
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { google } from "googleapis";

export const KINDS = ["code", "grant", "user"];
const nowSeconds = () => Math.floor(Date.now() / 1000);

function normalize({ kind, key, createdAt, expiresAt }) {
  if (!KINDS.includes(kind)) throw new Error(`Unknown auth record kind: ${kind}`);
  if (!key) throw new Error("Auth record needs a key");
  return {
    kind,
    key: kind === "user" ? String(key).trim().toLowerCase() : String(key),
    createdAt: Number.isFinite(createdAt) ? createdAt : nowSeconds(),
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : null, // null = never expires
  };
}

const isLive = (r, now) => r.expiresAt === null || r.expiresAt > now;

function newest(records, kind, key, now) {
  const k = kind === "user" ? String(key).trim().toLowerCase() : String(key);
  let found;
  for (const r of records) {
    if (r.kind === kind && r.key === k && isLive(r, now) && (!found || r.createdAt >= found.createdAt)) found = r;
  }
  return found;
}

/** Serializes async work, so a check-then-write cannot interleave with another one in this process. */
function createMutex() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.catch(() => {});
    return run;
  };
}

// ---------- In-memory (tests only: lost on restart) ----------
export function createMemoryAuthStateStore({ now = nowSeconds } = {}) {
  let records = [];
  const prune = () => (records = records.filter((r) => isLive(r, now())));
  return {
    async get(kind, key) {
      return newest(records, kind, key, now());
    },
    async put(record) {
      prune();
      records.push(normalize(record));
    },
    // No await between the check and the push, so this is atomic in a single process.
    async addIfAbsent(record) {
      const r = normalize(record);
      if (newest(records, r.kind, r.key, now())) return false;
      prune();
      records.push(r);
      return true;
    },
  };
}

// ---------- JSON-lines file (local dev and end-to-end tests) ----------
// Survives a process restart. Not for Cloud Run: its disk is in memory and per instance.
// Re-reads the file when another process (e.g. the revoke script) changed it.
export function createFileAuthStateStore({ path, now = nowSeconds }) {
  let records = [];
  let mtime = -1;

  function load() {
    if (!existsSync(path)) {
      records = [];
      mtime = -1;
      return;
    }
    const stat = statSync(path);
    if (stat.mtimeMs === mtime) return;
    const parsed = [];
    for (const line of readFileSync(path, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        parsed.push(normalize(JSON.parse(line)));
      } catch {
        // skip a corrupt line instead of failing every login
      }
    }
    records = parsed.filter((r) => isLive(r, now()));
    if (records.length < parsed.length) {
      // Drop expired lines: write a temp file, then rename (atomic on the same disk).
      writeFileSync(`${path}.tmp`, records.map((r) => JSON.stringify(r) + "\n").join(""));
      renameSync(`${path}.tmp`, path);
    }
    mtime = statSync(path).mtimeMs;
  }

  function append(r) {
    appendFileSync(path, JSON.stringify(r) + "\n");
    records.push(r);
    mtime = statSync(path).mtimeMs;
  }

  // All file calls are synchronous, so check-then-append cannot interleave inside this process.
  return {
    async get(kind, key) {
      load();
      return newest(records, kind, key, now());
    },
    async put(record) {
      load();
      append(normalize(record));
    },
    async addIfAbsent(record) {
      load();
      const r = normalize(record);
      if (newest(records, r.kind, r.key, now())) return false;
      append(r);
      return true;
    },
  };
}

// ---------- Google Sheets (production): a hidden tab in the schedule spreadsheet ----------
// Columns: kind | key | created_at | expires_at (ISO 8601, expires_at may be empty).
// The owner can read it, and can even add a "user" row by hand to sign someone out.
export const AUTH_COLUMNS = ["kind", "key", "created_at", "expires_at"];

const toIso = (s) => (s === null ? "" : new Date(s * 1000).toISOString());
const fromIso = (v) => {
  if (!v) return null;
  const ms = Date.parse(v);
  return Number.isNaN(ms) ? NaN : Math.floor(ms / 1000);
};
const recordToRow = (r) => [r.kind, r.key, toIso(r.createdAt), toIso(r.expiresAt)];

function rowToRecord(row) {
  const [kind, key, created, expires] = row;
  const createdAt = fromIso(created);
  const expiresAt = fromIso(expires);
  if (!KINDS.includes(kind) || !key || !Number.isFinite(createdAt) || Number.isNaN(expiresAt)) return null;
  return normalize({ kind, key, createdAt, expiresAt });
}

/**
 * @param {object} opts
 * @param {string} opts.spreadsheetId
 * @param {string} [opts.tab] tab name, created hidden on first use
 * @param {object} [opts.credentials] service account JSON; undefined = Application Default Credentials
 * @param {object} [opts.sheets] a googleapis Sheets client (tests pass a fake)
 * @param {number} [opts.cacheSeconds] how long reads are served from memory (edits made in the
 *   sheet by hand, or by another instance, are seen after at most this long)
 */
export function createSheetsAuthStateStore({ spreadsheetId, tab = "_auth", credentials, sheets, cacheSeconds = 30, now = nowSeconds }) {
  if (!sheets) {
    const auth = new google.auth.GoogleAuth({ credentials, scopes: ["https://www.googleapis.com/auth/spreadsheets"] });
    sheets = google.sheets({ version: "v4", auth });
  }
  const range = (a1) => `'${tab.replace(/'/g, "''")}'!${a1}`;
  const lock = createMutex();
  let ready = false;
  let records = [];
  let loadedAt = -Infinity;

  async function ensureTab() {
    if (ready) return;
    const meta = await sheets.spreadsheets.get({ spreadsheetId, fields: "sheets.properties.title" });
    const exists = (meta.data.sheets ?? []).some((s) => s.properties?.title === tab);
    if (!exists) {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: { requests: [{ addSheet: { properties: { title: tab, hidden: true } } }] },
      });
    }
    const head = await sheets.spreadsheets.values.get({ spreadsheetId, range: range("A1:D1") });
    if ((head.data.values?.[0] ?? []).join("|") !== AUTH_COLUMNS.join("|")) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: range("A1:D1"),
        valueInputOption: "RAW",
        requestBody: { values: [AUTH_COLUMNS] },
      });
    }
    ready = true;
  }

  async function reload() {
    await ensureTab();
    const r = await sheets.spreadsheets.values.get({ spreadsheetId, range: range("A2:D") });
    const rows = (r.data.values ?? []).filter((row) => row.some((cell) => String(cell).trim()));
    const all = rows.map(rowToRecord).filter(Boolean);
    records = all.filter((x) => isLive(x, now()));
    loadedAt = now();
    // Expired rows can be pruned. Rows that don't parse (a typo in a hand-typed row) block pruning,
    // so the owner's row is never silently deleted.
    return all.length < rows.length ? 0 : all.length - records.length;
  }

  async function prune() {
    await sheets.spreadsheets.values.clear({ spreadsheetId, range: range("A2:D") });
    if (records.length) {
      await sheets.spreadsheets.values.update({
        spreadsheetId,
        range: range("A2:D"),
        valueInputOption: "RAW",
        requestBody: { values: records.map(recordToRow) },
      });
    }
  }

  async function append(r) {
    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range: range("A:D"),
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values: [recordToRow(r)] },
    });
    records.push(r);
  }

  // Writes always read the tab fresh first, then hold the lock while they check and append.
  const write = (fn) =>
    lock(async () => {
      const expired = await reload();
      if (expired > 50) await prune();
      return fn();
    });

  return {
    async get(kind, key) {
      if (now() - loadedAt >= cacheSeconds) await lock(reload);
      return newest(records, kind, key, now());
    },
    async put(record) {
      const r = normalize(record);
      await write(() => append(r));
    },
    async addIfAbsent(record) {
      const r = normalize(record);
      return write(async () => {
        if (newest(records, r.kind, r.key, now())) return false;
        await append(r);
        return true;
      });
    },
  };
}
