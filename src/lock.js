// In-process keyed mutex. Calls that share a key run one at a time, in arrival order;
// calls with different keys run in parallel.
//
// This only serializes work inside ONE Node.js process. It is correct while the service runs
// as a single instance (Cloud Run `--max-instances 1`). With several instances, each one has
// its own lock, so a shared lock (database transaction, Firestore, Redis) would be needed.

export function createKeyedLock() {
  // key -> promise that settles when the last queued holder of that key releases it
  const tails = new Map();

  /** Waits for the key to be free, then resolves with a release function. */
  function acquire(key) {
    const previous = tails.get(key) ?? Promise.resolve();
    let release;
    const mine = new Promise((resolve) => (release = resolve));
    const tail = previous.then(() => mine);
    tails.set(key, tail);
    return previous.then(() => () => {
      release();
      // Drop the entry when nobody queued behind us, so the map does not grow forever.
      if (tails.get(key) === tail) tails.delete(key);
    });
  }

  /**
   * Runs `fn` while holding every key in `keys`. Keys are de-duplicated and taken in sorted
   * order, so two callers that need the same keys can never wait on each other (no deadlock).
   * The keys are released even if `fn` throws.
   */
  async function run(keys, fn) {
    const ordered = [...new Set(keys)].sort();
    const releases = [];
    try {
      for (const key of ordered) releases.push(await acquire(key));
      return await fn();
    } finally {
      for (const release of releases.reverse()) release();
    }
  }

  return { run, size: () => tails.size };
}

// One lock per store: the lock protects the store's data, and the HTTP server builds a new
// MCP server for every request, so the lock cannot live inside the MCP server itself.
const lockByStore = new WeakMap();

export function lockFor(store) {
  if (!lockByStore.has(store)) lockByStore.set(store, createKeyedLock());
  return lockByStore.get(store);
}
