import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ConfigManager } from '../src/config.js';
import {
  TweetObserver,
  extractTweetId,
  extractReplyCount,
  parseReplyCount,
  isPromotedTweet,
  isDetailPageUrl,
  getDetailPageTweetId,
  INDICATOR_ATTR,
} from '../src/dom-observer.js';
import {
  VirtualClock,
  MockDocument,
  MockWindow,
  MockElement,
  createMockIntersectionObserver,
  createMockMutationObserver,
  buildTweetArticle,
} from './helpers/mock-dom.mjs';

function setupObserver({ pathname = '/home', configOverrides = {}, isPreloaded = () => false, isInFlight = () => false } = {}) {
  const clock = new VirtualClock(1_700_000_000_000);
  const doc = new MockDocument();
  const win = new MockWindow({ href: `https://x.com${pathname}` });
  doc.defaultView = win;

  const config = new ConfigManager();
  config.update(configOverrides);

  const ioMock = createMockIntersectionObserver();
  const moMock = createMockMutationObserver();
  const triggers = [];
  const cancels = [];

  const observer = new TweetObserver({
    document: doc,
    window: win,
    config,
    onTrigger: (tweetId, meta) => triggers.push({ tweetId, ...meta, at: clock.now() }),
    onCancel: (tweetId) => cancels.push(tweetId),
    isPreloaded,
    isInFlight,
    IntersectionObserverCtor: ioMock.MockIntersectionObserver,
    MutationObserverCtor: moMock.MockMutationObserver,
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    now: clock.now,
  });

  observer.start();
  return { clock, doc, win, config, observer, io: ioMock.instances[0], mo: moMock.instances[0], triggers, cancels };
}

describe('DOM helpers: reply count parsing, quoted-tweet ID disambiguation, ad & detail-page detection', () => {
  it('parses localized reply counts across plain numbers, compact suffixes, and EN/ZH aria-labels', () => {
    assert.equal(parseReplyCount('0'), 0);
    assert.equal(parseReplyCount('5'), 5);
    assert.equal(parseReplyCount('1,234'), 1234);
    assert.equal(parseReplyCount('1.2K'), 1200);
    assert.equal(parseReplyCount('1.5M'), 1500000);
    assert.equal(parseReplyCount('2.3万'), 23000);
    assert.equal(parseReplyCount('1.5萬'), 15000);
    assert.equal(parseReplyCount('1.2亿'), 120000000);
    assert.equal(parseReplyCount('12 Replies. Reply'), 12);
    assert.equal(parseReplyCount('1,234 Replies. Reply'), 1234);
    assert.equal(parseReplyCount('0 Replies. Reply'), 0);
    assert.equal(parseReplyCount('5 回复。回复'), 5);
    assert.equal(parseReplyCount('2.3 万条回复。回复'), 23000);
    assert.equal(parseReplyCount('Reply'), 0);
    assert.equal(parseReplyCount('回复'), 0);
    assert.equal(parseReplyCount(''), 0);
  });

  it('extracts reply counts preferring main tweet aria-label over quoted tweet buttons', () => {
    const { article: zeroEn } = buildTweetArticle({
      tweetId: '101',
      replyAriaLabel: 'Reply',
      replyText: '',
      quotedTweetId: '999',
      quotedReplyAriaLabel: '88 Replies. Reply',
    });
    assert.deepEqual(extractReplyCount(zeroEn), { count: 0, known: true });

    const { article: zeroZh } = buildTweetArticle({
      tweetId: '102',
      replyAriaLabel: '回复',
      replyText: '',
    });
    assert.deepEqual(extractReplyCount(zeroZh), { count: 0, known: true });

    const { article: zhAria } = buildTweetArticle({
      tweetId: '103',
      replyAriaLabel: '1,234 回复。回复',
      replyText: '1.2K',
    });
    assert.deepEqual(extractReplyCount(zhAria), { count: 1234, known: true });

    const { article: textFallback } = buildTweetArticle({
      tweetId: '104',
      replyAriaLabel: '回复',
      replyText: '2.3万',
    });
    assert.deepEqual(extractReplyCount(textFallback), { count: 23000, known: true });
  });

  it('disambiguates outer tweet ID from embedded quoted tweets and ignores media subpaths', () => {
    // Quoted tweet appears BEFORE or AFTER outer tweet — must always extract outer ID
    const { article } = buildTweetArticle({
      tweetId: '1111111111',
      user: 'outer_author',
      quotedTweetId: '2222222222',
      quotedUser: 'quoted_author',
    });
    assert.equal(extractTweetId(article), '1111111111');

    // Even if quoted tweet DOM node is inserted BEFORE User-Name in article
    const customArticle = new MockElement('article', { 'data-testid': 'tweet' });
    const quoteBox = new MockElement('div', { role: 'link', tabindex: '0' });
    const quoteLink = new MockElement('a', { href: '/quoted/status/9999999' });
    quoteLink.appendChild(new MockElement('time', {}, '1d'));
    quoteBox.appendChild(quoteLink);
    customArticle.appendChild(quoteBox);

    const outerLink = new MockElement('a', { href: '/outer/status/8888888' });
    outerLink.appendChild(new MockElement('time', {}, '1h'));
    customArticle.appendChild(outerLink);
    assert.equal(extractTweetId(customArticle), '8888888');

    // Media-only subpath without canonical link must not return a bogus ID
    const { article: mediaOnly } = buildTweetArticle({
      tweetId: '3333333333',
      includeTimeLink: false,
      mediaSubpathOnly: true,
    });
    assert.equal(extractTweetId(mediaOnly), null);
  });

  it('detects promoted/ad tweets accurately without false positives on organic video tweets or body text', () => {
    const { article: outerTracked } = buildTweetArticle({ tweetId: '201', outerPlacementTracking: true });
    assert.equal(isPromotedTweet(outerTracked), true);

    const { article: badgeAd } = buildTweetArticle({ tweetId: '202', adBadgeText: 'Ad' });
    assert.equal(isPromotedTweet(badgeAd), true);

    const { article: badgeZh } = buildTweetArticle({ tweetId: '203', adBadgeText: '推广' });
    assert.equal(isPromotedTweet(badgeZh), true);

    const { article: indicatorAd } = buildTweetArticle({ tweetId: '204', promotedIndicator: true });
    assert.equal(isPromotedTweet(indicatorAd), true);

    const { article: fiberAd } = buildTweetArticle({ tweetId: '205' });
    fiberAd.__reactFiber$test = { memoizedProps: { promotedContent: { impressionId: 'abc' } } };
    assert.equal(isPromotedTweet(fiberAd), true);

    // CRITICAL: organic video tweet has placementTracking INSIDE article -> NOT an ad!
    const { article: organicVideo } = buildTweetArticle({
      tweetId: '206',
      innerVideoPlacementTracking: true,
    });
    assert.equal(isPromotedTweet(organicVideo), false);

    // Tweet whose body mentions "Ad" / "广告" -> NOT an ad!
    const { article: textMention } = buildTweetArticle({
      tweetId: '207',
      tweetText: 'Ad',
    });
    assert.equal(isPromotedTweet(textMention), false);
  });

  it('identifies detail-page URLs accurately', () => {
    assert.equal(isDetailPageUrl('/home'), false);
    assert.equal(isDetailPageUrl('/explore'), false);
    assert.equal(isDetailPageUrl('/elonmusk/status/1234567890'), true);
    assert.equal(isDetailPageUrl('/i/web/status/9876543210'), true);
    assert.equal(getDetailPageTweetId('/elonmusk/status/1234567890/photo/1'), '1234567890');
    assert.equal(getDetailPageTweetId('/home'), null);
  });
});

describe('TweetObserver: dwell timing, hover acceleration, skipping, and indicators', () => {
  it('triggers dwell preload at >=1000ms and cancels with 0 requests if scrolled away before 1000ms', () => {
    const { clock, doc, io, triggers, cancels } = setupObserver();
    const { article: a1 } = buildTweetArticle({ tweetId: '1001', replyAriaLabel: '7 Replies. Reply', replyText: '7' });
    const { article: a2 } = buildTweetArticle({ tweetId: '1002', replyAriaLabel: '3 Replies. Reply', replyText: '3' });
    doc.body.appendChild(a1);
    doc.body.appendChild(a2);

    // Card 1 enters viewport, then scrolls away after 850ms -> must NOT trigger
    io.trigger([{ target: a1, isIntersecting: true, intersectionRatio: 0.8 }]);
    clock.advance(850);
    assert.equal(triggers.length, 0);
    io.trigger([{ target: a1, isIntersecting: false, intersectionRatio: 0 }]);
    clock.advance(500);
    assert.equal(triggers.length, 0);
    assert.deepEqual(cancels, ['1001']);

    // Card 2 enters viewport and stays >= 1000ms -> triggers exactly at 1000ms
    io.trigger([{ target: a2, isIntersecting: true, intersectionRatio: 0.7 }]);
    clock.advance(999);
    assert.equal(triggers.length, 0);
    clock.advance(1);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].tweetId, '1002');
    assert.equal(triggers[0].trigger, 'dwell');
    assert.equal(triggers[0].priority, 0);
  });

  it('defers dwell trigger briefly if actively scrolling (scroll stability)', () => {
    const { clock, doc, win, io, triggers } = setupObserver();
    const { article } = buildTweetArticle({ tweetId: '1010', replyAriaLabel: '4 Replies. Reply' });
    doc.body.appendChild(article);

    io.trigger([{ target: article, isIntersecting: true, intersectionRatio: 0.8 }]);
    clock.advance(950);
    win.dispatchEvent('scroll'); // actively scrolling 50ms before dwell timer
    clock.advance(50); // t=1000ms -> only 50ms since scroll (<150ms stability window)
    assert.equal(triggers.length, 0);

    clock.advance(99);
    assert.equal(triggers.length, 0);
    clock.advance(1); // 150ms since scroll -> fires
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].tweetId, '1010');
  });

  it('accelerates via hover at >=250ms with higher priority and cancels on early mouseleave', () => {
    const { clock, doc, observer, triggers } = setupObserver();
    const { article: a1 } = buildTweetArticle({ tweetId: '2001', replyAriaLabel: '12 Replies. Reply' });
    const { article: a2 } = buildTweetArticle({ tweetId: '2002', replyAriaLabel: '12 Replies. Reply' });
    doc.body.appendChild(a1);
    doc.body.appendChild(a2);
    observer.scan();

    // Hover a1 for 200ms then leave -> 0 triggers
    a1.dispatchEvent('mouseenter');
    clock.advance(200);
    a1.dispatchEvent('mouseleave');
    clock.advance(300);
    assert.equal(triggers.length, 0);

    // Hover a2 for >=250ms -> triggers at exactly 250ms with priority 10
    a2.dispatchEvent('mouseenter');
    clock.advance(249);
    assert.equal(triggers.length, 0);
    clock.advance(1);
    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].tweetId, '2002');
    assert.equal(triggers[0].trigger, 'hover');
    assert.equal(triggers[0].priority, 10);
  });

  it('skips 0-reply tweets, promoted tweets, and all tweets on detail pages', () => {
    const { clock, doc, io, observer, triggers, config } = setupObserver();
    const { article: zeroCard } = buildTweetArticle({ tweetId: '3001', replyAriaLabel: 'Reply', replyText: '' });
    const { article: adCard, container: adContainer } = buildTweetArticle({
      tweetId: '3002',
      replyAriaLabel: '50 Replies. Reply',
      outerPlacementTracking: true,
    });
    const { article: goodCard } = buildTweetArticle({ tweetId: '3003', replyAriaLabel: '1.2K Replies. Reply', replyText: '1.2K' });
    doc.body.appendChild(zeroCard);
    doc.body.appendChild(adContainer);
    doc.body.appendChild(goodCard);
    observer.scan();

    io.trigger([
      { target: zeroCard, isIntersecting: true, intersectionRatio: 0.9 },
      { target: adCard, isIntersecting: true, intersectionRatio: 0.9 },
      { target: goodCard, isIntersecting: true, intersectionRatio: 0.9 },
    ]);
    clock.advance(1200);

    assert.equal(triggers.length, 1);
    assert.equal(triggers[0].tweetId, '3003');
    assert.equal(observer.getStats().skippedZeroReplies, 1);
    assert.equal(observer.getStats().skippedAds, 1);

    // Disabling skipZeroReplies allows 0-reply tweets to trigger on next visibility
    config.set('skipZeroReplies', false);
    io.trigger([{ target: zeroCard, isIntersecting: true, intersectionRatio: 0.9 }]);
    clock.advance(1000);
    assert.equal(triggers.length, 2);
    assert.equal(triggers[1].tweetId, '3001');

    // On a detail page, never trigger preloads
    const detailEnv = setupObserver({ pathname: '/alice/status/999999' });
    const { article: replyCard } = buildTweetArticle({ tweetId: '4001', replyAriaLabel: '8 Replies. Reply' });
    detailEnv.doc.body.appendChild(replyCard);
    detailEnv.io.trigger([{ target: replyCard, isIntersecting: true, intersectionRatio: 1 }]);
    detailEnv.clock.advance(2000);
    assert.equal(detailEnv.triggers.length, 0);
  });

  it('renders subtle green dot indicator when preloaded and hides it when showIndicator is toggled off', () => {
    const preloadedSet = new Set();
    const { doc, observer, config } = setupObserver({
      isPreloaded: (id) => preloadedSet.has(id),
    });
    const { article } = buildTweetArticle({ tweetId: '5001', replyAriaLabel: '9 Replies. Reply' });
    doc.body.appendChild(article);
    observer.scan();

    assert.equal(article.querySelector(`[${INDICATOR_ATTR}="1"]`), null);

    preloadedSet.add('5001');
    observer.markPreloaded('5001');
    const dot = article.querySelector(`[${INDICATOR_ATTR}="1"]`);
    assert.ok(dot);
    assert.equal(dot.getAttribute('data-xrp-tweet-id'), '5001');
    assert.equal(dot.style.pointerEvents, 'none');

    // Toggle off
    config.set('showIndicator', false);
    observer.syncIndicators();
    assert.equal(article.querySelector(`[${INDICATOR_ATTR}="1"]`), null);
  });
});
