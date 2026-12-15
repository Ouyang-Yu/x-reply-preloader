import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { ConfigManager, createGMStorage, MenuManager } from '../src/config.js';
import { TweetCache } from '../src/cache.js';
import { RateLimitController } from '../src/rate-limit.js';
import {
  NetworkController,
  TemplateManager,
  parseTweetDetailUrl,
  buildTweetDetailUrl,
} from '../src/network.js';
import {
  MockDocument,
  MockWindow,
  MockElement,
  createMockXHR,
  VirtualClock,
} from './helpers/mock-dom.mjs';

const SAMPLE_QUERY_ID = 'JSFuBgYJEe9FMyB4P9XwwA';
const SAMPLE_FEATURES = {
  responsive_web_graphql_exclude_directive_enabled: true,
  creator_subscriptions_tweet_preview_api_enabled: true,
};
const SAMPLE_FIELD_TOGGLES = {
  withPayments: false,
  withArticlePlainText: false,
};

function makeTweetDetailUrl(tweetId, extraVars = {}, queryId = SAMPLE_QUERY_ID) {
  const vars = {
    focalTweetId: String(tweetId),
    referrer: 'home',
    with_rux_injections: false,
    rankingMode: 'Relevance',
    includePromotedContent: true,
    withCommunity: true,
    ...extraVars,
  };
  const params = new URLSearchParams({
    variables: JSON.stringify(vars),
    features: JSON.stringify(SAMPLE_FEATURES),
    fieldToggles: JSON.stringify(SAMPLE_FIELD_TOGGLES),
  });
  return `https://x.com/i/api/graphql/${queryId}/TweetDetail?${params.toString()}`;
}

function makeTweetDetailPayload(tweetId, replyText = 'First reply') {
  return JSON.stringify({
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [
          {
            type: 'TimelineAddEntries',
            entries: [
              { entryId: `tweet-${tweetId}`, content: { itemContent: { tweet_results: { result: { rest_id: String(tweetId) } } } } },
              { entryId: `conversationthread-${tweetId}-1`, content: { items: [{ text: replyText }] } },
            ],
          },
        ],
      },
    },
  });
}

function setupNetworkEnv({
  nativeFetchHandler,
  nativeXhrHandler,
  invokeIdlOnDispatch = true,
  clock = new VirtualClock(1_700_000_000_000),
} = {}) {
  const doc = new MockDocument();
  doc.cookie = 'ct0=mock_csrf_token_abc123; lang=en';
  const win = new MockWindow({ href: 'https://x.com/home' });
  doc.defaultView = win;

  const nativeFetchCalls = [];
  const rawFetch = async (input, init) => {
    nativeFetchCalls.push({ input, init });
    return nativeFetchHandler(input, init);
  };
  win.fetch = rawFetch;
  win.Response = globalThis.Response;
  win.Event = globalThis.Event;

  const { MockXMLHttpRequest, nativeCalls: nativeXhrCalls } = createMockXHR({
    nativeHandler: nativeXhrHandler || (async (call) => ({
      status: 200,
      statusText: 'OK',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'x-rate-limit-limit': '300',
        'x-rate-limit-remaining': '295',
      },
      bodyText: makeTweetDetailPayload('native'),
      url: call.url,
    })),
    invokeIdlOnDispatch,
  });
  win.XMLHttpRequest = MockXMLHttpRequest;

  const storage = createGMStorage();
  const config = new ConfigManager(storage);
  const cache = new TweetCache({ maxEntries: 50, ttlMs: 180_000, now: clock.now });
  const rateLimit = new RateLimitController({
    safetyReserve: 25,
    maxConcurrency: 2,
    minSpacingMs: 0,
    now: clock.now,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });
  const templateManager = new TemplateManager({ window: win, document: doc, storage });

  // Seed template via capture or webpack
  templateManager.captureFromRequest(parseTweetDetailUrl(makeTweetDetailUrl('seed')), {
    authorization: 'Bearer TEST_TOKEN',
  });

  const events = [];
  const network = new NetworkController({
    window: win,
    document: doc,
    config,
    cache,
    rateLimit,
    templateManager,
    onPreloadSuccess: (id, entry) => events.push({ type: 'preload-success', id, entry }),
    onPreloadError: (id, err) => events.push({ type: 'preload-error', id, err }),
    onCacheHit: (id, info) => events.push({ type: 'cache-hit', id, ...info }),
  });
  network.install();

  return {
    win,
    doc,
    clock,
    config,
    cache,
    rateLimit,
    templateManager,
    network,
    nativeFetchCalls,
    nativeXhrCalls,
    events,
  };
}

describe('Network protocol helpers & TemplateManager cold-start bootstrap', () => {
  it('parses TweetDetail URLs and enforces cache-match guard (!cursor && Relevance && !isReaderMode)', () => {
    const ok = parseTweetDetailUrl(makeTweetDetailUrl('12345'));
    assert.equal(ok.queryId, SAMPLE_QUERY_ID);
    assert.equal(ok.focalTweetId, '12345');
    assert.equal(ok.isCacheableRequest, true);

    const withCursor = parseTweetDetailUrl(makeTweetDetailUrl('12345', { cursor: 'DAAHCgAB' }));
    assert.equal(withCursor.isCacheableRequest, false);

    const byRecency = parseTweetDetailUrl(makeTweetDetailUrl('12345', { rankingMode: 'Recency' }));
    assert.equal(byRecency.isCacheableRequest, false);

    const readerMode = parseTweetDetailUrl(makeTweetDetailUrl('12345', { isReaderMode: true }));
    assert.equal(readerMode.isCacheableRequest, false);

    assert.equal(parseTweetDetailUrl('https://x.com/i/api/graphql/abc/HomeTimeline?variables={}'), null);
  });

  it('bootstraps cold-start template from webpackChunk_twitter_responsive_web + Redux store & generates txId', async () => {
    const doc = new MockDocument();
    const win = new MockWindow();
    const root = doc.registerById('react-root', new MockElement('div'));
    root.__reactContainer$abc = {
      child: {
        memoizedProps: {
          store: {
            getState: () => ({
              featureSwitch: {
                user: { config: { feat_a: { value: true }, xchat_post_details_enabled: { value: true } } },
                defaultConfig: { feat_b: { value: false }, feat_c: { value: true } },
              },
            }),
          },
        },
      },
    };

    const txFn = async function genTx(origin, pathname, method) {
      // Contains jf.x.com marker like X's real generator
      return `tx:${origin}:${pathname}:${method}:jf.x.com`;
    };
    const modules = {
      mod1: function () {
        return {
          operationName: 'TweetDetail',
          queryId: 'COLD_QID_999',
          metadata: { featureSwitches: ['feat_a', 'feat_b', 'feat_c'] },
        };
      },
      mod2: function () {
        // Marker strings for txId finder: rweb_client_transaction_id_enabled x-client-transaction-id
        const _marker = 'rweb_client_transaction_id_enabled x-client-transaction-id';
        return { helper: txFn, _marker };
      },
    };
    const wpReq = (id) => modules[id]();
    wpReq.m = modules;
    win.webpackChunk_twitter_responsive_web = {
      push: ([, , cb]) => cb(wpReq),
    };

    const tm = new TemplateManager({ window: win, document: doc, storage: createGMStorage() });
    assert.equal(tm.bootstrapFromWebpack(), true);
    assert.equal(tm.getSource(), 'webpack');

    const tpl = tm.getTemplate();
    assert.equal(tpl.queryId, 'COLD_QID_999');
    assert.deepEqual(tpl.features, { feat_a: true, feat_b: false, feat_c: true });
    assert.equal(tpl.fieldToggles.withDmBlocks, true);
    assert.equal(tpl.fieldToggles.withPayments, false);

    const builtUrl = buildTweetDetailUrl('777', tpl);
    assert.ok(builtUrl.includes('/i/api/graphql/COLD_QID_999/TweetDetail?'));
    assert.ok(builtUrl.includes('777'));

    const txId = await tm.generateTransactionId('https://x.com', '/i/api/graphql/COLD_QID_999/TweetDetail', 'GET');
    assert.ok(txId.startsWith('tx:https://x.com:/i/api/graphql/COLD_QID_999/TweetDetail:GET'));
  });

  it('falls back to inline __INITIAL_STATE__ script when Redux fiber is unavailable', () => {
    const doc = new MockDocument();
    const win = new MockWindow();
    const script = new MockElement(
      'script',
      {},
      'window.__INITIAL_STATE__={"featureSwitch":{"user":{"config":{"f1":{"value":true}}},"defaultConfig":{"f2":{"value":false}}}};window.__META_DATA__={};'
    );
    doc.body.appendChild(script);

    const modules = {
      m1: function () {
        return { operationName: 'TweetDetail', queryId: 'INIT_QID', metadata: { featureSwitches: ['f1', 'f2'] } };
      },
    };
    const wpReq = (id) => modules[id]();
    wpReq.m = modules;
    win.webpackChunk_twitter_responsive_web = { push: ([, , cb]) => cb(wpReq) };

    const tm = new TemplateManager({ window: win, document: doc, storage: createGMStorage() });
    assert.equal(tm.bootstrapFromWebpack(), true);
    assert.deepEqual(tm.getTemplate().features, { f1: true, f2: false });
  });
});

describe('NetworkController: fetch & XMLHttpRequest cache hits, in-flight coalescing, and fail-open safety', () => {
  it('delivers fetch cache hits in <5ms with exact headers, status, text, JSON, and URL', async () => {
    const payload = makeTweetDetailPayload('424242', 'Cached fetch reply');
    const env = setupNetworkEnv({
      nativeFetchHandler: async () =>
        new Response(payload, {
          status: 200,
          statusText: 'OK',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-rate-limit-limit': '300',
            'x-rate-limit-remaining': '288',
            'x-custom-echo': 'verified',
          },
        }),
    });

    const preloadRes = await env.network.preloadTweet('424242');
    assert.equal(preloadRes.ok, true);
    assert.equal(env.nativeFetchCalls.length, 1);

    // Native fetch with differing referrer/controller_data still hits cache in <5ms
    const clickUrl = makeTweetDetailUrl('424242', { referrer: 'home', controller_data: 'xyz' });
    const t0 = performance.now();
    const res = await env.win.fetch(clickUrl, { method: 'GET' });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 5, `Expected <5ms cache hit, got ${elapsedMs.toFixed(2)}ms`);
    assert.equal(env.nativeFetchCalls.length, 1, 'Must NOT trigger a duplicate network fetch');
    assert.equal(res.status, 200);
    assert.equal(res.statusText, 'OK');
    assert.equal(res.url, clickUrl);
    assert.equal(res.headers.get('x-custom-echo'), 'verified');
    assert.equal(res.headers.get('x-rate-limit-remaining'), '288');

    const text = await res.clone().text();
    assert.equal(text, payload);
    const json = await res.json();
    assert.deepEqual(json, JSON.parse(payload));
    assert.equal(env.network.getStats().fetchHits, 1);
  });

  it('delivers XMLHttpRequest cache hits in <5ms with full readyState 1->2->3->4, headers, responseType text/json, and no duplicate events', async () => {
    const payload = makeTweetDetailPayload('515151', 'Cached XHR reply');
    const env = setupNetworkEnv({
      nativeFetchHandler: async () =>
        new Response(payload, {
          status: 200,
          statusText: 'OK',
          headers: {
            'content-type': 'application/json; charset=utf-8',
            'x-rate-limit-limit': '300',
            'x-rate-limit-remaining': '277',
            'x-request-trace': 'trace-xhr-1',
          },
        }),
    });

    const preloadRes = await env.network.preloadTweet('515151');
    assert.equal(preloadRes.ok, true);
    assert.equal(env.nativeXhrCalls.length, 0);

    // 1. Default responseType=""
    const clickUrl = makeTweetDetailUrl('515151', { referrer: 'profile' });
    const xhr = new env.win.XMLHttpRequest();
    const transitions = [];
    const listenerEvents = [];
    let onLoadCalls = 0;
    let onLoadEndCalls = 0;

    xhr.onreadystatechange = () => {
      transitions.push({
        readyState: xhr.readyState,
        status: xhr.status,
        statusText: xhr.statusText,
        hasBody: xhr.responseText.length > 0,
        headerTrace: xhr.getResponseHeader('X-Request-Trace'),
      });
    };
    xhr.onload = () => { onLoadCalls += 1; };
    xhr.onloadend = () => { onLoadEndCalls += 1; };
    xhr.addEventListener('readystatechange', () => listenerEvents.push(`rs:${xhr.readyState}`));
    xhr.addEventListener('progress', () => listenerEvents.push('progress'));
    xhr.addEventListener('load', () => listenerEvents.push('load'));
    xhr.addEventListener('loadend', () => listenerEvents.push('loadend'));

    const t0 = performance.now();
    xhr.open('GET', clickUrl, true);
    assert.equal(xhr.readyState, 1);
    xhr.send();

    const elapsedMs = await new Promise((resolve) => {
      xhr.addEventListener('loadend', () => resolve(performance.now() - t0));
    });

    assert.ok(elapsedMs < 5, `Expected <5ms XHR cache hit, got ${elapsedMs.toFixed(2)}ms`);
    assert.equal(env.nativeXhrCalls.length, 0, 'Must NOT send native XHR on cache hit');
    assert.deepEqual(
      transitions.map((t) => t.readyState),
      [2, 3, 4]
    );
    assert.equal(transitions[0].status, 200);
    assert.equal(transitions[0].headerTrace, 'trace-xhr-1');
    assert.equal(transitions[0].hasBody, false);
    assert.equal(transitions[1].hasBody, true);
    assert.equal(transitions[2].hasBody, true);

    assert.equal(xhr.status, 200);
    assert.equal(xhr.statusText, 'OK');
    assert.equal(xhr.responseURL, clickUrl);
    assert.equal(xhr.responseText, payload);
    assert.equal(xhr.response, payload);
    assert.equal(xhr.getResponseHeader('x-rate-limit-remaining'), '277');
    assert.ok(xhr.getAllResponseHeaders().includes('x-request-trace: trace-xhr-1\r\n'));

    // Exact once firing for both IDL handlers and addEventListener
    assert.equal(onLoadCalls, 1);
    assert.equal(onLoadEndCalls, 1);
    assert.deepEqual(listenerEvents, ['rs:2', 'rs:3', 'progress', 'rs:4', 'load', 'loadend']);

    // 2. responseType="json"
    const xhrJson = new env.win.XMLHttpRequest();
    xhrJson.responseType = 'json';
    xhrJson.open('GET', clickUrl, true);
    let responseAtState3 = 'unset';
    xhrJson.onreadystatechange = () => {
      if (xhrJson.readyState === 3) responseAtState3 = xhrJson.response;
    };
    const jsonDone = new Promise((resolve) => {
      xhrJson.onloadend = () => resolve(xhrJson.response);
    });
    xhrJson.send();
    const parsedResp = await jsonDone;
    assert.equal(responseAtState3, null, 'JSON response must be null before readyState 4');
    assert.deepEqual(parsedResp, JSON.parse(payload));

    // 3. Explicit responseType="text"
    const xhrText = new env.win.XMLHttpRequest();
    xhrText.responseType = 'text';
    xhrText.open('GET', clickUrl, true);
    const textResp = await new Promise((resolve) => {
      xhrText.onloadend = () => resolve({ response: xhrText.response, responseText: xhrText.responseText });
      xhrText.send();
    });
    assert.equal(textResp.response, payload);
    assert.equal(textResp.responseText, payload);
  });

  it('coalesces in-flight preload onto both fetch and XHR user clicks without duplicate network requests', async () => {
    let resolvePreloadFetch;
    const payload = makeTweetDetailPayload('626262', 'Coalesced reply');
    const env = setupNetworkEnv({
      nativeFetchHandler: () =>
        new Promise((resolve) => {
          resolvePreloadFetch = () =>
            resolve(
              new Response(payload, {
                status: 200,
                headers: { 'content-type': 'application/json', 'x-rate-limit-remaining': '260' },
              })
            );
        }),
    });

    // Kick off background preload (hangs awaiting network)
    const preloadPromise = env.network.preloadTweet('626262');
    // Allow microtask to create in-flight promise
    await Promise.resolve();
    assert.equal(env.cache.hasInFlight('626262'), true);

    // User clicks via XHR AND via fetch while preload is still in-flight
    const clickUrl = makeTweetDetailUrl('626262');
    const xhr = new env.win.XMLHttpRequest();
    xhr.open('GET', clickUrl, true);
    const xhrDone = new Promise((resolve) => {
      xhr.onloadend = () => resolve(xhr.responseText);
    });
    xhr.send();

    const fetchPromise = env.win.fetch(clickUrl);

    // Complete the single underlying preload fetch once nativeFetch has been entered
    await new Promise((r) => setImmediate(r));
    resolvePreloadFetch();

    const [preloadOut, xhrBody, fetchRes] = await Promise.all([preloadPromise, xhrDone, fetchPromise]);
    assert.equal(preloadOut.ok, true);
    assert.equal(xhrBody, payload);
    assert.equal(await fetchRes.text(), payload);

    assert.equal(env.nativeFetchCalls.length, 1, 'Only 1 network request total');
    assert.equal(env.nativeXhrCalls.length, 0, '0 duplicate native XHR requests');
    assert.equal(env.cache.getStats().coalescedHits, 2);
  });

  it('fails open on native user clicks even when rate-limit is paused, preload fails, or pagination cursor is present', async () => {
    const env = setupNetworkEnv({
      nativeFetchHandler: async () => new Response('Server error', { status: 500 }),
      nativeXhrHandler: async (call) => ({
        status: 200,
        statusText: 'OK',
        headers: {
          'content-type': 'application/json',
          'x-rate-limit-remaining': '5',
          'x-rate-limit-reset': String(Math.floor((env.clock.now() + 300_000) / 1000)),
        },
        bodyText: makeTweetDetailPayload('737373', 'Native passthrough works'),
        url: call.url,
      }),
    });

    // 1. Pause rate-limit via low-remaining (5 <= 25) -> background preload is blocked
    env.rateLimit.recordResponse(200, {
      'x-rate-limit-remaining': '5',
      'x-rate-limit-reset': String(Math.floor((env.clock.now() + 300_000) / 1000)),
    });
    assert.equal(env.rateLimit.isPaused(), true);
    const blockedPreload = await env.network.preloadTweet('737373');
    assert.equal(blockedPreload.skipped, true);
    assert.equal(blockedPreload.reason, 'low-remaining');

    // Native user click via XHR MUST still pass through fail-open!
    const xhr = new env.win.XMLHttpRequest();
    xhr.open('GET', makeTweetDetailUrl('737373'), true);
    const body = await new Promise((resolve) => {
      xhr.onloadend = () => resolve(xhr.responseText);
      xhr.send();
    });
    assert.equal(env.nativeXhrCalls.length, 1);
    assert.ok(body.includes('Native passthrough works'));

    // 2. Cursor pagination request must bypass cache and go native even though 737373 is now cached
    assert.equal(env.cache.has('737373'), true);
    const cursorXhr = new env.win.XMLHttpRequest();
    cursorXhr.open('GET', makeTweetDetailUrl('737373', { cursor: 'NEXT_PAGE_CURSOR' }), true);
    await new Promise((resolve) => {
      cursorXhr.onloadend = resolve;
      cursorXhr.send();
    });
    assert.equal(env.nativeXhrCalls.length, 2, 'Paginated TweetDetail must pass through natively');

    // 3. In-flight preload returning 500 -> coalesced XHR fails open to native XHR
    env.clock.advance(400_000); // recover rate limit
    let release500;
    const envFail = setupNetworkEnv({
      nativeFetchHandler: () => new Promise((resolve) => { release500 = () => resolve(new Response('err', { status: 500 })); }),
      nativeXhrHandler: async (call) => ({
        status: 200,
        headers: { 'content-type': 'application/json' },
        bodyText: makeTweetDetailPayload('848484', 'Recovered natively'),
        url: call.url,
      }),
    });

    const pPreload = envFail.network.preloadTweet('848484');
    await Promise.resolve();
    const clickXhr = new envFail.win.XMLHttpRequest();
    clickXhr.open('GET', makeTweetDetailUrl('848484'), true);
    const failOpenBody = new Promise((resolve) => {
      clickXhr.onloadend = () => resolve(clickXhr.responseText);
    });
    clickXhr.send();

    await new Promise((r) => setImmediate(r));
    release500();
    const [pRes, recoveredBody] = await Promise.all([pPreload, failOpenBody]);
    assert.equal(pRes.ok, false);
    assert.equal(envFail.nativeXhrCalls.length, 1, 'Must fail-open to native XHR when preload returned 500');
    assert.ok(recoveredBody.includes('Recovered natively'));
    assert.equal(envFail.network.getStats().failOpens, 1);
  });

  it('ConfigManager and MenuManager persist settings and re-register menu labels cleanly', () => {
    const store = new Map();
    const gm = {
      getValue: (k, d) => (store.has(k) ? store.get(k) : d),
      setValue: (k, v) => store.set(k, v),
      registered: [],
      unregistered: [],
      registerMenuCommand(label, fn) {
        const id = this.registered.length + 1;
        this.registered.push({ id, label, fn });
        return id;
      },
      unregisterMenuCommand(id) {
        this.unregistered.push(id);
      },
    };

    const cm = new ConfigManager(createGMStorage(gm));
    let cleared = 0;
    const alerts = [];
    const menu = new MenuManager({
      configManager: cm,
      gm,
      promptFn: () => '1500',
      alertFn: (msg) => alerts.push(msg),
      getStats: () => ({ templateReady: true }),
      onClearCache: () => { cleared += 1; },
    });
    menu.init();
    assert.equal(gm.registered.length, 8);

    // Trigger toggle enabled
    gm.registered[0].fn();
    assert.equal(cm.get('enabled'), false);
    assert.equal(gm.unregistered.length, 8);

    // Reload from same GM storage preserves enabled=false
    const cm2 = new ConfigManager(createGMStorage(gm));
    assert.equal(cm2.get('enabled'), false);

    // Clear cache menu command
    const lastClear = gm.registered[gm.registered.length - 1];
    lastClear.fn();
    assert.equal(cleared, 1);
    assert.equal(alerts.length, 1);
  });
});
