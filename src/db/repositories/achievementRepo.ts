import { withExecRetry } from '../client.js';
import {
  getCoworkingBlockCount,
  getDeepWorkCounts,
} from './sessionRepo.js';
import { getOrInitStreak } from './streakRepo.js';
import type {
  AchievementCategory,
  AchievementRow,
  SqlExecutor,
  StreakRow,
  UnlockedAchievementDetail,
  UserRow,
} from './types.js';
import { ensureUser, getUser } from './userRepo.js';

function mapAchievementRow(row: Record<string, unknown>): AchievementRow {
  return {
    achievement_id: String(row.achievement_id),
    name: String(row.name),
    description: String(row.description),
    category: String(row.category) as AchievementCategory,
    threshold_value: Number(row.threshold_value),
    xp_reward: Number(row.xp_reward),
    badge_emoji: String(row.badge_emoji),
    is_active: Number(row.is_active),
  };
}

function mapUnlockedAchievementDetail(
  row: Record<string, unknown>,
): UnlockedAchievementDetail {
  return {
    ...mapAchievementRow(row),
    unlocked_at: String(row.unlocked_at),
    progress_value: Number(row.progress_value),
  };
}

export async function listAllAchievements(
  exec: SqlExecutor,
): Promise<AchievementRow[]> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT *
            FROM achievements
            WHERE is_active = 1
            ORDER BY category ASC, threshold_value ASC, achievement_id ASC`,
      args: [],
    });
    return res.rows.map((row) =>
      mapAchievementRow(row as Record<string, unknown>),
    );
  });
}

export async function getUserAchievements(
  exec: SqlExecutor,
  userId: string,
): Promise<UnlockedAchievementDetail[]> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT a.*, ua.unlocked_at, ua.progress_value
            FROM user_achievements ua
            INNER JOIN achievements a ON a.achievement_id = ua.achievement_id
            WHERE ua.user_id = ?
            ORDER BY ua.unlocked_at DESC, a.threshold_value ASC, a.achievement_id ASC`,
      args: [userId],
    });
    return res.rows.map((row) =>
      mapUnlockedAchievementDetail(row as Record<string, unknown>),
    );
  });
}

export interface EvaluateAchievementsInput {
  userId: string;
  user?: UserRow;
  streak?: StreakRow;
  coworkingBlocks?: number;
  deepWorkCounts?: { count50Plus: number; count90Plus: number };
}

export interface EvaluateAchievementsResult {
  newlyUnlocked: UnlockedAchievementDetail[];
  totalBonusXp: number;
}

export async function evaluateAndUnlockAchievements(
  exec: SqlExecutor,
  input: EvaluateAchievementsInput,
): Promise<EvaluateAchievementsResult> {
  return withExecRetry(exec, async () => {
    let user = input.user ?? (await getUser(exec, input.userId));
    if (!user) {
      await ensureUser(exec, input.userId);
      user = await getUser(exec, input.userId);
      if (!user) {
        throw new Error(`User ${input.userId} missing during achievement evaluation`);
      }
    }

    const streak = input.streak ?? (await getOrInitStreak(exec, input.userId));
    const coworkingBlocks =
      input.coworkingBlocks ?? (await getCoworkingBlockCount(exec, input.userId));
    const deepWorkCounts =
      input.deepWorkCounts ?? (await getDeepWorkCounts(exec, input.userId));
    const catalog = await listAllAchievements(exec);

    const bestStreak = Math.max(streak.current_streak, streak.longest_streak);
    const newlyUnlocked: UnlockedAchievementDetail[] = [];
    let totalBonusXp = 0;

    for (const achievement of catalog) {
      let progressValue = 0;
      if (achievement.category === 'consistency') {
        progressValue = bestStreak;
      } else if (achievement.category === 'milestones') {
        progressValue = user.total_focus_minutes;
      } else if (achievement.category === 'group_study') {
        progressValue = coworkingBlocks;
      } else if (achievement.category === 'deep_work') {
        progressValue =
          achievement.achievement_id === 'deep_90_1'
            ? deepWorkCounts.count90Plus
            : deepWorkCounts.count50Plus;
      }

      if (progressValue < achievement.threshold_value) {
        continue;
      }

      const insertRes = await exec.execute({
        sql: `INSERT INTO user_achievements (user_id, achievement_id, progress_value)
              VALUES (?, ?, ?)
              ON CONFLICT (user_id, achievement_id) DO NOTHING
              RETURNING achievement_id, unlocked_at, progress_value`,
        args: [input.userId, achievement.achievement_id, progressValue],
      });

      if (insertRes.rows.length > 0) {
        const unlockedRow = insertRes.rows[0];
        newlyUnlocked.push({
          ...achievement,
          unlocked_at: String(unlockedRow.unlocked_at),
          progress_value: Number(unlockedRow.progress_value),
        });
        totalBonusXp += achievement.xp_reward;
      }
    }

    return {
      newlyUnlocked,
      totalBonusXp,
    };
  });
}
