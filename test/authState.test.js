// Unit tests for the auth state backends. The same contract runs against every backend, so the
// server can rely on identical behaviour from memory (tests), a file (local) and Google Sheets (prod).
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AUTH_COLUMNS,
  createFileAuthStateStore,
  createMemoryAuthStateStore,
  createSheetsAuthStateStore,
} from "../src/authState.js";

/** A tiny in-memory stand-in for the googleapis Sheets client (only the calls the store uses). */
function fakeSheets() {
  const tabs = new Map(); // title -> { hidden, rows: string[][] }
  const calls = { get: 0 };
  const parse = (range) => {
    const m = range.match(/^'((?:[^']|'')+)'!([A-Z]+)(\d*)(?::([A-Z]+)(\d*))?$/);
    if (!m) throw new Error(`bad range ${range}`);
    const tab = tabs.get(m[1].replace(/''/g, "'"));
    if (!tab) throw new Error(`no tab ${m[1]}`);
    return { tab, startRow: m[3] ? Number(m[3]) : 1, endRow: m[5] ? Number(m[5]) : Infinity };
  };
  const sheets = {
    spreadsheets: {
      async get() {
        return { data: { sheets: [...tabs.keys()].map((title) => ({ properties: { title } })) } };
      },
      async batchUpdate({ requestBody }) {
        for (const r of requestBody.requests) tabs.set(r.addSheet.properties.title, { hidden: r.addSheet.properties.hidden, rows: [] });
        return {};
      },
      values: {
        async get({ range }) {
          calls.get++;
          const { tab, startRow, endRow } = parse(range);
          const values = tab.rows.slice(startRow - 1, endRow === Infinity ? undefined : endRow).filter((r) => r && r.length);
          return { data: values.length ? { values } : {} };
        },
        async update({ range, requestBody }) {
          const { tab, startRow } = parse(range);
          requestBody.values.forEach((row, i) => (tab.rows[startRow - 1 + i] = row.map(String)));
          return {};
        },
        async append({ range, requestBody }) {
          const { tab } = parse(range);
          tab.rows.push(...requestBody.values.map((r) => r.map(String)));
          return {};
        },
        async clear({ range }) {
          const { tab, startRow } = parse(range);
          tab.rows = tab.rows.slice(0, startRow - 1);
          return {};
        },
      },
    },
  };
  return { sheets, tabs, calls };
}

const backends = {
  memory: (now) => createMemoryAuthStateStore({ now }),
  file: (now) => createFileAuthStateStore({ path: join(mkdtempSync(join(tmpdir(), "auth-state-")), "state.jsonl"), now }),
  sheets: (now) => createSheetsAuthStateStore({ spreadsheetId: "test", sheets: fakeSheets().sheets, cacheSeconds: 0, now }),
};

for (const [name, make] of Object.entries(backends)) {
  describe(`${name} auth state store`, () => {
    test("addIfAbsent accepts a key once", async () => {
      const s = make(() => 1000);
      assert.equal(await s.addIfAbsent({ kind: "code", key: "c1", expiresAt: 2000 }), true);
      assert.equal(await s.addIfAbsent({ kind: "code", key: "c1", expiresAt: 2000 }), false);
      assert.equal(await s.addIfAbsent({ kind: "code", key: "c2", expiresAt: 2000 }), true);
    });

    test("parallel addIfAbsent for the same key lets exactly one through", async () => {
      const s = make(() => 1000);
      const results = await Promise.all(Array.from({ length: 10 }, () => s.addIfAbsent({ kind: "code", key: "race", expiresAt: 2000 })));
      assert.equal(results.filter(Boolean).length, 1);
    });

    test("kinds are separate namespaces", async () => {
      const s = make(() => 1000);
      await s.put({ kind: "grant", key: "same", expiresAt: 2000 });
      assert.ok(await s.get("grant", "same"));
      assert.equal(await s.get("code", "same"), undefined);
    });

    test("expired records are ignored", async () => {
      let t = 1000;
      const s = make(() => t);
      await s.put({ kind: "grant", key: "g", expiresAt: 1500 });
      assert.ok(await s.get("grant", "g"));
      t = 1500;
      assert.equal(await s.get("grant", "g"), undefined);
      assert.equal(await s.addIfAbsent({ kind: "grant", key: "g", expiresAt: 3000 }), true);
    });

    test("user records match emails case-insensitively and the newest cutoff wins", async () => {
      const s = make(() => 1000);
      await s.put({ kind: "user", key: "Owner@Example.com", createdAt: 900, expiresAt: 5000 });
      await s.put({ kind: "user", key: "owner@example.com", createdAt: 950, expiresAt: 5000 });
      assert.equal((await s.get("user", "OWNER@example.com")).createdAt, 950);
    });

    test("rejects unknown kinds", async () => {
      const s = make(() => 1000);
      await assert.rejects(s.put({ kind: "nope", key: "x" }), /Unknown auth record kind/);
    });
  });
}

test("file store survives a restart and sees writes from another process", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "auth-state-")), "state.jsonl");
  const a = createFileAuthStateStore({ path });
  await a.addIfAbsent({ kind: "code", key: "c1", expiresAt: Math.floor(Date.now() / 1000) + 60 });

  const b = createFileAuthStateStore({ path }); // "restarted" server
  assert.equal(await b.addIfAbsent({ kind: "code", key: "c1", expiresAt: Math.floor(Date.now() / 1000) + 60 }), false);

  // Another process (the revoke script) appends a line: the running store picks it up.
  await new Promise((r) => setTimeout(r, 20));
  appendFileSync(path, JSON.stringify({ kind: "grant", key: "g1", createdAt: 1, expiresAt: null }) + "\n");
  assert.ok(await a.get("grant", "g1"));
});

test("file store drops expired lines and skips corrupt ones", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "auth-state-")), "state.jsonl");
  appendFileSync(path, '{"kind":"code","key":"old","createdAt":1,"expiresAt":2}\nnot json\n{"kind":"code","key":"new","createdAt":1,"expiresAt":null}\n');
  const s = createFileAuthStateStore({ path });
  assert.ok(await s.get("code", "new"));
  assert.equal(await s.get("code", "old"), undefined);
  assert.doesNotMatch(readFileSync(path, "utf8"), /"old"/);
});

test("sheets store creates a hidden tab with a header and writes readable rows", async () => {
  const fake = fakeSheets();
  const s = createSheetsAuthStateStore({ spreadsheetId: "test", sheets: fake.sheets, now: () => 1_765_000_000 });
  await s.put({ kind: "user", key: "Owner@example.com", createdAt: 1_765_000_000, expiresAt: 1_767_592_000 });

  const tab = fake.tabs.get("_auth");
  assert.equal(tab.hidden, true);
  assert.deepEqual(tab.rows[0], AUTH_COLUMNS);
  assert.deepEqual(tab.rows[1], ["user", "owner@example.com", "2025-12-06T05:46:40.000Z", "2026-01-05T05:46:40.000Z"]);
});

test("sheets store reads a row the owner typed by hand", async () => {
  const fake = fakeSheets();
  fake.tabs.set("_auth", { hidden: true, rows: [AUTH_COLUMNS, ["user", " Dev@Example.com ", "2026-12-12T10:00:00Z", ""], ["junk"]] });
  const s = createSheetsAuthStateStore({ spreadsheetId: "test", sheets: fake.sheets });
  const r = await s.get("user", "dev@example.com");
  assert.equal(r.createdAt, Date.parse("2026-12-12T10:00:00Z") / 1000);
  assert.equal(r.expiresAt, null);
});

test("sheets store serves reads from cache, but writes always re-read the tab", async () => {
  let t = 1000;
  const fake = fakeSheets();
  const s = createSheetsAuthStateStore({ spreadsheetId: "test", sheets: fake.sheets, cacheSeconds: 30, now: () => t });
  await s.get("grant", "g");
  const reads = fake.calls.get;
  await s.get("grant", "g");
  assert.equal(fake.calls.get, reads, "second read within the cache window hits no API");

  // Someone else (another instance, or the owner by hand) revokes a grant in the sheet.
  fake.tabs.get("_auth").rows.push(["grant", "g", new Date(t * 1000).toISOString(), ""]);
  assert.equal(await s.get("grant", "g"), undefined, "still cached");
  t += 30;
  assert.ok(await s.get("grant", "g"), "seen once the cache expires");

  // A write never trusts the cache: a code used elsewhere is still refused.
  fake.tabs.get("_auth").rows.push(["code", "c", new Date(t * 1000).toISOString(), ""]);
  assert.equal(await s.addIfAbsent({ kind: "code", key: "c", expiresAt: t + 60 }), false);
});

test("sheets store prunes expired rows when there are many", async () => {
  let t = 1000;
  const fake = fakeSheets();
  const s = createSheetsAuthStateStore({ spreadsheetId: "test", sheets: fake.sheets, now: () => t });
  for (let i = 0; i < 60; i++) await s.put({ kind: "code", key: `c${i}`, createdAt: t, expiresAt: t + 10 });
  await s.put({ kind: "grant", key: "keep", createdAt: t, expiresAt: null });
  t += 100;
  await s.put({ kind: "code", key: "trigger", expiresAt: t + 10 });
  const rows = fake.tabs.get("_auth").rows;
  assert.deepEqual(rows.slice(1).map((r) => r[1]), ["keep", "trigger"]);
});
