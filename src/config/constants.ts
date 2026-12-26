export const LIMITS = {
  MIN_WORK_MIN: 10,
  MAX_WORK_MIN: 120,
  DEFAULT_WORK_MIN: 25,
  MIN_SHORT_BREAK_MIN: 1,
  MAX_SHORT_BREAK_MIN: 30,
  DEFAULT_SHORT_BREAK_MIN: 5,
  MIN_LONG_BREAK_MIN: 5,
  MAX_LONG_BREAK_MIN: 60,
  DEFAULT_LONG_BREAK_MIN: 15,
  MIN_CYCLES: 1,
  MAX_CYCLES: 8,
  DEFAULT_CYCLES: 4,
  CYCLES_BEFORE_LONG_BREAK: 4,
  MIN_VALID_SESSION_MIN: 10,
  COWORKING_MIN_BLOCK_MIN: 20,
  MAX_GOAL_LENGTH: 120,
  MAX_OPEN_TASKS: 20,
  MAX_TASK_TITLE_LENGTH: 200,
  MIN_ESTIMATED_POMOS: 1,
  MAX_ESTIMATED_POMOS: 20,
  MIN_DAILY_GOAL_MIN: 10,
  MAX_DAILY_GOAL_MIN: 720,
  DEFAULT_DAILY_GOAL_MIN: 60,
} as const;

export const TIMER_CONSTANTS = {
  MAX_TIMEOUT_MS: 21_600_000, // 6 hours
  WAKE_TOLERANCE_MS: 250,
  TIER1_OVERDUE_MS: 15 * 60_000, // 15 minutes
  TIER2_OVERDUE_MS: 2 * 3600_000, // 2 hours
  MAX_VC_RECOVERY_CAP_MIN: 30,
  MAX_VC_OPEN_AGE_MS: 16 * 3600_000, // 16 hours
  EMBED_EDIT_DEBOUNCE_MS: 1_500,
  OPTIMISTIC_UPDATE_RETRIES: 3,
} as const;

export const RATE_LIMITS = {
  POMO_BUTTON: { max: 1, windowMs: 2_000 },
  POMO_START: { max: 1, windowMs: 30_000 },
  TODO_ADD: { max: 5, windowMs: 60_000 },
  PRUNE_INTERVAL_MS: 10 * 60_000,
} as const;

export const HEALTH_CONSTANTS = {
  GATEWAY_DISCONNECT_DEGRADED_MS: 60_000,
  MAX_CONSECUTIVE_DB_FAILURES: 3,
  HEARTBEAT_INTERVAL_MS: 15 * 60_000,
} as const;

export const VOICE_ALERT_CONSTANTS = {
  BELL_DURATION_MS: 5_000,
  CONNECT_TIMEOUT_MS: 10_000,
  PLAYBACK_FAILSAFE_BUFFER_MS: 2_500,
  DEDUP_WINDOW_MS: 6_000,
  MAX_QUEUE_PER_GUILD: 3,
} as const;

export const XP_CONSTANTS = {
  MIN_SESSION_MINUTES: 10,
  MIN_BONUS_BLOCK_MINUTES: 20,
  CYCLE_BONUS_XP: 15,
  COWORKING_BONUS_XP: 10,
  SOFT_CAP_TIER1_MINUTES: 360,
  SOFT_CAP_TIER2_MINUTES: 600,
  LEVEL_MILESTONE_INTERVAL: 5,
} as const;

export const STREAK_CONSTANTS = {
  MIN_DAILY_MINUTES: 25,
  INITIAL_FREEZE_TOKENS: 1,
  MAX_FREEZE_TOKENS: 2,
  EARN_FREEZE_EVERY_DAYS: 7,
  SPILLOVER_GRACE_HOURS: 2,
  COMEBACK_AWAY_DAYS: 3,
  MILESTONE_STREAKS: [7, 30, 100] as const,
} as const;

export const LEADERBOARD_CONSTANTS = {
  PAGE_SIZE: 10,
} as const;

export const VC_IDLE_CONSTANTS = {
  CHECK_AFTER_MS: 120 * 60_000 + 1_000,
  RESPONSE_WINDOW_MS: 10 * 60_000,
} as const;

export const REMINDER_CONSTANTS = {
  POLL_INTERVAL_MS: 60_000,
} as const;

export const POMODORO_PRESETS = {
  '25_5': { work: 25, shortBreak: 5, longBreak: 15, cycles: 4 },
  '50_10': { work: 50, shortBreak: 10, longBreak: 20, cycles: 4 },
  '90_20': { work: 90, shortBreak: 20, longBreak: 30, cycles: 2 },
} as const;

export type PomodoroPresetKey = keyof typeof POMODORO_PRESETS;

const SPILLOVER_GRACE_MS = STREAK_CONSTANTS.SPILLOVER_GRACE_HOURS * 3600_000;

export function computePhase1Xp(): 0 {
  return 0;
}

export function xpForLevel(level: number): number {
  if (!Number.isFinite(level) || level < 1) {
    return 0;
  }
  const l = Math.floor(level);
  return 25 * l * l + 75 * l;
}

export function levelFromXp(totalXp: number): number {
  const safeXp =
    Number.isFinite(totalXp) && totalXp > 0 ? Math.floor(totalXp) : 0;
  let l = 1 + Math.floor((-75 + Math.sqrt(5625 + 100 * safeXp)) / 50);
  while (xpForLevel(l) <= safeXp) {
    l += 1;
  }
  while (l > 1 && xpForLevel(l - 1) > safeXp) {
    l -= 1;
  }
  return Math.max(1, l);
}

export interface LevelProgress {
  level: number;
  currentLevelFloorXp: number;
  nextLevelXp: number;
  xpIntoLevel: number;
  xpRequiredForNext: number;
}

export function getLevelProgress(totalXp: number): LevelProgress {
  const safeXp =
    Number.isFinite(totalXp) && totalXp > 0 ? Math.floor(totalXp) : 0;
  const level = levelFromXp(safeXp);
  const currentLevelFloorXp = xpForLevel(level - 1);
  const nextLevelXp = xpForLevel(level);
  return {
    level,
    currentLevelFloorXp,
    nextLevelXp,
    xpIntoLevel: Math.max(0, safeXp - currentLevelFloorXp),
    xpRequiredForNext: nextLevelXp - currentLevelFloorXp,
  };
}

export interface Phase2XpInput {
  durationMinutes: number;
  priorLocalDayMinutes: number;
  isFullCycle: boolean;
  isCoworking: boolean;
  xpPerMinute?: number;
  status?: 'completed' | 'recovered_stale' | 'cancelled';
}

export interface Phase2XpResult {
  xpEarned: number;
  baseXp: number;
  cycleBonus: number;
  coworkingBonus: number;
  hitRestSoftCap: boolean;
}

export function computePhase2Xp(input: Phase2XpInput): Phase2XpResult {
  const durationMinutes =
    Number.isFinite(input.durationMinutes) && input.durationMinutes > 0
      ? Math.floor(input.durationMinutes)
      : 0;
  const start =
    Number.isFinite(input.priorLocalDayMinutes) &&
    input.priorLocalDayMinutes > 0
      ? Math.floor(input.priorLocalDayMinutes)
      : 0;
  const xpPerMinute =
    input.xpPerMinute !== undefined && Number.isFinite(input.xpPerMinute)
      ? Math.floor(input.xpPerMinute)
      : 1;
  const end = start + durationMinutes;
  const status = input.status ?? 'completed';
  const hitRestSoftCap =
    status === 'completed' &&
    durationMinutes >= XP_CONSTANTS.MIN_SESSION_MINUTES &&
    end > XP_CONSTANTS.SOFT_CAP_TIER2_MINUTES;

  if (
    status === 'recovered_stale' ||
    status === 'cancelled' ||
    durationMinutes < XP_CONSTANTS.MIN_SESSION_MINUTES ||
    xpPerMinute <= 0
  ) {
    return {
      xpEarned: 0,
      baseXp: 0,
      cycleBonus: 0,
      coworkingBonus: 0,
      hitRestSoftCap,
    };
  }

  const tier100Minutes = Math.max(
    0,
    Math.min(end, XP_CONSTANTS.SOFT_CAP_TIER1_MINUTES) - start,
  );
  const tier50Minutes = Math.max(
    0,
    Math.min(end, XP_CONSTANTS.SOFT_CAP_TIER2_MINUTES) -
      Math.max(start, XP_CONSTANTS.SOFT_CAP_TIER1_MINUTES),
  );
  const baseXp = Math.round(
    (tier100Minutes * 1.0 + tier50Minutes * 0.5) * xpPerMinute,
  );

  if (start >= XP_CONSTANTS.SOFT_CAP_TIER2_MINUTES) {
    return {
      xpEarned: 0,
      baseXp: 0,
      cycleBonus: 0,
      coworkingBonus: 0,
      hitRestSoftCap,
    };
  }

  const cycleBonus =
    input.isFullCycle &&
    durationMinutes >= XP_CONSTANTS.MIN_BONUS_BLOCK_MINUTES
      ? XP_CONSTANTS.CYCLE_BONUS_XP
      : 0;
  const coworkingBonus =
    input.isCoworking &&
    durationMinutes >= XP_CONSTANTS.MIN_BONUS_BLOCK_MINUTES
      ? XP_CONSTANTS.COWORKING_BONUS_XP
      : 0;

  return {
    xpEarned: baseXp + cycleBonus + coworkingBonus,
    baseXp,
    cycleBonus,
    coworkingBonus,
    hitRestSoftCap,
  };
}

export function renderProgressBar(
  current: number,
  target: number,
  width = 10,
): string {
  const safeWidth = Math.max(1, Math.floor(width));
  let ratio = 0;
  if (target <= 0) {
    ratio = current > 0 ? 1 : 0;
  } else if (Number.isFinite(current) && Number.isFinite(target)) {
    ratio = Math.max(0, Math.min(1, current / target));
  }
  const filled = Math.max(0, Math.min(safeWidth, Math.round(ratio * safeWidth)));
  const pct = Math.round(ratio * 100);
  return `${'█'.repeat(filled)}${'░'.repeat(safeWidth - filled)} ${pct}%`;
}

export function sanitizeMentionText(input: string): string {
  return input
    .replace(/@(everyone|here)/gi, '@\u200b$1')
    .replace(/<@&\d+>/g, '@[role]')
    .replace(/<@!?\d+>/g, '@[user]')
    .trim();
}

export function isValidTimezone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.trim().length === 0) {
    return false;
  }
  try {
    Intl.DateTimeFormat(undefined, { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function computeWallClockDate(utcMs: number, timezone = 'UTC'): string {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}

export function computeLocalDate(utcMs: number, timezone = 'UTC'): string {
  return computeWallClockDate(utcMs - SPILLOVER_GRACE_MS, timezone);
}

export function computeLocalHour(utcMs: number, timezone = 'UTC'): number {
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hour: 'numeric',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(new Date(utcMs));
  const hourStr = parts.find((p) => p.type === 'hour')?.value ?? '0';
  const parsed = Number.parseInt(hourStr, 10);
  if (!Number.isFinite(parsed)) {
    return 0;
  }
  if (parsed === 24) {
    return 0;
  }
  return Math.max(0, Math.min(23, parsed));
}

function parseYmdToUtcMs(ymd: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!match) {
    throw new Error(`Invalid YYYY-MM-DD calendar date: "${ymd}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  return Date.UTC(year, month - 1, day);
}

export function diffCalendarDays(fromYmd: string, toYmd: string): number {
  const fromMs = parseYmdToUtcMs(fromYmd);
  const toMs = parseYmdToUtcMs(toYmd);
  return Math.round((toMs - fromMs) / 86_400_000);
}

export function addCalendarDays(ymd: string, deltaDays: number): string {
  const baseMs = parseYmdToUtcMs(ymd);
  const next = new Date(baseMs + Math.trunc(deltaDays) * 86_400_000);
  const year = next.getUTCFullYear();
  const month = String(next.getUTCMonth() + 1).padStart(2, '0');
  const day = String(next.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}
