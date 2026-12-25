import type { Client, Transaction } from '@libsql/client';
import {
  computeLocalDate,
  LIMITS,
  TIMER_CONSTANTS,
} from '../config/constants.js';
import { withDbRetry } from '../db/client.js';
import {
  ensureGuildSettings,
  getGuildSettings,
} from '../db/repositories/guildRepo.js';
import { hasRunningPomodoro } from '../db/repositories/pomodoroRepo.js';
import {
  closeOpenVcSession,
  getOpenVcSession,
  listOpenVcSessionsByGuild,
  openVcSession,
} from '../db/repositories/sessionRepo.js';
import type { GuildSettingsRow } from '../db/repositories/types.js';
import {
  ensureUser,
  getUser,
  incrementUserStats,
} from '../db/repositories/userRepo.js';
import type { AppLogger } from '../logging/logger.js';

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
  private readonly userQueues = new Map<string, Promise<void>>();

  constructor(deps: VcTrackerDeps) {
    this.client = deps.client;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => Date.now());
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

  handleVoiceStateUpdate(
    oldState: VcVoiceState | null,
    newState: VcVoiceState,
  ): Promise<void> {
    const key = `${newState.guildId}:${newState.userId}`;
    const prior = this.userQueues.get(key) ?? Promise.resolve();
    const runPromise = prior
      .catch(() => {})
      .then(() => this.processVoiceStateUpdate(oldState, newState))
      .finally(() => {
        if (this.userQueues.get(key) === runPromise) {
          this.userQueues.delete(key);
        }
      });
    this.userQueues.set(key, runPromise);
    return runPromise;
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
      const nowMs = this.now();
      const startedAtMs = Date.parse(openSession.started_at);
      const elapsedMin = Math.max(
        0,
        Math.floor((nowMs - startedAtMs) / 60_000),
      );
      const endedAt = new Date(nowMs).toISOString();

      await this.runWriteTransaction(async (tx) => {
        await ensureUser(
          tx,
          newState.userId,
          newState.username,
          newState.displayName,
        );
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
      });
      stillHasOpenSession = false;
    }

    if (eligible && !hasRunningPomo && !stillHasOpenSession && newState.channelId) {
      const channelId = newState.channelId;
      await withDbRetry(
        () =>
          openVcSession(this.client, {
            userId: newState.userId,
            guildId: newState.guildId,
            channelId,
            startedAt: new Date(this.now()).toISOString(),
            username: newState.username,
            displayName: newState.displayName,
          }),
        this.logger,
      );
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

    // Sweep 1: Close or preserve orphaned open DB VC sessions
    const openSessions = await withDbRetry(
      () => listOpenVcSessionsByGuild(this.client, guildId),
      this.logger,
    );
    for (const row of openSessions) {
      const activeState = stateByUser.get(row.user_id);
      const startedAtMs = Date.parse(row.started_at);
      const ageMs = Math.max(0, nowMs - startedAtMs);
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
            const user = await getUser(tx, row.user_id);
            const localDate = computeLocalDate(nowMs, user?.timezone ?? 'UTC');
            const cappedMin = TIMER_CONSTANTS.MAX_VC_RECOVERY_CAP_MIN;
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
          }
        } else {
          kept += 1;
        }
        continue;
      }

      const elapsedMin = Math.max(0, Math.floor(ageMs / 60_000));
      const didClose = await this.runWriteTransaction(async (tx) => {
        await ensureUser(tx, row.user_id);
        const user = await getUser(tx, row.user_id);
        const localDate = computeLocalDate(nowMs, user?.timezone ?? 'UTC');
        const endedAt = new Date(nowMs).toISOString();

        if (ageMs <= TIMER_CONSTANTS.TIER1_OVERDUE_MS) {
          if (elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN) {
            const res = await closeOpenVcSession(tx, row.session_id, {
              endedAt,
              localDate,
              durationMinutes: elapsedMin,
              status: 'completed',
            });
            if (res) {
              await incrementUserStats(tx, row.user_id, elapsedMin, 1);
              return true;
            }
            return false;
          } else {
            const res = await closeOpenVcSession(tx, row.session_id, {
              endedAt,
              localDate,
              durationMinutes: 0,
              status: 'cancelled',
            });
            return res !== null;
          }
        } else {
          const cappedMin = Math.min(
            elapsedMin,
            TIMER_CONSTANTS.MAX_VC_RECOVERY_CAP_MIN,
          );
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
            return true;
          }
          return false;
        }
      });
      if (didClose) {
        closed += 1;
      }
    }

    // Sweep 2: Adopt eligible members currently in tracked VCs
    for (const state of activeVoiceStates) {
      if (state.guildId !== guildId) {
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
