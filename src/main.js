/**
 * X Reply Preloader entrypoint: wires config, cache, rate-limit,
 * network dual interceptor, DOM observer, Tampermonkey menu, and SPA navigation.
 */

import { ConfigManager, MenuManager, createGMStorage } from './config.js';
import { TweetCache } from './cache.js';
import { RateLimitController } from './rate-limit.js';
import { TweetObserver, isDetailPageUrl } from './dom-observer.js';
import { NetworkController, TemplateManager } from './network.js';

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

export function createApp({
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
