import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  MockDocument,
  MockWindow,
  createMockXHR,
  createMockIntersectionObserver,
  createMockMutationObserver,
  buildTweetArticle,
} from './helpers/mock-dom.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const USERSCRIPT_PATH = path.join(ROOT, 'x-reply-preloader.user.js');

describe('Built x-reply-preloader.user.js bundle validation', () => {
  it('passes `node --check` syntax validation', () => {
    assert.ok(fs.existsSync(USERSCRIPT_PATH), 'x-reply-preloader.user.js must exist');
    execFileSync(process.execPath, ['--check', USERSCRIPT_PATH], { stdio: 'pipe' });
  });

  it('contains a complete Tampermonkey metadata block with required @match, @run-at, and @grant directives', () => {
    const content = fs.readFileSync(USERSCRIPT_PATH, 'utf8');
    const headerMatch = content.match(/^\/\/ ==UserScript==[\s\S]*?^\/\/ ==\/UserScript==/m);
    assert.ok(headerMatch, 'Missing // ==UserScript== header block');
    const header = headerMatch[0];

    const requiredPatterns = [
      /^\/\/ @name\s+.+/m,
      /^\/\/ @name:zh-CN\s+.+/m,
      /^\/\/ @namespace\s+.+/m,
      /^\/\/ @version\s+\d+\.\d+\.\d+/m,
      /^\/\/ @description:zh-CN\s+.+/m,
      /^\/\/ @author\s+Ouyang-Yu/m,
      /^\/\/ @license\s+GPL-3\.0-only/m,
      /^\/\/ @match\s+https:\/\/x\.com\/\*/m,
      /^\/\/ @match\s+https:\/\/twitter\.com\/\*/m,
      /^\/\/ @run-at\s+document-start/m,
      /^\/\/ @grant\s+GM_getValue/m,
      /^\/\/ @grant\s+GM_setValue/m,
      /^\/\/ @grant\s+GM_registerMenuCommand/m,
      /^\/\/ @grant\s+GM_unregisterMenuCommand/m,
      /^\/\/ @grant\s+unsafeWindow/m,
    ];

    for (const re of requiredPatterns) {
      assert.match(header, re, `Header missing required directive matching ${re}`);
    }

    // Greasy Fork rejects external @updateURL / @downloadURL
    assert.equal(/^\/\/ @(?:updateURL|downloadURL)\b/m.test(header), false, 'Header must not include @updateURL or @downloadURL');

    // Must not contain stray ESM syntax or inline <script> injection (CSP compliance)
    const body = content.slice(header.length);
    assert.equal(/^\s*(?:import|export)\s/m.test(body), false, 'Bundle must not have stray ESM import/export');
    assert.equal(/createElement\(['"]script['"]\)/i.test(body), false, 'Must not inject <script> elements (blocked by x.com CSP)');
  });

  it('executes cleanly in a Tampermonkey-like VM sandbox, auto-bootstraps, preloads, and serves an XHR cache hit', async () => {
    const content = fs.readFileSync(USERSCRIPT_PATH, 'utf8');

    const doc = new MockDocument();
    doc.cookie = 'ct0=sandbox_csrf_xyz';
    const win = new MockWindow({ href: 'https://x.com/home' });
    doc.defaultView = win;
    win.document = doc;
    win.Response = globalThis.Response;
    win.Event = globalThis.Event;
    win.URL = URL;
    win.URLSearchParams = URLSearchParams;
    win.setTimeout = setTimeout;
    win.clearTimeout = clearTimeout;
    win.setInterval = setInterval;
    win.clearInterval = clearInterval;

    const ioMock = createMockIntersectionObserver();
    const moMock = createMockMutationObserver();
    win.IntersectionObserver = ioMock.MockIntersectionObserver;
    win.MutationObserver = moMock.MockMutationObserver;

    const payload = JSON.stringify({
      data: { threaded_conversation_with_injections_v2: { instructions: [{ type: 'TimelineAddEntries', entries: [] }] } },
    });

    let fetchCount = 0;
    win.fetch = async () => {
      fetchCount += 1;
      return new Response(payload, {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-rate-limit-limit': '300',
          'x-rate-limit-remaining': '299',
        },
      });
    };

    const { MockXMLHttpRequest, nativeCalls } = createMockXHR({
      nativeHandler: async () => ({ status: 200, bodyText: payload, headers: {} }),
    });
    win.XMLHttpRequest = MockXMLHttpRequest;

    // Provide cold-start webpack & __INITIAL_STATE__
    const scriptNode = doc.createElement('script');
    scriptNode.textContent = 'window.__INITIAL_STATE__={"featureSwitch":{"user":{"config":{"f1":{"value":true}}},"defaultConfig":{}}};';
    doc.body.appendChild(scriptNode);

    const modules = {
      td: function () {
        return { operationName: 'TweetDetail', queryId: 'BUNDLE_QID', metadata: { featureSwitches: ['f1'] } };
      },
    };
    const wpReq = (id) => modules[id]();
    wpReq.m = modules;
    win.webpackChunk_twitter_responsive_web = { push: ([, , cb]) => cb(wpReq) };

    const { article } = buildTweetArticle({ tweetId: '99887766', replyAriaLabel: '6 Replies. Reply', replyText: '6' });
    doc.body.appendChild(article);

    const gmStore = new Map();
    const menuCommands = [];
    const sandbox = {
      unsafeWindow: win,
      window: win,
      document: doc,
      console,
      URL,
      URLSearchParams,
      Headers,
      Response,
      TextEncoder,
      Intl,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      GM_getValue: (k, d) => (gmStore.has(k) ? gmStore.get(k) : d),
      GM_setValue: (k, v) => gmStore.set(k, v),
      GM_registerMenuCommand: (label, fn) => {
        menuCommands.push({ label, fn });
        return menuCommands.length;
      },
      GM_unregisterMenuCommand: () => {},
    };

    vm.runInNewContext(content, sandbox, { filename: 'x-reply-preloader.user.js' });

    const api = win.__X_REPLY_PRELOADER__;
    assert.ok(api && api.installed === true, 'Userscript must auto-bootstrap onto unsafeWindow.__X_REPLY_PRELOADER__');
    assert.equal(api.getTemplateStatus().ready, true);
    assert.equal(api.getTemplateStatus().queryId, 'BUNDLE_QID');
    assert.equal(menuCommands.length, 8);

    // Preload tweet via API and confirm green dot + XHR cache hit with 0 native XHR calls
    const res = await api.preloadTweet('99887766');
    assert.equal(res.ok, true);
    assert.equal(fetchCount, 1);
    assert.ok(article.querySelector('[data-xrp-indicator="1"]'), 'Green dot should appear on preloaded card');

    const xhr = new win.XMLHttpRequest();
    const clickUrl = `https://x.com/i/api/graphql/BUNDLE_QID/TweetDetail?variables=${encodeURIComponent(JSON.stringify({ focalTweetId: '99887766', rankingMode: 'Relevance' }))}&features=${encodeURIComponent(JSON.stringify({ f1: true }))}`;
    xhr.open('GET', clickUrl, true);
    const xhrBody = await new Promise((resolve) => {
      xhr.onloadend = () => resolve(xhr.responseText);
      xhr.send();
    });
    assert.equal(xhrBody, payload);
    assert.equal(nativeCalls.length, 0);
    assert.equal(api.getStats().runtime.xhrHits, 1);

    api.destroy();
  });
});
