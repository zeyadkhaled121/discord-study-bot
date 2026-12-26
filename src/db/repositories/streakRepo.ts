import {
  addCalendarDays,
  diffCalendarDays,
  STREAK_CONSTANTS,
} from '../../config/constants.js';
import { withExecRetry } from '../client.js';
import type { SqlExecutor, StreakRow } from './types.js';
import { ensureUser } from './userRepo.js';

function mapStreakRow(row: Record<string, unknown>): StreakRow {
  return {
    user_id: String(row.user_id),
    current_streak: Number(row.current_streak),
    longest_streak: Number(row.longest_streak),
    last_study_date:
      row.last_study_date === null || row.last_study_date === undefined
        ? null
        : String(row.last_study_date),
    freeze_tokens: Number(row.freeze_tokens),
    last_freeze_used_date:
      row.last_freeze_used_date === null ||
      row.last_freeze_used_date === undefined
        ? null
        : String(row.last_freeze_used_date),
    updated_at: String(row.updated_at),
  };
}

export interface StreakRolloverPreview {
  streak: StreakRow;
  changed: boolean;
  freezesUsed: number;
  streakBroken: boolean;
  missedDays: number;
}

export interface ApplyStudyDayStreakResult {
  streak: StreakRow;
  streakIncremented: boolean;
  previousStreak: number;
  newStreak: number;
  earnedFreeze: boolean;
  freezesUsedOnRollover: number;
  streakBrokenOnRollover: boolean;
  milestoneStreakHit: 7 | 30 | 100 | null;
}

export async function getOrInitStreak(
  exec: SqlExecutor,
  userId: string,
): Promise<StreakRow> {
  return withExecRetry(exec, async () => {
    await ensureUser(exec, userId);
    await exec.execute({
      sql: 'INSERT OR IGNORE INTO streaks (user_id) VALUES (?)',
      args: [userId],
    });
    const res = await exec.execute({
      sql: 'SELECT * FROM streaks WHERE user_id = ? LIMIT 1',
      args: [userId],
    });
    if (res.rows.length === 0) {
      throw new Error(`Streak row missing for user ${userId}`);
    }
    return mapStreakRow(res.rows[0] as Record<string, unknown>);
  });
}

export function previewStreakRollover(
  streak: StreakRow,
  todayLocalDate: string,
): StreakRolloverPreview {
  if (streak.last_study_date === null || streak.current_streak === 0) {
    return {
      streak: { ...streak },
      changed: false,
      freezesUsed: 0,
      streakBroken: false,
      missedDays: 0,
    };
  }

  const yesterday = addCalendarDays(todayLocalDate, -1);
  const anchor =
    streak.last_freeze_used_date !== null &&
    streak.last_freeze_used_date > streak.last_study_date
      ? streak.last_freeze_used_date
      : streak.last_study_date;

  const missedDays = diffCalendarDays(anchor, yesterday);
  if (missedDays <= 0) {
    return {
      streak: { ...streak },
      changed: false,
      freezesUsed: 0,
      streakBroken: false,
      missedDays: 0,
    };
  }

  if (streak.freeze_tokens >= missedDays) {
    return {
      streak: {
        ...streak,
        freeze_tokens: streak.freeze_tokens - missedDays,
        last_freeze_used_date: yesterday,
      },
      changed: true,
      freezesUsed: missedDays,
      streakBroken: false,
      missedDays,
    };
  }

  const freezesUsed = streak.freeze_tokens;
  const nextLastFreezeUsedDate =
    freezesUsed > 0
      ? addCalendarDays(anchor, freezesUsed)
      : streak.last_freeze_used_date;

  return {
    streak: {
      ...streak,
      current_streak: 0,
      freeze_tokens: 0,
      last_freeze_used_date: nextLastFreezeUsedDate,
    },
    changed: true,
    freezesUsed,
    streakBroken: true,
    missedDays,
  };
}

export async function rolloverStreakToDate(
  exec: SqlExecutor,
  userId: string,
  todayLocalDate: string,
): Promise<StreakRolloverPreview> {
  return withExecRetry(exec, async () => {
    const existing = await getOrInitStreak(exec, userId);
    const preview = previewStreakRollover(existing, todayLocalDate);

    if (!preview.changed) {
      return preview;
    }

    const res = await exec.execute({
      sql: `UPDATE streaks
            SET current_streak = ?,
                freeze_tokens = ?,
                last_freeze_used_date = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE user_id = ?
            RETURNING *`,
      args: [
        preview.streak.current_streak,
        preview.streak.freeze_tokens,
        preview.streak.last_freeze_used_date,
        userId,
      ],
    });

    return {
      ...preview,
      streak: mapStreakRow(res.rows[0] as Record<string, unknown>),
    };
  });
}

export async function applyStudyDayToStreak(
  exec: SqlExecutor,
  userId: string,
  localDate: string,
  totalCompletedMinutesOnLocalDate: number,
): Promise<ApplyStudyDayStreakResult> {
  return withExecRetry(exec, async () => {
    const rollover = await rolloverStreakToDate(exec, userId, localDate);
    const current = rollover.streak;

    if (totalCompletedMinutesOnLocalDate < STREAK_CONSTANTS.MIN_DAILY_MINUTES) {
      return {
        streak: current,
        streakIncremented: false,
        previousStreak: current.current_streak,
        newStreak: current.current_streak,
        earnedFreeze: false,
        freezesUsedOnRollover: rollover.freezesUsed,
        streakBrokenOnRollover: rollover.streakBroken,
        milestoneStreakHit: null,
      };
    }

    if (
      current.last_study_date !== null &&
      diffCalendarDays(current.last_study_date, localDate) <= 0
    ) {
      return {
        streak: current,
        streakIncremented: false,
        previousStreak: current.current_streak,
        newStreak: current.current_streak,
        earnedFreeze: false,
        freezesUsedOnRollover: rollover.freezesUsed,
        streakBrokenOnRollover: rollover.streakBroken,
        milestoneStreakHit: null,
      };
    }

    const previousStreak = current.current_streak;
    const newStreak = previousStreak + 1;
    const longestStreak = Math.max(current.longest_streak, newStreak);

    const canEarnFreeze =
      newStreak > 0 &&
      newStreak % STREAK_CONSTANTS.EARN_FREEZE_EVERY_DAYS === 0;
    const nextFreezeTokens = canEarnFreeze
      ? Math.min(STREAK_CONSTANTS.MAX_FREEZE_TOKENS, current.freeze_tokens + 1)
      : current.freeze_tokens;
    const earnedFreeze = nextFreezeTokens > current.freeze_tokens;

    const milestoneStreakHit: 7 | 30 | 100 | null =
      newStreak === 7 || newStreak === 30 || newStreak === 100
        ? newStreak
        : null;

    const res = await exec.execute({
      sql: `UPDATE streaks
            SET current_streak = ?,
                longest_streak = ?,
                last_study_date = ?,
                freeze_tokens = ?,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE user_id = ?
            RETURNING *`,
      args: [newStreak, longestStreak, localDate, nextFreezeTokens, userId],
    });

    const persisted = mapStreakRow(res.rows[0] as Record<string, unknown>);
    return {
      streak: persisted,
      streakIncremented: true,
      previousStreak,
      newStreak,
      earnedFreeze,
      freezesUsedOnRollover: rollover.freezesUsed,
      streakBrokenOnRollover: rollover.streakBroken,
      milestoneStreakHit,
    };
  });
}
