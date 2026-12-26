import type { Client } from '@libsql/client';
import {
  computeLocalDate,
  computeLocalHour,
  computeWallClockDate,
  REMINDER_CONSTANTS,
} from '../config/constants.js';
import { withDbRetry } from '../db/client.js';
import { hasUserStudiedOrActiveOnLocalDate } from '../db/repositories/sessionRepo.js';
import {
  claimDailyReminderDate,
  listUsersWithReminderEnabled,
} from '../db/repositories/userRepo.js';
import type { AppLogger } from '../logging/logger.js';
import type { NotificationService } from './notificationService.js';

export interface ReminderServiceDeps {
  client: Client;
  notifications: NotificationService;
  logger?: AppLogger;
  now?: () => number;
  pollIntervalMs?: number;
}

export interface ReminderTickReport {
  evaluated: number;
  sent: number;
  skippedHour: number;
  skippedAlreadyReminded: number;
  skippedStudiedOrActive: number;
  skippedClosedDm: number;
  failed: number;
}

export class ReminderService {
  private readonly client: Client;
  private readonly notifications: NotificationService;
  private readonly logger?: AppLogger;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;

  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private activeTick: Promise<ReminderTickReport> | null = null;

  constructor(deps: ReminderServiceDeps) {
    this.client = deps.client;
    this.notifications = deps.notifications;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => Date.now());
    this.pollIntervalMs =
      deps.pollIntervalMs ?? REMINDER_CONSTANTS.POLL_INTERVAL_MS;
  }

  start(): void {
    if (this.stopped || this.intervalHandle !== null) {
      return;
    }

    this.intervalHandle = setInterval(() => {
      void this.runReminderTick().catch((err) => {
        this.logger?.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Unhandled error in ReminderService tick',
        );
      });
    }, this.pollIntervalMs);

    (this.intervalHandle as unknown as { unref?: () => void }).unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.intervalHandle !== null) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
  }

  async runReminderTick(nowMs?: number): Promise<ReminderTickReport> {
    if (this.activeTick) {
      await this.activeTick.catch(() => {});
    }

    const promise = this.executeTick(nowMs ?? this.now());
    this.activeTick = promise;
    try {
      return await promise;
    } finally {
      if (this.activeTick === promise) {
        this.activeTick = null;
      }
    }
  }

  private async executeTick(effectiveNowMs: number): Promise<ReminderTickReport> {
    const report: ReminderTickReport = {
      evaluated: 0,
      sent: 0,
      skippedHour: 0,
      skippedAlreadyReminded: 0,
      skippedStudiedOrActive: 0,
      skippedClosedDm: 0,
      failed: 0,
    };

    const users = await withDbRetry(
      () => listUsersWithReminderEnabled(this.client),
      this.logger,
    );

    for (const user of users) {
      if (this.stopped) {
        break;
      }
      if (user.reminder_hour_local === null) {
        continue;
      }
      report.evaluated += 1;

      const localHour = computeLocalHour(effectiveNowMs, user.timezone);
      if (localHour !== user.reminder_hour_local) {
        report.skippedHour += 1;
        continue;
      }

      const wallDate = computeWallClockDate(effectiveNowMs, user.timezone);
      if (user.last_reminder_date === wallDate) {
        report.skippedAlreadyReminded += 1;
        continue;
      }

      const studyLocalDate = computeLocalDate(effectiveNowMs, user.timezone);
      const studiedOrActive = await withDbRetry(
        () =>
          hasUserStudiedOrActiveOnLocalDate(
            this.client,
            user.user_id,
            studyLocalDate,
          ),
        this.logger,
      );
      if (studiedOrActive) {
        report.skippedStudiedOrActive += 1;
        continue;
      }

      const claimed = await withDbRetry(
        () => claimDailyReminderDate(this.client, user.user_id, wallDate),
        this.logger,
      );
      if (!claimed) {
        report.skippedAlreadyReminded += 1;
        continue;
      }

      const dmResult = await this.notifications.sendDm(user.user_id, {
        content: `⏰ **Daily Study Reminder:** Ready to make progress toward your **${user.daily_goal_minutes}m** daily goal? Run \`/pomodoro start\` or join a tracked study voice channel!`,
      });

      if (dmResult.sent) {
        report.sent += 1;
      } else if (dmResult.closedDm) {
        report.skippedClosedDm += 1;
      } else {
        report.failed += 1;
      }
    }

    return report;
  }
}

export function createReminderService(
  deps: ReminderServiceDeps,
): ReminderService {
  return new ReminderService(deps);
}
