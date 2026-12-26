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

export const POMODORO_PRESETS = {
  '25_5': { work: 25, shortBreak: 5, longBreak: 15, cycles: 4 },
  '50_10': { work: 50, shortBreak: 10, longBreak: 20, cycles: 4 },
  '90_20': { work: 90, shortBreak: 20, longBreak: 30, cycles: 2 },
} as const;

export type PomodoroPresetKey = keyof typeof POMODORO_PRESETS;

const SPILLOVER_GRACE_MS = 2 * 3600_000;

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

export function computeLocalDate(utcMs: number, timezone = 'UTC'): string {
  const shiftedMs = utcMs - SPILLOVER_GRACE_MS;
  const tz = isValidTimezone(timezone) ? timezone : 'UTC';
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  const parts = formatter.formatToParts(new Date(shiftedMs));
  const year = parts.find((p) => p.type === 'year')?.value ?? '1970';
  const month = parts.find((p) => p.type === 'month')?.value ?? '01';
  const day = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${year}-${month}-${day}`;
}
