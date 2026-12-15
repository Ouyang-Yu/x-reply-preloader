import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { RateLimitController, parseRateLimitHeaders } from '../src/rate-limit.js';
import { VirtualClock } from './helpers/mock-dom.mjs';

describe('RateLimitController: headers, low-remaining pause, 429 cooldown, concurrency, spacing', () => {
  it('parses rate-limit headers from raw strings, Headers, and plain objects (epoch sec and ms)', () => {
    const fromRaw = parseRateLimitHeaders(
      'x-rate-limit-limit: 300\r\nX-Rate-Limit-Remaining: 245\r\nx-rate-limit-reset: 1700000900\r\n'
    );
    assert.deepEqual(fromRaw, { limit: 300, remaining: 245, resetAtMs: 1_700_000_900_000 });

    const fromHeaders = parseRateLimitHeaders(
      new Headers({
        'x-rate-limit-limit': '150',
        'x-rate-limit-remaining': '20',
        'x-rate-limit-reset': '1700001000000', // already ms
      })
    );
    assert.deepEqual(fromHeaders, { limit: 150, remaining: 20, resetAtMs: 1_700_001_000_000 });

    const fromObj = parseRateLimitHeaders({ 'x-rate-limit-remaining': '0' });
    assert.deepEqual(fromObj, { limit: null, remaining: 0, resetAtMs: null });
  });

  it('pauses background preloads when remaining <= safetyReserve and auto-recovers after reset window', async () => {
    const clock = new VirtualClock(1_700_000_000_000);
    const resetSec = Math.floor((clock.now() + 60_000) / 1000);
    const rl = new RateLimitController({
      safetyReserve: 25,
      maxConcurrency: 2,
      minSpacingMs: 0,
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });

    // Above reserve -> allowed
    rl.recordResponse(200, {
      'x-rate-limit-limit': '300',
      'x-rate-limit-remaining': '26',
      'x-rate-limit-reset': String(resetSec),
    });
    assert.equal(rl.canPreload().allowed, true);
    assert.equal(rl.isPaused(), false);

    // At reserve (<= 25) -> paused
    rl.recordResponse(200, {
      'x-rate-limit-limit': '300',
      'x-rate-limit-remaining': '25',
      'x-rate-limit-reset': String(resetSec),
    });
    const gate = rl.canPreload();
    assert.equal(gate.allowed, false);
    assert.equal(gate.reason, 'low-remaining');
    assert.equal(gate.resumeAtMs, resetSec * 1000);

    let ran = false;
    const skippedRes = await rl.enqueue('tweet-1', async () => {
      ran = true;
      return 'ok';
    });
    assert.equal(ran, false);
    assert.deepEqual(skippedRes, { skipped: true, reason: 'low-remaining' });

    // Advance past reset time -> auto-recovers
    clock.advance(60_000);
    assert.equal(rl.canPreload().allowed, true);
    assert.equal(rl.isPaused(), false);

    const okRes = await rl.enqueue('tweet-2', async () => {
      ran = true;
      return 'fetched';
    });
    assert.equal(ran, true);
    assert.deepEqual(okRes, { skipped: false, value: 'fetched' });
  });

  it('enters 429 cooldown (clearing queued tasks), escalates backoff when reset header missing, and recovers', async () => {
    const clock = new VirtualClock(1_700_000_000_000);
    const rl = new RateLimitController({
      safetyReserve: 10,
      maxConcurrency: 1,
      minSpacingMs: 0,
      default429CooldownMs: 30_000,
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });

    // Occupy slot 1 and queue slot 2
    let finishFirst;
    const p1 = rl.enqueue('1', () => new Promise((r) => { finishFirst = r; }));
    const p2 = rl.enqueue('2', async () => 'should-be-dropped');

    // Trigger HTTP 429 without reset header -> 30s cooldown, queued task dropped immediately
    rl.recordResponse(429, {});
    const r2 = await p2;
    assert.deepEqual(r2, { skipped: true, reason: 'cooldown-429' });

    const gate1 = rl.canPreload();
    assert.equal(gate1.allowed, false);
    assert.equal(gate1.reason, 'cooldown-429');
    assert.equal(gate1.resumeAtMs, clock.now() + 30_000);

    finishFirst('first-done');
    await p1;

    // Still paused before 30s
    clock.advance(29_999);
    assert.equal(rl.isPaused(), true);

    // Second consecutive 429 doubles backoff (60s from now)
    rl.recordResponse(429, {});
    assert.equal(rl.canPreload().resumeAtMs, clock.now() + 60_000);
    assert.equal(rl.getStatus().total429s, 2);

    // Advance 60s -> recovers
    clock.advance(60_000);
    assert.equal(rl.canPreload().allowed, true);
    const r3 = await rl.enqueue('3', async () => 'recovered');
    assert.deepEqual(r3, { skipped: false, value: 'recovered' });

    // 429 WITH reset header uses resetAtMs + 2000ms buffer
    const resetSec = Math.floor((clock.now() + 45_000) / 1000);
    rl.recordResponse(429, { 'x-rate-limit-reset': String(resetSec) });
    assert.equal(rl.canPreload().resumeAtMs, resetSec * 1000 + 2_000);
  });

  it('enforces maxConcurrency cap, minSpacingMs gentle spacing, and hover > dwell priority', async () => {
    const clock = new VirtualClock(1_700_000_000_000);
    const rl = new RateLimitController({
      maxConcurrency: 2,
      minSpacingMs: 300,
      now: clock.now,
      setTimeoutFn: clock.setTimeout,
      clearTimeoutFn: clock.clearTimeout,
    });

    const started = [];
    let currentInFlight = 0;
    let peakInFlight = 0;
    const resolvers = new Map();

    const makeTask = (id) => () => {
      started.push({ id, at: clock.now() });
      currentInFlight += 1;
      peakInFlight = Math.max(peakInFlight, currentInFlight);
      return new Promise((resolve) => {
        resolvers.set(id, () => {
          currentInFlight -= 1;
          resolve(`done-${id}`);
        });
      });
    };

    const p1 = rl.enqueue('t1', makeTask('t1'), { priority: 0 });
    const p2 = rl.enqueue('t2', makeTask('t2'), { priority: 0 });
    const p3 = rl.enqueue('t3', makeTask('t3'), { priority: 0 });
    const pHover = rl.enqueue('tHover', makeTask('tHover'), { priority: 10 });

    // Wait a microtask for t1 to start
    await Promise.resolve();
    assert.equal(started.length, 1);
    assert.equal(started[0].id, 't1');

    // Before 300ms spacing elapses, t2/tHover must NOT start yet
    clock.advance(299);
    await Promise.resolve();
    assert.equal(started.length, 1);

    // At +300ms, highest priority queued task (tHover, priority=10) starts -> concurrency hits 2
    clock.advance(1);
    await Promise.resolve();
    assert.equal(started.length, 2);
    assert.equal(started[1].id, 'tHover');
    assert.equal(peakInFlight, 2);

    // Even after another 500ms, concurrency cap (2) prevents t2/t3 from starting
    clock.advance(500);
    await Promise.resolve();
    assert.equal(started.length, 2);

    // Cancel t2 before it starts -> skipped immediately
    assert.equal(rl.cancel('t2', 'left-viewport'), true);
    assert.deepEqual(await p2, { skipped: true, reason: 'left-viewport' });

    // Finish t1 -> t3 starts once t1's finally drains the queue
    resolvers.get('t1')();
    await p1;
    await new Promise((r) => setImmediate(r));
    assert.equal(started.length, 3);
    assert.equal(started[2].id, 't3');
    assert.equal(peakInFlight, 2);

    resolvers.get('tHover')();
    resolvers.get('t3')();
    assert.deepEqual(await pHover, { skipped: false, value: 'done-tHover' });
    assert.deepEqual(await p3, { skipped: false, value: 'done-t3' });
  });
});
