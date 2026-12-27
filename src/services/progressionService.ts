import type { Client } from '@libsql/client';
import {
  computeLocalDate,
  computePhase2Xp,
  LIMITS,
  XP_CONSTANTS,
} from '../config/constants.js';
import { withDbRetry } from '../db/client.js';
import { evaluateAndUnlockAchievements } from '../db/repositories/achievementRepo.js';
import { ensureGuildSettings } from '../db/repositories/guildRepo.js';
import {
  closeExpiredIdleVcSession,
  closeOpenVcSession,
  getSessionById,
  getUserDailyMinutesOnLocalDate,
  recordCompletedSessionIdempotent,
} from '../db/repositories/sessionRepo.js';
import {
  applyStudyDayToStreak,
  type ApplyStudyDayStreakResult,
} from '../db/repositories/streakRepo.js';
import type {
  NotificationMode,
  SessionSourceType,
  SqlExecutor,
  StudySessionRow,
  UnlockedAchievementDetail,
} from '../db/repositories/types.js';
import {
  addUserBonusXp,
  applyUserSessionStatsAndXp,
  ensureUser,
  getUser,
  incrementUserStats,
} from '../db/repositories/userRepo.js';

export interface ProgressionResult {
  userId: string;
  guildId: string;
  sessionId: number;
  durationMinutes: number;
  xpEarned: number;
  baseXp: number;
  cycleBonus: number;
  coworkingBonus: number;
  achievementBonusXp: number;
  hitRestSoftCap: boolean;
  oldLevel: number;
  newLevel: number;
  totalXpAfter: number;
  milestoneLevelsReached: number[];
  streakResult: ApplyStudyDayStreakResult;
  newlyUnlockedAchievements: UnlockedAchievementDetail[];
  todayMinutesBefore: number;
  todayMinutesAfter: number;
  dailyGoalMinutes: number;
  notificationMode: NotificationMode;
  publicWins: boolean;
}

export type RecordSessionProgressionInput =
  | {
      kind: 'pomodoro';
      userId: string;
      guildId: string;
      sourceType?: SessionSourceType;
      pomodoroId?: number | null;
      channelId?: string | null;
      isCoworking: boolean;
      isFullCycle: boolean;
      startedAt: string;
      endedAt: string;
      localDateRefMs: number;
      durationMinutes: number;
      idempotencyKey: string;
      xpPerMinute?: number;
      allowShortSession?: boolean;
      username?: string;
      displayName?: string;
    }
  | {
      kind: 'vc_close';
      sessionId: number;
      userId: string;
      guildId: string;
      endedAt: string;
      localDateRefMs: number;
      durationMinutes: number;
      status: 'completed' | 'cancelled' | 'recovered_stale';
      requireIdleCheckSent?: boolean;
      xpPerMinute?: number;
      username?: string;
      displayName?: string;
    };

async function resolveGuildXpPerMinute(
  exec: SqlExecutor,
  guildId: string,
  override?: number,
): Promise<number> {
  if (override !== undefined) {
    return override;
  }
  await ensureGuildSettings(exec, guildId);
  const res = await exec.execute({
    sql: 'SELECT xp_per_minute FROM guild_settings WHERE guild_id = ? LIMIT 1',
    args: [guildId],
  });
  if (res.rows.length === 0) {
    return 1;
  }
  return Number(res.rows[0].xp_per_minute);
}

function computeMilestoneLevels(oldLevel: number, newLevel: number): number[] {
  const milestones: number[] = [];
  for (let lvl = oldLevel + 1; lvl <= newLevel; lvl++) {
    if (lvl % XP_CONSTANTS.LEVEL_MILESTONE_INTERVAL === 0) {
      milestones.push(lvl);
    }
  }
  return milestones;
}

export async function recordSessionProgression(
  exec: SqlExecutor,
  input: RecordSessionProgressionInput,
): Promise<ProgressionResult | null> {
  await ensureGuildSettings(exec, input.guildId);
  await ensureUser(exec, input.userId, input.username, input.displayName);

  const userBefore = await getUser(exec, input.userId);
  if (!userBefore) {
    throw new Error(`User ${input.userId} missing in recordSessionProgression`);
  }

  const localDate = computeLocalDate(input.localDateRefMs, userBefore.timezone);
  const durationMinutes = Math.max(0, Math.floor(input.durationMinutes));

  if (input.kind === 'vc_close') {
    if (
      input.status === 'cancelled' ||
      durationMinutes < LIMITS.MIN_VALID_SESSION_MIN
    ) {
      if (input.requireIdleCheckSent) {
        await closeExpiredIdleVcSession(exec, input.sessionId, {
          endedAt: input.endedAt,
          localDate,
          durationMinutes: 0,
          xpEarned: 0,
          status: 'cancelled',
        });
      } else {
        await closeOpenVcSession(exec, input.sessionId, {
          endedAt: input.endedAt,
          localDate,
          durationMinutes: 0,
          xpEarned: 0,
          status: 'cancelled',
        });
      }
      return null;
    }

    if (input.status === 'recovered_stale') {
      const closed = await closeOpenVcSession(exec, input.sessionId, {
        endedAt: input.endedAt,
        localDate,
        durationMinutes,
        xpEarned: 0,
        status: 'recovered_stale',
      });
      if (closed) {
        await incrementUserStats(exec, input.userId, durationMinutes, 1);
      }
      return null;
    }

    const xpPerMinute = await resolveGuildXpPerMinute(
      exec,
      input.guildId,
      input.xpPerMinute,
    );
    const todayMinutesBefore = await getUserDailyMinutesOnLocalDate(
      exec,
      input.userId,
      localDate,
    );
    const xpResult = computePhase2Xp({
      durationMinutes,
      priorLocalDayMinutes: todayMinutesBefore,
      isFullCycle: false,
      isCoworking: false,
      xpPerMinute,
      status: 'completed',
    });

    const closed = input.requireIdleCheckSent
      ? await closeExpiredIdleVcSession(exec, input.sessionId, {
          endedAt: input.endedAt,
          localDate,
          durationMinutes,
          xpEarned: xpResult.xpEarned,
        })
      : await closeOpenVcSession(exec, input.sessionId, {
          endedAt: input.endedAt,
          localDate,
          durationMinutes,
          xpEarned: xpResult.xpEarned,
          status: 'completed',
        });

    if (!closed) {
      return null;
    }

    return applyPostSessionProgression(exec, {
      userBefore,
      guildId: input.guildId,
      sessionId: closed.session_id,
      localDate,
      durationMinutes,
      todayMinutesBefore,
      xpResult,
    });
  }

  // Pomodoro (or manual) idempotent completed session
  if (
    durationMinutes <= 0 ||
    (durationMinutes < LIMITS.MIN_VALID_SESSION_MIN &&
      !input.allowShortSession)
  ) {
    return null;
  }

  const xpPerMinute = await resolveGuildXpPerMinute(
    exec,
    input.guildId,
    input.xpPerMinute,
  );
  const todayMinutesBefore = await getUserDailyMinutesOnLocalDate(
    exec,
    input.userId,
    localDate,
  );
  const xpResult = computePhase2Xp({
    durationMinutes,
    priorLocalDayMinutes: todayMinutesBefore,
    isFullCycle: input.isFullCycle,
    isCoworking: input.isCoworking,
    xpPerMinute,
    status: 'completed',
  });

  const inserted = await recordCompletedSessionIdempotent(exec, {
    userId: input.userId,
    guildId: input.guildId,
    sourceType: input.sourceType ?? 'pomodoro',
    pomodoroId: input.pomodoroId ?? null,
    channelId: input.channelId ?? null,
    isCoworking: input.isCoworking,
    startedAt: input.startedAt,
    endedAt: input.endedAt,
    localDate,
    durationMinutes,
    xpEarned: xpResult.xpEarned,
    idempotencyKey: input.idempotencyKey,
  });

  if (!inserted.inserted || inserted.sessionId === undefined) {
    return null;
  }

  return applyPostSessionProgression(exec, {
    userBefore,
    guildId: input.guildId,
    sessionId: inserted.sessionId,
    localDate,
    durationMinutes,
    todayMinutesBefore,
    xpResult,
  });
}

async function applyPostSessionProgression(
  exec: SqlExecutor,
  ctx: {
    userBefore: NonNullable<Awaited<ReturnType<typeof getUser>>>;
    guildId: string;
    sessionId: number;
    localDate: string;
    durationMinutes: number;
    todayMinutesBefore: number;
    xpResult: ReturnType<typeof computePhase2Xp>;
  },
): Promise<ProgressionResult> {
  const oldLevel = ctx.userBefore.level;
  const userAfterSession = await applyUserSessionStatsAndXp(
    exec,
    ctx.userBefore.user_id,
    ctx.durationMinutes,
    1,
    ctx.xpResult.xpEarned,
  );

  const todayMinutesAfter = ctx.todayMinutesBefore + ctx.durationMinutes;
  const streakResult = await applyStudyDayToStreak(
    exec,
    ctx.userBefore.user_id,
    ctx.localDate,
    todayMinutesAfter,
  );

  const achResult = await evaluateAndUnlockAchievements(exec, {
    userId: ctx.userBefore.user_id,
    user: userAfterSession,
    streak: streakResult.streak,
  });

  const finalUser =
    achResult.totalBonusXp > 0
      ? await addUserBonusXp(exec, ctx.userBefore.user_id, achResult.totalBonusXp)
      : userAfterSession;

  const milestoneLevelsReached = computeMilestoneLevels(
    oldLevel,
    finalUser.level,
  );

  return {
    userId: ctx.userBefore.user_id,
    guildId: ctx.guildId,
    sessionId: ctx.sessionId,
    durationMinutes: ctx.durationMinutes,
    xpEarned: ctx.xpResult.xpEarned,
    baseXp: ctx.xpResult.baseXp,
    cycleBonus: ctx.xpResult.cycleBonus,
    coworkingBonus: ctx.xpResult.coworkingBonus,
    achievementBonusXp: achResult.totalBonusXp,
    hitRestSoftCap: ctx.xpResult.hitRestSoftCap,
    oldLevel,
    newLevel: finalUser.level,
    totalXpAfter: finalUser.total_xp,
    milestoneLevelsReached,
    streakResult,
    newlyUnlockedAchievements: achResult.newlyUnlocked,
    todayMinutesBefore: ctx.todayMinutesBefore,
    todayMinutesAfter,
    dailyGoalMinutes: finalUser.daily_goal_minutes,
    notificationMode: finalUser.notification_mode,
    publicWins: finalUser.public_wins === 1,
  };
}

export interface ClosedVcProgressionOutcome {
  closedSessions: StudySessionRow[];
  progressions: ProgressionResult[];
}

export async function closeAnyOpenVcSessionsWithProgression(
  client: Client,
  userId: string,
  nowMs: number,
  userTimezoneResolver?: (tz: string) => string,
): Promise<ClosedVcProgressionOutcome> {
  return withDbRetry(async () => {
    const tx = await client.transaction('write');
    let committed = false;
    try {
      const user = await getUser(tx, userId);
      const rawTz = user?.timezone ?? 'UTC';
      const timezone = userTimezoneResolver
        ? userTimezoneResolver(rawTz)
        : rawTz;

      const openRes = await tx.execute({
        sql: `SELECT * FROM study_sessions
              WHERE user_id = ? AND source_type = 'voice' AND ended_at IS NULL`,
        args: [userId],
      });

      const closedSessions: StudySessionRow[] = [];
      const progressions: ProgressionResult[] = [];
      const endedAt = new Date(nowMs).toISOString();
      const localDate = computeLocalDate(nowMs, timezone);

      for (const raw of openRes.rows) {
        const sessionId = Number(raw.session_id);
        const guildId = String(raw.guild_id);
        const startedMs = Date.parse(String(raw.started_at));
        const elapsedMin = Math.max(0, Math.floor((nowMs - startedMs) / 60_000));

        if (elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN) {
          const prog = await recordSessionProgression(tx, {
            kind: 'vc_close',
            sessionId,
            userId,
            guildId,
            endedAt,
            localDateRefMs: nowMs,
            durationMinutes: elapsedMin,
            status: 'completed',
          });
          if (prog) {
            progressions.push(prog);
          }
          const closedRow = await getSessionById(tx, sessionId);
          if (closedRow) {
            closedSessions.push(closedRow);
          }
        } else {
          const cancelled = await closeOpenVcSession(tx, sessionId, {
            endedAt,
            localDate,
            durationMinutes: 0,
            xpEarned: 0,
            status: 'cancelled',
          });
          if (cancelled) {
            closedSessions.push(cancelled);
          }
        }
      }

      await tx.commit();
      committed = true;
      return { closedSessions, progressions };
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback().catch(() => {});
      }
    }
  });
}

export const closeOpenVcSessionsWithProgression =
  closeAnyOpenVcSessionsWithProgression;

export interface ProgressionService {
  recordSessionProgression(
    exec: SqlExecutor,
    input: RecordSessionProgressionInput,
  ): Promise<ProgressionResult | null>;
  closeAnyOpenVcSessionsWithProgression(
    client: Client,
    userId: string,
    nowMs: number,
    userTimezoneResolver?: (tz: string) => string,
  ): Promise<ClosedVcProgressionOutcome>;
}

export function createProgressionService(): ProgressionService {
  return {
    recordSessionProgression,
    closeAnyOpenVcSessionsWithProgression,
  };
}
