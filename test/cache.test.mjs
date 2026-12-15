import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { TweetCache, validateCacheablePayload, normalizeHeaders } from '../src/cache.js';
import { VirtualClock } from './helpers/mock-dom.mjs';

function makeValidBody(tweetId) {
  return JSON.stringify({
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [{ type: 'TimelineAddEntries', entries: [{ entryId: `tweet-${tweetId}` }] }],
      },
    },
  });
}

describe('TweetCache: validation, LRU capacity, TTL expiration, and coalescing', () => {
  it('validates cacheable payloads strictly (rejects non-200, empty, invalid JSON, GraphQL errors, missing data)', () => {
    assert.equal(validateCacheablePayload(200, makeValidBody('1')).ok, true);
    assert.equal(validateCacheablePayload(429, makeValidBody('1')).ok, false);
    assert.equal(validateCacheablePayload(500, makeValidBody('1')).ok, false);
    assert.equal(validateCacheablePayload(200, '').ok, false);
    assert.equal(validateCacheablePayload(200, '   ').ok, false);
    assert.equal(validateCacheablePayload(200, '{bad json').ok, false);
    assert.equal(validateCacheablePayload(200, JSON.stringify({ errors: [{ message: 'Rate limit' }], data: {} })).ok, false);
    assert.equal(validateCacheablePayload(200, JSON.stringify({ ok: true })).ok, false);
    // Empty errors array with valid data object is allowed
    assert.equal(validateCacheablePayload(200, JSON.stringify({ errors: [], data: { foo: 1 } })).ok, true);
  });

  it('normalizes headers from raw CRLF string, Headers instance, and plain object', () => {
    const fromStr = normalizeHeaders('Content-Type: application/json\r\nX-Rate-Limit-Remaining: 290\r\n');
    assert.equal(fromStr.headers['content-type'], 'application/json');
    assert.equal(fromStr.headers['x-rate-limit-remaining'], '290');
    assert.ok(fromStr.rawHeaders.includes('content-type: application/json\r\n'));
    assert.ok(fromStr.rawHeaders.endsWith('\r\n'));

    const fromHeaders = normalizeHeaders(new Headers({ 'X-Test': 'abc' }));
    assert.equal(fromHeaders.headers['x-test'], 'abc');

    const fromObj = normalizeHeaders({ 'X-Custom': 42, IgnoreNull: null });
    assert.equal(fromObj.headers['x-custom'], '42');
    assert.equal('ignorenull' in fromObj.headers, false);
  });

  it('evicts least-recently-used entries when exceeding maxEntries and refreshes recency on get()', () => {
    const clock = new VirtualClock(1_000_000);
    const cache = new TweetCache({ maxEntries: 3, ttlMs: 60_000, now: clock.now });

    cache.set('1', { status: 200, bodyText: makeValidBody('1') });
    cache.set('2', { status: 200, bodyText: makeValidBody('2') });
    cache.set('3', { status: 200, bodyText: makeValidBody('3') });
    assert.deepEqual(cache.keys(), ['1', '2', '3']);

    // Access '1' -> moves '1' to MRU tail, making '2' the oldest
    const hit1 = cache.get('1');
    assert.ok(hit1);
    assert.equal(hit1.hitCount, 1);
    assert.deepEqual(cache.keys(), ['2', '3', '1']);

    // peek() must NOT refresh recency
    assert.ok(cache.peek('2'));
    assert.deepEqual(cache.keys(), ['2', '3', '1']);

    // Insert '4' -> evicts '2'
    cache.set('4', { status: 200, bodyText: makeValidBody('4') });
    assert.equal(cache.has('2'), false);
    assert.deepEqual(cache.keys(), ['3', '1', '4']);
    assert.equal(cache.getStats().evictions, 1);

    // Lowering maxEntries via setOptions evicts immediately
    cache.setOptions({ maxEntries: 2 });
    assert.equal(cache.has('3'), false);
    assert.deepEqual(cache.keys(), ['1', '4']);
    assert.equal(cache.getStats().evictions, 2);
  });

  it('expires entries once TTL elapses across get(), peek(), has(), and pruneExpired()', () => {
    const clock = new VirtualClock(2_000_000);
    const cache = new TweetCache({ maxEntries: 10, ttlMs: 5_000, now: clock.now });

    cache.set('10', { status: 200, bodyText: makeValidBody('10') });
    clock.advance(2_000);
    cache.set('20', { status: 200, bodyText: makeValidBody('20') });

    // At t+4999ms both still valid
    clock.advance(2_999);
    assert.equal(cache.has('10'), true);
    assert.equal(cache.has('20'), true);

    // At t+5000ms '10' expires, '20' still valid
    clock.advance(1);
    assert.equal(cache.get('10'), null);
    assert.equal(cache.has('10'), false);
    assert.equal(cache.has('20'), true);
    assert.equal(cache.getStats().expirations, 1);

    // At t+7000ms '20' expires
    clock.advance(2_000);
    assert.equal(cache.peek('20'), null);
    assert.equal(cache.size, 0);
    assert.equal(cache.getStats().expirations, 2);
  });

  it('rejects non-200 and GraphQL error responses on set() without polluting cache', () => {
    const cache = new TweetCache({ maxEntries: 5, ttlMs: 60_000 });
    assert.equal(cache.set('err1', { status: 429, bodyText: makeValidBody('err1') }), null);
    assert.equal(cache.set('err2', { status: 200, bodyText: JSON.stringify({ errors: [{ code: 88 }] }) }), null);
    assert.equal(cache.size, 0);
    assert.equal(cache.getStats().rejected, 2);
  });

  it('coalesces concurrent callers onto a single in-flight Promise and cleans up after resolution/rejection', async () => {
    const cache = new TweetCache({ maxEntries: 5, ttlMs: 60_000 });
    let loaderCalls = 0;
    let resolveLoader;

    const loader = () => {
      loaderCalls += 1;
      return new Promise((resolve) => {
        resolveLoader = resolve;
      });
    };

    const p1 = cache.coalesce('555', loader);
    const p2 = cache.coalesce('555', loader);
    assert.equal(cache.hasInFlight('555'), true);
    assert.equal(cache.hasOrInFlight('555'), true);
    await Promise.resolve();
    assert.equal(loaderCalls, 1);

    resolveLoader({ status: 200, bodyText: makeValidBody('555') });
    const [r1, r2] = await Promise.all([p1, p2]);

    assert.equal(r1.source, 'network');
    assert.equal(r2.source, 'coalesced');
    assert.equal(r1.entry, r2.entry);
    assert.equal(cache.hasInFlight('555'), false);
    assert.equal(cache.has('555'), true);
    assert.equal(cache.getStats().coalescedHits, 1);

    // Failure also clears in-flight map cleanly
    const failing = cache.coalesce('666', () => Promise.reject(new Error('boom')));
    await assert.rejects(failing, /boom/);
    assert.equal(cache.hasInFlight('666'), false);
  });
});
