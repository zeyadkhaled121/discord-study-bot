import type { Client, Transaction } from '@libsql/client';
import {
  computeLocalDate,
  LIMITS,
  TIMER_CONSTANTS,
} from '../config/constants.js';
import { withDbRetry } from '../db/client.js';
import { getGuildSettings } from '../db/repositories/guildRepo.js';
import {
  advancePhaseAtomic,
  cancelPomodoroAtomic,
  eliminateCancelledPomodoro,
  getPomodoroById,
  listRunningPomodoros,
  restoreCancelledPomodoro,
  transitionStatusAtomic,
  type EliminatePomodoroReason,
  type RestorePomodoroReason,
} from '../db/repositories/pomodoroRepo.js';
import { recordCompletedSessionIdempotent } from '../db/repositories/sessionRepo.js';
import type {
  ActivePomodoroRow,
  GuildSettingsRow,
  NotificationMode,
  PomodoroPhase,
  SqlExecutor,
} from '../db/repositories/types.js';
import {
  ensureUser,
  getUser,
  incrementUserStats,
} from '../db/repositories/userRepo.js';
import type { AppLogger } from '../logging/logger.js';
import type { CelebrationService } from './celebrationService.js';
import type { NotificationService } from './notificationService.js';
import { formatUnlockLines, type NudgeService } from './nudgeService.js';
import type {
  ProgressionResult,
  ProgressionService,
} from './progressionService.js';
import type { VoiceAlertPort, VoiceAlertReason } from './voiceAlertService.js';

export interface TimerClock {
  now: () => number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

export interface ActiveTimer {
  pomodoroId: number;
  endsAtMs: number;
}

export interface RecoveryReport {
  rehydratedFuture: number;
  tier1Recovered: number;
  tier2Recovered: number;
  tier3ExpiredStale: number;
}

export interface StopPomodoroResult {
  stopped: boolean;
  pomodoro?: ActivePomodoroRow;
  creditedMinutes: number;
  progressions?: ProgressionResult[];
}

export interface RestorePomodoroResult {
  restored: boolean;
  pomodoro?: ActivePomodoroRow;
  reason?: RestorePomodoroReason;
}

export interface EliminatePomodoroResult {
  eliminated: boolean;
  pomodoro?: ActivePomodoroRow;
  reason?: EliminatePomodoroReason;
}

export interface TimerManagerDeps {
  client: Client;
  notifications: NotificationService;
  voiceAlerts?: VoiceAlertPort;
  progression?: ProgressionService;
  celebrations?: CelebrationService;
  nudges?: NudgeService;
  logger?: AppLogger;
  clock?: TimerClock;
  onGroupPomodoroUpdated?: (pomodoro: ActivePomodoroRow) => Promise<void> | void;
}

const DEFAULT_CLOCK: TimerClock = {
  now: () => Date.now(),
  setTimeout: globalThis.setTimeout.bind(globalThis),
  clearTimeout: globalThis.clearTimeout.bind(globalThis),
};

export class TimerManager {
  private readonly client: Client;
  private readonly notifications: NotificationService;
  private readonly voiceAlerts?: VoiceAlertPort;
  private readonly progression?: ProgressionService;
  private readonly celebrations?: CelebrationService;
  private readonly nudges?: NudgeService;
  private readonly logger?: AppLogger;
  private readonly clock: TimerClock;
  private readonly onGroupPomodoroUpdated?: (
    pomodoro: ActivePomodoroRow,
  ) => Promise<void> | void;

  private readonly timers = new Map<number, ActiveTimer>();
  private readonly inFlightIds = new Set<number>();
  private nextWakeHandle: ReturnType<typeof setTimeout> | null = null;
  private wakePromise: Promise<void> | null = null;
  private stopped = false;

  constructor(deps: TimerManagerDeps) {
    this.client = deps.client;
    this.notifications = deps.notifications;
    this.voiceAlerts = deps.voiceAlerts;
    this.progression = deps.progression;
    this.celebrations = deps.celebrations;
    this.nudges = deps.nudges;
    this.logger = deps.logger;
    this.clock = deps.clock ?? DEFAULT_CLOCK;
    this.onGroupPomodoroUpdated = deps.onGroupPomodoroUpdated;
  }

  private async runWriteTransaction<T>(
    fn: (tx: Transaction) => Promise<T>,
  ): Promise<T> {
    return withDbRetry(async () => {
      const tx = await this.client.transaction('write');
      let committed = false;
      try {
        const result = await fn(tx);
        await tx.commit();
        committed = true;
        return result;
      } finally {
        if (!committed) {
          await tx.rollback().catch(() => {});
          if (!tx.closed) {
            tx.close();
          }
        }
      }
    }, this.logger);
  }

  getActiveCount(): number {
    return this.timers.size;
  }

  registerTimer(pomodoro: ActivePomodoroRow): void {
    if (pomodoro.status !== 'running' || this.stopped) {
      return;
    }
    const endsAtMs = Date.parse(pomodoro.ends_at);
    if (!Number.isFinite(endsAtMs)) {
      return;
    }
    this.timers.set(pomodoro.pomodoro_id, {
      pomodoroId: pomodoro.pomodoro_id,
      endsAtMs,
    });
    this.scheduleNextWake();
  }

  unregisterTimer(pomodoroId: number): void {
    const existed = this.timers.delete(pomodoroId);
    if (existed) {
      this.scheduleNextWake();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.nextWakeHandle !== null) {
      this.clock.clearTimeout(this.nextWakeHandle);
      this.nextWakeHandle = null;
    }
    this.timers.clear();
  }

  private scheduleNextWake(): void {
    if (this.nextWakeHandle !== null) {
      this.clock.clearTimeout(this.nextWakeHandle);
      this.nextWakeHandle = null;
    }
    if (this.stopped || this.timers.size === 0) {
      return;
    }

    let minEndsAtMs = Infinity;
    for (const entry of this.timers.values()) {
      if (entry.endsAtMs < minEndsAtMs) {
        minEndsAtMs = entry.endsAtMs;
      }
    }

    if (!Number.isFinite(minEndsAtMs)) {
      return;
    }

    const nowMs = this.clock.now();
    const delay = Math.max(
      0,
      Math.min(minEndsAtMs - nowMs, TIMER_CONSTANTS.MAX_TIMEOUT_MS),
    );

    this.nextWakeHandle = this.clock.setTimeout(() => {
      this.nextWakeHandle = null;
      this.wakePromise = this.onWake().catch((err) => {
        this.logger?.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Unhandled error in TimerManager.onWake',
        );
      });
    }, delay);
  }

  async waitForPendingWake(): Promise<void> {
    if (this.wakePromise) {
      await this.wakePromise;
    }
  }

  private async creditParticipantsIdempotent(
    tx: SqlExecutor,
    pomodoro: ActivePomodoroRow,
    creditedMinutes: number,
    endedAtIso: string,
    localDateRefMs: number,
    isFullCycle: boolean,
    creditedMinutesBefore = 0,
  ): Promise<ProgressionResult[]> {
    const minRequired =
      creditedMinutesBefore > 0 ? 1 : LIMITS.MIN_VALID_SESSION_MIN;
    if (creditedMinutes < minRequired) {
      return [];
    }

    const participantIds =
      pomodoro.participants.length > 0
        ? pomodoro.participants
        : [pomodoro.host_user_id];
    const isCoworking =
      participantIds.length >= 2 &&
      creditedMinutes >= LIMITS.COWORKING_MIN_BLOCK_MIN;
    const keySuffix =
      creditedMinutesBefore > 0 ? `:r${creditedMinutesBefore}` : '';

    if (this.progression) {
      const results: ProgressionResult[] = [];
      for (const uid of participantIds) {
        const idempotencyKey = `pomo:${pomodoro.pomodoro_id}:c${pomodoro.cycle_number}:${uid}${keySuffix}`;
        const prog = await this.progression.recordSessionProgression(tx, {
          kind: 'pomodoro',
          userId: uid,
          guildId: pomodoro.guild_id,
          sourceType: 'pomodoro',
          pomodoroId: pomodoro.pomodoro_id,
          channelId: pomodoro.channel_id,
          isCoworking,
          isFullCycle,
          startedAt: pomodoro.started_at,
          endedAt: endedAtIso,
          localDateRefMs,
          durationMinutes: creditedMinutes,
          idempotencyKey,
          allowShortSession: creditedMinutesBefore > 0,
        });
        if (prog) {
          results.push(prog);
        }
      }
      return results;
    }

    for (const uid of participantIds) {
      await ensureUser(tx, uid);
      const user = await getUser(tx, uid);
      const tz = user?.timezone ?? 'UTC';
      const localDate = computeLocalDate(localDateRefMs, tz);
      const idempotencyKey = `pomo:${pomodoro.pomodoro_id}:c${pomodoro.cycle_number}:${uid}${keySuffix}`;

      const { inserted } = await recordCompletedSessionIdempotent(tx, {
        userId: uid,
        guildId: pomodoro.guild_id,
        sourceType: 'pomodoro',
        pomodoroId: pomodoro.pomodoro_id,
        channelId: pomodoro.channel_id,
        isCoworking,
        startedAt: pomodoro.started_at,
        endedAt: endedAtIso,
        localDate,
        durationMinutes: creditedMinutes,
        idempotencyKey,
      });

      if (inserted) {
        await incrementUserStats(tx, uid, creditedMinutes, 1);
      }
    }

    return [];
  }

  private buildPrivateProgressionLines(prog: ProgressionResult): string[] {
    const lines = formatUnlockLines(prog);
    const endNudge = this.nudges?.getEndNudgeFromProgression(prog);
    if (endNudge) {
      lines.push(endNudge);
    }
    return lines;
  }

  private async dispatchPostCommitProgressions(
    progressions: ProgressionResult[],
    fallbackChannelId: string,
    sendPrivateFollowUps: boolean,
  ): Promise<void> {
    if (progressions.length === 0) {
      return;
    }

    for (const prog of progressions) {
      if (sendPrivateFollowUps && prog.notificationMode !== 'silent') {
        const lines = this.buildPrivateProgressionLines(prog);
        if (lines.length > 0) {
          await this.notifications.notifyUserWithFallback({
            userId: prog.userId,
            mode: prog.notificationMode,
            fallbackChannelId,
            content: lines.join('\n'),
          });
        }
      }

      if (this.celebrations) {
        await this.celebrations.dispatchStudyWinsCelebrations(prog);
      }
    }
  }

  private triggerVoiceAlert(
    pomodoro: ActivePomodoroRow,
    reason: VoiceAlertReason,
  ): void {
    if (!this.voiceAlerts || this.stopped) {
      return;
    }

    const participantIds =
      pomodoro.participants.length > 0
        ? pomodoro.participants
        : [pomodoro.host_user_id];

    Promise.resolve()
      .then(() =>
        this.voiceAlerts!.enqueuePomodoroAlert({
          guildId: pomodoro.guild_id,
          participantIds,
          hostUserId: pomodoro.host_user_id,
          reason,
          pomodoroId: pomodoro.pomodoro_id,
        }),
      )
      .catch((err) => {
        this.logger?.warn(
          {
            pomodoroId: pomodoro.pomodoro_id,
            guildId: pomodoro.guild_id,
            reason,
            err: err instanceof Error ? err.message : String(err),
          },
          'Voice alert failed',
        );
      });
  }

  private async notifyParticipants(
    pomodoro: ActivePomodoroRow,
    contentForUser: (uid: string) => string,
    guildSettings?: GuildSettingsRow,
    alertReason?: VoiceAlertReason,
  ): Promise<void> {
    const resolvedSettings =
      guildSettings ??
      (await withDbRetry(
        () => getGuildSettings(this.client, pomodoro.guild_id),
        this.logger,
      ));
    const fallbackChannelId =
      resolvedSettings.pomodoro_channel_id ?? pomodoro.channel_id;

    const participantIds =
      pomodoro.participants.length > 0
        ? pomodoro.participants
        : [pomodoro.host_user_id];

    if (pomodoro.mode === 'group') {
      const mentions = participantIds.map((id) => `<@${id}>`).join(' ');
      const message = `${mentions} ${contentForUser(pomodoro.host_user_id)}`.trim();
      await this.notifications.sendChannelMessage(
        fallbackChannelId,
        { content: message },
        participantIds,
      );
      if (alertReason) {
        this.triggerVoiceAlert(pomodoro, alertReason);
      }
      return;
    }

    let shouldTriggerVoiceAlert = false;
    for (const uid of participantIds) {
      const user = await withDbRetry(
        () => getUser(this.client, uid),
        this.logger,
      );
      const mode: NotificationMode = user?.notification_mode ?? 'dm';
      await this.notifications.notifyUserWithFallback({
        userId: uid,
        mode,
        fallbackChannelId,
        content: contentForUser(uid),
      });
      if (mode !== 'silent') {
        shouldTriggerVoiceAlert = true;
      }
    }

    if (alertReason && shouldTriggerVoiceAlert) {
      this.triggerVoiceAlert(pomodoro, alertReason);
    }
  }

  private async emitGroupUpdated(pomodoro: ActivePomodoroRow): Promise<void> {
    if (pomodoro.mode !== 'group' || !this.onGroupPomodoroUpdated) {
      return;
    }
    try {
      await this.onGroupPomodoroUpdated(pomodoro);
    } catch (err) {
      this.logger?.warn(
        {
          pomodoroId: pomodoro.pomodoro_id,
          err: err instanceof Error ? err.message : String(err),
        },
        'onGroupPomodoroUpdated callback failed',
      );
    }
  }

  async rehydrateOnBoot(): Promise<RecoveryReport> {
    const report: RecoveryReport = {
      rehydratedFuture: 0,
      tier1Recovered: 0,
      tier2Recovered: 0,
      tier3ExpiredStale: 0,
    };

    const running = await withDbRetry(
      () => listRunningPomodoros(this.client),
      this.logger,
    );
    const nowMs = this.clock.now();
    const guildSettingsCache = new Map<string, GuildSettingsRow>();

    const resolveFallbackChannel = async (
      pomodoro: ActivePomodoroRow,
    ): Promise<string> => {
      let settings = guildSettingsCache.get(pomodoro.guild_id);
      if (!settings) {
        settings = await withDbRetry(
          () => getGuildSettings(this.client, pomodoro.guild_id),
          this.logger,
        );
        guildSettingsCache.set(pomodoro.guild_id, settings);
      }
      return settings.pomodoro_channel_id ?? pomodoro.channel_id;
    };

    for (const row of running) {
      const endsAtMs = Date.parse(row.ends_at);
      if (endsAtMs > nowMs) {
        this.timers.set(row.pomodoro_id, {
          pomodoroId: row.pomodoro_id,
          endsAtMs,
        });
        report.rehydratedFuture += 1;
        continue;
      }

      const overdueMs = nowMs - endsAtMs;

      if (overdueMs <= TIMER_CONSTANTS.TIER1_OVERDUE_MS) {
        // Tier 1: <= 15m overdue
        const recoveryOutcome = await this.runWriteTransaction(async (tx) => {
          const transitioned = await transitionStatusAtomic(
            tx,
            row.pomodoro_id,
            ['running'],
            'completed',
          );
          let progressions: ProgressionResult[] = [];
          if (
            transitioned &&
            transitioned.phase === 'work' &&
            transitioned.work_minutes >= LIMITS.MIN_VALID_SESSION_MIN
          ) {
            const startedMs = Date.parse(transitioned.started_at);
            const refMs = Number.isFinite(startedMs) ? startedMs : nowMs;
            progressions = await this.creditParticipantsIdempotent(
              tx,
              transitioned,
              transitioned.work_minutes,
              transitioned.ends_at,
              refMs,
              true,
            );
          }
          return { updated: transitioned, progressions };
        });

        if (recoveryOutcome.updated) {
          const updated = recoveryOutcome.updated;
          report.tier1Recovered += 1;
          this.logger?.info(
            {
              event: 'recovery',
              tier: 1,
              pomodoroId: updated.pomodoro_id,
              phase: updated.phase,
            },
            'Recovered Tier 1 overdue pomodoro',
          );
          const targetChannelId = await resolveFallbackChannel(updated);
          const msg =
            updated.phase === 'work'
              ? '⚠️ Brief restart recovered — Focus block complete! Ready for your break?'
              : '⚠️ Brief restart recovered — Break complete!';
          await this.notifications.sendChannelMessage(
            targetChannelId,
            {
              content: `${updated.participants.map((id) => `<@${id}>`).join(' ')} ${msg}`.trim(),
            },
            updated.participants,
          );
          await this.emitGroupUpdated(updated);
          await this.dispatchPostCommitProgressions(
            recoveryOutcome.progressions,
            targetChannelId,
            true,
          );
        }
      } else if (overdueMs <= TIMER_CONSTANTS.TIER2_OVERDUE_MS) {
        // Tier 2: 15m < overdue <= 2h
        const recoveryOutcome = await this.runWriteTransaction(async (tx) => {
          const transitioned = await transitionStatusAtomic(
            tx,
            row.pomodoro_id,
            ['running'],
            'completed',
          );
          let progressions: ProgressionResult[] = [];
          if (
            transitioned &&
            transitioned.phase === 'work' &&
            transitioned.work_minutes >= LIMITS.MIN_VALID_SESSION_MIN
          ) {
            const startedMs = Date.parse(transitioned.started_at);
            const refMs = Number.isFinite(startedMs) ? startedMs : nowMs;
            progressions = await this.creditParticipantsIdempotent(
              tx,
              transitioned,
              transitioned.work_minutes,
              transitioned.ends_at,
              refMs,
              true,
            );
          }
          return { updated: transitioned, progressions };
        });

        if (recoveryOutcome.updated) {
          const updated = recoveryOutcome.updated;
          report.tier2Recovered += 1;
          this.logger?.info(
            {
              event: 'recovery',
              tier: 2,
              pomodoroId: updated.pomodoro_id,
              phase: updated.phase,
            },
            'Recovered Tier 2 overdue pomodoro',
          );
          const targetChannelId = await resolveFallbackChannel(updated);
          const msg =
            updated.phase === 'work'
              ? `⚠️ Bot restarted during downtime — your **${updated.work_minutes}m** focus block was credited and closed.`
              : '⚠️ Bot restarted during downtime — your break ended with no auto-advance.';
          await this.notifications.sendChannelMessage(
            targetChannelId,
            {
              content: `${updated.participants.map((id) => `<@${id}>`).join(' ')} ${msg}`.trim(),
            },
            updated.participants,
          );
          await this.emitGroupUpdated(updated);
          await this.dispatchPostCommitProgressions(
            recoveryOutcome.progressions,
            targetChannelId,
            true,
          );
        }
      } else {
        // Tier 3: > 2h overdue
        const updated = await this.runWriteTransaction(async (tx) => {
          return transitionStatusAtomic(
            tx,
            row.pomodoro_id,
            ['running'],
            'expired_stale',
          );
        });

        if (updated) {
          report.tier3ExpiredStale += 1;
          this.logger?.warn(
            {
              event: 'recovery',
              tier: 3,
              pomodoroId: updated.pomodoro_id,
              overdueMs,
            },
            'Expired stale overdue pomodoro (>2h)',
          );
          const targetChannelId = await resolveFallbackChannel(updated);
          await this.notifications.sendChannelMessage(
            targetChannelId,
            {
              content: `${updated.participants.map((id) => `<@${id}>`).join(' ')} ⏱️ Your previous Pomodoro session expired after prolonged downtime and was reset without penalty.`.trim(),
            },
            updated.participants,
          );
          await this.emitGroupUpdated(updated);
        }
      }
    }

    this.scheduleNextWake();
    return report;
  }

  async onWake(): Promise<void> {
    if (this.stopped) {
      return;
    }

    const nowMs = this.clock.now();
    const dueIds: number[] = [];

    for (const [pomodoroId, entry] of this.timers.entries()) {
      if (
        entry.endsAtMs <= nowMs + TIMER_CONSTANTS.WAKE_TOLERANCE_MS &&
        !this.inFlightIds.has(pomodoroId)
      ) {
        dueIds.push(pomodoroId);
      }
    }

    for (const pomodoroId of dueIds) {
      this.inFlightIds.add(pomodoroId);
      this.timers.delete(pomodoroId);
      try {
        await this.processDueTimer(pomodoroId, nowMs);
      } catch (err) {
        this.logger?.error(
          {
            pomodoroId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Error processing due pomodoro timer',
        );
      } finally {
        this.inFlightIds.delete(pomodoroId);
      }
    }

    this.scheduleNextWake();
  }

  private async processDueTimer(
    pomodoroId: number,
    nowMs: number,
  ): Promise<void> {
    const current = await withDbRetry(
      () => getPomodoroById(this.client, pomodoroId),
      this.logger,
    );
    if (!current || current.status !== 'running') {
      return;
    }

    const guildSettings = await withDbRetry(
      () => getGuildSettings(this.client, current.guild_id),
      this.logger,
    );
    const cyclesBeforeLongBreak =
      guildSettings.cycles_before_long_break ?? LIMITS.CYCLES_BEFORE_LONG_BREAK;
    const nowIso = new Date(nowMs).toISOString();

    if (current.phase === 'work') {
      const shouldTakeBreak =
        current.cycle_number < current.total_cycles ||
        (current.total_cycles >= 2 &&
          current.total_cycles >= cyclesBeforeLongBreak &&
          current.cycle_number % cyclesBeforeLongBreak === 0);

      if (shouldTakeBreak) {
        const isLongBreak =
          current.cycle_number % cyclesBeforeLongBreak === 0;
        const nextPhase: PomodoroPhase = isLongBreak
          ? 'long_break'
          : 'short_break';
        const breakMinutes = isLongBreak
          ? current.long_break_minutes
          : current.short_break_minutes;
        const breakEndsAtIso = new Date(
          nowMs + breakMinutes * 60_000,
        ).toISOString();

        const txOutcome = await this.runWriteTransaction(async (tx) => {
          const advanced = await advancePhaseAtomic(
            tx,
            current.pomodoro_id,
            current.cycle_number,
            'work',
            nextPhase,
            current.cycle_number,
            nowIso,
            breakEndsAtIso,
          );
          if (!advanced) {
            return null;
          }
          const alreadyCredited = current.phase_credited_minutes;
          const remainingMinutes = Math.max(
            0,
            current.work_minutes - alreadyCredited,
          );
          const progressions = await this.creditParticipantsIdempotent(
            tx,
            current,
            remainingMinutes,
            nowIso,
            nowMs,
            true,
            alreadyCredited,
          );
          return { updated: advanced, progressions };
        });
        if (!txOutcome) {
          return;
        }
        const { updated, progressions } = txOutcome;

        const endsAtMs = Date.parse(updated.ends_at);
        if (Number.isFinite(endsAtMs)) {
          this.timers.set(updated.pomodoro_id, {
            pomodoroId: updated.pomodoro_id,
            endsAtMs,
          });
        }
        await this.emitGroupUpdated(updated);
        const breakLabel = isLongBreak ? 'Long Break' : 'Short Break';
        const endsUnix = Math.floor(Date.parse(updated.ends_at) / 1000);
        const progByUser = new Map(progressions.map((p) => [p.userId, p]));
        const fallbackChannelId =
          guildSettings.pomodoro_channel_id ?? updated.channel_id;

        await this.notifyParticipants(
          updated,
          (uid) => {
            const base = `🍅 Focus cycle **${updated.cycle_number}/${updated.total_cycles}** complete (**${updated.work_minutes}m** logged)! Starting **${breakLabel}** (${breakMinutes}m, ends <t:${endsUnix}:R>).`;
            if (updated.mode !== 'solo') {
              return base;
            }
            const prog = progByUser.get(uid);
            if (!prog) {
              return base;
            }
            const xpSuffix =
              prog.xpEarned > 0 ? ` (+${prog.xpEarned} XP)` : '';
            const extraLines = this.buildPrivateProgressionLines(prog);
            return extraLines.length > 0
              ? `${base}${xpSuffix}\n${extraLines.join('\n')}`
              : `${base}${xpSuffix}`;
          },
          guildSettings,
          'work_complete',
        );

        await this.dispatchPostCommitProgressions(
          progressions,
          fallbackChannelId,
          updated.mode === 'group',
        );
      } else {
        const txOutcome = await this.runWriteTransaction(async (tx) => {
          const completed = await transitionStatusAtomic(
            tx,
            current.pomodoro_id,
            ['running'],
            'completed',
          );
          if (!completed) {
            return null;
          }
          const alreadyCredited = current.phase_credited_minutes;
          const remainingMinutes = Math.max(
            0,
            current.work_minutes - alreadyCredited,
          );
          const progressions = await this.creditParticipantsIdempotent(
            tx,
            current,
            remainingMinutes,
            nowIso,
            nowMs,
            true,
            alreadyCredited,
          );
          return { updated: completed, progressions };
        });
        if (!txOutcome) {
          return;
        }
        const { updated, progressions } = txOutcome;

        await this.emitGroupUpdated(updated);
        const progByUser = new Map(progressions.map((p) => [p.userId, p]));
        const fallbackChannelId =
          guildSettings.pomodoro_channel_id ?? updated.channel_id;

        await this.notifyParticipants(
          updated,
          (uid) => {
            const base = `🎉 Pomodoro complete! All **${updated.total_cycles}** focus cycles finished (**${updated.work_minutes}m** logged for cycle ${updated.cycle_number}).`;
            if (updated.mode !== 'solo') {
              return base;
            }
            const prog = progByUser.get(uid);
            if (!prog) {
              return base;
            }
            const xpSuffix =
              prog.xpEarned > 0 ? ` (+${prog.xpEarned} XP)` : '';
            const extraLines = this.buildPrivateProgressionLines(prog);
            return extraLines.length > 0
              ? `${base}${xpSuffix}\n${extraLines.join('\n')}`
              : `${base}${xpSuffix}`;
          },
          guildSettings,
          'pomodoro_complete',
        );

        await this.dispatchPostCommitProgressions(
          progressions,
          fallbackChannelId,
          updated.mode === 'group',
        );
      }
      return;
    }

    // Current phase is short_break or long_break
    if (current.cycle_number < current.total_cycles) {
      const nextCycle = current.cycle_number + 1;
      const nextWorkEndsAtIso = new Date(
        nowMs + current.work_minutes * 60_000,
      ).toISOString();

      const updated = await this.runWriteTransaction(async (tx) => {
        return advancePhaseAtomic(
          tx,
          current.pomodoro_id,
          current.cycle_number,
          current.phase,
          'work',
          nextCycle,
          nowIso,
          nextWorkEndsAtIso,
        );
      });
      if (!updated) {
        return;
      }

      const endsAtMs = Date.parse(updated.ends_at);
      if (Number.isFinite(endsAtMs)) {
        this.timers.set(updated.pomodoro_id, {
          pomodoroId: updated.pomodoro_id,
          endsAtMs,
        });
      }
      await this.emitGroupUpdated(updated);
      const endsUnix = Math.floor(Date.parse(updated.ends_at) / 1000);
      await this.notifyParticipants(
        updated,
        () =>
          `🔔 Break is over! Starting Focus cycle **${updated.cycle_number}/${updated.total_cycles}** (${updated.work_minutes}m, ends <t:${endsUnix}:R>).`,
        guildSettings,
        'break_complete',
      );
    } else {
      const updated = await this.runWriteTransaction(async (tx) => {
        return transitionStatusAtomic(
          tx,
          current.pomodoro_id,
          ['running'],
          'completed',
        );
      });
      if (!updated) {
        return;
      }

      await this.emitGroupUpdated(updated);
      await this.notifyParticipants(
        updated,
        () =>
          `🎉 All **${updated.total_cycles}** Pomodoro cycles and final break complete! Great work!`,
        guildSettings,
        'pomodoro_complete',
      );
    }
  }

  async stopPomodoro(
    pomodoroId: number,
    nowMs: number = this.clock.now(),
  ): Promise<StopPomodoroResult> {
    const result = await this.runWriteTransaction<StopPomodoroResult>(
      async (tx) => {
        const before = await getPomodoroById(tx, pomodoroId);
        if (
          !before ||
          (before.status !== 'running' && before.status !== 'paused')
        ) {
          return { stopped: false, creditedMinutes: 0 };
        }

        const remainingSec =
          before.status === 'paused'
            ? (before.remaining_seconds ?? 0)
            : Math.max(
                0,
                Math.ceil((Date.parse(before.ends_at) - nowMs) / 1000),
              );
        const alreadyCredited = before.phase_credited_minutes;
        let creditedMinutes = 0;
        if (before.phase === 'work') {
          const elapsedMin = Math.max(
            0,
            Math.min(
              before.work_minutes,
              Math.floor((before.work_minutes * 60 - remainingSec) / 60),
            ),
          );
          const newlyElapsed = Math.max(0, elapsedMin - alreadyCredited);
          const minRequired =
            alreadyCredited > 0 ? 1 : LIMITS.MIN_VALID_SESSION_MIN;
          creditedMinutes =
            newlyElapsed >= minRequired
              ? Math.min(
                  newlyElapsed,
                  Math.max(0, before.work_minutes - alreadyCredited),
                )
              : 0;
        }

        const stoppedRow = await cancelPomodoroAtomic(
          tx,
          pomodoroId,
          before.version,
          remainingSec,
          alreadyCredited + creditedMinutes,
          nowMs,
        );
        if (!stoppedRow) {
          return { stopped: false, creditedMinutes: 0 };
        }

        let progressions: ProgressionResult[] = [];
        if (creditedMinutes > 0) {
          const nowIso = new Date(nowMs).toISOString();
          progressions = await this.creditParticipantsIdempotent(
            tx,
            before,
            creditedMinutes,
            nowIso,
            nowMs,
            false,
            alreadyCredited,
          );
        }

        return {
          stopped: true,
          pomodoro: stoppedRow,
          creditedMinutes,
          progressions,
        };
      },
    );

    if (!result.stopped) {
      return result;
    }

    this.unregisterTimer(pomodoroId);
    this.notifications.cancel(pomodoroId);

    if (result.progressions && result.progressions.length > 0 && this.celebrations) {
      await this.celebrations.dispatchMany(result.progressions);
    }

    return result;
  }

  async restorePomodoro(
    pomodoroId: number,
    nowMs: number = this.clock.now(),
  ): Promise<RestorePomodoroResult> {
    const outcome = await restoreCancelledPomodoro(
      this.client,
      pomodoroId,
      nowMs,
    );
    if (!outcome.ok) {
      return { restored: false, reason: outcome.reason };
    }

    this.registerTimer(outcome.pomodoro);
    return { restored: true, pomodoro: outcome.pomodoro };
  }

  async eliminatePomodoro(
    pomodoroId: number,
  ): Promise<EliminatePomodoroResult> {
    const outcome = await eliminateCancelledPomodoro(this.client, pomodoroId);
    if (!outcome.ok) {
      return { eliminated: false, reason: outcome.reason };
    }

    this.unregisterTimer(pomodoroId);
    this.notifications.cancel(pomodoroId);
    return { eliminated: true, pomodoro: outcome.pomodoro };
  }
}

export function createTimerManager(deps: TimerManagerDeps): TimerManager {
  return new TimerManager(deps);
}
