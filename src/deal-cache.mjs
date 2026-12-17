// Two bounded entries per installation. Stdio keeps them in process, managed
// Workers use the same encrypted vault as the configuration.
export function dealCache(store, revision = "") {
  const memory = store ? null : new Map();
  return {
    async read(slot) {
      const key = "deals:v1:" + slot;
      try {
        const entry = store ? await store.get(key) : memory.get(key);
        if (entry?.revision === revision && entry.expires > Date.now()) return entry;
      } catch {
        // A cache miss must never bypass live ownership checks.
      }
      return null;
    },
    async write(slot, value, expires) {
      const key = "deals:v1:" + slot;
      const entry = {revision, expires, value};
      try {
        // Leave space for the IV, GCM tag and base64 within D1's 2 MB row limit.
        if (new TextEncoder().encode(JSON.stringify(entry)).length > 1_250_000) return;
        if (store) await store.put(key, entry, expires);
        else memory.set(key, entry);
      } catch {
        // Optional cache writes cannot invalidate a complete live response.
      }
    }
  };
}
