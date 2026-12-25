import { afterEach, describe, expect, it, vi } from 'vitest';
import { SlidingWindowRateLimiter } from '../../src/services/rateLimiter.js';

describe('SlidingWindowRateLimiter', () => {
  let limiter: SlidingWindowRateLimiter | null = null;

  afterEach(() => {
    limiter?.stopAutoPrune();
    limiter = null;
  });

  it('allows up to max within window and reports accurate retryAfterMs', () => {
    let nowMs = 10_000;
    limiter = new SlidingWindowRateLimiter(() => nowMs);

    const limit = { max: 2, windowMs: 5_000 };

    expect(limiter.consume('todo:add', 'u1', limit)).toEqual({
      allowed: true,
      retryAfterMs: 0,
    });

    nowMs = 11_000;
    expect(limiter.consume('todo:add', 'u1', limit)).toEqual({
      allowed: true,
      retryAfterMs: 0,
    });

    nowMs = 12_000;
    const rejected = limiter.consume('todo:add', 'u1', limit);
    expect(rejected.allowed).toBe(false);
    // Oldest entry was at 10_000; expires at 15_000 -> retryAfterMs = 3_000
    expect(rejected.retryAfterMs).toBe(3_000);

    // Different user or bucket is independent
    expect(limiter.consume('todo:add', 'u2', limit).allowed).toBe(true);
    expect(limiter.consume('pomo:btn', 'u1', limit).allowed).toBe(true);

    // At 15_000 (10_000 + 5_000), oldest expires -> allowed again
    nowMs = 15_000;
    expect(limiter.consume('todo:add', 'u1', limit)).toEqual({
      allowed: true,
      retryAfterMs: 0,
    });
  });

  it('prunes expired keys and preserves active ones', () => {
    let nowMs = 1_000;
    limiter = new SlidingWindowRateLimiter(() => nowMs);

    limiter.consume('pomo:start', 'u1', { max: 1, windowMs: 5_000 });
    nowMs = 4_000;
    limiter.consume('pomo:start', 'u2', { max: 1, windowMs: 5_000 });

    expect(limiter.getTrackedKeyCount()).toBe(2);

    // At 6_500, u1 (1_000 + 5_000 <= 6_500) is expired, u2 (4_000 + 5_000 > 6_500) is active
    nowMs = 6_500;
    const removed = limiter.prune();
    expect(removed).toBe(1);
    expect(limiter.getTrackedKeyCount()).toBe(1);

    // At 9_000, u2 also expires
    nowMs = 9_000;
    expect(limiter.prune()).toBe(1);
    expect(limiter.getTrackedKeyCount()).toBe(0);
  });

  it('supports startAutoPrune and stopAutoPrune without leaking timers', () => {
    vi.useFakeTimers();
    try {
      let nowMs = 0;
      limiter = new SlidingWindowRateLimiter(() => nowMs);
      limiter.consume('btn', 'u1', { max: 1, windowMs: 1_000 });
      limiter.startAutoPrune(500);

      nowMs = 2_000;
      vi.advanceTimersByTime(500);
      expect(limiter.getTrackedKeyCount()).toBe(0);

      limiter.stopAutoPrune();
    } finally {
      vi.useRealTimers();
    }
  });
});
