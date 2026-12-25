import { HEALTH_CONSTANTS } from '../config/constants.js';
import type { AppLogger } from '../logging/logger.js';

export interface HealthcheckHeartbeatOptions {
  pingUrl?: string;
  isHealthy: () => boolean;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  logger?: AppLogger;
}

export class HealthcheckHeartbeat {
  private readonly pingUrl: string | undefined;
  private readonly isHealthy: () => boolean;
  private readonly intervalMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly logger?: AppLogger;
  private handle: ReturnType<typeof setInterval> | null = null;

  constructor(options: HealthcheckHeartbeatOptions) {
    this.pingUrl = options.pingUrl?.trim() || undefined;
    this.isHealthy = options.isHealthy;
    this.intervalMs =
      options.intervalMs ?? HEALTH_CONSTANTS.HEARTBEAT_INTERVAL_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.logger = options.logger;
  }

  start(): void {
    if (!this.pingUrl || this.handle) {
      return;
    }
    this.handle = setInterval(() => {
      void this.pingOnce();
    }, this.intervalMs);
    this.handle.unref();
  }

  stop(): void {
    if (this.handle) {
      clearInterval(this.handle);
      this.handle = null;
    }
  }

  async pingOnce(): Promise<boolean> {
    if (!this.pingUrl || !this.isHealthy()) {
      return false;
    }
    try {
      const res = await this.fetchImpl(this.pingUrl, {
        method: 'GET',
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        this.logger?.warn(
          { status: res.status },
          'Healthcheck heartbeat returned non-OK status',
        );
        return false;
      }
      return true;
    } catch (err) {
      this.logger?.warn(
        { err: err instanceof Error ? err.message : String(err) },
        'Healthcheck heartbeat failed',
      );
      return false;
    }
  }
}
