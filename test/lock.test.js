import { test } from "node:test";
import assert from "node:assert/strict";
import { createKeyedLock, lockFor } from "../src/lock.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("calls with the same key run one at a time, in arrival order", async () => {
  const lock = createKeyedLock();
  const events = [];
  const job = (name) => async () => {
    events.push(`${name} start`);
    await sleep(10);
    events.push(`${name} end`);
  };
  await Promise.all([lock.run(["2026-12-12"], job("a")), lock.run(["2026-12-12"], job("b"))]);
  assert.deepEqual(events, ["a start", "a end", "b start", "b end"]);
});

test("calls with different keys run in parallel", async () => {
  const lock = createKeyedLock();
  const events = [];
  const job = (name) => async () => {
    events.push(`${name} start`);
    await sleep(10);
    events.push(`${name} end`);
  };
  await Promise.all([lock.run(["2026-12-12"], job("a")), lock.run(["2026-12-13"], job("b"))]);
  assert.deepEqual(events.slice(0, 2), ["a start", "b start"]);
});

test("the key is released when the function throws", async () => {
  const lock = createKeyedLock();
  await assert.rejects(lock.run(["k"], async () => { throw new Error("boom"); }), /boom/);
  assert.equal(await lock.run(["k"], async () => "still usable"), "still usable");
  assert.equal(lock.size(), 0);
});

test("two keys taken in opposite order do not deadlock", async () => {
  const lock = createKeyedLock();
  const results = await Promise.all([
    lock.run(["2026-12-12", "2026-12-13"], async () => { await sleep(5); return 1; }),
    lock.run(["2026-12-13", "2026-12-12"], async () => { await sleep(5); return 2; }),
  ]);
  assert.deepEqual(results, [1, 2]);
});

test("a repeated key is taken once (rescheduling within the same day)", async () => {
  const lock = createKeyedLock();
  assert.equal(await lock.run(["2026-12-12", "2026-12-12"], async () => "ok"), "ok");
});

test("the map is emptied once nobody holds or waits for a key", async () => {
  const lock = createKeyedLock();
  await Promise.all(Array.from({ length: 20 }, (_, i) => lock.run([`d${i % 3}`], () => sleep(1))));
  assert.equal(lock.size(), 0);
});

test("lockFor returns one shared lock per store", () => {
  const storeA = {};
  const storeB = {};
  assert.equal(lockFor(storeA), lockFor(storeA));
  assert.notEqual(lockFor(storeA), lockFor(storeB));
});
