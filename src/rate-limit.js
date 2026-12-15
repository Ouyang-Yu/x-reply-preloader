/**
 * Smart balanced rate-limit protector and preload concurrency scheduler.
 *
 * Guarantees:
 * - Parses x-rate-limit-limit / x-rate-limit-remaining / x-rate-limit-reset headers.
 * - Pauses background preloads when remaining <= safetyReserve until reset window passes.
 * - Triggers cooldown on HTTP 429 (using reset header or exponential backoff fallback).
 * - Enforces concurrency cap (1-2) and gentle spacing between background preload starts.
 * - Fail-open for native user clicks: this controller ONLY gates background preloads.
 */

const MAX_QUEUE_SIZE = 16;
const RESET_BUFFER_MS = 2_000;

/**
 * Extract numeric rate-limit headers from Headers, raw XHR header string, or plain object.
 */
export function parseRateLimitHeaders(headersInput) {
  let limit = null;
  let remaining = null;
  let resetSec = null;

  const readKey = (key, val) => {
    const k = String(key).trim().toLowerCase();
    const num = Number(String(val).trim());
    if (!Number.isFinite(num)) return;
    if (k === 'x-rate-limit-limit') {
      limit = num;
    } else if (k === 'x-rate-limit-remaining') {
      remaining = num;
    } else if (k === 'x-rate-limit-reset') {
      resetSec = num;
    }
  };

  if (!headersInput) {
    return { limit, remaining, resetAtMs: null };
  }

  if (typeof headersInput === 'string') {
    for (const line of headersInput.split(/\r?\n/)) {
      const idx = line.indexOf(':');
      if (idx <= 0) continue;
      readKey(line.slice(0, idx), line.slice(idx + 1));
    }
  } else if (typeof headersInput.forEach === 'function') {
    headersInput.forEach((val, key) => readKey(key, val));
  } else if (typeof headersInput === 'object') {
    for (const [key, val] of Object.entries(headersInput)) {
      if (val !== undefined && val !== null) readKey(key, val);
    }
  }

  let resetAtMs = null;
  if (resetSec !== null && resetSec > 0) {
    // Standard X header is Unix epoch in seconds; guard if already in ms.
    resetAtMs = resetSec > 1e12 ? resetSec : resetSec * 1000;
  }

  return { limit, remaining, resetAtMs };
}

export class RateLimitController {
  constructor({
    safetyReserve = 25,
    maxConcurrency = 2,
    minSpacingMs = 300,
    default429CooldownMs = 60_000,
    maxQueueSize = MAX_QUEUE_SIZE,
    now = () => Date.now(),
    setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn = (id) => clearTimeout(id),
  } = {}) {
    this._safetyReserve = Math.max(0, Math.floor(safetyReserve));
    this._maxConcurrency = Math.min(2, Math.max(1, Math.floor(maxConcurrency)));
    this._minSpacingMs = Math.max(0, Math.floor(minSpacingMs));
    this._default429CooldownMs = Math.max(1_000, Math.floor(default429CooldownMs));
    this._maxQueueSize = Math.max(1, Math.floor(maxQueueSize));
    this._now = now;
    this._setTimeout = setTimeoutFn;
    this._clearTimeout = clearTimeoutFn;

    this._limit = null;
    this._remaining = null;
    this._resetAtMs = null;
    this._cooldownUntilMs = 0;
    this._consecutive429s = 0;

    this._activeCount = 0;
    this._lastStartMs = 0;
    this._queue = [];
    this._drainTimer = null;
    this._total429s = 0;
  }

  setOptions({ safetyReserve, maxConcurrency, minSpacingMs, default429CooldownMs } = {}) {
    if (typeof safetyReserve === 'number' && Number.isFinite(safetyReserve)) {
      this._safetyReserve = Math.max(0, Math.floor(safetyReserve));
    }
    if (typeof maxConcurrency === 'number' && Number.isFinite(maxConcurrency)) {
      this._maxConcurrency = Math.min(2, Math.max(1, Math.floor(maxConcurrency)));
    }
    if (typeof minSpacingMs === 'number' && Number.isFinite(minSpacingMs)) {
      this._minSpacingMs = Math.max(0, Math.floor(minSpacingMs));
    }
    if (typeof default429CooldownMs === 'number' && Number.isFinite(default429CooldownMs)) {
      this._default429CooldownMs = Math.max(1_000, Math.floor(default429CooldownMs));
    }
  }

  /**
   * Feed any TweetDetail response (preload OR native click) to update quota telemetry.
   */
  recordResponse(status, headersInput) {
    const currentTime = this._now();
    const parsed = parseRateLimitHeaders(headersInput);

    if (parsed.limit !== null) {
      this._limit = parsed.limit;
    }
    if (parsed.remaining !== null) {
      this._remaining = parsed.remaining;
    }
    if (parsed.resetAtMs !== null) {
      this._resetAtMs = parsed.resetAtMs;
    }

    if (status === 429) {
      this._total429s += 1;
      this._consecutive429s += 1;
      let targetUntil;
      if (parsed.resetAtMs !== null && parsed.resetAtMs > currentTime) {
        targetUntil = parsed.resetAtMs + RESET_BUFFER_MS;
      } else {
        const multiplier = Math.min(4, 2 ** (this._consecutive429s - 1));
        targetUntil = currentTime + this._default429CooldownMs * multiplier;
      }
      this._cooldownUntilMs = Math.max(this._cooldownUntilMs, targetUntil);
      // Drop queued background preloads immediately on 429
      this.clearQueue('cooldown-429');
      return;
    }

    if (status >= 200 && status < 300) {
      this._consecutive429s = 0;
      if (this._cooldownUntilMs > 0 && currentTime >= this._cooldownUntilMs) {
        this._cooldownUntilMs = 0;
      }
    }

    // If remaining dropped to or below reserve, drop queued background preloads
    if (!this.canPreload().allowed) {
      this.clearQueue('low-remaining');
    }
  }

  /**
   * Evaluate whether a background preload is permitted right now.
   * Automatically clears expired cooldowns and expired rate-limit windows.
   */
  canPreload() {
    const currentTime = this._now();

    if (this._cooldownUntilMs > 0) {
      if (currentTime < this._cooldownUntilMs) {
        return {
          allowed: false,
          reason: 'cooldown-429',
          resumeAtMs: this._cooldownUntilMs,
        };
      }
      // Cooldown expired -> auto-recover
      this._cooldownUntilMs = 0;
    }

    if (this._remaining !== null && this._remaining <= this._safetyReserve) {
      if (this._resetAtMs !== null && currentTime >= this._resetAtMs) {
        // Rate-limit window has reset -> auto-recover
        this._remaining = null;
        this._resetAtMs = null;
      } else {
        return {
          allowed: false,
          reason: 'low-remaining',
          resumeAtMs: this._resetAtMs,
        };
      }
    }

    return { allowed: true, reason: null, resumeAtMs: null };
  }

  isPaused() {
    return !this.canPreload().allowed;
  }

  /**
   * Schedule a background preload task with concurrency limit, priority, and gentle spacing.
   * Resolves to { skipped: true, reason } if paused or cancelled before starting,
   * or { skipped: false, value } with task return value.
   */
  enqueue(tweetId, taskFn, { priority = 0 } = {}) {
    const id = String(tweetId);
    const gate = this.canPreload();
    if (!gate.allowed) {
      return Promise.resolve({ skipped: true, reason: gate.reason });
    }

    // Deduplicate already queued tweetId, upgrading priority if hover supersedes dwell
    const existing = this._queue.find((item) => item.tweetId === id);
    if (existing) {
      if (priority > existing.priority) {
        existing.priority = priority;
        this._sortQueue();
      }
      return existing.promise;
    }

    let resolveFn;
    let rejectFn;
    const promise = new Promise((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    const item = {
      tweetId: id,
      priority,
      taskFn,
      resolve: resolveFn,
      reject: rejectFn,
      enqueuedAt: this._now(),
      promise,
    };

    // Enforce bounded queue by dropping oldest lowest-priority item if full
    if (this._queue.length >= this._maxQueueSize) {
      this._sortQueue();
      const dropped = this._queue.pop();
      if (dropped) {
        dropped.resolve({ skipped: true, reason: 'queue-overflow' });
      }
    }

    this._queue.push(item);
    this._sortQueue();
    this._drain();
    return promise;
  }

  /**
   * Cancel a queued (not yet started) preload task.
   */
  cancel(tweetId, reason = 'cancelled') {
    const id = String(tweetId);
    const idx = this._queue.findIndex((item) => item.tweetId === id);
    if (idx === -1) return false;
    const [removed] = this._queue.splice(idx, 1);
    removed.resolve({ skipped: true, reason });
    return true;
  }

  clearQueue(reason = 'cleared') {
    if (this._drainTimer !== null) {
      this._clearTimeout(this._drainTimer);
      this._drainTimer = null;
    }
    const items = this._queue.splice(0, this._queue.length);
    for (const item of items) {
      item.resolve({ skipped: true, reason });
    }
  }

  _sortQueue() {
    this._queue.sort((a, b) => {
      if (b.priority !== a.priority) return b.priority - a.priority;
      return a.enqueuedAt - b.enqueuedAt;
    });
  }

  _scheduleDrain(delayMs) {
    if (this._drainTimer !== null) return;
    this._drainTimer = this._setTimeout(() => {
      this._drainTimer = null;
      this._drain();
    }, Math.max(0, delayMs));
  }

  _drain() {
    while (this._activeCount < this._maxConcurrency && this._queue.length > 0) {
      const gate = this.canPreload();
      if (!gate.allowed) {
        this.clearQueue(gate.reason);
        return;
      }

      const currentTime = this._now();
      const elapsed = this._lastStartMs > 0 ? currentTime - this._lastStartMs : Infinity;
      if (this._minSpacingMs > 0 && elapsed < this._minSpacingMs) {
        this._scheduleDrain(this._minSpacingMs - elapsed);
        return;
      }

      const next = this._queue.shift();
      if (!next) return;

      this._activeCount += 1;
      this._lastStartMs = currentTime;

      Promise.resolve()
        .then(() => next.taskFn())
        .then(
          (value) => next.resolve({ skipped: false, value }),
          (err) => next.reject(err)
        )
        .finally(() => {
          this._activeCount = Math.max(0, this._activeCount - 1);
          this._drain();
        });
    }
  }

  getStatus() {
    const gate = this.canPreload();
    return {
      limit: this._limit,
      remaining: this._remaining,
      resetAtMs: this._resetAtMs,
      cooldownUntilMs: this._cooldownUntilMs,
      total429s: this._total429s,
      paused: !gate.allowed,
      pauseReason: gate.reason,
      resumeAtMs: gate.resumeAtMs,
      activeCount: this._activeCount,
      queuedCount: this._queue.length,
      safetyReserve: this._safetyReserve,
      maxConcurrency: this._maxConcurrency,
      minSpacingMs: this._minSpacingMs,
    };
  }
}
