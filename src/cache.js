/**
 * LRU + TTL response cache with in-flight Promise coalescing.
 * Strict invariant: never caches non-200 responses or GraphQL error payloads.
 */

/**
 * Validate whether a TweetDetail response payload is safe to cache.
 * Returns { ok: true, json } or { ok: false, reason }.
 */
export function validateCacheablePayload(status, bodyText) {
  if (status !== 200) {
    return { ok: false, reason: `non-200-status:${status}` };
  }
  if (typeof bodyText !== 'string' || bodyText.trim().length === 0) {
    return { ok: false, reason: 'empty-body' };
  }
  let parsed;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: 'invalid-json' };
  }
  if (!parsed || typeof parsed !== 'object') {
    return { ok: false, reason: 'non-object-json' };
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    return { ok: false, reason: 'graphql-errors' };
  }
  if (!parsed.data || typeof parsed.data !== 'object') {
    return { ok: false, reason: 'missing-data' };
  }
  return { ok: true, json: parsed };
}

/**
 * Normalize headers (Headers, raw header string, or plain object) into
 * { headers: Record<string, string>, rawHeaders: string }.
 */
export function normalizeHeaders(input) {
  const headers = {};
  if (!input) {
    return { headers, rawHeaders: '' };
  }

  if (typeof input === 'string') {
    const lines = input.split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim().toLowerCase();
      const val = line.slice(idx + 1).trim();
      if (!key) continue;
      headers[key] = headers[key] ? `${headers[key]}, ${val}` : val;
    }
  } else if (typeof input.forEach === 'function') {
    input.forEach((val, key) => {
      const k = String(key).trim().toLowerCase();
      if (k) headers[k] = String(val);
    });
  } else if (typeof input === 'object') {
    for (const [key, val] of Object.entries(input)) {
      if (val === undefined || val === null) continue;
      const k = String(key).trim().toLowerCase();
      if (k) headers[k] = String(val);
    }
  }

  const rawHeaders = Object.entries(headers)
    .map(([k, v]) => `${k}: ${v}`)
    .join('\r\n');

  return {
    headers,
    rawHeaders: rawHeaders ? `${rawHeaders}\r\n` : '',
  };
}

export class TweetCache {
  constructor({
    maxEntries = 80,
    ttlMs = 180_000,
    now = () => Date.now(),
  } = {}) {
    this._maxEntries = Math.max(1, Math.floor(maxEntries));
    this._ttlMs = Math.max(1, Math.floor(ttlMs));
    this._now = now;
    this._entries = new Map();
    this._inFlight = new Map();
    this._stats = {
      hits: 0,
      misses: 0,
      coalescedHits: 0,
      sets: 0,
      rejected: 0,
      evictions: 0,
      expirations: 0,
    };
  }

  setOptions({ maxEntries, ttlMs } = {}) {
    if (typeof maxEntries === 'number' && Number.isFinite(maxEntries) && maxEntries >= 1) {
      this._maxEntries = Math.floor(maxEntries);
      this._evictIfNeeded();
    }
    if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs >= 1) {
      this._ttlMs = Math.floor(ttlMs);
    }
  }

  _isExpired(entry, currentTime = this._now()) {
    return currentTime >= entry.expiresAt;
  }

  _evictIfNeeded() {
    while (this._entries.size > this._maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      if (oldestKey === undefined) break;
      this._entries.delete(oldestKey);
      this._stats.evictions += 1;
    }
  }

  /**
   * Look up a cached entry, refreshing LRU order on hit and expiring stale entries.
   */
  get(tweetId, { countStat = true } = {}) {
    const id = String(tweetId);
    const entry = this._entries.get(id);
    if (!entry) {
      if (countStat) this._stats.misses += 1;
      return null;
    }
    if (this._isExpired(entry)) {
      this._entries.delete(id);
      this._stats.expirations += 1;
      if (countStat) this._stats.misses += 1;
      return null;
    }
    // Refresh LRU position (move to most-recently-used tail)
    this._entries.delete(id);
    this._entries.set(id, entry);
    if (countStat) {
      entry.hitCount += 1;
      this._stats.hits += 1;
    }
    return entry;
  }

  /**
   * Check cached entry without modifying LRU order or hit/miss stats.
   */
  peek(tweetId) {
    const id = String(tweetId);
    const entry = this._entries.get(id);
    if (!entry) return null;
    if (this._isExpired(entry)) {
      this._entries.delete(id);
      this._stats.expirations += 1;
      return null;
    }
    return entry;
  }

  has(tweetId) {
    return this.peek(tweetId) !== null;
  }

  /**
   * Store a response entry if and only if it is HTTP 200 and valid non-error GraphQL JSON.
   * Returns the stored entry or null if rejected.
   */
  set(tweetId, rawEntry) {
    const id = String(tweetId);
    if (!rawEntry || typeof rawEntry !== 'object') {
      this._stats.rejected += 1;
      return null;
    }

    const status = rawEntry.status;
    const bodyText = rawEntry.bodyText;
    const validation = validateCacheablePayload(status, bodyText);
    if (!validation.ok) {
      this._stats.rejected += 1;
      return null;
    }

    const createdAt = this._now();
    const { headers, rawHeaders } = normalizeHeaders(rawEntry.headers || rawEntry.rawHeaders);
    const entry = {
      tweetId: id,
      url: rawEntry.url || '',
      status: 200,
      statusText: rawEntry.statusText || 'OK',
      headers,
      rawHeaders,
      bodyText,
      bodyJson: validation.json,
      createdAt,
      expiresAt: createdAt + this._ttlMs,
      source: rawEntry.source || 'preload',
      hitCount: 0,
    };

    if (this._entries.has(id)) {
      this._entries.delete(id);
    }
    this._entries.set(id, entry);
    this._stats.sets += 1;
    this._evictIfNeeded();
    return entry;
  }

  delete(tweetId) {
    return this._entries.delete(String(tweetId));
  }

  clear() {
    this._entries.clear();
  }

  pruneExpired() {
    const currentTime = this._now();
    let removed = 0;
    for (const [id, entry] of this._entries.entries()) {
      if (this._isExpired(entry, currentTime)) {
        this._entries.delete(id);
        this._stats.expirations += 1;
        removed += 1;
      }
    }
    return removed;
  }

  getInFlight(tweetId) {
    return this._inFlight.get(String(tweetId)) || null;
  }

  hasInFlight(tweetId) {
    return this._inFlight.has(String(tweetId));
  }

  hasOrInFlight(tweetId) {
    return this.has(tweetId) || this.hasInFlight(tweetId);
  }

  /**
   * Register an in-flight Promise for a tweetId so concurrent requests coalesce onto it.
   */
  setInFlight(tweetId, promise, meta = {}) {
    const id = String(tweetId);
    const record = {
      tweetId: id,
      promise,
      startedAt: this._now(),
      source: meta.source || 'preload',
    };
    this._inFlight.set(id, record);

    const cleanup = () => {
      if (this._inFlight.get(id) === record) {
        this._inFlight.delete(id);
      }
    };
    // Attach cleanup without creating an unhandled rejection
    promise.then(cleanup, cleanup);
    return record;
  }

  recordCoalescedHit() {
    this._stats.coalescedHits += 1;
  }

  /**
   * High-level helper: return cached entry, join existing in-flight promise,
   * or execute loader() once and cache valid 200 responses.
   */
  async coalesce(tweetId, loader, meta = {}) {
    const id = String(tweetId);
    const cached = this.get(id);
    if (cached) {
      return { source: 'cache', entry: cached };
    }

    const existing = this.getInFlight(id);
    if (existing) {
      this._stats.coalescedHits += 1;
      const entry = await existing.promise;
      return { source: 'coalesced', entry };
    }

    const runPromise = Promise.resolve()
      .then(() => loader())
      .then((result) => {
        if (!result) return null;
        return this.set(id, result);
      });

    this.setInFlight(id, runPromise, meta);
    const entry = await runPromise;
    return { source: 'network', entry };
  }

  get size() {
    this.pruneExpired();
    return this._entries.size;
  }

  keys() {
    this.pruneExpired();
    return Array.from(this._entries.keys());
  }

  getStats() {
    this.pruneExpired();
    return {
      size: this._entries.size,
      maxEntries: this._maxEntries,
      ttlMs: this._ttlMs,
      inFlightCount: this._inFlight.size,
      ...this._stats,
    };
  }
}
