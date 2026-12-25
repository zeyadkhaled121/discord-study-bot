import { RATE_LIMITS } from '../config/constants.js';

export interface RateLimitConfig {
  max: number;
  windowMs: number;
}

export interface ConsumeResult {
  allowed: boolean;
  retryAfterMs: number;
}

interface BucketEntry {
  windowMs: number;
  timestamps: number[];
}

export class SlidingWindowRateLimiter {
  private readonly now: () => number;
  private readonly buckets = new Map<string, BucketEntry>();
  private pruneTimer: ReturnType<typeof setInterval> | null = null;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  private makeKey(bucket: string, userId: string): string {
    return `${bucket}:${userId}`;
  }

  consume(
    bucket: string,
    userId: string,
    limit: RateLimitConfig,
  ): ConsumeResult {
    const nowMs = this.now();
    const key = this.makeKey(bucket, userId);
    const windowMs = Math.max(1, limit.windowMs);
    const max = Math.max(1, limit.max);
    const cutoff = nowMs - windowMs;

    let entry = this.buckets.get(key);
    if (!entry) {
      entry = { windowMs, timestamps: [] };
      this.buckets.set(key, entry);
    } else {
      entry.windowMs = Math.max(entry.windowMs, windowMs);
    }

    // Drop timestamps outside the active sliding window
    let firstValidIdx = 0;
    while (
      firstValidIdx < entry.timestamps.length &&
      entry.timestamps[firstValidIdx] <= cutoff
    ) {
      firstValidIdx++;
    }
    if (firstValidIdx > 0) {
      entry.timestamps.splice(0, firstValidIdx);
    }

    if (entry.timestamps.length < max) {
      entry.timestamps.push(nowMs);
      return { allowed: true, retryAfterMs: 0 };
    }

    const oldest = entry.timestamps[0];
    const retryAfterMs = Math.max(1, oldest + windowMs - nowMs);
    return { allowed: false, retryAfterMs };
  }

  prune(): number {
    const nowMs = this.now();
    let removedEntries = 0;

    for (const [key, entry] of this.buckets.entries()) {
      const cutoff = nowMs - entry.windowMs;
      let firstValidIdx = 0;
      while (
        firstValidIdx < entry.timestamps.length &&
        entry.timestamps[firstValidIdx] <= cutoff
      ) {
        firstValidIdx++;
      }
      if (firstValidIdx > 0) {
        entry.timestamps.splice(0, firstValidIdx);
      }
      if (entry.timestamps.length === 0) {
        this.buckets.delete(key);
        removedEntries++;
      }
    }

    return removedEntries;
  }

  startAutoPrune(intervalMs: number = RATE_LIMITS.PRUNE_INTERVAL_MS): void {
    this.stopAutoPrune();
    const safeInterval = Math.max(100, intervalMs);
    this.pruneTimer = setInterval(() => {
      this.prune();
    }, safeInterval);
    this.pruneTimer.unref();
  }

  stopAutoPrune(): void {
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }
  }

  getTrackedKeyCount(): number {
    return this.buckets.size;
  }
}
