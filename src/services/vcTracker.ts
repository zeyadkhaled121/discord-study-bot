import type { Client, Transaction } from '@libsql/client';
import {
  computeLocalDate,
  LIMITS,
  TIMER_CONSTANTS,
  VC_IDLE_CONSTANTS,
} from '../config/constants.js';
import { withDbRetry } from '../db/client.js';
import {
  ensureGuildSettings,
  getGuildSettings,
} from '../db/repositories/guildRepo.js';
import { hasRunningPomodoro } from '../db/repositories/pomodoroRepo.js';
import {
  closeExpiredIdleVcSession,
  closeOpenVcSession,
  getOpenVcSession,
  getSessionById,
  listOpenVcSessionsByGuild,
  openVcSession,
  updateVcIdleCheckState,
} from '../db/repositories/sessionRepo.js';
import type {
  GuildSettingsRow,
  NotificationMode,
  StudySessionRow,
} from '../db/repositories/types.js';
import {
  ensureUser,
  getUser,
  incrementUserStats,
} from '../db/repositories/userRepo.js';
import {
  buildVcIdleCheckActionRow,
  type ConfirmIdleCheckResult,
} from '../discord/components/vcIdleComponents.js';
import type { AppLogger } from '../logging/logger.js';
import type { CelebrationService } from './celebrationService.js';
import type { NotificationService } from './notificationService.js';
import { formatUnlockLines, type NudgeService } from './nudgeService.js';
import type {
  ProgressionResult,
  ProgressionService,
} from './progressionService.js';
import type { TimerClock } from './timerManager.js';

export const GUILD_VOICE_CHANNEL_TYPE = 2;
export const GUILD_STAGE_VOICE_CHANNEL_TYPE = 13;

export interface VcVoiceState {
  guildId: string;
  userId: string;
  username: string;
  displayName: string;
  isBot: boolean;
  channelId: string | null;
  channelType: number | null;
  afkChannelId: string | null;
  selfDeaf: boolean;
  serverDeaf: boolean;
  selfMute: boolean;
  suppress: boolean;
}

export interface ReconcileResult {
  closed: number;
  kept: number;
  adopted: number;
}

export interface VcTrackerDeps {
  client: Client;
  logger?: AppLogger;
  now?: () => number;
  clock?: TimerClock;
  notifications?: NotificationService;
  progression?: ProgressionService;
  celebrations?: CelebrationService;
  nudges?: NudgeService;
}

interface SessionTimerEntry {
  sessionId: number;
  guildId: string;
  userId: string;
  kind: 'check' | 'expire';
  handle: ReturnType<typeof setTimeout>;
}

export function isEligibleVcState(
  state: VcVoiceState,
  settings: GuildSettingsRow,
): boolean {
  if (state.isBot) {
    return false;
  }
  if (state.channelId === null) {
    return false;
  }
  if (state.channelType !== GUILD_VOICE_CHANNEL_TYPE) {
    return false;
  }
  if (state.afkChannelId !== null && state.channelId === state.afkChannelId) {
    return false;
  }
  if (state.suppress) {
    return false;
  }
  if (settings.allow_vc_tracking !== 1) {
    return false;
  }
  if (!settings.study_vc_channel_ids.includes(state.channelId)) {
    return false;
  }
  if (settings.pause_on_deafen === 1 && (state.selfDeaf || state.serverDeaf)) {
    return false;
  }
  return true;
}

export class VcTracker {
  private readonly client: Client;
  private readonly logger?: AppLogger;
  private readonly now: () => number;
  private readonly clock: TimerClock;
  private readonly hasCustomClock: boolean;
  private readonly notifications?: NotificationService;
  private readonly progression?: ProgressionService;
  private readonly celebrations?: CelebrationService;
  private readonly nudges?: NudgeService;

  private readonly userQueues = new Map<string, Promise<void>>();
  private readonly sessionTimers = new Map<number, SessionTimerEntry>();
  private stopped = false;

  constructor(deps: VcTrackerDeps) {
    this.client = deps.client;
    this.logger = deps.logger;
    this.hasCustomClock = Boolean(deps.clock);
    this.clock = deps.clock ?? {
      now: deps.now ?? (() => Date.now()),
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
    };
    this.now = deps.now ?? this.clock.now;
    this.notifications = deps.notifications;
    this.progression = deps.progression;
    this.celebrations = deps.celebrations;
    this.nudges = deps.nudges;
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

  private enqueueUserTask<T>(
    guildId: string,
    userId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const key = `${guildId}:${userId}`;
    const prior = this.userQueues.get(key) ?? Promise.resolve();
    const taskPromise = prior.catch(() => {}).then(() => fn());
    const queueMarker = taskPromise.then(
      () => undefined,
      () => undefined,
    );
    const trackedMarker = queueMarker.finally(() => {
      if (this.userQueues.get(key) === trackedMarker) {
        this.userQueues.delete(key);
      }
    });
    this.userQueues.set(key, trackedMarker);
    return taskPromise;
  }

  private shouldScheduleTimers(): boolean {
    return !this.stopped && (Boolean(this.notifications) || this.hasCustomClock);
  }

  private clearSessionTimer(sessionId: number): void {
    const existing = this.sessionTimers.get(sessionId);
    if (existing) {
      this.clock.clearTimeout(existing.handle);
      this.sessionTimers.delete(sessionId);
    }
  }

  cancelIdleTimersForUser(userId: string): void {
    for (const [sessionId, entry] of this.sessionTimers.entries()) {
      if (entry.userId === userId) {
        this.clock.clearTimeout(entry.handle);
        this.sessionTimers.delete(sessionId);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    for (const entry of this.sessionTimers.values()) {
      this.clock.clearTimeout(entry.handle);
    }
    this.sessionTimers.clear();
  }

  private scheduleIdleCheckTimer(
    sessionId: number,
    guildId: string,
    userId: string,
    anchorMs: number,
  ): void {
    this.clearSessionTimer(sessionId);
    if (!this.shouldScheduleTimers()) {
      return;
    }

    const targetMs = anchorMs + VC_IDLE_CONSTANTS.CHECK_AFTER_MS;
    const delay = Math.max(
      0,
      Math.min(targetMs - this.now(), TIMER_CONSTANTS.MAX_TIMEOUT_MS),
    );

    const handle = this.clock.setTimeout(() => {
      this.sessionTimers.delete(sessionId);
      void this.enqueueUserTask(guildId, userId, () =>
        this.triggerIdleCheckIn(sessionId, guildId, userId),
      ).catch((err) => {
        this.logger?.error(
          {
            sessionId,
            userId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Unhandled error in VC idle check-in trigger',
        );
      });
    }, delay);

    (handle as unknown as { unref?: () => void }).unref?.();
    this.sessionTimers.set(sessionId, {
      sessionId,
      guildId,
      userId,
      kind: 'check',
      handle,
    });
  }

  private scheduleIdleExpiryTimer(
    sessionId: number,
    guildId: string,
    userId: string,
    sentMs: number,
  ): void {
    this.clearSessionTimer(sessionId);
    if (!this.shouldScheduleTimers()) {
      return;
    }

    const targetMs = sentMs + VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS;
    const delay = Math.max(
      0,
      Math.min(targetMs - this.now(), TIMER_CONSTANTS.MAX_TIMEOUT_MS),
    );

    const handle = this.clock.setTimeout(() => {
      this.sessionTimers.delete(sessionId);
      void this.enqueueUserTask(guildId, userId, () =>
        this.processExpireIdleCheckIn(sessionId, guildId, userId),
      ).catch((err) => {
        this.logger?.error(
          {
            sessionId,
            userId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Unhandled error in VC idle check-in expiry',
        );
      });
    }, delay);

    (handle as unknown as { unref?: () => void }).unref?.();
    this.sessionTimers.set(sessionId, {
      sessionId,
      guildId,
      userId,
      kind: 'expire',
      handle,
    });
  }

  private async dispatchVcClosePostCommit(
    prog: ProgressionResult | null,
    userId: string,
    guildId: string,
    sessionChannelId: string | null,
    guildSettings: GuildSettingsRow,
    isIdleExpiry: boolean,
    durationMinutes: number,
  ): Promise<void> {
    if (prog && this.celebrations) {
      await this.celebrations.dispatchStudyWinsCelebrations(prog);
    }

    if (!this.notifications) {
      return;
    }

    let notificationMode: NotificationMode;
    if (prog) {
      notificationMode = prog.notificationMode;
    } else {
      const user = await withDbRetry(
        () => getUser(this.client, userId),
        this.logger,
      );
      notificationMode = user?.notification_mode ?? 'dm';
    }

    if (notificationMode === 'silent') {
      return;
    }

    const fallbackChannelId =
      guildSettings.pomodoro_channel_id ?? sessionChannelId ?? '';
    if (!fallbackChannelId && notificationMode !== 'dm') {
      return;
    }

    const lines: string[] = [];
    if (isIdleExpiry) {
      const xpSuffix = prog && prog.xpEarned > 0 ? `, **+${prog.xpEarned} XP**` : '';
      lines.push(
        `⏳ Your voice study idle check-in timed out after 10 minutes — **${durationMinutes}m** saved${xpSuffix}. Rejoin or un-deafen when you're ready to continue!`,
      );
    }

    if (prog) {
      lines.push(...formatUnlockLines(prog));
      const endNudge = this.nudges?.getEndNudgeFromProgression(prog);
      if (endNudge) {
        lines.push(endNudge);
      }
    }

    if (lines.length === 0) {
      return;
    }

    if (!isIdleExpiry && prog) {
      const xpText = prog.xpEarned > 0 ? ` (**+${prog.xpEarned} XP**)` : '';
      lines.unshift(
        `🎙️ Study voice session logged: **${durationMinutes}m**${xpText}.`,
      );
    }

    try {
      await this.notifications.notifyUserWithFallback({
        userId,
        mode: notificationMode,
        fallbackChannelId,
        content: lines.join('\n'),
      });
    } catch (err) {
      this.logger?.warn(
        {
          userId,
          guildId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to dispatch VC session-end notification',
      );
    }
  }

  private async triggerIdleCheckIn(
    sessionId: number,
    guildId: string,
    userId: string,
  ): Promise<void> {
    if (this.stopped) {
      return;
    }

    const session = await withDbRetry(
      () => getSessionById(this.client, sessionId),
      this.logger,
    );
    if (
      !session ||
      session.ended_at !== null ||
      session.idle_check_sent_at !== null
    ) {
      return;
    }

    const anchorMs = Date.parse(session.idle_confirmed_at ?? session.started_at);
    const nowMs = this.now();
    if (
      Number.isFinite(anchorMs) &&
      nowMs < anchorMs + VC_IDLE_CONSTANTS.CHECK_AFTER_MS
    ) {
      this.scheduleIdleCheckTimer(sessionId, guildId, userId, anchorMs);
      return;
    }

    const sentAtIso = new Date(nowMs).toISOString();
    const marked = await withDbRetry(
      () =>
        updateVcIdleCheckState(this.client, sessionId, {
          type: 'mark_sent',
          sentAt: sentAtIso,
        }),
      this.logger,
    );
    if (!marked) {
      return;
    }

    if (this.notifications) {
      const guildSettings = await withDbRetry(
        () => getGuildSettings(this.client, guildId),
        this.logger,
      );
      const user = await withDbRetry(
        () => getUser(this.client, userId),
        this.logger,
      );
      const rawMode = user?.notification_mode ?? 'dm';
      const mode: NotificationMode = rawMode === 'silent' ? 'dm' : rawMode;
      const fallbackChannelId =
        guildSettings.pomodoro_channel_id ?? session.channel_id ?? '';
      const actionRow = buildVcIdleCheckActionRow(sessionId);

      try {
        await this.notifications.notifyUserWithFallback({
          userId,
          mode,
          fallbackChannelId,
          content:
            '⏳ You have been in the study voice channel for over 2 hours. Click below within **10 minutes** to confirm you are still studying!',
          components: [actionRow],
        });
      } catch (err) {
        this.logger?.warn(
          {
            sessionId,
            userId,
            guildId,
            err: err instanceof Error ? err.message : String(err),
          },
          'Failed to send VC idle check-in prompt',
        );
      }
    }

    this.scheduleIdleExpiryTimer(sessionId, guildId, userId, nowMs);
  }

  private async processExpireIdleCheckIn(
    sessionId: number,
    guildId: string,
    userId: string,
  ): Promise<boolean> {
    const current = await withDbRetry(
      () => getSessionById(this.client, sessionId),
      this.logger,
    );
    if (
      !current ||
      current.ended_at !== null ||
      current.idle_check_sent_at === null
    ) {
      return false;
    }

    const sentMs = Date.parse(current.idle_check_sent_at);
    const nowMs = this.now();
    if (
      Number.isFinite(sentMs) &&
      nowMs < sentMs + VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS
    ) {
      this.scheduleIdleExpiryTimer(sessionId, guildId, userId, sentMs);
      return false;
    }

    const effectiveSentMs = Number.isFinite(sentMs) ? sentMs : nowMs;
    const startedMs = Date.parse(current.started_at);
    const durationMinutes = Math.max(
      0,
      Math.floor((effectiveSentMs - startedMs) / 60_000),
    );
    const endedAt = current.idle_check_sent_at;

    const outcome = await this.runWriteTransaction(async (tx) => {
      await ensureUser(tx, userId);

      if (this.progression) {
        const prog = await this.progression.recordSessionProgression(tx, {
          kind: 'vc_close',
          sessionId,
          userId,
          guildId,
          endedAt,
          localDateRefMs: effectiveSentMs,
          durationMinutes,
          status: 'completed',
          requireIdleCheckSent: true,
        });
        const after = await getSessionById(tx, sessionId);
        return {
          closed: after !== null && after.ended_at !== null,
          prog,
        };
      }

      const user = await getUser(tx, userId);
      const localDate = computeLocalDate(
        effectiveSentMs,
        user?.timezone ?? 'UTC',
      );
      const closedRow = await closeExpiredIdleVcSession(tx, sessionId, {
        endedAt,
        localDate,
        durationMinutes:
          durationMinutes >= LIMITS.MIN_VALID_SESSION_MIN ? durationMinutes : 0,
        xpEarned: 0,
        status:
          durationMinutes >= LIMITS.MIN_VALID_SESSION_MIN
            ? 'completed'
            : 'cancelled',
      });
      if (closedRow && durationMinutes >= LIMITS.MIN_VALID_SESSION_MIN) {
        await incrementUserStats(tx, userId, durationMinutes, 1);
      }
      return { closed: closedRow !== null, prog: null };
    });

    if (!outcome.closed) {
      return false;
    }

    this.clearSessionTimer(sessionId);
    const guildSettings = await withDbRetry(
      () => getGuildSettings(this.client, guildId),
      this.logger,
    );
    await this.dispatchVcClosePostCommit(
      outcome.prog,
      userId,
      guildId,
      current.channel_id,
      guildSettings,
      true,
      durationMinutes,
    );
    return true;
  }

  async confirmIdleCheckIn(
    sessionId: number,
    actorUserId: string,
  ): Promise<ConfirmIdleCheckResult> {
    const initial = await withDbRetry(
      () => getSessionById(this.client, sessionId),
      this.logger,
    );
    if (!initial) {
      return { ok: false, reason: 'not_found' };
    }
    if (initial.user_id !== actorUserId) {
      return { ok: false, reason: 'not_owner' };
    }

    return this.enqueueUserTask(initial.guild_id, initial.user_id, async () => {
      const current = await withDbRetry(
        () => getSessionById(this.client, sessionId),
        this.logger,
      );
      if (!current) {
        return { ok: false, reason: 'not_found' };
      }
      if (current.user_id !== actorUserId) {
        return { ok: false, reason: 'not_owner' };
      }
      if (current.ended_at !== null) {
        return { ok: false, reason: 'already_ended' };
      }
      if (current.idle_check_sent_at === null) {
        return { ok: false, reason: 'no_pending_check' };
      }

      const nowMs = this.now();
      const sentMs = Date.parse(current.idle_check_sent_at);
      if (
        Number.isFinite(sentMs) &&
        nowMs > sentMs + VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS
      ) {
        await this.processExpireIdleCheckIn(
          sessionId,
          current.guild_id,
          current.user_id,
        );
        return { ok: false, reason: 'expired' };
      }

      const confirmed = await withDbRetry(
        () =>
          updateVcIdleCheckState(this.client, sessionId, {
            type: 'confirm',
            confirmedAt: new Date(nowMs).toISOString(),
          }),
        this.logger,
      );
      if (!confirmed) {
        return { ok: false, reason: 'already_ended' };
      }

      this.scheduleIdleCheckTimer(
        sessionId,
        confirmed.guild_id,
        confirmed.user_id,
        nowMs,
      );
      return { ok: true, session: confirmed };
    });
  }

  async recoverIdleChecksOnBoot(guildId?: string): Promise<void> {
    if (this.stopped) {
      return;
    }

    const openSessions: StudySessionRow[] = guildId
      ? await withDbRetry(
          () => listOpenVcSessionsByGuild(this.client, guildId),
          this.logger,
        )
      : await withDbRetry(async () => {
          const res = await this.client.execute({
            sql: `SELECT * FROM study_sessions
                  WHERE source_type = 'voice' AND ended_at IS NULL
                  ORDER BY started_at ASC`,
            args: [],
          });
          const rows: StudySessionRow[] = [];
          for (const raw of res.rows) {
            const loaded = await getSessionById(
              this.client,
              Number(raw.session_id),
            );
            if (loaded) {
              rows.push(loaded);
            }
          }
          return rows;
        }, this.logger);

    const nowMs = this.now();
    for (const row of openSessions) {
      if (row.idle_check_sent_at !== null) {
        const sentMs = Date.parse(row.idle_check_sent_at);
        if (
          Number.isFinite(sentMs) &&
          nowMs >= sentMs + VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS
        ) {
          await this.enqueueUserTask(row.guild_id, row.user_id, () =>
            this.processExpireIdleCheckIn(
              row.session_id,
              row.guild_id,
              row.user_id,
            ),
          );
        } else {
          this.scheduleIdleExpiryTimer(
            row.session_id,
            row.guild_id,
            row.user_id,
            Number.isFinite(sentMs) ? sentMs : nowMs,
          );
        }
      } else {
        const anchorMs = Date.parse(row.idle_confirmed_at ?? row.started_at);
        this.scheduleIdleCheckTimer(
          row.session_id,
          row.guild_id,
          row.user_id,
          Number.isFinite(anchorMs) ? anchorMs : nowMs,
        );
      }
    }
  }

  handleVoiceStateUpdate(
    oldState: VcVoiceState | null,
    newState: VcVoiceState,
  ): Promise<void> {
    return this.enqueueUserTask(newState.guildId, newState.userId, () =>
      this.processVoiceStateUpdate(oldState, newState),
    );
  }

  private async processVoiceStateUpdate(
    oldState: VcVoiceState | null,
    newState: VcVoiceState,
  ): Promise<void> {
    if (newState.isBot) {
      return;
    }

    const settings = await withDbRetry(
      () => getGuildSettings(this.client, newState.guildId),
      this.logger,
    );
    const openSession = await withDbRetry(
      () => getOpenVcSession(this.client, newState.userId, newState.guildId),
      this.logger,
    );
    const eligible = isEligibleVcState(newState, settings);
    const hasRunningPomo = await withDbRetry(
      () => hasRunningPomodoro(this.client, newState.userId),
      this.logger,
    );

    const channelChanged =
      openSession !== null &&
      (openSession.channel_id !== newState.channelId ||
        (oldState !== null && oldState.channelId !== newState.channelId));

    let stillHasOpenSession = openSession !== null;

    if (openSession && (!eligible || hasRunningPomo || channelChanged)) {
      this.clearSessionTimer(openSession.session_id);

      const nowMs = this.now();
      const startedAtMs = Date.parse(openSession.started_at);
      const elapsedMin = Math.max(
        0,
        Math.floor((nowMs - startedAtMs) / 60_000),
      );
      const endedAt = new Date(nowMs).toISOString();
      const status =
        elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN ? 'completed' : 'cancelled';

      const prog = await this.runWriteTransaction(async (tx) => {
        await ensureUser(
          tx,
          newState.userId,
          newState.username,
          newState.displayName,
        );

        if (this.progression) {
          return this.progression.recordSessionProgression(tx, {
            kind: 'vc_close',
            sessionId: openSession.session_id,
            userId: newState.userId,
            guildId: newState.guildId,
            endedAt,
            localDateRefMs: nowMs,
            durationMinutes: elapsedMin,
            status,
            username: newState.username,
            displayName: newState.displayName,
          });
        }

        const user = await getUser(tx, newState.userId);
        const localDate = computeLocalDate(nowMs, user?.timezone ?? 'UTC');

        if (elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN) {
          const closed = await closeOpenVcSession(tx, openSession.session_id, {
            endedAt,
            localDate,
            durationMinutes: elapsedMin,
            status: 'completed',
          });
          if (closed) {
            await incrementUserStats(tx, newState.userId, elapsedMin, 1);
          }
        } else {
          await closeOpenVcSession(tx, openSession.session_id, {
            endedAt,
            localDate,
            durationMinutes: 0,
            status: 'cancelled',
          });
        }
        return null;
      });

      if (prog) {
        await this.dispatchVcClosePostCommit(
          prog,
          newState.userId,
          newState.guildId,
          openSession.channel_id,
          settings,
          false,
          elapsedMin,
        );
      }

      stillHasOpenSession = false;
    }

    if (eligible && !hasRunningPomo && !stillHasOpenSession && newState.channelId) {
      const channelId = newState.channelId;
      const openedAtMs = this.now();
      const res = await withDbRetry(
        () =>
          openVcSession(this.client, {
            userId: newState.userId,
            guildId: newState.guildId,
            channelId,
            startedAt: new Date(openedAtMs).toISOString(),
            username: newState.username,
            displayName: newState.displayName,
          }),
        this.logger,
      );
      if (res.opened && res.sessionId !== undefined) {
        this.scheduleIdleCheckTimer(
          res.sessionId,
          newState.guildId,
          newState.userId,
          openedAtMs,
        );
      }
    }
  }

  async reconcileGuildOnCreate(
    guildId: string,
    activeVoiceStates: VcVoiceState[],
  ): Promise<ReconcileResult> {
    const queuePrefix = `${guildId}:`;
    while (true) {
      const pending: Promise<void>[] = [];
      for (const [key, promise] of this.userQueues) {
        if (key.startsWith(queuePrefix)) {
          pending.push(promise.catch(() => {}));
        }
      }
      if (pending.length === 0) {
        break;
      }
      await Promise.all(pending);
    }

    await withDbRetry(
      () => ensureGuildSettings(this.client, guildId),
      this.logger,
    );
    const settings = await withDbRetry(
      () => getGuildSettings(this.client, guildId),
      this.logger,
    );
    const nowMs = this.now();

    const stateByUser = new Map<string, VcVoiceState>();
    for (const s of activeVoiceStates) {
      if (s.guildId === guildId) {
        stateByUser.set(s.userId, s);
      }
    }

    let closed = 0;
    let kept = 0;
    let adopted = 0;
    const idleExpiredUsers = new Set<string>();

    // Sweep 1: Close or preserve orphaned open DB VC sessions
    const openSessions = await withDbRetry(
      () => listOpenVcSessionsByGuild(this.client, guildId),
      this.logger,
    );
    for (const row of openSessions) {
      const activeState = stateByUser.get(row.user_id);
      const startedAtMs = Date.parse(row.started_at);
      const ageMs = Math.max(0, nowMs - startedAtMs);

      // Handle expired idle check-in BEFORE recovered_stale capping
      if (row.idle_check_sent_at !== null) {
        const sentMs = Date.parse(row.idle_check_sent_at);
        if (
          Number.isFinite(sentMs) &&
          nowMs >= sentMs + VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS
        ) {
          const durationMinutes = Math.max(
            0,
            Math.floor((sentMs - startedAtMs) / 60_000),
          );
          const endedAt = row.idle_check_sent_at;
          const outcome = await this.runWriteTransaction(async (tx) => {
            await ensureUser(
              tx,
              row.user_id,
              activeState?.username,
              activeState?.displayName,
            );
            if (this.progression) {
              const prog = await this.progression.recordSessionProgression(tx, {
                kind: 'vc_close',
                sessionId: row.session_id,
                userId: row.user_id,
                guildId: row.guild_id,
                endedAt,
                localDateRefMs: sentMs,
                durationMinutes,
                status: 'completed',
                requireIdleCheckSent: true,
                username: activeState?.username,
                displayName: activeState?.displayName,
              });
              const after = await getSessionById(tx, row.session_id);
              return {
                didClose: after !== null && after.ended_at !== null,
                prog,
              };
            }
            const user = await getUser(tx, row.user_id);
            const localDate = computeLocalDate(sentMs, user?.timezone ?? 'UTC');
            const closedRow = await closeExpiredIdleVcSession(
              tx,
              row.session_id,
              {
                endedAt,
                localDate,
                durationMinutes:
                  durationMinutes >= LIMITS.MIN_VALID_SESSION_MIN
                    ? durationMinutes
                    : 0,
                xpEarned: 0,
                status:
                  durationMinutes >= LIMITS.MIN_VALID_SESSION_MIN
                    ? 'completed'
                    : 'cancelled',
              },
            );
            if (closedRow && durationMinutes >= LIMITS.MIN_VALID_SESSION_MIN) {
              await incrementUserStats(tx, row.user_id, durationMinutes, 1);
            }
            return { didClose: closedRow !== null, prog: null };
          });

          if (outcome.didClose) {
            closed += 1;
            idleExpiredUsers.add(row.user_id);
            this.clearSessionTimer(row.session_id);
            await this.dispatchVcClosePostCommit(
              outcome.prog,
              row.user_id,
              row.guild_id,
              row.channel_id,
              settings,
              true,
              durationMinutes,
            );
          }
          continue;
        }
      }

      const hasRunningPomo = await withDbRetry(
        () => hasRunningPomodoro(this.client, row.user_id),
        this.logger,
      );

      const stillEligibleSameChannel =
        activeState !== undefined &&
        activeState.channelId === row.channel_id &&
        isEligibleVcState(activeState, settings) &&
        !hasRunningPomo;

      if (stillEligibleSameChannel) {
        if (ageMs > TIMER_CONSTANTS.MAX_VC_OPEN_AGE_MS) {
          const didClose = await this.runWriteTransaction(async (tx) => {
            await ensureUser(
              tx,
              row.user_id,
              activeState.username,
              activeState.displayName,
            );
            const cappedMin = TIMER_CONSTANTS.MAX_VC_RECOVERY_CAP_MIN;
            if (this.progression) {
              await this.progression.recordSessionProgression(tx, {
                kind: 'vc_close',
                sessionId: row.session_id,
                userId: row.user_id,
                guildId: row.guild_id,
                endedAt: new Date(nowMs).toISOString(),
                localDateRefMs: nowMs,
                durationMinutes: cappedMin,
                status: 'recovered_stale',
                username: activeState.username,
                displayName: activeState.displayName,
              });
              const after = await getSessionById(tx, row.session_id);
              return after !== null && after.ended_at !== null;
            }
            const user = await getUser(tx, row.user_id);
            const localDate = computeLocalDate(nowMs, user?.timezone ?? 'UTC');
            const res = await closeOpenVcSession(tx, row.session_id, {
              endedAt: new Date(nowMs).toISOString(),
              localDate,
              durationMinutes: cappedMin,
              status: 'recovered_stale',
            });
            if (res) {
              await incrementUserStats(tx, row.user_id, cappedMin, 1);
              return true;
            }
            return false;
          });
          if (didClose) {
            closed += 1;
            this.clearSessionTimer(row.session_id);
          }
        } else {
          kept += 1;
          if (row.idle_check_sent_at !== null) {
            const sentMs = Date.parse(row.idle_check_sent_at);
            this.scheduleIdleExpiryTimer(
              row.session_id,
              row.guild_id,
              row.user_id,
              Number.isFinite(sentMs) ? sentMs : nowMs,
            );
          } else {
            const anchorMs = Date.parse(
              row.idle_confirmed_at ?? row.started_at,
            );
            this.scheduleIdleCheckTimer(
              row.session_id,
              row.guild_id,
              row.user_id,
              Number.isFinite(anchorMs) ? anchorMs : nowMs,
            );
          }
        }
        continue;
      }

      const elapsedMin = Math.max(0, Math.floor(ageMs / 60_000));
      const outcome = await this.runWriteTransaction(async (tx) => {
        await ensureUser(tx, row.user_id);
        const user = await getUser(tx, row.user_id);
        const localDate = computeLocalDate(nowMs, user?.timezone ?? 'UTC');
        const endedAt = new Date(nowMs).toISOString();

        if (ageMs <= TIMER_CONSTANTS.TIER1_OVERDUE_MS) {
          const status =
            elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN
              ? 'completed'
              : 'cancelled';
          if (this.progression) {
            const prog = await this.progression.recordSessionProgression(tx, {
              kind: 'vc_close',
              sessionId: row.session_id,
              userId: row.user_id,
              guildId: row.guild_id,
              endedAt,
              localDateRefMs: nowMs,
              durationMinutes: elapsedMin,
              status,
            });
            const after = await getSessionById(tx, row.session_id);
            return {
              didClose: after !== null && after.ended_at !== null,
              prog,
              minutes: elapsedMin,
            };
          }
          if (elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN) {
            const res = await closeOpenVcSession(tx, row.session_id, {
              endedAt,
              localDate,
              durationMinutes: elapsedMin,
              status: 'completed',
            });
            if (res) {
              await incrementUserStats(tx, row.user_id, elapsedMin, 1);
              return { didClose: true, prog: null, minutes: elapsedMin };
            }
            return { didClose: false, prog: null, minutes: 0 };
          } else {
            const res = await closeOpenVcSession(tx, row.session_id, {
              endedAt,
              localDate,
              durationMinutes: 0,
              status: 'cancelled',
            });
            return { didClose: res !== null, prog: null, minutes: 0 };
          }
        } else {
          const cappedMin = Math.min(
            elapsedMin,
            TIMER_CONSTANTS.MAX_VC_RECOVERY_CAP_MIN,
          );
          if (this.progression) {
            await this.progression.recordSessionProgression(tx, {
              kind: 'vc_close',
              sessionId: row.session_id,
              userId: row.user_id,
              guildId: row.guild_id,
              endedAt,
              localDateRefMs: nowMs,
              durationMinutes: cappedMin,
              status: 'recovered_stale',
            });
            const after = await getSessionById(tx, row.session_id);
            return {
              didClose: after !== null && after.ended_at !== null,
              prog: null,
              minutes: cappedMin,
            };
          }
          const res = await closeOpenVcSession(tx, row.session_id, {
            endedAt,
            localDate,
            durationMinutes: cappedMin,
            status: 'recovered_stale',
          });
          if (res) {
            if (cappedMin >= LIMITS.MIN_VALID_SESSION_MIN) {
              await incrementUserStats(tx, row.user_id, cappedMin, 1);
            }
            return { didClose: true, prog: null, minutes: cappedMin };
          }
          return { didClose: false, prog: null, minutes: 0 };
        }
      });

      if (outcome.didClose) {
        closed += 1;
        this.clearSessionTimer(row.session_id);
        if (outcome.prog) {
          await this.dispatchVcClosePostCommit(
            outcome.prog,
            row.user_id,
            row.guild_id,
            row.channel_id,
            settings,
            false,
            outcome.minutes,
          );
        }
      }
    }

    // Sweep 2: Adopt eligible members currently in tracked VCs
    for (const state of activeVoiceStates) {
      if (state.guildId !== guildId) {
        continue;
      }
      if (idleExpiredUsers.has(state.userId)) {
        continue;
      }
      if (!isEligibleVcState(state, settings)) {
        continue;
      }
      if (
        await withDbRetry(
          () => hasRunningPomodoro(this.client, state.userId),
          this.logger,
        )
      ) {
        continue;
      }
      if (!state.channelId) {
        continue;
      }

      const channelId = state.channelId;
      const res = await withDbRetry(
        () =>
          openVcSession(this.client, {
            userId: state.userId,
            guildId: state.guildId,
            channelId,
            startedAt: new Date(nowMs).toISOString(),
            username: state.username,
            displayName: state.displayName,
          }),
        this.logger,
      );
      if (res.opened) {
        adopted += 1;
        if (res.sessionId !== undefined) {
          this.scheduleIdleCheckTimer(
            res.sessionId,
            state.guildId,
            state.userId,
            nowMs,
          );
        }
      }
    }

    this.logger?.info(
      { event: 'recovery', guildId, closed, kept, adopted },
      'Reconciled guild VC sessions on GUILD_CREATE',
    );

    return { closed, kept, adopted };
  }
}

export function createVcTracker(deps: VcTrackerDeps): VcTracker {
  return new VcTracker(deps);
}
