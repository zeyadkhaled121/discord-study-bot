import type { Client, Transaction } from '@libsql/client';

export type SqlExecutor = Pick<Client, 'execute'> | Pick<Transaction, 'execute'>;

export type NotificationMode = 'dm' | 'channel' | 'silent';
export type PomodoroMode = 'solo' | 'group';
export type PomodoroPhase = 'work' | 'short_break' | 'long_break';
export type PomodoroStatus =
  | 'running'
  | 'paused'
  | 'completed'
  | 'cancelled'
  | 'expired_stale';
export type SessionSourceType = 'pomodoro' | 'voice' | 'manual';
export type SessionStatus =
  | 'active'
  | 'completed'
  | 'cancelled'
  | 'recovered_stale';

export interface UserRow {
  user_id: string;
  username: string;
  display_name: string;
  timezone: string;
  total_xp: number;
  level: number;
  total_focus_minutes: number;
  total_sessions: number;
  daily_goal_minutes: number;
  notification_mode: NotificationMode;
  public_wins: number;
  global_leaderboard_opt_in: number;
  reminder_hour_local: number | null;
  last_reminder_date: string | null;
  created_at: string;
  updated_at: string;
}

export interface GuildSettingsRow {
  guild_id: string;
  pomodoro_channel_id: string | null;
  wins_channel_id: string | null;
  weekly_recap_channel_id: string | null;
  log_channel_id: string | null;
  study_vc_channel_ids: string[];
  default_work_min: number;
  default_short_break_min: number;
  default_long_break_min: number;
  cycles_before_long_break: number;
  xp_per_minute: number;
  allow_vc_tracking: number;
  pause_on_deafen: number;
  leaderboard_public: number;
  created_at: string;
  updated_at: string;
}

export interface ActivePomodoroRow {
  pomodoro_id: number;
  guild_id: string;
  channel_id: string;
  message_id: string | null;
  host_user_id: string;
  mode: PomodoroMode;
  session_goal: string | null;
  phase: PomodoroPhase;
  status: PomodoroStatus;
  cycle_number: number;
  total_cycles: number;
  work_minutes: number;
  short_break_minutes: number;
  long_break_minutes: number;
  started_at: string;
  ends_at: string;
  remaining_seconds: number | null;
  phase_credited_minutes: number;
  participants: string[];
  version: number;
  created_at: string;
  updated_at: string;
}

export interface StudySessionRow {
  session_id: number;
  user_id: string;
  guild_id: string;
  source_type: SessionSourceType;
  pomodoro_id: number | null;
  channel_id: string | null;
  tag: string | null;
  is_coworking: number;
  started_at: string;
  ended_at: string | null;
  local_date: string | null;
  duration_minutes: number;
  xp_earned: number;
  status: SessionStatus;
  idempotency_key: string | null;
  idle_check_sent_at: string | null;
  idle_confirmed_at: string | null;
  created_at: string;
}

export interface TaskRow {
  task_id: number;
  user_id: string;
  guild_id: string | null;
  title: string;
  is_completed: number;
  estimated_pomodoros: number;
  completed_pomodoros: number;
  due_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface UserStatsSummary {
  todayMinutes: number;
  todaySessions: number;
  weekMinutes: number;
  weekSessions: number;
  allTimeMinutes: number;
  allTimeSessions: number;
  pomodoroMinutes: number;
  voiceMinutes: number;
  dailyGoalMinutes: number;
  timezone: string;
}

export type AchievementCategory =
  | 'consistency'
  | 'milestones'
  | 'group_study'
  | 'deep_work';

export interface AchievementRow {
  achievement_id: string;
  name: string;
  description: string;
  category: AchievementCategory;
  threshold_value: number;
  xp_reward: number;
  badge_emoji: string;
  is_active: number;
}

export interface UserAchievementRow {
  user_id: string;
  achievement_id: string;
  unlocked_at: string;
  progress_value: number;
}

export interface UnlockedAchievementDetail extends AchievementRow {
  unlocked_at: string;
  progress_value: number;
}

export interface StreakRow {
  user_id: string;
  current_streak: number;
  longest_streak: number;
  last_study_date: string | null;
  freeze_tokens: number;
  last_freeze_used_date: string | null;
  updated_at: string;
}

export type LeaderboardPeriod = 'daily' | 'weekly' | 'all';
export type LeaderboardSortBy = 'hours' | 'xp';

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  username: string;
  displayName: string;
  level: number;
  totalMinutes: number;
  totalXp: number;
  sessionCount: number;
}

export interface GuildLeaderboardResult {
  entries: LeaderboardEntry[];
  totalCount: number;
  page: number;
  totalPages: number;
}

export interface UserLeaderboardRank {
  rank: number;
  totalCount: number;
  totalMinutes: number;
  totalXp: number;
  sessionCount: number;
}
