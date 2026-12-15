/**
 * DOM observation, viewport dwell + hover acceleration triggers,
 * tweet ID / reply count / ad detection, and subtle preloaded indicator dot.
 */

export const INDICATOR_ATTR = 'data-xrp-indicator';
export const INDICATOR_TWEET_ATTR = 'data-xrp-tweet-id';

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
export function isDetailPageUrl(pathname) {
  if (typeof pathname !== 'string') return false;
  return DETAIL_PAGE_RE.test(pathname);
}

/**
 * Extract the focal tweet ID if pathname is a tweet detail page, else null.
 */
export function getDetailPageTweetId(pathname) {
  if (typeof pathname !== 'string') return null;
  const m = pathname.match(DETAIL_PAGE_RE);
  return m ? m[1] : null;
}

/**
 * Parse localized reply counts from visible text or aria-label.
 * Supports: "0", "5", "1,234", "1.2K", "3.5M", "2.3万", "1.5萬", "1.2亿",
 * "5 Replies. Reply", "0 条回复。回复", "2.3 万条回复。回复", "Reply", "回复".
 */
export function parseReplyCount(rawText) {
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
export function isInsideQuotedTweet(el, article) {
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
export function extractTweetId(article) {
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
export function extractReplyCount(article) {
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
export function isPromotedTweet(article) {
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
export function ensurePreloadedIndicator(article, tweetId, doc) {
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

export function removePreloadedIndicator(article) {
  if (!article || typeof article.querySelector !== 'function') return;
  const dot = article.querySelector(`[${INDICATOR_ATTR}="1"]`);
  if (dot && typeof dot.remove === 'function') {
    dot.remove();
  } else if (dot && dot.parentElement && typeof dot.parentElement.removeChild === 'function') {
    dot.parentElement.removeChild(dot);
  }
}

export class TweetObserver {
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
