/**
 * Deterministic test helpers: virtual clock, lightweight DOM nodes,
 * IntersectionObserver/MutationObserver mocks, and XMLHttpRequest mocks.
 */

export class VirtualClock {
  constructor(initialNow = 1_700_000_000_000) {
    this._now = initialNow;
    this._nextId = 1;
    this._timers = new Map();
  }

  now = () => this._now;

  setTimeout = (fn, ms = 0) => {
    const id = this._nextId++;
    const delay = Math.max(0, Number(ms) || 0);
    this._timers.set(id, { id, fn, runAt: this._now + delay });
    return id;
  };

  clearTimeout = (id) => {
    this._timers.delete(id);
  };

  get pendingCount() {
    return this._timers.size;
  }

  advance(ms) {
    const target = this._now + Math.max(0, ms);
    while (true) {
      let next = null;
      for (const timer of this._timers.values()) {
        if (timer.runAt <= target) {
          if (!next || timer.runAt < next.runAt || (timer.runAt === next.runAt && timer.id < next.id)) {
            next = timer;
          }
        }
      }
      if (!next) break;
      this._timers.delete(next.id);
      this._now = next.runAt;
      next.fn();
    }
    this._now = target;
  }

  setTime(timestampMs) {
    this._now = timestampMs;
  }
}

export class MockElement {
  constructor(tagName, attrs = {}, textContent = '') {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.parentElement = null;
    this.children = [];
    this._attrs = new Map();
    this._listeners = new Map();
    this._ownText = textContent;
    this.style = {};

    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) {
        this.setAttribute(k, String(v));
      }
    }
  }

  get textContent() {
    if (this.children.length === 0) return this._ownText;
    return `${this._ownText}${this.children.map((c) => c.textContent).join('')}`;
  }

  set textContent(val) {
    this._ownText = String(val ?? '');
    this.children = [];
  }

  get innerText() {
    return this.textContent;
  }

  set innerText(val) {
    this.textContent = val;
  }

  get href() {
    return this.getAttribute('href') || '';
  }

  setAttribute(name, value) {
    this._attrs.set(String(name).toLowerCase(), String(value));
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  hasAttribute(name) {
    return this._attrs.has(String(name).toLowerCase());
  }

  appendChild(child) {
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    this.children.push(child);
    return child;
  }

  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentElement = null;
    }
    return child;
  }

  remove() {
    if (this.parentElement) {
      this.parentElement.removeChild(this);
    }
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (set) set.delete(fn);
  }

  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev.type;
    const eventObj = typeof ev === 'string' ? { type, target: this } : ev;
    const set = this._listeners.get(type);
    if (set) {
      for (const fn of Array.from(set)) {
        fn.call(this, eventObj);
      }
    }
    return true;
  }

  matches(selector) {
    return matchSelector(this, selector);
  }

  closest(selector) {
    let cur = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  querySelector(selector) {
    const list = this.querySelectorAll(selector);
    return list.length > 0 ? list[0] : null;
  }
}

function matchSelector(el, selector) {
  const parts = selector.split(',').map((s) => s.trim()).filter(Boolean);
  return parts.some((single) => matchSimpleSelector(el, single));
}

function matchSimpleSelector(el, sel) {
  let rest = sel.trim();
  // Match optional tag prefix
  const tagMatch = rest.match(/^([a-zA-Z0-9_-]+)/);
  if (tagMatch) {
    if (el.tagName !== tagMatch[1].toUpperCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  // Match zero or more [attr], [attr="val"], [attr*="val"]
  const attrRe = /\[([a-zA-Z0-9_-]+)(?:(\*)?=["']([^"']*)["'])?\]/g;
  let consumed = '';
  let m;
  while ((m = attrRe.exec(rest)) !== null) {
    consumed += m[0];
    const attrName = m[1];
    const op = m[2];
    const expected = m[3];
    const actual = el.getAttribute(attrName);
    if (expected === undefined) {
      if (actual === null) return false;
    } else if (op === '*') {
      if (actual === null || !actual.includes(expected)) return false;
    } else {
      if (actual !== expected) return false;
    }
  }
  return consumed.length === rest.length;
}

export class MockDocument {
  constructor() {
    this.readyState = 'complete';
    this.cookie = '';
    this.documentElement = new MockElement('html', { lang: 'en' });
    this.body = new MockElement('body');
    this.documentElement.appendChild(this.body);
    this._byId = new Map();
    this.defaultView = null;
  }

  createElement(tag) {
    return new MockElement(tag);
  }

  registerById(id, el) {
    el.setAttribute('id', id);
    this._byId.set(id, el);
    return el;
  }

  getElementById(id) {
    return this._byId.get(id) || null;
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }
}

export class MockWindow {
  constructor({ href = 'https://x.com/home', innerHeight = 900 } = {}) {
    const u = new URL(href);
    this.location = {
      href: u.href,
      origin: u.origin,
      pathname: u.pathname,
      search: u.search,
    };
    this.innerHeight = innerHeight;
    this.navigator = { language: 'en-US' };
    this._listeners = new Map();
    this.history = {
      pushState: (_s, _t, nextUrl) => {
        const parsed = new URL(nextUrl, this.location.origin);
        this.location.href = parsed.href;
        this.location.pathname = parsed.pathname;
        this.location.search = parsed.search;
      },
      replaceState: (_s, _t, nextUrl) => {
        const parsed = new URL(nextUrl, this.location.origin);
        this.location.href = parsed.href;
        this.location.pathname = parsed.pathname;
        this.location.search = parsed.search;
      },
    };
  }

  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, new Set());
    this._listeners.get(type).add(fn);
  }

  removeEventListener(type, fn) {
    const set = this._listeners.get(type);
    if (set) set.delete(fn);
  }

  dispatchEvent(ev) {
    const type = typeof ev === 'string' ? ev : ev.type;
    const set = this._listeners.get(type);
    if (set) {
      for (const fn of Array.from(set)) fn(typeof ev === 'string' ? { type } : ev);
    }
  }

  getComputedStyle(el) {
    return { position: (el && el.style && el.style.position) || 'static' };
  }
}

/**
 * Create a controllable MockIntersectionObserver constructor whose instances
 * are collected in `instances` so tests can drive visibility entries directly.
 */
export function createMockIntersectionObserver() {
  const instances = [];
  class MockIntersectionObserver {
    constructor(callback, options) {
      this.callback = callback;
      this.options = options;
      this.observed = new Set();
      this.disconnected = false;
      instances.push(this);
    }

    observe(target) {
      this.observed.add(target);
    }

    unobserve(target) {
      this.observed.delete(target);
    }

    disconnect() {
      this.disconnected = true;
      this.observed.clear();
    }

    trigger(entries) {
      if (this.disconnected) return;
      this.callback(entries, this);
    }
  }
  return { MockIntersectionObserver, instances };
}

export function createMockMutationObserver() {
  const instances = [];
  class MockMutationObserver {
    constructor(callback) {
      this.callback = callback;
      this.disconnected = false;
      instances.push(this);
    }

    observe(target, options) {
      this.target = target;
      this.options = options;
    }

    disconnect() {
      this.disconnected = true;
    }

    emit(mutations) {
      if (this.disconnected) return;
      this.callback(mutations, this);
    }
  }
  return { MockMutationObserver, instances };
}

/**
 * Helper to construct a realistic X tweet article DOM tree.
 */
export function buildTweetArticle({
  tweetId = '100001',
  user = 'alice',
  replyAriaLabel = '5 Replies. Reply',
  replyText = '5',
  tweetText = 'Hello world',
  includeReplyButton = true,
  includeTimeLink = true,
  quotedTweetId = null,
  quotedUser = 'bob',
  quotedReplyAriaLabel = '99 Replies. Reply',
  outerPlacementTracking = false,
  innerVideoPlacementTracking = false,
  adBadgeText = null,
  promotedIndicator = false,
  mediaSubpathOnly = false,
} = {}) {
  const article = new MockElement('article', { 'data-testid': 'tweet' });

  // User-Name header (contains canonical <time> link on real X)
  const userName = new MockElement('div', { 'data-testid': 'User-Name' });
  const displaySpan = new MockElement('span', {}, user);
  userName.appendChild(displaySpan);
  if (includeTimeLink && tweetId) {
    const timeLink = new MockElement('a', { href: `/${user}/status/${tweetId}` });
    timeLink.appendChild(new MockElement('time', { datetime: '2026-01-01T00:00:00.000Z' }, '2h'));
    userName.appendChild(timeLink);
  }
  article.appendChild(userName);

  // Tweet body text
  const textDiv = new MockElement('div', { 'data-testid': 'tweetText' });
  textDiv.appendChild(new MockElement('span', {}, tweetText));
  article.appendChild(textDiv);

  // Media subpath link if testing media-link avoidance
  if (mediaSubpathOnly && tweetId) {
    const photoLink = new MockElement('a', { href: `/${user}/status/${tweetId}/photo/1` });
    article.appendChild(photoLink);
  }

  // Organic video tweets on X have placementTracking INSIDE the article
  if (innerVideoPlacementTracking) {
    const videoWrap = new MockElement('div', { 'data-testid': 'placementTracking' });
    videoWrap.appendChild(new MockElement('div', { 'data-testid': 'videoPlayer' }));
    article.appendChild(videoWrap);
  }

  // Optional embedded quoted tweet inside div[role="link"][tabindex="0"]
  if (quotedTweetId) {
    const quoteBox = new MockElement('div', { role: 'link', tabindex: '0' });
    const quoteLink = new MockElement('a', { href: `/${quotedUser}/status/${quotedTweetId}` });
    quoteLink.appendChild(new MockElement('time', { datetime: '2026-01-01T00:00:00.000Z' }, '5h'));
    quoteBox.appendChild(quoteLink);
    if (quotedReplyAriaLabel) {
      const qReply = new MockElement('button', {
        'data-testid': 'reply',
        'aria-label': quotedReplyAriaLabel,
      }, '99');
      quoteBox.appendChild(qReply);
    }
    article.appendChild(quoteBox);
  }

  // Optional ad badge / promotedIndicator
  if (adBadgeText) {
    const badgeWrap = new MockElement('div');
    badgeWrap.appendChild(new MockElement('span', {}, adBadgeText));
    article.appendChild(badgeWrap);
  }
  if (promotedIndicator) {
    article.appendChild(new MockElement('div', { 'data-testid': 'promotedIndicator' }, 'Promoted'));
  }

  // Action bar with reply button
  if (includeReplyButton) {
    const actionBar = new MockElement('div', { role: 'group' });
    const replyBtn = new MockElement(
      'button',
      {
        'data-testid': 'reply',
        ...(replyAriaLabel !== null ? { 'aria-label': replyAriaLabel } : {}),
      },
      replyText
    );
    actionBar.appendChild(replyBtn);
    article.appendChild(actionBar);
  }

  if (outerPlacementTracking) {
    const outer = new MockElement('div', { 'data-testid': 'placementTracking' });
    outer.appendChild(article);
    return { article, container: outer };
  }

  return { article, container: article };
}

/**
 * Create a realistic MockXMLHttpRequest constructor whose native send() delegates to `nativeHandler`.
 * Mirrors browser EventTarget behavior: dispatchEvent invokes addEventListener listeners AND IDL on<type>.
 */
export function createMockXHR({
  nativeHandler,
  invokeIdlOnDispatch = true,
} = {}) {
  const nativeCalls = [];

  class MockXMLHttpRequest {
    constructor() {
      this.readyState = 0;
      this.status = 0;
      this.statusText = '';
      this.responseType = '';
      this.responseText = '';
      this.response = '';
      this.responseURL = '';
      this.withCredentials = false;
      this.onreadystatechange = null;
      this.onload = null;
      this.onloadend = null;
      this.onprogress = null;
      this.onerror = null;
      this._method = '';
      this._url = '';
      this._async = true;
      this._reqHeaders = {};
      this._resHeaders = {};
      this._rawResHeaders = '';
      this._listeners = new Map();
      this._aborted = false;
    }

    open(method, url, async = true) {
      this._method = String(method).toUpperCase();
      this._url = String(url);
      this._async = async !== false;
      this.readyState = 1;
    }

    setRequestHeader(name, value) {
      this._reqHeaders[String(name).toLowerCase()] = String(value);
    }

    abort() {
      this._aborted = true;
    }

    addEventListener(type, fn, opts = {}) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push({ fn, once: Boolean(opts && opts.once) });
    }

    removeEventListener(type, fn) {
      const list = this._listeners.get(type);
      if (!list) return;
      this._listeners.set(
        type,
        list.filter((entry) => entry.fn !== fn)
      );
    }

    dispatchEvent(ev) {
      const type = ev.type;
      const list = (this._listeners.get(type) || []).slice();
      for (const entry of list) {
        if (entry.once) this.removeEventListener(type, entry.fn);
        entry.fn.call(this, ev);
      }
      if (invokeIdlOnDispatch) {
        const idl = this[`on${type}`];
        if (typeof idl === 'function') {
          idl.call(this, ev);
        }
      }
      return true;
    }

    getResponseHeader(name) {
      if (this.readyState < 2 || !name) return null;
      const key = String(name).toLowerCase();
      return key in this._resHeaders ? this._resHeaders[key] : null;
    }

    getAllResponseHeaders() {
      return this.readyState < 2 ? '' : this._rawResHeaders;
    }

    send(body = null) {
      const call = {
        method: this._method,
        url: this._url,
        headers: { ...this._reqHeaders },
        body,
        xhr: this,
      };
      nativeCalls.push(call);

      Promise.resolve()
        .then(() => nativeHandler(call))
        .then((res) => {
          if (this._aborted) return;
          const headers = res.headers || {};
          this._resHeaders = {};
          for (const [k, v] of Object.entries(headers)) {
            this._resHeaders[k.toLowerCase()] = String(v);
          }
          this._rawResHeaders =
            Object.entries(this._resHeaders)
              .map(([k, v]) => `${k}: ${v}`)
              .join('\r\n') + (Object.keys(this._resHeaders).length ? '\r\n' : '');

          this.status = res.status ?? 200;
          this.statusText = res.statusText ?? 'OK';
          this.responseURL = res.url || this._url;
          this.readyState = 2;
          this.dispatchEvent({ type: 'readystatechange', target: this });

          const text = res.bodyText ?? '';
          this.readyState = 3;
          this.responseText = text;
          this.response = this.responseType === 'json' ? null : text;
          this.dispatchEvent({ type: 'readystatechange', target: this });

          this.readyState = 4;
          this.response = this.responseType === 'json' ? JSON.parse(text) : text;
          this.dispatchEvent({ type: 'readystatechange', target: this });
          this.dispatchEvent({ type: 'load', target: this });
          this.dispatchEvent({ type: 'loadend', target: this });
        });
    }
  }

  return { MockXMLHttpRequest, nativeCalls };
}
