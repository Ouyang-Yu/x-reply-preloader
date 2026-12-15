/**
 * Configuration persistence (GM storage) and Tampermonkey menu commands.
 */

export const CONFIG_STORAGE_KEY = 'xrp_config_v1';
export const TEMPLATE_STORAGE_KEY = 'xrp_tweet_detail_template_v1';

export const DEFAULT_CONFIG = Object.freeze({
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

export const CONFIG_BOUNDS = Object.freeze({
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
export function sanitizeConfigValue(key, value) {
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

export function sanitizeConfig(raw = {}) {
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
export function createGMStorage(gm = {}) {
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

export class ConfigManager {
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
export function formatStatsMessage(stats = {}) {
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
export class MenuManager {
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
