import {
  diffCalendarDays,
  sanitizeMentionText,
  STREAK_CONSTANTS,
  XP_CONSTANTS,
} from '../config/constants.js';
import { previewStreakRollover } from '../db/repositories/streakRepo.js';
import type { StreakRow } from '../db/repositories/types.js';
import type { ProgressionResult } from './progressionService.js';

export interface StartNudgeInput {
  streak: StreakRow;
  todayLocalDate: string;
  todayMinutes: number;
}

export interface EndNudgeInput {
  todayMinutesBefore: number;
  todayMinutesAfter: number;
  dailyGoalMinutes: number;
  currentStreak: number;
}

export interface StatsComebackInput {
  streak: StreakRow;
  todayLocalDate: string;
}

export function getStartNudge(input: StartNudgeInput): string | null {
  const effectiveStreak = previewStreakRollover(
    input.streak,
    input.todayLocalDate,
  ).streak;

  if (
    effectiveStreak.last_study_date !== null &&
    diffCalendarDays(effectiveStreak.last_study_date, input.todayLocalDate) >=
      STREAK_CONSTANTS.COMEBACK_AWAY_DAYS &&
    effectiveStreak.current_streak === 0
  ) {
    return '👋 Welcome back! Every 10-minute sprint builds momentum again.';
  }

  const safeTodayMinutes = Math.max(0, Math.floor(input.todayMinutes));
  if (
    effectiveStreak.current_streak > 0 &&
    safeTodayMinutes < STREAK_CONSTANTS.MIN_DAILY_MINUTES
  ) {
    const remaining = STREAK_CONSTANTS.MIN_DAILY_MINUTES - safeTodayMinutes;
    return `🔥 ${remaining}m more today to extend your ${effectiveStreak.current_streak}-day streak!`;
  }

  return null;
}

export function getEndNudge(input: EndNudgeInput): string | null {
  const before = Math.max(0, Math.floor(input.todayMinutesBefore));
  const after = Math.max(0, Math.floor(input.todayMinutesAfter));
  const goal = Math.max(1, Math.floor(input.dailyGoalMinutes));
  const streak = Math.max(0, Math.floor(input.currentStreak));

  if (after > XP_CONSTANTS.SOFT_CAP_TIER2_MINUTES) {
    return "🌙 You've logged over 10 hours today (>600m soft cap) — take a real rest to lock in what you learned!";
  }

  if (
    before <= XP_CONSTANTS.SOFT_CAP_TIER1_MINUTES &&
    after > XP_CONSTANTS.SOFT_CAP_TIER1_MINUTES
  ) {
    return '⚡ Past 6 hours today (50% XP tier) — great endurance! Pace yourself.';
  }

  if (before < goal && after >= goal) {
    return `🎯 Daily study goal of ${goal}m reached!`;
  }

  if (streak > 0 && after < STREAK_CONSTANTS.MIN_DAILY_MINUTES) {
    const remaining = STREAK_CONSTANTS.MIN_DAILY_MINUTES - after;
    return `🔥 ${remaining}m left today to keep your ${streak}-day streak!`;
  }

  return null;
}

export function getStatsComebackLine(
  input: StatsComebackInput,
): string | null {
  const effectiveStreak = previewStreakRollover(
    input.streak,
    input.todayLocalDate,
  ).streak;

  if (
    effectiveStreak.last_study_date !== null &&
    diffCalendarDays(effectiveStreak.last_study_date, input.todayLocalDate) >=
      STREAK_CONSTANTS.COMEBACK_AWAY_DAYS &&
    effectiveStreak.current_streak === 0
  ) {
    return '👋 Welcome back! Every 10-minute sprint builds momentum again.';
  }

  return null;
}

export function formatUnlockLines(progression: ProgressionResult): string[] {
  const lines: string[] = [];
  if (progression.newLevel > progression.oldLevel) {
    lines.push(
      `⬆️ **Level Up!** You reached **Level ${progression.newLevel}**!`,
    );
  }
  for (const ach of progression.newlyUnlockedAchievements) {
    const safeName = sanitizeMentionText(ach.name);
    const safeDesc = sanitizeMentionText(ach.description);
    lines.push(
      `🏅 **Achievement Unlocked:** ${ach.badge_emoji} **${safeName}** (+${ach.xp_reward} XP) — ${safeDesc}`,
    );
  }
  return lines;
}

export class NudgeService {
  getStartNudge(input: StartNudgeInput): string | null {
    return getStartNudge(input);
  }

  getEndNudge(input: EndNudgeInput): string | null {
    return getEndNudge(input);
  }

  getEndNudgeFromProgression(progression: ProgressionResult): string | null {
    return getEndNudge({
      todayMinutesBefore: progression.todayMinutesBefore,
      todayMinutesAfter: progression.todayMinutesAfter,
      dailyGoalMinutes: progression.dailyGoalMinutes,
      currentStreak: progression.streakResult.streak.current_streak,
    });
  }

  getStatsComebackLine(input: StatsComebackInput): string | null {
    return getStatsComebackLine(input);
  }

  formatPrivateProgressionLines(progression: ProgressionResult): string[] {
    const lines = formatUnlockLines(progression);
    const endNudge = this.getEndNudgeFromProgression(progression);
    if (endNudge) {
      lines.push(endNudge);
    }
    return lines;
  }
}

export function createNudgeService(): NudgeService {
  return new NudgeService();
}
