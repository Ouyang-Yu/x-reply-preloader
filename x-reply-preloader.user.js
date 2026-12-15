// ==UserScript==
// @name              X Reply Preloader
// @name:zh-CN        X 评论区预加载器
// @namespace         https://github.com/Ouyang-Yu/x-reply-preloader
// @version           1.0.0
// @description       Preload X (Twitter) tweet replies on viewport dwell or hover for instant zero-latency opening, with built-in rate-limit protection
// @description:zh-CN 浏览 X (Twitter) 时在帖子停留或悬停即后台预加载评论区，点进帖子零延迟秒开，内置智能限流保护
// @author            Ouyang-Yu
// @license           GPL-3.0-only
// @homepageURL       https://github.com/Ouyang-Yu/x-reply-preloader
// @supportURL        https://github.com/Ouyang-Yu/x-reply-preloader/issues
// @icon              https://www.google.com/s2/favicons?sz=64&domain=x.com
// @match             https://x.com/*
// @match             https://twitter.com/*
// @run-at            document-start
// @grant             GM_getValue
// @grant             GM_setValue
// @grant             GM_registerMenuCommand
// @grant             GM_unregisterMenuCommand
// @grant             unsafeWindow
// ==/UserScript==

(function () {
  'use strict';

  const __modules = Object.create(null);
  function __define(id, factory) {
    const exports = Object.create(null);
    factory(exports, function (dep) {
      if (!(dep in __modules)) {
        throw new Error('[X Reply Preloader] Missing module: ' + dep);
      }
      return __modules[dep];
    });
    __modules[id] = exports;
  }

  __define('./config.js', function (exports, require) {
    /**
     * Configuration persistence (GM storage) and Tampermonkey menu commands.
     */

    const CONFIG_STORAGE_KEY = 'xrp_config_v1';
    const TEMPLATE_STORAGE_KEY = 'xrp_tweet_detail_template_v1';

    const DEFAULT_CONFIG = Object.freeze({
      enabled: true,
      showIndicator: true,
      dwellMs: 1000,
      hoverMs: 250,
      skipZeroReplies: true,
      rateLimitReserve: 25,
      maxConcurrency: 2,
      minSpacingMs: 300,
      cacheMaxEntries: 80,
      cacheTtlMs: 180_000,
      cooldown429Ms: 60_000,
      debug: false,
    });

    const CONFIG_BOUNDS = Object.freeze({
      dwellMs: { min: 100, max: 15_000 },
      hoverMs: { min: 50, max: 5_000 },
      rateLimitReserve: { min: 0, max: 500 },
      maxConcurrency: { min: 1, max: 2 },
      minSpacingMs: { min: 0, max: 5_000 },
      cacheMaxEntries: { min: 10, max: 500 },
      cacheTtlMs: { min: 10_000, max: 1_800_000 },
      cooldown429Ms: { min: 5_000, max: 900_000 },
    });

    /**
     * Clamp and normalize a single config field.
     */
    function sanitizeConfigValue(key, value) {
      if (!(key in DEFAULT_CONFIG)) {
        return undefined;
      }
      const defaultVal = DEFAULT_CONFIG[key];
      if (typeof defaultVal === 'boolean') {
        return Boolean(value);
      }
      if (typeof defaultVal === 'number') {
        const num = Number(value);
        if (!Number.isFinite(num)) {
          return defaultVal;
        }
        const bounds = CONFIG_BOUNDS[key];
        const rounded = Math.round(num);
        if (!bounds) return rounded;
        return Math.min(bounds.max, Math.max(bounds.min, rounded));
      }
      return value;
    }

    function sanitizeConfig(raw = {}) {
      const result = { ...DEFAULT_CONFIG };
      if (!raw || typeof raw !== 'object') {
        return result;
      }
      for (const key of Object.keys(DEFAULT_CONFIG)) {
        if (key in raw) {
          result[key] = sanitizeConfigValue(key, raw[key]);
        }
      }
      return result;
    }

    /**
     * Create a safe storage adapter wrapping GM_getValue / GM_setValue
     * with an in-memory fallback for tests or restricted runtimes.
     */
    function createGMStorage(gm = {}) {
      const memory = new Map();
      const hasGet = typeof gm.getValue === 'function';
      const hasSet = typeof gm.setValue === 'function';

      return {
        get(key, fallback = null) {
          if (hasGet) {
            try {
              const val = gm.getValue(key, fallback);
              return val === undefined ? fallback : val;
            } catch {
              // Fall through to memory storage
            }
          }
          return memory.has(key) ? memory.get(key) : fallback;
        },
        set(key, value) {
          memory.set(key, value);
          if (hasSet) {
            try {
              gm.setValue(key, value);
            } catch {
              // Ignore storage write failure (fail-open)
            }
          }
        },
      };
    }

    class ConfigManager {
      constructor(storage = createGMStorage(), storageKey = CONFIG_STORAGE_KEY) {
        this._storage = storage;
        this._storageKey = storageKey;
        this._listeners = new Set();
        this._config = this._load();
      }

      _load() {
        const saved = this._storage.get(this._storageKey, null);
        if (typeof saved === 'string') {
          try {
            return sanitizeConfig(JSON.parse(saved));
          } catch {
            return { ...DEFAULT_CONFIG };
          }
        }
        if (saved && typeof saved === 'object') {
          return sanitizeConfig(saved);
        }
        return { ...DEFAULT_CONFIG };
      }

      _persist() {
        this._storage.set(this._storageKey, JSON.stringify(this._config));
      }

      get(key) {
        return this._config[key];
      }

      getAll() {
        return { ...this._config };
      }

      set(key, value) {
        if (!(key in DEFAULT_CONFIG)) return false;
        const sanitized = sanitizeConfigValue(key, value);
        if (this._config[key] === sanitized) return false;
        const prev = this._config[key];
        this._config[key] = sanitized;
        this._persist();
        this._emit({ [key]: sanitized }, { [key]: prev });
        return true;
      }

      update(patch = {}) {
        const changed = {};
        const previous = {};
        let anyChanged = false;
        for (const [key, value] of Object.entries(patch)) {
          if (!(key in DEFAULT_CONFIG)) continue;
          const sanitized = sanitizeConfigValue(key, value);
          if (this._config[key] !== sanitized) {
            previous[key] = this._config[key];
            this._config[key] = sanitized;
            changed[key] = sanitized;
            anyChanged = true;
          }
        }
        if (anyChanged) {
          this._persist();
          this._emit(changed, previous);
        }
        return anyChanged;
      }

      reset() {
        return this.update({ ...DEFAULT_CONFIG });
      }

      onChange(listener) {
        this._listeners.add(listener);
        return () => this._listeners.delete(listener);
      }

      _emit(changed, previous) {
        const snapshot = this.getAll();
        for (const listener of this._listeners) {
          try {
            listener(snapshot, changed, previous);
          } catch {
            // Never allow listener errors to break config updates
          }
        }
      }
    }

    /**
     * Format runtime stats into a concise, readable Chinese summary for the menu dialog.
     */
    function formatStatsMessage(stats = {}) {
      const {
        config = DEFAULT_CONFIG,
        cache = {},
        rateLimit = {},
        runtime = {},
        templateReady = false,
      } = stats;

      const rlRemaining =
        rateLimit.remaining === null || rateLimit.remaining === undefined
          ? '未知'
          : rateLimit.limit
            ? `${rateLimit.remaining} / ${rateLimit.limit}`
            : `${rateLimit.remaining}`;

      let rlState = '正常';
      if (rateLimit.paused) {
        const waitSec = rateLimit.resumeAtMs
          ? Math.max(1, Math.ceil((rateLimit.resumeAtMs - Date.now()) / 1000))
          : null;
        const reasonText =
          rateLimit.pauseReason === 'cooldown-429'
            ? '429 冷却中'
            : '低于安全保留额度，已暂停';
        rlState = waitSec ? `${reasonText}（约 ${waitSec}s 后恢复）` : reasonText;
      }

      return [
        `X Reply Preloader 运行状态`,
        `────────────────────`,
        `预加载开关: ${config.enabled ? '已开启' : '已暂停'}`,
        `绿点提示: ${config.showIndicator ? '开启' : '关闭'}`,
        `跳过 0 回复: ${config.skipZeroReplies ? '开启' : '关闭'}`,
        `触发参数: 视口停留 ${config.dwellMs}ms / 悬停 ${config.hoverMs}ms`,
        `协议模板: ${templateReady ? '已就绪' : '等待捕获'}`,
        `────────────────────`,
        `缓存命中: ${cache.hits ?? 0} 次（合并在途请求: ${cache.coalescedHits ?? 0} 次）`,
        `后台预加载成功: ${runtime.preloaded ?? 0} / 失败: ${runtime.preloadErrors ?? 0}`,
        `已跳过: 0 回复 ${runtime.skippedZeroReplies ?? 0} / 广告 ${runtime.skippedAds ?? 0}`,
        `当前缓存: ${cache.size ?? 0} / ${cache.maxEntries ?? config.cacheMaxEntries} 条（在途 ${cache.inFlightCount ?? 0}）`,
        `────────────────────`,
        `TweetDetail 剩余配额: ${rlRemaining}（安全保留 ${config.rateLimitReserve}）`,
        `限流保护状态: ${rlState}`,
      ].join('\n');
    }

    /**
     * Manage Tampermonkey GM_registerMenuCommand entries with automatic label refresh.
     */
    class MenuManager {
      constructor({
        configManager,
        gm = {},
        promptFn = (msg, def) => (typeof globalThis.prompt === 'function' ? globalThis.prompt(msg, def) : null),
        alertFn = (msg) => (typeof globalThis.alert === 'function' ? globalThis.alert(msg) : undefined),
        getStats = () => ({}),
        onClearCache = () => {},
      }) {
        this._config = configManager;
        this._gm = gm;
        this._prompt = promptFn;
        this._alert = alertFn;
        this._getStats = getStats;
        this._onClearCache = onClearCache;
        this._commandIds = [];
        this._unsubscribe = null;
      }

      init() {
        this.render();
        if (!this._unsubscribe) {
          this._unsubscribe = this._config.onChange(() => this.render());
        }
      }

      destroy() {
        this._clearRegistered();
        if (this._unsubscribe) {
          this._unsubscribe();
          this._unsubscribe = null;
        }
      }

      _clearRegistered() {
        if (typeof this._gm.unregisterMenuCommand === 'function') {
          for (const id of this._commandIds) {
            try {
              this._gm.unregisterMenuCommand(id);
            } catch {
              // Ignore errors from unsupported unregister
            }
          }
        }
        this._commandIds = [];
      }

      _register(label, handler) {
        if (typeof this._gm.registerMenuCommand !== 'function') return;
        try {
          const id = this._gm.registerMenuCommand(label, handler);
          if (id !== undefined && id !== null) {
            this._commandIds.push(id);
          }
        } catch {
          // Ignore registration failure
        }
      }

      _promptNumber(title, key) {
        const current = this._config.get(key);
        const bounds = CONFIG_BOUNDS[key];
        const hint = bounds ? `（范围 ${bounds.min} ~ ${bounds.max}）` : '';
        const input = this._prompt(`${title}${hint}`, String(current));
        if (input === null || input === undefined) return;
        const trimmed = String(input).trim();
        if (!trimmed) return;
        const parsed = Number(trimmed);
        if (!Number.isFinite(parsed)) {
          this._alert('请输入有效数字。');
          return;
        }
        this._config.set(key, parsed);
      }

      render() {
        const canUnregister = typeof this._gm.unregisterMenuCommand === 'function';
        if (this._commandIds.length > 0 && !canUnregister) {
          // Avoid duplicate menu entries on managers without unregister support
          return;
        }
        this._clearRegistered();

        const cfg = this._config.getAll();

        this._register(
          `${cfg.enabled ? '🟢' : '⏸️'} 预加载：${cfg.enabled ? '已开启' : '已暂停'}（点击切换）`,
          () => this._config.set('enabled', !this._config.get('enabled'))
        );

        this._register(
          `${cfg.showIndicator ? '●' : '○'} 预加载绿点提示：${cfg.showIndicator ? '开启' : '关闭'}`,
          () => this._config.set('showIndicator', !this._config.get('showIndicator'))
        );

        this._register(
          `💬 跳过 0 回复推文：${cfg.skipZeroReplies ? '开启' : '关闭'}`,
          () => this._config.set('skipZeroReplies', !this._config.get('skipZeroReplies'))
        );

        this._register(
          `⏱️ 视口停留延迟：${cfg.dwellMs}ms`,
          () => this._promptNumber('设置视口停留触发时间（毫秒）', 'dwellMs')
        );

        this._register(
          `🖱️ 鼠标悬停加速：${cfg.hoverMs}ms`,
          () => this._promptNumber('设置鼠标悬停加速触发时间（毫秒）', 'hoverMs')
        );

        this._register(
          `🛡️ 限流安全保留额度：${cfg.rateLimitReserve}`,
          () => this._promptNumber('设置 TweetDetail 剩余配额安全保留值（低于此值自动暂停预加载）', 'rateLimitReserve')
        );

        this._register('📊 查看统计与限流状态', () => {
          const stats = this._getStats();
          this._alert(formatStatsMessage({ ...stats, config: this._config.getAll() }));
        });

        this._register('🧹 清空预加载缓存', () => {
          this._onClearCache();
          this._alert('已清空预加载缓存。');
        });
      }
    }
    Object.assign(exports, { CONFIG_STORAGE_KEY, TEMPLATE_STORAGE_KEY, DEFAULT_CONFIG, CONFIG_BOUNDS, sanitizeConfigValue, sanitizeConfig, createGMStorage, ConfigManager, formatStatsMessage, MenuManager });
  });

  __define('./cache.js', function (exports, require) {
    /**
     * LRU + TTL response cache with in-flight Promise coalescing.
     * Strict invariant: never caches non-200 responses or GraphQL error payloads.
     */

    /**
     * Validate whether a TweetDetail response payload is safe to cache.
     * Returns { ok: true, json } or { ok: false, reason }.
     */
    function validateCacheablePayload(status, bodyText) {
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
    function normalizeHeaders(input) {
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

    class TweetCache {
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
    Object.assign(exports, { validateCacheablePayload, normalizeHeaders, TweetCache });
  });

  __define('./rate-limit.js', function (exports, require) {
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
    function parseRateLimitHeaders(headersInput) {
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

    class RateLimitController {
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
    Object.assign(exports, { parseRateLimitHeaders, RateLimitController });
  });

  __define('./dom-observer.js', function (exports, require) {
    /**
     * DOM observation, viewport dwell + hover acceleration triggers,
     * tweet ID / reply count / ad detection, and subtle preloaded indicator dot.
     */

    const INDICATOR_ATTR = 'data-xrp-indicator';
    const INDICATOR_TWEET_ATTR = 'data-xrp-tweet-id';

    const DETAIL_PAGE_RE = /^\/(?:[^/]+|i\/web)\/status\/(\d+)(?:\/|$)/;
    const STATUS_HREF_RE = /\/status\/(\d+)(?:$|[/?#])/;
    const CANONICAL_STATUS_RE = /\/status\/(\d+)(?:$|\?)/;

    const AD_LABELS = new Set([
      'ad',
      'promoted',
      'sponsored',
      '广告',
      '推广',
      '赞助',
      '廣告',
      '推廣',
      '贊助',
      'プロモーション',
      '広告',
      '프로모션',
      '광고',
      'publicité',
      'anzeige',
      'sponsorisé',
      'promocionado',
      'promovido',
    ]);

    const SUFFIX_MULTIPLIERS = {
      k: 1_000,
      m: 1_000_000,
      b: 1_000_000_000,
      千: 1_000,
      万: 10_000,
      萬: 10_000,
      亿: 100_000_000,
      億: 100_000_000,
      천: 1_000,
      만: 10_000,
      억: 100_000_000,
    };

    /**
     * Check whether a URL pathname points to a tweet detail page.
     */
    function isDetailPageUrl(pathname) {
      if (typeof pathname !== 'string') return false;
      return DETAIL_PAGE_RE.test(pathname);
    }

    /**
     * Extract the focal tweet ID if pathname is a tweet detail page, else null.
     */
    function getDetailPageTweetId(pathname) {
      if (typeof pathname !== 'string') return null;
      const m = pathname.match(DETAIL_PAGE_RE);
      return m ? m[1] : null;
    }

    /**
     * Parse localized reply counts from visible text or aria-label.
     * Supports: "0", "5", "1,234", "1.2K", "3.5M", "2.3万", "1.5萬", "1.2亿",
     * "5 Replies. Reply", "0 条回复。回复", "2.3 万条回复。回复", "Reply", "回复".
     */
    function parseReplyCount(rawText) {
      if (rawText === null || rawText === undefined) return 0;
      const cleaned = String(rawText).replace(/@[\w-]+/g, '').trim();
      if (!cleaned) return 0;

      const match = cleaned.match(
        /(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?\s*(k|m|b|千|万|萬|亿|億|천|만|억)?/i
      );
      if (!match) return 0;

      const intPart = match[1].replace(/,/g, '');
      const fracPart = match[2] ? `.${match[2]}` : '';
      const base = Number(`${intPart}${fracPart}`);
      if (!Number.isFinite(base)) return 0;

      const suffix = match[3] ? match[3].toLowerCase() : '';
      const multiplier = suffix && SUFFIX_MULTIPLIERS[suffix] ? SUFFIX_MULTIPLIERS[suffix] : 1;
      return Math.round(base * multiplier);
    }

    function hasDigits(str) {
      return typeof str === 'string' && /\d/.test(str);
    }

    /**
     * Check whether an element sits inside an embedded quoted tweet container
     * within the outer tweet article.
     */
    function isInsideQuotedTweet(el, article) {
      let node = el ? el.parentElement : null;
      while (node && node !== article) {
        const tag = node.tagName ? node.tagName.toUpperCase() : '';
        const testId = typeof node.getAttribute === 'function' ? node.getAttribute('data-testid') : null;
        const role = typeof node.getAttribute === 'function' ? node.getAttribute('role') : null;

        if (tag === 'ARTICLE') return true;
        if (testId === 'quoteTweet' || testId === 'card.wrapper') return true;
        if (tag === 'DIV' && role === 'link') return true;

        node = node.parentElement;
      }
      return false;
    }

    function normalizeHrefPathname(href) {
      if (typeof href !== 'string' || !href) return '';
      if (href.startsWith('/')) {
        return href.split(/[?#]/)[0];
      }
      try {
        return new URL(href).pathname;
      } catch {
        return href.split(/[?#]/)[0];
      }
    }

    function findAncestorLink(el, stopAt) {
      let node = el;
      while (node && node !== stopAt) {
        if (node.tagName && node.tagName.toUpperCase() === 'A') {
          const href = typeof node.getAttribute === 'function' ? node.getAttribute('href') : node.href;
          if (href && href.includes('/status/')) return node;
        }
        node = node.parentElement;
      }
      return null;
    }

    /**
     * Extract the canonical tweet ID of an article[data-testid="tweet"],
     * excluding links inside embedded quoted tweets, tweet body text, and media subpaths.
     */
    function extractTweetId(article) {
      if (!article || typeof article.querySelectorAll !== 'function') return null;

      // Pass 1: <time> NOT inside a quoted tweet -> ancestor <a href="/.../status/ID">
      const times = Array.from(article.querySelectorAll('time'));
      for (const timeEl of times) {
        if (isInsideQuotedTweet(timeEl, article)) continue;
        const link =
          (typeof timeEl.closest === 'function' ? timeEl.closest('a[href*="/status/"]') : null) ||
          findAncestorLink(timeEl, article);
        if (!link || isInsideQuotedTweet(link, article)) continue;
        const href = (typeof link.getAttribute === 'function' ? link.getAttribute('href') : link.href) || '';
        const pathname = normalizeHrefPathname(href);
        const m = pathname.match(STATUS_HREF_RE);
        if (m) return m[1];
      }

      const links = Array.from(article.querySelectorAll('a[href*="/status/"]'));
      if (links.length === 0) return null;

      const mainLinks = links.filter(
        (link) => !isInsideQuotedTweet(link, article) && !isInsideContentText(link, article)
      );

      // Pass 2: Non-quoted link containing <time> (for minimal mocks where querySelectorAll('time') may differ)
      for (const link of mainLinks) {
        const hasTime = typeof link.querySelector === 'function' && Boolean(link.querySelector('time'));
        if (!hasTime) continue;
        const href = (typeof link.getAttribute === 'function' ? link.getAttribute('href') : link.href) || '';
        const pathname = normalizeHrefPathname(href);
        const m = pathname.match(STATUS_HREF_RE);
        if (m) return m[1];
      }

      // Pass 3: Non-quoted exact canonical /<user>/status/<id> link (avoid /photo/, /video/, /analytics)
      for (const link of mainLinks) {
        const href = (typeof link.getAttribute === 'function' ? link.getAttribute('href') : link.href) || '';
        const pathname = normalizeHrefPathname(href);
        const m = pathname.match(CANONICAL_STATUS_RE);
        if (m) return m[1];
      }

      // Pass 4: Fallback to any non-quoted, non-tweetText /status/<id> link excluding analytics/media if possible
      for (const link of mainLinks) {
        const href = (typeof link.getAttribute === 'function' ? link.getAttribute('href') : link.href) || '';
        const pathname = normalizeHrefPathname(href);
        if (/\/(?:photo|video|analytics|retweets|likes|quotes)(?:\/|$)/.test(pathname)) continue;
        const m = pathname.match(STATUS_HREF_RE);
        if (m) return m[1];
      }

      return null;
    }

    /**
     * Extract reply count from the main tweet's [data-testid="reply"] button.
     * Prefers aria-label (exact raw count in EN/ZH), falling back to visible text, else 0.
     * Returns { count: number | null, known: boolean }.
     */
    function extractReplyCount(article) {
      if (!article || typeof article.querySelectorAll !== 'function') {
        return { count: null, known: false };
      }

      const buttons = Array.from(article.querySelectorAll('[data-testid="reply"]'));
      const replyBtn = buttons.find((btn) => !isInsideQuotedTweet(btn, article)) || buttons[0];
      if (!replyBtn) {
        return { count: null, known: false };
      }

      const ariaLabel =
        typeof replyBtn.getAttribute === 'function' ? (replyBtn.getAttribute('aria-label') || '').trim() : '';
      const text = (replyBtn.innerText || replyBtn.textContent || '').trim();

      // Check aria-label first (contains exact raw count like "1,234 Replies. Reply" or "12 回复。回复")
      const cleanedAria = ariaLabel.replace(/@[\w-]+/g, '');
      if (hasDigits(cleanedAria)) {
        return { count: parseReplyCount(cleanedAria), known: true };
      }
      // Fallback to visible counter text ("5", "1.2K", "2.3万", "1.5M")
      if (hasDigits(text)) {
        return { count: parseReplyCount(text), known: true };
      }
      // Button exists with no numeric count (e.g. aria-label="Reply" / "回复" and empty counter) => 0 replies
      return { count: 0, known: true };
    }

    function isInsideContentText(el, article) {
      let node = el;
      while (node && node !== article) {
        const testId = typeof node.getAttribute === 'function' ? node.getAttribute('data-testid') : null;
        if (testId === 'tweetText' || testId === 'User-Name' || testId === 'quoteTweet') {
          return true;
        }
        node = node.parentElement;
      }
      return false;
    }

    function hasOuterPlacementTracking(article) {
      if (typeof article.closest === 'function') {
        const outer = article.closest('[data-testid="placementTracking"]');
        if (outer && outer !== article) return true;
      }
      let node = article.parentElement;
      let depth = 0;
      while (node && depth < 8) {
        const testId = typeof node.getAttribute === 'function' ? node.getAttribute('data-testid') : null;
        if (testId === 'placementTracking') return true;
        node = node.parentElement;
        depth += 1;
      }
      return false;
    }

    function hasReactPromotedFiber(article) {
      try {
        const fiberKey = Object.keys(article).find(
          (k) => k.startsWith('__reactFiber$') || k.startsWith('__reactProps$')
        );
        if (!fiberKey) return false;
        let node = article[fiberKey];
        let steps = 0;
        while (node && steps < 12) {
          const props = node.memoizedProps || node;
          if (props && (props.promotedMetadata || props.promotedContent || props.isPromoted === true)) {
            return true;
          }
          node = node.return;
          steps += 1;
        }
      } catch {
        // Ignore fiber inspection errors
      }
      return false;
    }

    /**
     * Detect whether a tweet card is a promoted/ad tweet without false positives
     * on normal organic video tweets (which have placementTracking INSIDE article)
     * or tweets mentioning "Ad" / "广告" in their body text.
     */
    function isPromotedTweet(article) {
      if (!article || typeof article.querySelector !== 'function') return false;

      // (a) Outer placementTracking ancestor wraps promoted tweets (never query inside article!)
      if (hasOuterPlacementTracking(article)) {
        return true;
      }

      // (b) Explicit promotedIndicator element
      if (article.querySelector('[data-testid="promotedIndicator"]')) {
        return true;
      }

      // (c) Non-quoted, non-tweetText metadata badge spans with exact ad/promoted label
      if (typeof article.querySelectorAll === 'function') {
        const spans = Array.from(article.querySelectorAll('span'));
        for (const span of spans) {
          if (isInsideContentText(span, article) || isInsideQuotedTweet(span, article)) {
            continue;
          }
          const txt = (span.textContent || '').trim().toLowerCase();
          if (!txt || txt.length > 28) continue;
          if (AD_LABELS.has(txt)) {
            return true;
          }
          if (
            txt.startsWith('promoted by ') ||
            (txt.startsWith('由') && (txt.endsWith('推广') || txt.endsWith('推廣')))
          ) {
            return true;
          }
        }
      }

      // (d) Optional React fiber check for promotedContent / promotedMetadata
      if (hasReactPromotedFiber(article)) {
        return true;
      }

      return false;
    }

    /**
     * Create or update the subtle translucent green dot indicator in the corner of a tweet card.
     */
    function ensurePreloadedIndicator(article, tweetId, doc) {
      if (!article || !doc || typeof doc.createElement !== 'function') return null;

      let dot =
        typeof article.querySelector === 'function'
          ? article.querySelector(`[${INDICATOR_ATTR}="1"]`)
          : null;

      if (!dot) {
        // Ensure article establishes a positioning context without breaking layout
        if (article.style && !article.style.position) {
          const view = doc.defaultView;
          const computedPos =
            view && typeof view.getComputedStyle === 'function'
              ? view.getComputedStyle(article).position
              : '';
          if (!computedPos || computedPos === 'static') {
            article.style.position = 'relative';
          }
        }

        dot = doc.createElement('span');
        dot.setAttribute(INDICATOR_ATTR, '1');
        dot.setAttribute('aria-hidden', 'true');
        dot.setAttribute('title', 'Replies preloaded');
        if (dot.style) {
          dot.style.position = 'absolute';
          dot.style.top = '8px';
          dot.style.right = '8px';
          dot.style.width = '7px';
          dot.style.height = '7px';
          dot.style.borderRadius = '50%';
          dot.style.background = 'rgba(34, 197, 94, 0.65)';
          dot.style.boxShadow = '0 0 4px rgba(34, 197, 94, 0.35)';
          dot.style.pointerEvents = 'none';
          dot.style.zIndex = '2';
        }
        article.appendChild(dot);
      }

      dot.setAttribute(INDICATOR_TWEET_ATTR, String(tweetId));
      return dot;
    }

    function removePreloadedIndicator(article) {
      if (!article || typeof article.querySelector !== 'function') return;
      const dot = article.querySelector(`[${INDICATOR_ATTR}="1"]`);
      if (dot && typeof dot.remove === 'function') {
        dot.remove();
      } else if (dot && dot.parentElement && typeof dot.parentElement.removeChild === 'function') {
        dot.parentElement.removeChild(dot);
      }
    }

    class TweetObserver {
      constructor({
        document: doc,
        window: win,
        config,
        onTrigger,
        onCancel = () => {},
        isPreloaded = () => false,
        isInFlight = () => false,
        IntersectionObserverCtor,
        MutationObserverCtor,
        setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
        clearTimeoutFn = (id) => clearTimeout(id),
        now = () => Date.now(),
        scrollStabilityMs = 150,
        visibilityThreshold = 0.35,
      }) {
        this._doc = doc;
        this._win = win;
        this._config = config;
        this._onTrigger = onTrigger;
        this._onCancel = onCancel;
        this._isPreloaded = isPreloaded;
        this._isInFlight = isInFlight;
        this._IntersectionObserver =
          IntersectionObserverCtor || (win && win.IntersectionObserver) || globalThis.IntersectionObserver;
        this._MutationObserver =
          MutationObserverCtor || (win && win.MutationObserver) || globalThis.MutationObserver;
        this._setTimeout = setTimeoutFn;
        this._clearTimeout = clearTimeoutFn;
        this._now = now;
        this._scrollStabilityMs = scrollStabilityMs;
        this._visibilityThreshold = visibilityThreshold;

        this._started = false;
        this._io = null;
        this._mo = null;
        this._lastScrollAt = 0;

        // Active tracked articles -> state record
        this._articles = new Map();
        // Deduplicate skip metrics per tweetId
        this._countedSkippedZero = new Set();
        this._countedSkippedAds = new Set();

        this._stats = {
          skippedZeroReplies: 0,
          skippedAds: 0,
          dwellTriggers: 0,
          hoverTriggers: 0,
          cancelledTriggers: 0,
        };

        this._onScroll = this._handleScroll.bind(this);
      }

      _getCfg(key) {
        if (typeof this._config.get === 'function') {
          return this._config.get(key);
        }
        return this._config[key];
      }

      _getPathname() {
        return (this._win && this._win.location && this._win.location.pathname) || '/';
      }

      _isVisibleEntry(entry) {
        if (!entry || !entry.isIntersecting) return false;
        const ratio = typeof entry.intersectionRatio === 'number' ? entry.intersectionRatio : 1;
        if (ratio >= this._visibilityThreshold) return true;

        // Handle very tall tweets whose intersectionRatio can be < 0.35 while covering viewport
        const viewportHeight = (this._win && this._win.innerHeight) || 0;
        const rect = entry.boundingClientRect;
        const visRect = entry.intersectionRect;
        if (viewportHeight > 0 && rect && visRect && rect.height > viewportHeight * 0.6) {
          return visRect.height >= viewportHeight * this._visibilityThreshold;
        }
        return false;
      }

      start() {
        if (this._started) return;
        this._started = true;

        if (this._IntersectionObserver) {
          this._io = new this._IntersectionObserver(
            (entries) => this._handleIntersections(entries),
            { threshold: [0, this._visibilityThreshold, 0.5] }
          );
        }

        if (this._win && typeof this._win.addEventListener === 'function') {
          this._win.addEventListener('scroll', this._onScroll, { passive: true });
        }

        if (this._MutationObserver && this._doc && (this._doc.body || this._doc.documentElement)) {
          this._mo = new this._MutationObserver((mutations) => this._handleMutations(mutations));
          this._mo.observe(this._doc.body || this._doc.documentElement, {
            childList: true,
            subtree: true,
          });
        }

        this.scan();
      }

      stop() {
        if (!this._started) return;
        this._started = false;

        if (this._io && typeof this._io.disconnect === 'function') {
          this._io.disconnect();
          this._io = null;
        }
        if (this._mo && typeof this._mo.disconnect === 'function') {
          this._mo.disconnect();
          this._mo = null;
        }
        if (this._win && typeof this._win.removeEventListener === 'function') {
          this._win.removeEventListener('scroll', this._onScroll);
        }

        for (const article of Array.from(this._articles.keys())) {
          this._unobserveArticle(article);
        }
      }

      scan() {
        if (!this._doc || typeof this._doc.querySelectorAll !== 'function') return;
        const nodes = this._doc.querySelectorAll('article[data-testid="tweet"]');
        for (const article of nodes) {
          this.observeArticle(article);
        }
      }

      observeArticle(article) {
        if (!article || this._articles.has(article)) return;

        const onEnter = () => this._handleHoverEnter(article);
        const onLeave = () => this._handleHoverLeave(article);

        const state = {
          article,
          tweetId: extractTweetId(article),
          visible: false,
          hovered: false,
          dwellTimer: null,
          hoverTimer: null,
          onEnter,
          onLeave,
        };

        this._articles.set(article, state);

        if (typeof article.addEventListener === 'function') {
          article.addEventListener('mouseenter', onEnter);
          article.addEventListener('mouseleave', onLeave);
        }
        if (this._io && typeof this._io.observe === 'function') {
          this._io.observe(article);
        }

        this._syncArticleIndicator(article, state);
      }

      _unobserveArticle(article) {
        const state = this._articles.get(article);
        if (!state) return;

        this._clearTimers(state, true);
        if (typeof article.removeEventListener === 'function') {
          article.removeEventListener('mouseenter', state.onEnter);
          article.removeEventListener('mouseleave', state.onLeave);
        }
        if (this._io && typeof this._io.unobserve === 'function') {
          this._io.unobserve(article);
        }
        this._articles.delete(article);
      }

      _handleScroll() {
        this._lastScrollAt = this._now();
      }

      _handleMutations(mutations) {
        for (const m of mutations) {
          if (m.addedNodes) {
            for (const node of m.addedNodes) {
              this._scanSubtreeForAdd(node);
            }
          }
          if (m.removedNodes) {
            for (const node of m.removedNodes) {
              this._scanSubtreeForRemove(node);
            }
          }
        }
      }

      _scanSubtreeForAdd(node) {
        if (!node || node.nodeType !== 1) return;
        if (
          typeof node.matches === 'function' &&
          node.matches('article[data-testid="tweet"]')
        ) {
          this.observeArticle(node);
        }
        if (typeof node.querySelectorAll === 'function') {
          const nested = node.querySelectorAll('article[data-testid="tweet"]');
          for (const art of nested) {
            this.observeArticle(art);
          }
        }
      }

      _scanSubtreeForRemove(node) {
        if (!node || node.nodeType !== 1) return;
        if (this._articles.has(node)) {
          this._unobserveArticle(node);
        }
        if (typeof node.querySelectorAll === 'function') {
          const nested = node.querySelectorAll('article[data-testid="tweet"]');
          for (const art of nested) {
            if (this._articles.has(art)) {
              this._unobserveArticle(art);
            }
          }
        }
      }

      _handleIntersections(entries) {
        for (const entry of entries) {
          const article = entry.target;
          let state = this._articles.get(article);
          if (!state) {
            this.observeArticle(article);
            state = this._articles.get(article);
          }
          if (!state) continue;

          const isVisible = this._isVisibleEntry(entry);
          if (isVisible) {
            state.visible = true;
            this._refreshTweetId(article, state);
            this._scheduleDwell(article, state);
          } else {
            state.visible = false;
            this._clearDwellTimer(state, true);
            if (!state.hovered && state.tweetId) {
              this._onCancel(state.tweetId);
            }
          }
        }
      }

      _handleHoverEnter(article) {
        const state = this._articles.get(article);
        if (!state) return;
        state.hovered = true;
        this._refreshTweetId(article, state);
        this._scheduleHover(article, state);
      }

      _handleHoverLeave(article) {
        const state = this._articles.get(article);
        if (!state) return;
        state.hovered = false;
        this._clearHoverTimer(state, true);
        if (!state.visible && state.tweetId) {
          this._onCancel(state.tweetId);
        }
      }

      _refreshTweetId(article, state) {
        const freshId = extractTweetId(article);
        if (freshId && freshId !== state.tweetId) {
          // Article recycled by virtual scroller for a different tweet
          this._clearTimers(state, false);
          state.tweetId = freshId;
          this._syncArticleIndicator(article, state);
        } else if (freshId && !state.tweetId) {
          state.tweetId = freshId;
          this._syncArticleIndicator(article, state);
        }
        return state.tweetId;
      }

      _clearDwellTimer(state, countCancel = false) {
        if (state.dwellTimer !== null) {
          this._clearTimeout(state.dwellTimer);
          state.dwellTimer = null;
          if (countCancel) {
            this._stats.cancelledTriggers += 1;
          }
        }
      }

      _clearHoverTimer(state, countCancel = false) {
        if (state.hoverTimer !== null) {
          this._clearTimeout(state.hoverTimer);
          state.hoverTimer = null;
          if (countCancel) {
            this._stats.cancelledTriggers += 1;
          }
        }
      }

      _clearTimers(state, countCancel = false) {
        this._clearDwellTimer(state, countCancel);
        this._clearHoverTimer(state, countCancel);
      }

      /**
       * Evaluate whether an article is currently eligible for background preloading.
       * Returns { eligible: true, tweetId, replyCount } or { eligible: false, reason }.
       */
      _evaluateEligibility(article, state) {
        if (!this._getCfg('enabled')) {
          return { eligible: false, reason: 'disabled' };
        }
        if (isDetailPageUrl(this._getPathname())) {
          return { eligible: false, reason: 'detail-page' };
        }

        const tweetId = this._refreshTweetId(article, state);
        if (!tweetId) {
          return { eligible: false, reason: 'no-tweet-id' };
        }

        if (this._isPreloaded(tweetId)) {
          this._syncArticleIndicator(article, state);
          return { eligible: false, reason: 'already-cached' };
        }
        if (this._isInFlight(tweetId)) {
          return { eligible: false, reason: 'in-flight' };
        }

        if (isPromotedTweet(article)) {
          if (!this._countedSkippedAds.has(tweetId)) {
            this._countedSkippedAds.add(tweetId);
            this._stats.skippedAds += 1;
          }
          return { eligible: false, reason: 'promoted' };
        }

        const replyInfo = extractReplyCount(article);
        if (this._getCfg('skipZeroReplies') && replyInfo.known && replyInfo.count === 0) {
          if (!this._countedSkippedZero.has(tweetId)) {
            this._countedSkippedZero.add(tweetId);
            this._stats.skippedZeroReplies += 1;
          }
          return { eligible: false, reason: 'zero-replies' };
        }

        return { eligible: true, tweetId, replyCount: replyInfo.count };
      }

      _scheduleDwell(article, state) {
        if (state.dwellTimer !== null) return;
        const check = this._evaluateEligibility(article, state);
        if (!check.eligible) return;

        const delayMs = this._getCfg('dwellMs') ?? 1000;
        state.dwellTimer = this._setTimeout(() => {
          state.dwellTimer = null;
          if (!state.visible) return;

          // Scroll stability check: if actively scrolling right now, defer briefly
          const sinceScroll = this._lastScrollAt > 0 ? this._now() - this._lastScrollAt : Infinity;
          if (this._scrollStabilityMs > 0 && sinceScroll < this._scrollStabilityMs) {
            const waitMore = this._scrollStabilityMs - sinceScroll;
            state.dwellTimer = this._setTimeout(() => {
              state.dwellTimer = null;
              if (!state.visible) return;
              this._fireTrigger(article, state, 'dwell');
            }, waitMore);
            return;
          }

          this._fireTrigger(article, state, 'dwell');
        }, delayMs);
      }

      _scheduleHover(article, state) {
        if (state.hoverTimer !== null) return;
        const check = this._evaluateEligibility(article, state);
        if (!check.eligible) return;

        const delayMs = this._getCfg('hoverMs') ?? 250;
        state.hoverTimer = this._setTimeout(() => {
          state.hoverTimer = null;
          if (!state.hovered) return;
          this._fireTrigger(article, state, 'hover');
        }, delayMs);
      }

      _fireTrigger(article, state, trigger) {
        const check = this._evaluateEligibility(article, state);
        if (!check.eligible) return;

        // Cancel any other pending timer on this card to prevent duplicate trigger
        this._clearTimers(state, false);

        if (trigger === 'hover') {
          this._stats.hoverTriggers += 1;
        } else {
          this._stats.dwellTriggers += 1;
        }

        try {
          this._onTrigger(check.tweetId, {
            trigger,
            priority: trigger === 'hover' ? 10 : 0,
            replyCount: check.replyCount,
            article,
          });
        } catch {
          // Fail-open: never break page observers
        }
      }

      _syncArticleIndicator(article, state) {
        const show = Boolean(this._getCfg('showIndicator'));
        const tweetId = state.tweetId;
        if (show && tweetId && this._isPreloaded(tweetId)) {
          ensurePreloadedIndicator(article, tweetId, this._doc);
        } else {
          removePreloadedIndicator(article);
        }
      }

      /**
       * Immediately update the green dot for all tracked cards matching tweetId.
       */
      markPreloaded(tweetId) {
        const id = String(tweetId);
        for (const [article, state] of this._articles.entries()) {
          if (state.tweetId === id) {
            this._syncArticleIndicator(article, state);
          }
        }
      }

      /**
       * Re-sync green dots on every tracked card (e.g. after toggling showIndicator or clearing cache).
       */
      syncIndicators() {
        for (const [article, state] of this._articles.entries()) {
          this._syncArticleIndicator(article, state);
        }
      }

      /**
       * Cancel all pending timers (e.g. on SPA navigation or disabling preloading).
       */
      cancelAllPending() {
        for (const state of this._articles.values()) {
          this._clearTimers(state, false);
        }
      }

      getStats() {
        return {
          trackedArticles: this._articles.size,
          ...this._stats,
        };
      }
    }
    Object.assign(exports, { INDICATOR_ATTR, INDICATOR_TWEET_ATTR, isDetailPageUrl, getDetailPageTweetId, parseReplyCount, isInsideQuotedTweet, extractTweetId, extractReplyCount, isPromotedTweet, ensurePreloadedIndicator, removePreloadedIndicator, TweetObserver });
  });

  __define('./network.js', function (exports, require) {
    /**
     * X TweetDetail protocol handler, cold-start template bootstrap,
     * background preloader, and fail-open dual interceptor (XMLHttpRequest + fetch).
     *
     * Verified protocol invariants (live x.com recon):
     * - X's HttpClient uses XMLHttpRequest (GET, withCredentials=true, responseType="").
     * - Patch unsafeWindow.XMLHttpRequest.prototype & unsafeWindow.fetch directly
     *   at document-start (no inline <script> injection due to nonce CSP).
     * - Cold-start bootstrap extracts queryId + featureSwitches from
     *   webpackChunk_twitter_responsive_web and feature values from Redux store /
     *   __INITIAL_STATE__ script, with GM_setValue + live request capture fallbacks.
     * - Match cache by focalTweetId ONLY when !cursor && (!rankingMode || rankingMode === 'Relevance') && !isReaderMode.
     * - In-flight Promise coalescing prevents duplicate requests on click.
     * - Fail-open safety: any error or paused rate-limit falls through to native network.
     */

    const { TEMPLATE_STORAGE_KEY } = require('./config.js');
    const { normalizeHeaders, validateCacheablePayload } = require('./cache.js');
    const DEFAULT_BEARER_TOKEN =
      'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

    const TWEET_DETAIL_PATH_RE = /\/i\/api\/graphql\/([^/?#]+)\/TweetDetail(?:$|\?)/;

    const DEFAULT_VARIABLES = Object.freeze({
      with_rux_injections: false,
      rankingMode: 'Relevance',
      includePromotedContent: true,
      withCommunity: true,
      withQuickPromoteEligibilityTweetFields: true,
      withBirdwatchNotes: true,
      withVoice: true,
    });

    function safeJsonParse(str) {
      if (typeof str !== 'string' || !str) return null;
      try {
        return JSON.parse(str);
      } catch {
        return null;
      }
    }

    /**
     * Extract a balanced JSON object literal starting at or after startIdx.
     */
    function extractBalancedJsonObject(text, startIdx = 0) {
      if (typeof text !== 'string') return null;
      const openIdx = text.indexOf('{', startIdx);
      if (openIdx === -1) return null;

      let depth = 0;
      let inString = false;
      let escaped = false;

      for (let i = openIdx; i < text.length; i += 1) {
        const ch = text[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
          continue;
        }

        if (ch === '"') {
          inString = true;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
          if (depth === 0) {
            return safeJsonParse(text.slice(openIdx, i + 1));
          }
        }
      }
      return null;
    }

    /**
     * Parse a TweetDetail GraphQL URL and determine if it is eligible for cache matching.
     */
    function parseTweetDetailUrl(rawUrl, origin = 'https://x.com') {
      if (typeof rawUrl !== 'string' || !rawUrl.includes('/TweetDetail')) {
        return null;
      }
      let urlObj;
      try {
        urlObj = new URL(rawUrl, origin);
      } catch {
        return null;
      }

      const pathMatch = urlObj.pathname.match(TWEET_DETAIL_PATH_RE);
      if (!pathMatch) return null;

      const queryId = pathMatch[1];
      const variables = safeJsonParse(urlObj.searchParams.get('variables')) || {};
      const features = safeJsonParse(urlObj.searchParams.get('features'));
      const fieldToggles = safeJsonParse(urlObj.searchParams.get('fieldToggles'));

      const focalTweetId =
        variables && variables.focalTweetId !== undefined && variables.focalTweetId !== null
          ? String(variables.focalTweetId)
          : null;

      const isCacheableRequest =
        Boolean(focalTweetId) &&
        !variables.cursor &&
        (!variables.rankingMode || variables.rankingMode === 'Relevance') &&
        !variables.isReaderMode;

      return {
        url: urlObj.href,
        pathname: urlObj.pathname,
        queryId,
        focalTweetId,
        variables,
        features,
        fieldToggles,
        isCacheableRequest,
      };
    }

    /**
     * Construct a TweetDetail GET URL from a template for a given focalTweetId.
     */
    function buildTweetDetailUrl(tweetId, template, origin = 'https://x.com') {
      if (!template || !template.queryId) {
        throw new Error('Missing TweetDetail queryId in template');
      }
      const variables = {
        ...DEFAULT_VARIABLES,
        ...(template.baseVariables || {}),
        focalTweetId: String(tweetId),
      };
      // Always strip request-specific context that could vary between timeline and detail view
      delete variables.cursor;
      delete variables.referrer;
      delete variables.controller_data;
      delete variables.rux_context;
      delete variables.isReaderMode;

      const params = new URLSearchParams();
      params.set('variables', JSON.stringify(variables));
      if (template.features && typeof template.features === 'object') {
        params.set('features', JSON.stringify(template.features));
      }
      if (template.fieldToggles && typeof template.fieldToggles === 'object' && Object.keys(template.fieldToggles).length > 0) {
        params.set('fieldToggles', JSON.stringify(template.fieldToggles));
      }

      const baseOrigin = String(origin || 'https://x.com').replace(/\/$/, '');
      return `${baseOrigin}/i/api/graphql/${template.queryId}/TweetDetail?${params.toString()}`;
    }

    /**
     * Read a named cookie value from document.cookie string.
     */
    function readCookie(cookieStr, name) {
      if (typeof cookieStr !== 'string' || !cookieStr) return null;
      const parts = cookieStr.split(';');
      const prefix = `${name}=`;
      for (const part of parts) {
        const trimmed = part.trim();
        if (trimmed.startsWith(prefix)) {
          return decodeURIComponent(trimmed.slice(prefix.length));
        }
      }
      return null;
    }

    /**
     * Build exact fieldToggles matching X's fetchTweetDetail module.
     */
    function buildFieldToggles(isTrue) {
      return {
        withPayments: false,
        withDmBlocks: Boolean(isTrue('xchat_post_details_enabled')),
        withArticleRichContentState: Boolean(isTrue('responsive_web_twitter_article_seed_tweet_detail_enabled')),
        withArticlePlainText: false,
        withArticleSummaryText: Boolean(isTrue('responsive_web_grok_article_summary_enabled')),
        withArticleVoiceOver: Boolean(isTrue('responsive_web_grok_article_summary_enabled')),
        withGrokAnalyze: Boolean(isTrue('subscriptions_inapp_grok_analyze')),
        withDisallowedReplyControls: Boolean(isTrue('disallowed_reply_controls_callout_enabled')),
      };
    }

    /**
     * Manages TweetDetail protocol template acquisition:
     * 1. Live request capture (highest priority, persists to GM storage)
     * 2. Cold-start extraction from webpackChunk_twitter_responsive_web + Redux/INITIAL_STATE
     * 3. Persisted GM_setValue template fallback
     * Plus best-effort native x-client-transaction-id generator lookup.
     */
    class TemplateManager {
      constructor({ window: win, document: doc, storage = null, storageKey = TEMPLATE_STORAGE_KEY } = {}) {
        this._win = win;
        this._doc = doc;
        this._storage = storage;
        this._storageKey = storageKey;

        this._template = null;
        this._source = null; // 'live' | 'webpack' | 'storage'
        this._wpReq = null;
        this._txIdGenerator = undefined; // undefined = unsearched, null = unavailable, fn = ready
        this._txIdLastModuleCount = 0;
        this._webpackAttempted = false;

        this._loadFromStorage();
      }

      _loadFromStorage() {
        if (!this._storage) return;
        const raw = this._storage.get(this._storageKey, null);
        const parsed = typeof raw === 'string' ? safeJsonParse(raw) : raw;
        if (parsed && parsed.queryId && parsed.features) {
          this._template = {
            queryId: String(parsed.queryId),
            features: parsed.features,
            fieldToggles: parsed.fieldToggles || null,
            authorization: parsed.authorization || DEFAULT_BEARER_TOKEN,
            baseVariables: parsed.baseVariables || null,
            updatedAt: parsed.updatedAt || 0,
          };
          this._source = 'storage';
        }
      }

      _persist() {
        if (!this._storage || !this._template) return;
        try {
          this._storage.set(this._storageKey, JSON.stringify(this._template));
        } catch {
          // Fail-open
        }
      }

      getTemplate() {
        return this._template;
      }

      getSource() {
        return this._source;
      }

      isReady() {
        return Boolean(this._template && this._template.queryId && this._template.features);
      }

      invalidateQueryId() {
        if (this._source !== 'live') {
          this._template = null;
          this._source = null;
        }
        this._webpackAttempted = false;
      }

      /**
       * Update template from an observed live TweetDetail request.
       */
      captureFromRequest(parsedUrl, requestHeaders = {}) {
        if (!parsedUrl || !parsedUrl.queryId) return false;
        const nextFeatures = parsedUrl.features || (this._template && this._template.features);
        if (!nextFeatures) return false;

        const authHeader =
          requestHeaders.authorization ||
          (this._template && this._template.authorization) ||
          DEFAULT_BEARER_TOKEN;

        const baseVariables = { ...DEFAULT_VARIABLES };
        if (parsedUrl.variables && typeof parsedUrl.variables === 'object') {
          for (const key of Object.keys(DEFAULT_VARIABLES)) {
            if (key in parsedUrl.variables) {
              baseVariables[key] = parsedUrl.variables[key];
            }
          }
        }

        this._template = {
          queryId: parsedUrl.queryId,
          features: nextFeatures,
          fieldToggles: parsedUrl.fieldToggles || (this._template && this._template.fieldToggles) || null,
          authorization: authHeader,
          baseVariables,
          updatedAt: Date.now(),
        };
        this._source = 'live';
        this._persist();
        return true;
      }

      _getWebpackRequire() {
        if (this._wpReq) return this._wpReq;
        const win = this._win;
        if (!win) return null;
        const chunks = win.webpackChunk_twitter_responsive_web;
        if (!chunks || typeof chunks.push !== 'function') return null;

        let captured = null;
        try {
          const chunkId = `__xrp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          chunks.push([[chunkId], {}, (req) => { captured = req; }]);
        } catch {
          return null;
        }
        if (captured && captured.m) {
          this._wpReq = captured;
        }
        return this._wpReq;
      }

      _readFeatureSwitchFromRedux() {
        const doc = this._doc;
        if (!doc || typeof doc.getElementById !== 'function') return null;
        const root = doc.getElementById('react-root');
        if (!root) return null;

        try {
          const containerKey = Object.keys(root).find(
            (k) => k.startsWith('__reactContainer$') || k.startsWith('__reactFiber$')
          );
          if (!containerKey) return null;

          let node = root[containerKey];
          const visited = new Set();
          let steps = 0;

          // Breadth-first search limited to top React tree to locate Redux Provider store
          const queue = [node];
          while (queue.length > 0 && steps < 500) {
            const cur = queue.shift();
            if (!cur || visited.has(cur)) continue;
            visited.add(cur);
            steps += 1;

            const store =
              (cur.memoizedProps && cur.memoizedProps.store) ||
              (cur.stateNode && cur.stateNode.store) ||
              (cur.memoizedProps && cur.memoizedProps.value && cur.memoizedProps.value.store);

            if (store && typeof store.getState === 'function') {
              const state = store.getState();
              if (state && state.featureSwitch) {
                return state.featureSwitch;
              }
            }
            if (cur.child) queue.push(cur.child);
            if (cur.sibling) queue.push(cur.sibling);
          }
        } catch {
          return null;
        }
        return null;
      }

      _readFeatureSwitchFromInitialStateScript() {
        const doc = this._doc;
        if (!doc || typeof doc.querySelectorAll !== 'function') return null;
        try {
          const scripts = doc.querySelectorAll('script');
          for (const script of scripts) {
            const text = script.textContent || '';
            const marker = 'window.__INITIAL_STATE__=';
            const idx = text.indexOf(marker);
            if (idx === -1) continue;
            const state = extractBalancedJsonObject(text, idx + marker.length);
            if (state && state.featureSwitch) {
              return state.featureSwitch;
            }
          }
        } catch {
          return null;
        }
        return null;
      }

      /**
       * Cold-start bootstrap from webpackChunk_twitter_responsive_web + featureSwitch state.
       */
      bootstrapFromWebpack() {
        if (this._source === 'live') return true;
        const wpReq = this._getWebpackRequire();
        if (!wpReq || !wpReq.m) return false;

        let tweetDetailMeta = null;
        try {
          for (const modId of Object.keys(wpReq.m)) {
            const modFn = wpReq.m[modId];
            if (typeof modFn !== 'function') continue;
            const src = Function.prototype.toString.call(modFn);
            if (!src.includes('TweetDetail') || !src.includes('queryId')) continue;

            let exp;
            try {
              exp = wpReq(modId);
            } catch {
              continue;
            }
            const candidates = [exp, exp && exp.default, ...(exp && typeof exp === 'object' ? Object.values(exp) : [])];
            for (const cand of candidates) {
              if (cand && typeof cand === 'object' && cand.operationName === 'TweetDetail' && cand.queryId) {
                tweetDetailMeta = cand;
                break;
              }
            }
            if (tweetDetailMeta) break;
          }
        } catch {
          return false;
        }

        if (!tweetDetailMeta) return false;

        const fsState = this._readFeatureSwitchFromRedux() || this._readFeatureSwitchFromInitialStateScript();
        if (!fsState) {
          // If we already have features from storage, at least update queryId
          if (this._template && this._template.features) {
            this._template = {
              ...this._template,
              queryId: String(tweetDetailMeta.queryId),
              updatedAt: Date.now(),
            };
            return true;
          }
          return false;
        }

        const userCfg = (fsState.user && fsState.user.config) || {};
        const defaultCfg = fsState.defaultConfig || {};
        const isTrue = (key) => {
          if (userCfg[key] && 'value' in userCfg[key]) {
            return Boolean(userCfg[key].value);
          }
          if (defaultCfg[key] && 'value' in defaultCfg[key]) {
            return Boolean(defaultCfg[key].value);
          }
          return false;
        };

        const featureKeys =
          (tweetDetailMeta.metadata && Array.isArray(tweetDetailMeta.metadata.featureSwitches)
            ? tweetDetailMeta.metadata.featureSwitches
            : []) || [];

        const features = {};
        for (const key of featureKeys) {
          features[key] = isTrue(key);
        }

        const fieldToggles = buildFieldToggles(isTrue);

        this._template = {
          queryId: String(tweetDetailMeta.queryId),
          features,
          fieldToggles,
          authorization: (this._template && this._template.authorization) || DEFAULT_BEARER_TOKEN,
          baseVariables: { ...DEFAULT_VARIABLES },
          updatedAt: Date.now(),
        };
        this._source = 'webpack';
        this._webpackAttempted = true;
        this._persist();
        return true;
      }

      /**
       * Ensure a usable template is ready, preferring live > webpack > persisted GM storage.
       */
      ensureTemplate() {
        if (this._source === 'live' && this.isReady()) {
          return this._template;
        }
        if (!this._webpackAttempted || !this.isReady()) {
          this.bootstrapFromWebpack();
        }
        return this.isReady() ? this._template : null;
      }

      /**
       * Best-effort lookup of X's native x-client-transaction-id async generator.
       * Returns header string or null (safely omitted if unavailable).
       */
      async generateTransactionId(origin, pathname, method = 'GET') {
        try {
          const wpReq = this._getWebpackRequire();
          const modCount = wpReq && wpReq.m ? Object.keys(wpReq.m).length : 0;
          if (
            this._txIdGenerator === undefined ||
            (this._txIdGenerator === null && modCount > this._txIdLastModuleCount)
          ) {
            this._txIdLastModuleCount = modCount;
            this._txIdGenerator = this._findTxIdGenerator();
          }
          if (typeof this._txIdGenerator !== 'function') {
            return null;
          }
          const timeoutPromise = new Promise((resolve) => setTimeout(() => resolve(null), 1200));
          const genPromise = Promise.resolve(this._txIdGenerator(origin, pathname, method))
            .then((val) => (typeof val === 'string' && val.length > 0 ? val : null))
            .catch(() => null);
          return await Promise.race([genPromise, timeoutPromise]);
        } catch {
          return null;
        }
      }

      _findTxIdGenerator() {
        const wpReq = this._getWebpackRequire();
        if (!wpReq || !wpReq.m) return null;

        try {
          for (const modId of Object.keys(wpReq.m)) {
            const modFn = wpReq.m[modId];
            if (typeof modFn !== 'function') continue;
            const src = Function.prototype.toString.call(modFn);
            if (!src.includes('rweb_client_transaction_id_enabled') || !src.includes('x-client-transaction-id')) {
              continue;
            }
            let exp;
            try {
              exp = wpReq(modId);
            } catch {
              continue;
            }
            if (!exp || typeof exp !== 'object') continue;

            const visited = new Set();
            const stack = [exp];
            while (stack.length > 0) {
              const cur = stack.pop();
              if (!cur || visited.has(cur)) continue;
              visited.add(cur);

              if (typeof cur === 'function') {
                const fnSrc = Function.prototype.toString.call(cur);
                if (cur.length === 3 && fnSrc.includes('jf.x.com')) {
                  return cur;
                }
              } else if (typeof cur === 'object') {
                for (const val of Object.values(cur)) {
                  if (val && (typeof val === 'function' || typeof val === 'object')) {
                    stack.push(val);
                  }
                }
              }
            }
          }
        } catch {
          return null;
        }
        return null;
      }
    }

    /**
     * Create a browser Event / ProgressEvent if available, else a plain event object.
     */
    function createSyntheticEvent(win, type, target, extra = {}) {
      const isProgress = type === 'progress' || type === 'load' || type === 'loadend';
      if (win) {
        try {
          if (isProgress && typeof win.ProgressEvent === 'function') {
            return new win.ProgressEvent(type, {
              lengthComputable: Boolean(extra.lengthComputable),
              loaded: extra.loaded || 0,
              total: extra.total || 0,
            });
          }
          if (typeof win.Event === 'function') {
            return new win.Event(type);
          }
        } catch {
          // Fallback to plain object
        }
      }
      return { type, target, currentTarget: target, ...extra };
    }

    /**
     * Fire an XHR event cleanly across BOTH real browser XMLHttpRequest (where
     * dispatchEvent invokes IDL on<type> handlers automatically) and Node mock XHRs
     * (where dispatchEvent may only invoke addEventListener listeners).
     * Guarantees every listener and on<type> handler fires AT MOST ONCE.
     */
    function fireXhrEvent(win, xhr, type, extra = {}) {
      const ev = createSyntheticEvent(win, type, xhr, extra);
      const prop = `on${type}`;
      const origHandler = typeof xhr[prop] === 'function' ? xhr[prop] : null;

      if (typeof xhr.dispatchEvent === 'function') {
        if (!origHandler) {
          try {
            xhr.dispatchEvent(ev);
          } catch {
            // Isolate user listener errors
          }
          return;
        }

        let propCalled = false;
        let wrapped = false;
        const spy = function (...args) {
          propCalled = true;
          return origHandler.apply(this, args);
        };

        try {
          xhr[prop] = spy;
          wrapped = xhr[prop] === spy;
        } catch {
          wrapped = false;
        }

        try {
          xhr.dispatchEvent(ev);
        } finally {
          if (wrapped && xhr[prop] === spy) {
            try {
              xhr[prop] = origHandler;
            } catch {
              // Ignore
            }
          }
        }

        if (!propCalled) {
          origHandler.call(xhr, ev);
        }
      } else if (origHandler) {
        origHandler.call(xhr, ev);
      }
    }

    /**
     * Build a standard Fetch Response object from a cached TweetDetail entry.
     */
    function createFetchResponseFromEntry(entry, requestUrl, ResponseCtor = globalThis.Response) {
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        ...(entry.headers || {}),
      };
      const res = new ResponseCtor(entry.bodyText, {
        status: entry.status,
        statusText: entry.statusText || 'OK',
        headers,
      });
      try {
        Object.defineProperty(res, 'url', {
          value: requestUrl || entry.url || '',
          configurable: true,
        });
      } catch {
        // Ignore if non-configurable
      }
      return res;
    }

    /**
     * Deliver a cached TweetDetail entry into an XMLHttpRequest instance with full
     * lifecycle fidelity: readyState 2 -> 3 -> 4, headers, status, responseType
     * ("", "text", "json"), response, responseText, responseURL, and events.
     */
    function deliverSyntheticXhrResponse(win, xhr, meta, entry) {
      const headers = {
        'content-type': 'application/json; charset=utf-8',
        ...(entry.headers || {}),
      };
      const rawHeaders = `${Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n')}\r\n`;

      const bodyText = entry.bodyText;
      const byteLength = bodyText.length;
      const responseUrl = meta.url || entry.url || '';

      const state = {
        readyState: 1,
        status: 0,
        statusText: '',
        hasBody: false,
        cachedJson: undefined,
      };

      const getResponseValue = () => {
        if (!state.hasBody) {
          const rt = xhr.responseType || '';
          return rt === '' || rt === 'text' ? '' : null;
        }
        const rt = xhr.responseType || '';
        if (rt === 'json') {
          if (state.readyState < 4) return null;
          if (state.cachedJson === undefined) {
            state.cachedJson = safeJsonParse(bodyText);
          }
          return state.cachedJson;
        }
        if (rt === 'arraybuffer' && typeof TextEncoder === 'function') {
          return new TextEncoder().encode(bodyText).buffer;
        }
        return bodyText;
      };

      const defineProp = (name, descriptor) => {
        Object.defineProperty(xhr, name, { configurable: true, ...descriptor });
      };

      defineProp('readyState', { get: () => state.readyState });
      defineProp('status', { get: () => state.status });
      defineProp('statusText', { get: () => state.statusText });
      defineProp('responseURL', { get: () => responseUrl });
      defineProp('responseText', { get: () => (state.hasBody ? bodyText : '') });
      defineProp('response', { get: getResponseValue });
      defineProp('getResponseHeader', {
        value: (name) => {
          if (state.readyState < 2 || !name) return null;
          const key = String(name).toLowerCase();
          return key in headers ? headers[key] : null;
        },
      });
      defineProp('getAllResponseHeaders', {
        value: () => (state.readyState < 2 ? '' : rawHeaders),
      });

      // Deliver asynchronously via microtask (<1ms) so xhr.send() returns first
      Promise.resolve().then(() => {
        if (meta.aborted) return;

        // 2: HEADERS_RECEIVED
        state.readyState = 2;
        state.status = entry.status;
        state.statusText = entry.statusText || 'OK';
        fireXhrEvent(win, xhr, 'readystatechange');
        if (meta.aborted) return;

        // 3: LOADING
        state.readyState = 3;
        state.hasBody = true;
        fireXhrEvent(win, xhr, 'readystatechange');
        fireXhrEvent(win, xhr, 'progress', {
          lengthComputable: true,
          loaded: byteLength,
          total: byteLength,
        });
        if (meta.aborted) return;

        // 4: DONE
        state.readyState = 4;
        fireXhrEvent(win, xhr, 'readystatechange');
        if (meta.aborted) return;

        const loadExtra = {
          lengthComputable: true,
          loaded: byteLength,
          total: byteLength,
        };
        fireXhrEvent(win, xhr, 'load', loadExtra);
        fireXhrEvent(win, xhr, 'loadend', loadExtra);
      });
    }

    /**
     * Coordinates dual XHR + fetch interception and background TweetDetail preloading.
     */
    class NetworkController {
      constructor({
        window: win,
        document: doc,
        config,
        cache,
        rateLimit,
        templateManager,
        onPreloadSuccess = () => {},
        onPreloadError = () => {},
        onCacheHit = () => {},
        nativeFetch: customNativeFetch = null,
        ResponseCtor = null,
      }) {
        this._win = win;
        this._doc = doc;
        this._config = config;
        this._cache = cache;
        this._rateLimit = rateLimit;
        this._templateManager = templateManager;
        this._onPreloadSuccess = onPreloadSuccess;
        this._onPreloadError = onPreloadError;
        this._onCacheHit = onCacheHit;

        this._nativeFetch =
          customNativeFetch ||
          (win && typeof win.fetch === 'function' ? win.fetch.bind(win) : null);
        this._ResponseCtor = ResponseCtor || (win && win.Response) || globalThis.Response;

        this._origFetch = null;
        this._origXhrOpen = null;
        this._origXhrSetRequestHeader = null;
        this._origXhrSend = null;
        this._origXhrAbort = null;
        this._xhrMeta = new WeakMap();
        this._installed = false;

        this._stats = {
          preloaded: 0,
          preloadErrors: 0,
          xhrHits: 0,
          fetchHits: 0,
          failOpens: 0,
        };
      }

      _getCfg(key) {
        return typeof this._config.get === 'function' ? this._config.get(key) : this._config[key];
      }

      _getOrigin() {
        return (this._win && this._win.location && this._win.location.origin) || 'https://x.com';
      }

      /**
       * Install dual interceptors directly on unsafeWindow.XMLHttpRequest.prototype and unsafeWindow.fetch.
       */
      install() {
        if (this._installed || !this._win) return;
        this._installed = true;

        this._installXhrInterceptor();
        this._installFetchInterceptor();
      }

      uninstall() {
        if (!this._installed || !this._win) return;
        this._installed = false;

        if (this._origFetch) {
          this._win.fetch = this._origFetch;
          this._origFetch = null;
        }
        const XHR = this._win.XMLHttpRequest;
        if (XHR && XHR.prototype && this._origXhrOpen) {
          XHR.prototype.open = this._origXhrOpen;
          XHR.prototype.setRequestHeader = this._origXhrSetRequestHeader;
          XHR.prototype.send = this._origXhrSend;
          if (this._origXhrAbort) {
            XHR.prototype.abort = this._origXhrAbort;
          }
          this._origXhrOpen = null;
          this._origXhrSetRequestHeader = null;
          this._origXhrSend = null;
          this._origXhrAbort = null;
        }
      }

      _installXhrInterceptor() {
        const XHR = this._win.XMLHttpRequest;
        if (!XHR || !XHR.prototype) return;

        const proto = XHR.prototype;
        this._origXhrOpen = proto.open;
        this._origXhrSetRequestHeader = proto.setRequestHeader;
        this._origXhrSend = proto.send;
        this._origXhrAbort = proto.abort;

        const self = this;

        proto.open = function xrpOpen(method, url, async, user, password) {
          try {
            const prevMeta = self._xhrMeta.get(this);
            if (prevMeta && prevMeta.synthetic) {
              for (const prop of [
                'readyState',
                'status',
                'statusText',
                'responseURL',
                'responseText',
                'response',
                'getResponseHeader',
                'getAllResponseHeaders',
              ]) {
                try {
                  delete this[prop];
                } catch {
                  // Ignore
                }
              }
            }
            const parsed = parseTweetDetailUrl(String(url), self._getOrigin());
            if (parsed) {
              self._xhrMeta.set(this, {
                method: String(method || 'GET').toUpperCase(),
                url: parsed.url,
                async: async !== false,
                parsed,
                requestHeaders: {},
                synthetic: false,
                aborted: false,
              });
            } else {
              self._xhrMeta.delete(this);
            }
          } catch {
            // Fail-open
          }
          return self._origXhrOpen.apply(this, arguments);
        };

        proto.setRequestHeader = function xrpSetRequestHeader(name, value) {
          try {
            const meta = self._xhrMeta.get(this);
            if (meta && name) {
              meta.requestHeaders[String(name).toLowerCase()] = String(value);
            }
          } catch {
            // Fail-open
          }
          return self._origXhrSetRequestHeader.apply(this, arguments);
        };

        proto.abort = function xrpAbort() {
          const meta = self._xhrMeta.get(this);
          if (meta && meta.synthetic) {
            meta.aborted = true;
            return undefined;
          }
          return self._origXhrAbort.apply(this, arguments);
        };

        proto.send = function xrpSend(body) {
          const meta = self._xhrMeta.get(this);
          if (!meta || !meta.parsed) {
            return self._origXhrSend.apply(this, arguments);
          }

          const sendNative = () => {
            self._attachNativeXhrTap(this, meta);
            return self._origXhrSend.call(this, body);
          };

          try {
            // Passively capture live template from native request
            self._templateManager.captureFromRequest(meta.parsed, meta.requestHeaders);

            const canIntercept =
              Boolean(self._getCfg('enabled')) &&
              meta.method === 'GET' &&
              meta.async &&
              meta.parsed.isCacheableRequest;

            if (!canIntercept) {
              return sendNative();
            }

            const tweetId = meta.parsed.focalTweetId;

            // 1. Immediate cache hit (<1ms)
            const cached = self._cache.get(tweetId);
            if (cached) {
              meta.synthetic = true;
              self._stats.xhrHits += 1;
              self._onCacheHit(tweetId, { transport: 'xhr', coalesced: false });
              deliverSyntheticXhrResponse(self._win, this, meta, cached);
              return undefined;
            }

            // 2. In-flight Promise coalescing (no duplicate request!)
            const inFlight = self._cache.getInFlight(tweetId);
            if (inFlight) {
              meta.synthetic = true;
              self._cache.recordCoalescedHit();
              inFlight.promise
                .then((entry) => {
                  if (meta.aborted) return;
                  if (entry && entry.status === 200 && entry.bodyText) {
                    self._stats.xhrHits += 1;
                    self._onCacheHit(tweetId, { transport: 'xhr', coalesced: true });
                    deliverSyntheticXhrResponse(self._win, this, meta, entry);
                  } else {
                    // Fail-open to native XHR if preload returned non-200 or failed
                    meta.synthetic = false;
                    self._stats.failOpens += 1;
                    sendNative();
                  }
                })
                .catch(() => {
                  if (meta.aborted) return;
                  meta.synthetic = false;
                  self._stats.failOpens += 1;
                  sendNative();
                });
              return undefined;
            }

            // 3. Not cached and not in-flight: cancel any queued preload so native click goes immediately
            self._rateLimit.cancel(tweetId, 'superseded-by-native');
            return sendNative();
          } catch {
            // Fail-open on any unexpected interceptor error
            meta.synthetic = false;
            self._stats.failOpens += 1;
            return self._origXhrSend.apply(this, arguments);
          }
        };
      }

      _attachNativeXhrTap(xhr, meta) {
        if (typeof xhr.addEventListener !== 'function') return;
        const onLoadEnd = () => {
          try {
            const rawHeaders =
              typeof xhr.getAllResponseHeaders === 'function' ? xhr.getAllResponseHeaders() : '';
            this._rateLimit.recordResponse(xhr.status, rawHeaders);

            if (meta.parsed.isCacheableRequest && xhr.status === 200) {
              const rt = xhr.responseType || '';
              const bodyText =
                rt === '' || rt === 'text'
                  ? xhr.responseText
                  : rt === 'json' && xhr.response
                    ? JSON.stringify(xhr.response)
                    : '';
              if (bodyText) {
                const stored = this._cache.set(meta.parsed.focalTweetId, {
                  url: meta.url,
                  status: xhr.status,
                  statusText: xhr.statusText || 'OK',
                  rawHeaders,
                  bodyText,
                  source: 'native',
                });
                if (stored) {
                  this._onPreloadSuccess(meta.parsed.focalTweetId, stored);
                }
              }
            }
          } catch {
            // Never interfere with native XHR completion
          }
        };
        try {
          xhr.addEventListener('loadend', onLoadEnd, { once: true });
        } catch {
          try {
            xhr.addEventListener('loadend', onLoadEnd);
          } catch {
            // Ignore
          }
        }
      }

      _installFetchInterceptor() {
        if (typeof this._win.fetch !== 'function') return;
        this._origFetch = this._win.fetch;
        if (!this._nativeFetch) {
          this._nativeFetch = this._origFetch.bind(this._win);
        }

        const self = this;

        this._win.fetch = function xrpFetch(input, init) {
          let rawUrl = '';
          let method = 'GET';
          let reqHeaders = {};

          try {
            if (typeof input === 'string') {
              rawUrl = input;
            } else if (input && typeof input.url === 'string') {
              rawUrl = input.url;
              if (input.method) method = String(input.method).toUpperCase();
            } else if (input instanceof URL) {
              rawUrl = input.href;
            }
            if (init && init.method) {
              method = String(init.method).toUpperCase();
            }
            const rawHeaders = (init && init.headers) || (input && input.headers);
            if (rawHeaders) {
              reqHeaders = normalizeHeaders(rawHeaders).headers;
            }
          } catch {
            return self._nativeFetch(input, init);
          }

          const parsed = parseTweetDetailUrl(rawUrl, self._getOrigin());
          if (!parsed) {
            return self._nativeFetch(input, init);
          }

          const runNative = () =>
            self._nativeFetch(input, init).then((response) => {
              try {
                self._rateLimit.recordResponse(response.status, response.headers);
                if (parsed.isCacheableRequest && response.status === 200 && typeof response.clone === 'function') {
                  response
                    .clone()
                    .text()
                    .then((bodyText) => {
                      const stored = self._cache.set(parsed.focalTweetId, {
                        url: parsed.url,
                        status: response.status,
                        statusText: response.statusText || 'OK',
                        headers: response.headers,
                        bodyText,
                        source: 'native',
                      });
                      if (stored) {
                        self._onPreloadSuccess(parsed.focalTweetId, stored);
                      }
                    })
                    .catch(() => {});
                }
              } catch {
                // Fail-open
              }
              return response;
            });

          try {
            self._templateManager.captureFromRequest(parsed, reqHeaders);

            const canIntercept =
              Boolean(self._getCfg('enabled')) &&
              method === 'GET' &&
              parsed.isCacheableRequest;

            if (!canIntercept) {
              return runNative();
            }

            const tweetId = parsed.focalTweetId;

            // 1. Immediate cache hit (<1ms)
            const cached = self._cache.get(tweetId);
            if (cached) {
              self._stats.fetchHits += 1;
              self._onCacheHit(tweetId, { transport: 'fetch', coalesced: false });
              return Promise.resolve(
                createFetchResponseFromEntry(cached, parsed.url, self._ResponseCtor)
              );
            }

            // 2. In-flight Promise coalescing
            const inFlight = self._cache.getInFlight(tweetId);
            if (inFlight) {
              self._cache.recordCoalescedHit();
              return inFlight.promise
                .then((entry) => {
                  if (entry && entry.status === 200 && entry.bodyText) {
                    self._stats.fetchHits += 1;
                    self._onCacheHit(tweetId, { transport: 'fetch', coalesced: true });
                    return createFetchResponseFromEntry(entry, parsed.url, self._ResponseCtor);
                  }
                  self._stats.failOpens += 1;
                  return runNative();
                })
                .catch(() => {
                  self._stats.failOpens += 1;
                  return runNative();
                });
            }

            // 3. Cancel queued preload and proceed directly with native fetch
            self._rateLimit.cancel(tweetId, 'superseded-by-native');
            return runNative();
          } catch {
            self._stats.failOpens += 1;
            return self._nativeFetch(input, init);
          }
        };
      }

      /**
       * Queue and execute a background TweetDetail preload through RateLimitController.
       */
      preloadTweet(tweetId, { priority = 0 } = {}) {
        const id = String(tweetId);
        if (!this._getCfg('enabled')) {
          return Promise.resolve({ ok: false, skipped: true, reason: 'disabled' });
        }
        if (this._cache.has(id)) {
          return Promise.resolve({ ok: true, skipped: true, reason: 'already-cached' });
        }
        if (this._cache.hasInFlight(id)) {
          return Promise.resolve({ ok: true, skipped: true, reason: 'in-flight' });
        }
        if (!this._nativeFetch) {
          return Promise.resolve({ ok: false, skipped: true, reason: 'no-fetch' });
        }

        const template = this._templateManager.ensureTemplate();
        if (!template) {
          return Promise.resolve({ ok: false, skipped: true, reason: 'no-template' });
        }

        return this._rateLimit
          .enqueue(
            id,
            () => this._executePreload(id),
            { priority }
          )
          .then((res) => {
            if (res.skipped) {
              return { ok: false, skipped: true, reason: res.reason };
            }
            return res.value;
          })
          .catch((err) => ({ ok: false, skipped: false, reason: 'error', error: err }));
      }

      async _executePreload(tweetId) {
        // Re-check cache & enabled state right before firing on the wire
        if (!this._getCfg('enabled')) {
          return { ok: false, skipped: true, reason: 'disabled' };
        }
        if (this._cache.has(tweetId)) {
          return { ok: true, skipped: true, reason: 'already-cached' };
        }
        if (this._cache.hasInFlight(tweetId)) {
          return { ok: true, skipped: true, reason: 'in-flight' };
        }

        const template = this._templateManager.ensureTemplate();
        if (!template) {
          return { ok: false, skipped: true, reason: 'no-template' };
        }

        const origin = this._getOrigin();
        const url = buildTweetDetailUrl(tweetId, template, origin);
        const csrfToken = readCookie(this._doc ? this._doc.cookie : '', 'ct0');
        if (!csrfToken) {
          return { ok: false, skipped: true, reason: 'no-csrf-token' };
        }

        const headers = {
          authorization: template.authorization || DEFAULT_BEARER_TOKEN,
          'x-csrf-token': csrfToken,
          'x-twitter-auth-type': 'OAuth2Session',
          'x-twitter-active-user': 'yes',
          'content-type': 'application/json',
        };

        try {
          const lang =
            (this._doc && this._doc.documentElement && this._doc.documentElement.lang) ||
            (this._win && this._win.navigator && this._win.navigator.language) ||
            'en';
          headers['x-twitter-client-language'] = String(lang).split('-')[0] || 'en';
        } catch {
          // Ignore
        }

        try {
          const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
          if (tz) headers.timezone = tz;
        } catch {
          // Ignore
        }

        // Create the in-flight Promise BEFORE awaiting txId or fetch so clicks coalesce immediately
        const flightPromise = (async () => {
          try {
            const pathname = new URL(url).pathname;
            const txId = await this._templateManager.generateTransactionId(origin, pathname, 'GET');
            if (txId) {
              headers['x-client-transaction-id'] = txId;
            }
          } catch {
            // Safely omit x-client-transaction-id on fallback
          }

          const response = await this._nativeFetch(url, {
            method: 'GET',
            credentials: 'include',
            headers,
          });

          this._rateLimit.recordResponse(response.status, response.headers);

          if (response.status === 400 || response.status === 404) {
            // Possible queryId rotation; force fresh webpack extraction on next preload
            this._templateManager.invalidateQueryId();
          }

          if (response.status !== 200) {
            return null;
          }

          const bodyText = await response.text();
          const validation = validateCacheablePayload(response.status, bodyText);
          if (!validation.ok) {
            return null;
          }

          return this._cache.set(tweetId, {
            url,
            status: response.status,
            statusText: response.statusText || 'OK',
            headers: response.headers,
            bodyText,
            source: 'preload',
          });
        })();

        this._cache.setInFlight(tweetId, flightPromise, { source: 'preload' });

        try {
          const entry = await flightPromise;
          if (entry) {
            this._stats.preloaded += 1;
            this._onPreloadSuccess(tweetId, entry);
            return { ok: true, skipped: false, entry };
          }
          this._stats.preloadErrors += 1;
          this._onPreloadError(tweetId, new Error('non-cacheable-response'));
          return { ok: false, skipped: false, reason: 'non-cacheable-response' };
        } catch (err) {
          this._stats.preloadErrors += 1;
          this._onPreloadError(tweetId, err);
          return { ok: false, skipped: false, reason: 'network-error', error: err };
        }
      }

      getStats() {
        return { ...this._stats };
      }
    }
    Object.assign(exports, { DEFAULT_BEARER_TOKEN, extractBalancedJsonObject, parseTweetDetailUrl, buildTweetDetailUrl, readCookie, buildFieldToggles, TemplateManager, createFetchResponseFromEntry, deliverSyntheticXhrResponse, NetworkController });
  });

  __define('./main.js', function (exports, require) {
    /**
     * X Reply Preloader entrypoint: wires config, cache, rate-limit,
     * network dual interceptor, DOM observer, Tampermonkey menu, and SPA navigation.
     */

    const { ConfigManager, MenuManager, createGMStorage } = require('./config.js');
    const { TweetCache } = require('./cache.js');
    const { RateLimitController } = require('./rate-limit.js');
    const { TweetObserver, isDetailPageUrl } = require('./dom-observer.js');
    const { NetworkController, TemplateManager } = require('./network.js');
    const APP_VERSION = '1.0.0';
    const MAX_RECENT_EVENTS = 50;

    function resolveGM(win) {
      /* global GM_getValue, GM_setValue, GM_registerMenuCommand, GM_unregisterMenuCommand */
      return {
        getValue:
          typeof GM_getValue === 'function'
            ? GM_getValue
            : win && typeof win.GM_getValue === 'function'
              ? win.GM_getValue
              : undefined,
        setValue:
          typeof GM_setValue === 'function'
            ? GM_setValue
            : win && typeof win.GM_setValue === 'function'
              ? win.GM_setValue
              : undefined,
        registerMenuCommand:
          typeof GM_registerMenuCommand === 'function'
            ? GM_registerMenuCommand
            : win && typeof win.GM_registerMenuCommand === 'function'
              ? win.GM_registerMenuCommand
              : undefined,
        unregisterMenuCommand:
          typeof GM_unregisterMenuCommand === 'function'
            ? GM_unregisterMenuCommand
            : win && typeof win.GM_unregisterMenuCommand === 'function'
              ? win.GM_unregisterMenuCommand
              : undefined,
      };
    }

    function createApp({
      window: win,
      document: doc,
      gm = null,
    } = {}) {
      const gmApi = gm || resolveGM(win);
      const storage = createGMStorage(gmApi);
      const config = new ConfigManager(storage);

      const cache = new TweetCache({
        maxEntries: config.get('cacheMaxEntries'),
        ttlMs: config.get('cacheTtlMs'),
      });

      const rateLimit = new RateLimitController({
        safetyReserve: config.get('rateLimitReserve'),
        maxConcurrency: config.get('maxConcurrency'),
        minSpacingMs: config.get('minSpacingMs'),
        default429CooldownMs: config.get('cooldown429Ms'),
      });

      const templateManager = new TemplateManager({
        window: win,
        document: doc,
        storage,
      });

      const recentEvents = [];
      const pushEvent = (type, detail = {}) => {
        const entry = { type, time: Date.now(), ...detail };
        recentEvents.push(entry);
        if (recentEvents.length > MAX_RECENT_EVENTS) {
          recentEvents.shift();
        }
        if (config.get('debug') && win && win.console && typeof win.console.debug === 'function') {
          win.console.debug('[X Reply Preloader]', type, detail);
        }
      };

      let observer = null;

      const network = new NetworkController({
        window: win,
        document: doc,
        config,
        cache,
        rateLimit,
        templateManager,
        onPreloadSuccess: (tweetId, entry) => {
          pushEvent('preload-success', { tweetId, source: entry && entry.source });
          if (observer) observer.markPreloaded(tweetId);
        },
        onPreloadError: (tweetId, err) => {
          pushEvent('preload-error', { tweetId, message: err && err.message });
        },
        onCacheHit: (tweetId, info) => {
          pushEvent('cache-hit', { tweetId, ...info });
        },
      });

      observer = new TweetObserver({
        document: doc,
        window: win,
        config,
        onTrigger: (tweetId, meta) => {
          pushEvent('trigger', { tweetId, trigger: meta.trigger, replyCount: meta.replyCount });
          network.preloadTweet(tweetId, { priority: meta.priority });
        },
        onCancel: (tweetId) => {
          rateLimit.cancel(tweetId, 'left-viewport');
        },
        isPreloaded: (tweetId) => cache.has(tweetId),
        isInFlight: (tweetId) => cache.hasInFlight(tweetId),
      });

      const getStats = () => {
        const netStats = network.getStats();
        const obsStats = observer.getStats();
        return {
          config: config.getAll(),
          cache: cache.getStats(),
          rateLimit: rateLimit.getStatus(),
          templateReady: templateManager.isReady(),
          templateSource: templateManager.getSource(),
          runtime: {
            ...netStats,
            ...obsStats,
          },
        };
      };

      const clearCache = () => {
        cache.clear();
        observer.syncIndicators();
        pushEvent('cache-cleared');
      };

      const menu = new MenuManager({
        configManager: config,
        gm: gmApi,
        promptFn: (msg, def) => (win && typeof win.prompt === 'function' ? win.prompt(msg, def) : null),
        alertFn: (msg) => (win && typeof win.alert === 'function' ? win.alert(msg) : undefined),
        getStats,
        onClearCache: clearCache,
      });

      const unsubscribeConfig = config.onChange((snapshot, changed) => {
        rateLimit.setOptions({
          safetyReserve: snapshot.rateLimitReserve,
          maxConcurrency: snapshot.maxConcurrency,
          minSpacingMs: snapshot.minSpacingMs,
          default429CooldownMs: snapshot.cooldown429Ms,
        });
        cache.setOptions({
          maxEntries: snapshot.cacheMaxEntries,
          ttlMs: snapshot.cacheTtlMs,
        });
        if ('enabled' in changed && !snapshot.enabled) {
          observer.cancelAllPending();
          rateLimit.clearQueue('disabled');
        }
        if ('showIndicator' in changed) {
          observer.syncIndicators();
        }
      });

      // SPA navigation tracking
      let lastPathname = (win && win.location && win.location.pathname) || '/';
      let origPushState = null;
      let origReplaceState = null;

      const handleRouteChange = () => {
        const nextPath = (win && win.location && win.location.pathname) || '/';
        if (nextPath === lastPathname) return;
        lastPathname = nextPath;
        observer.cancelAllPending();
        rateLimit.clearQueue('navigation');
        if (!isDetailPageUrl(nextPath)) {
          observer.scan();
          observer.syncIndicators();
        }
        pushEvent('route-change', { pathname: nextPath, isDetail: isDetailPageUrl(nextPath) });
      };

      const timers = [];
      let syncIntervalId = null;
      let domReadyListener = null;

      const onDomReady = () => {
        observer.start();
        templateManager.bootstrapFromWebpack();

        // Retry cold-start webpack bootstrap as chunks hydrate
        if (win && typeof win.setTimeout === 'function') {
          for (const delay of [800, 2500, 6000]) {
            const id = win.setTimeout(() => {
              if (!templateManager.isReady() || templateManager.getSource() === 'storage') {
                const ok = templateManager.bootstrapFromWebpack();
                if (ok) {
                  pushEvent('template-ready', { source: templateManager.getSource() });
                }
              }
            }, delay);
            timers.push(id);
          }
        }

        if (win && typeof win.setInterval === 'function') {
          syncIntervalId = win.setInterval(() => {
            cache.pruneExpired();
            observer.syncIndicators();
          }, 30_000);
        }
      };

      const start = () => {
        // Patch XHR + fetch synchronously at document-start
        network.install();
        menu.init();

        // Hook SPA navigation
        if (win && win.history) {
          if (typeof win.history.pushState === 'function') {
            origPushState = win.history.pushState;
            win.history.pushState = function xrpPushState(...args) {
              const ret = origPushState.apply(this, args);
              handleRouteChange();
              return ret;
            };
          }
          if (typeof win.history.replaceState === 'function') {
            origReplaceState = win.history.replaceState;
            win.history.replaceState = function xrpReplaceState(...args) {
              const ret = origReplaceState.apply(this, args);
              handleRouteChange();
              return ret;
            };
          }
        }
        if (win && typeof win.addEventListener === 'function') {
          win.addEventListener('popstate', handleRouteChange);
        }

        if (doc && doc.readyState === 'loading' && typeof doc.addEventListener === 'function') {
          domReadyListener = () => onDomReady();
          doc.addEventListener('DOMContentLoaded', domReadyListener, { once: true });
        } else {
          onDomReady();
        }
      };

      const destroy = () => {
        unsubscribeConfig();
        menu.destroy();
        observer.stop();
        network.uninstall();
        rateLimit.clearQueue('destroyed');

        if (win && win.history) {
          if (origPushState) win.history.pushState = origPushState;
          if (origReplaceState) win.history.replaceState = origReplaceState;
        }
        if (win && typeof win.removeEventListener === 'function') {
          win.removeEventListener('popstate', handleRouteChange);
        }
        if (doc && domReadyListener && typeof doc.removeEventListener === 'function') {
          doc.removeEventListener('DOMContentLoaded', domReadyListener);
        }
        if (win && typeof win.clearTimeout === 'function') {
          for (const id of timers) win.clearTimeout(id);
        }
        if (syncIntervalId !== null && win && typeof win.clearInterval === 'function') {
          win.clearInterval(syncIntervalId);
          syncIntervalId = null;
        }
      };

      const api = {
        installed: true,
        version: APP_VERSION,
        start,
        destroy,
        getStats,
        getConfig: () => config.getAll(),
        setConfig: (patch) => config.update(patch),
        clearCache,
        getCacheKeys: () => cache.keys(),
        getTemplateStatus: () => ({
          ready: templateManager.isReady(),
          source: templateManager.getSource(),
          queryId: templateManager.getTemplate() ? templateManager.getTemplate().queryId : null,
        }),
        getRecentEvents: () => recentEvents.slice(),
        preloadTweet: (tweetId, opts) => network.preloadTweet(tweetId, opts),
        // Expose internal controllers for diagnostics/testing
        _internals: { config, cache, rateLimit, templateManager, network, observer, menu },
      };

      return api;
    }

    // Auto-bootstrap when running in a browser / userscript context
    /* global unsafeWindow */
    const pageWindow =
      typeof unsafeWindow !== 'undefined'
        ? unsafeWindow
        : typeof window !== 'undefined'
          ? window
          : null;

    if (pageWindow && pageWindow.document) {
      if (!pageWindow.__X_REPLY_PRELOADER__ || !pageWindow.__X_REPLY_PRELOADER__.installed) {
        const app = createApp({
          window: pageWindow,
          document: pageWindow.document,
        });
        pageWindow.__X_REPLY_PRELOADER__ = app;
        app.start();
      }
    }
    Object.assign(exports, { createApp });
  });
})();
