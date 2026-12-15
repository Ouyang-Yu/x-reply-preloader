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

import { TEMPLATE_STORAGE_KEY } from './config.js';
import { normalizeHeaders, validateCacheablePayload } from './cache.js';

export const DEFAULT_BEARER_TOKEN =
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
export function extractBalancedJsonObject(text, startIdx = 0) {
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
export function parseTweetDetailUrl(rawUrl, origin = 'https://x.com') {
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
export function buildTweetDetailUrl(tweetId, template, origin = 'https://x.com') {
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
export function readCookie(cookieStr, name) {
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
export function buildFieldToggles(isTrue) {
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
export class TemplateManager {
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
export function createFetchResponseFromEntry(entry, requestUrl, ResponseCtor = globalThis.Response) {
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
export function deliverSyntheticXhrResponse(win, xhr, meta, entry) {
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
export class NetworkController {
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
