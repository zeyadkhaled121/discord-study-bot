import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  StringSelectMenuBuilder,
  StringSelectMenuOptionBuilder,
} from 'discord.js';
import { LIMITS, renderProgressBar, sanitizeMentionText } from '../config/constants.js';
import type {
  ActivePomodoroRow,
  GuildLeaderboardResult,
  LeaderboardPeriod,
  LeaderboardSortBy,
  PomodoroPhase,
  PomodoroStatus,
  TaskRow,
  UserLeaderboardRank,
  UserStatsSummary,
} from '../db/repositories/types.js';

export type StatsPeriod = 'summary' | 'today' | '7d' | 'all';

export interface StatsProgressionContext {
  level: number;
  totalXp: number;
  xpIntoLevel: number;
  xpRequiredForNext: number;
  currentStreak: number;
  longestStreak: number;
  freezeTokens: number;
  unlockedBadgeCount: number;
  totalBadgeCount: number;
  recentBadges: Array<{ badgeEmoji: string; name: string }>;
  comebackLine?: string | null;
}

export interface BuildLeaderboardEmbedInput {
  guildName?: string;
  period: LeaderboardPeriod;
  sortBy: LeaderboardSortBy;
  leaderboard: GuildLeaderboardResult;
  userRank: UserLeaderboardRank | null;
}

const PHASE_LABELS: Record<PomodoroPhase, string> = {
  work: 'Focus',
  short_break: 'Short Break',
  long_break: 'Long Break',
};

const STATUS_LABELS: Record<PomodoroStatus, string> = {
  running: 'Running',
  paused: 'Paused',
  completed: 'Completed',
  cancelled: 'Cancelled',
  expired_stale: 'Expired (Stale)',
};

const PHASE_COLORS: Record<PomodoroPhase, number> = {
  work: 0xe74c3c,
  short_break: 0x2ecc71,
  long_break: 0x3498db,
};

function formatRemainingSeconds(totalSeconds: number): string {
  const safe = Math.max(0, Math.floor(totalSeconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

function formatDurationMinutes(minutes: number): string {
  const safe = Math.max(0, Math.floor(minutes));
  const hrs = Math.floor(safe / 60);
  const mins = safe % 60;
  if (hrs === 0) {
    return `${mins}m`;
  }
  return `${hrs}h ${mins}m`;
}

function isTerminalStatus(status: PomodoroStatus): boolean {
  return (
    status === 'completed' ||
    status === 'cancelled' ||
    status === 'expired_stale'
  );
}

export function buildPomodoroEmbed(
  pomodoro: ActivePomodoroRow,
  usersById?: Map<string, string>,
): EmbedBuilder {
  const phaseLabel = PHASE_LABELS[pomodoro.phase];
  const statusLabel = STATUS_LABELS[pomodoro.status];
  const modeLabel = pomodoro.mode === 'group' ? 'Group Study Lobby' : 'Solo Focus';

  const embed = new EmbedBuilder()
    .setTitle(`🍅 ${modeLabel} — ${phaseLabel}`)
    .setColor(
      isTerminalStatus(pomodoro.status)
        ? 0x95a5a6
        : PHASE_COLORS[pomodoro.phase],
    );

  const sanitizedGoal = pomodoro.session_goal
    ? sanitizeMentionText(pomodoro.session_goal)
    : '';
  if (sanitizedGoal.length > 0) {
    embed.setDescription(`**Goal:** ${sanitizedGoal}`);
  }

  let timingValue: string;
  if (pomodoro.status === 'running') {
    const endsUnix = Math.floor(Date.parse(pomodoro.ends_at) / 1000);
    timingValue = Number.isFinite(endsUnix)
      ? `<t:${endsUnix}:R> (at <t:${endsUnix}:t>)`
      : 'Running';
  } else if (pomodoro.status === 'paused') {
    timingValue = `Paused (${formatRemainingSeconds(pomodoro.remaining_seconds ?? 0)} remaining)`;
  } else if (
    pomodoro.status === 'cancelled' &&
    pomodoro.remaining_seconds !== null
  ) {
    timingValue = `Cancelled (${formatRemainingSeconds(pomodoro.remaining_seconds)} remaining)`;
  } else {
    timingValue = statusLabel;
  }

  const participantIds =
    pomodoro.participants.length > 0
      ? pomodoro.participants
      : [pomodoro.host_user_id];
  const participantText = participantIds
    .map((id) => {
      const name = usersById?.get(id);
      return name ? sanitizeMentionText(name) : `<@${id}>`;
    })
    .join(', ');

  embed.addFields(
    { name: 'Status', value: statusLabel, inline: true },
    {
      name: 'Cycle',
      value: `${pomodoro.cycle_number} / ${pomodoro.total_cycles}`,
      inline: true,
    },
    { name: 'Ends', value: timingValue, inline: true },
    {
      name: 'Config',
      value: `${pomodoro.work_minutes}m focus / ${pomodoro.short_break_minutes}m short / ${pomodoro.long_break_minutes}m long`,
      inline: true,
    },
    {
      name: `Participants (${participantIds.length})`,
      value: participantText.slice(0, 1024),
      inline: false,
    },
  );

  embed.setFooter({ text: `Pomodoro #${pomodoro.pomodoro_id}` });
  return embed;
}

export function buildPomodoroActionRows(
  pomodoro: ActivePomodoroRow,
): ActionRowBuilder<ButtonBuilder>[] {
  if (pomodoro.status === 'cancelled') {
    const restoreBtn = new ButtonBuilder()
      .setCustomId(`pomo:restore:${pomodoro.pomodoro_id}`)
      .setLabel('Resume Cycle')
      .setStyle(ButtonStyle.Success);
    const eliminateBtn = new ButtonBuilder()
      .setCustomId(`pomo:eliminate:${pomodoro.pomodoro_id}`)
      .setLabel('Eliminate Forever')
      .setStyle(ButtonStyle.Danger);
    return [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        restoreBtn,
        eliminateBtn,
      ),
    ];
  }

  if (isTerminalStatus(pomodoro.status)) {
    return [];
  }

  const id = pomodoro.pomodoro_id;
  const isPaused = pomodoro.status === 'paused';

  const pauseBtn = new ButtonBuilder()
    .setCustomId(`pomo:pause:${id}`)
    .setLabel(isPaused ? 'Resume' : 'Pause')
    .setStyle(isPaused ? ButtonStyle.Success : ButtonStyle.Secondary);

  const stopBtn = new ButtonBuilder()
    .setCustomId(`pomo:stop:${id}`)
    .setLabel('Stop')
    .setStyle(ButtonStyle.Danger);

  if (pomodoro.mode === 'solo') {
    return [new ActionRowBuilder<ButtonBuilder>().addComponents(pauseBtn, stopBtn)];
  }

  const joinBtn = new ButtonBuilder()
    .setCustomId(`pomo:join:${id}`)
    .setLabel('Join')
    .setStyle(ButtonStyle.Primary);

  const leaveBtn = new ButtonBuilder()
    .setCustomId(`pomo:leave:${id}`)
    .setLabel('Leave')
    .setStyle(ButtonStyle.Secondary);

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      joinBtn,
      pauseBtn,
      leaveBtn,
      stopBtn,
    ),
  ];
}

export function buildStatsEmbed(
  stats: UserStatsSummary,
  displayName: string,
  period: StatsPeriod = 'summary',
  progression?: StatsProgressionContext,
): EmbedBuilder {
  const safeName = sanitizeMentionText(displayName || 'Student');
  const dailyBar = renderProgressBar(
    stats.todayMinutes,
    stats.dailyGoalMinutes,
    10,
  );

  const descriptionLines = [
    `**Daily Goal (${stats.dailyGoalMinutes}m):**\n\`${dailyBar}\` (${stats.todayMinutes}/${stats.dailyGoalMinutes}m)`,
  ];

  if (progression) {
    const xpBar = renderProgressBar(
      progression.xpIntoLevel,
      progression.xpRequiredForNext,
      10,
    );
    descriptionLines.push(
      `**Level ${progression.level}** (${progression.totalXp.toLocaleString('en-US')} XP):\n\`${xpBar}\` (${progression.xpIntoLevel}/${progression.xpRequiredForNext} XP)`,
    );
    if (progression.comebackLine) {
      descriptionLines.push(progression.comebackLine);
    }
  }

  const embed = new EmbedBuilder()
    .setTitle(`📊 Study Stats — ${safeName}`)
    .setColor(0x5865f2)
    .setDescription(descriptionLines.join('\n\n'));

  if (period === 'summary' || period === 'today') {
    embed.addFields({
      name: 'Today',
      value: `${formatDurationMinutes(stats.todayMinutes)} (${stats.todaySessions} sessions)`,
      inline: true,
    });
  }

  if (period === 'summary' || period === '7d') {
    embed.addFields({
      name: 'Last 7 Days',
      value: `${formatDurationMinutes(stats.weekMinutes)} (${stats.weekSessions} sessions)`,
      inline: true,
    });
  }

  if (period === 'summary' || period === 'all') {
    embed.addFields({
      name: 'All-Time',
      value: `${formatDurationMinutes(stats.allTimeMinutes)} (${stats.allTimeSessions} sessions)`,
      inline: true,
    });
  }

  embed.addFields({
    name: 'Breakdown',
    value: `🍅 Pomodoro: ${formatDurationMinutes(stats.pomodoroMinutes)} | 🎙️ Voice: ${formatDurationMinutes(stats.voiceMinutes)}`,
    inline: false,
  });

  if (progression) {
    const recentText =
      progression.recentBadges.length > 0
        ? progression.recentBadges
            .slice(0, 3)
            .map((b) => `${b.badgeEmoji} ${sanitizeMentionText(b.name)}`)
            .join(', ')
        : 'None unlocked yet';
    embed.addFields({
      name: 'Streaks & Badges',
      value: [
        `🔥 Streak: **${progression.currentStreak}d** (Best: ${progression.longestStreak}d) • 🧊 Freezes: **${progression.freezeTokens}/2**`,
        `🏅 Badges: **${progression.unlockedBadgeCount}/${progression.totalBadgeCount}** (${recentText})`,
        `🌐 TZ: \`${stats.timezone}\``,
      ].join('\n'),
      inline: false,
    });
  } else {
    embed.addFields({
      name: 'Timezone & Phase 1 XP',
      value: `TZ: \`${stats.timezone}\` • Phase 1 tracks study time only (\`xp_earned = 0\`).`,
      inline: false,
    });
  }

  return embed;
}

const LEADERBOARD_PERIOD_LABELS: Record<LeaderboardPeriod, string> = {
  daily: 'Daily',
  weekly: 'Weekly',
  all: 'All-Time',
};

const LEADERBOARD_SORT_LABELS: Record<LeaderboardSortBy, string> = {
  hours: 'Focus Hours',
  xp: 'XP',
};

function sanitizeSingleLineEmbedText(input: string): string {
  return sanitizeMentionText(
    input
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .replace(/<@!?\d+>/g, '@[user]'),
  );
}

export function buildLeaderboardEmbed(
  input: BuildLeaderboardEmbedInput,
): EmbedBuilder {
  const periodLabel = LEADERBOARD_PERIOD_LABELS[input.period];
  const sortLabel = LEADERBOARD_SORT_LABELS[input.sortBy];
  const safeGuild = input.guildName
    ? sanitizeSingleLineEmbedText(input.guildName)
    : null;
  const title = safeGuild
    ? `🏆 ${safeGuild} — ${periodLabel} Leaderboard (${sortLabel})`
    : `🏆 ${periodLabel} Study Leaderboard (${sortLabel})`;

  const embed = new EmbedBuilder().setTitle(title).setColor(0xf1c40f);

  const totalPages = Math.max(1, input.leaderboard.totalPages);
  const clampedPage = Math.min(Math.max(1, input.leaderboard.page), totalPages);

  if (
    input.leaderboard.totalCount === 0 ||
    input.leaderboard.entries.length === 0
  ) {
    embed.setDescription(
      'No study sessions logged for this period yet. Start a `/pomodoro` or join a tracked study VC to claim #1!',
    );
    embed.setFooter({
      text: 'Page 1/1 • Not ranked yet in this period',
    });
    return embed;
  }

  const lines = input.leaderboard.entries.map((entry) => {
    const rankIcon =
      entry.rank === 1
        ? '🥇'
        : entry.rank === 2
          ? '🥈'
          : entry.rank === 3
            ? '🥉'
            : `#${entry.rank}`;
    const safeName =
      sanitizeSingleLineEmbedText(
        entry.displayName || entry.username || 'Student',
      ) || 'Student';
    return `${rankIcon} **${safeName}** • Lv.${entry.level} — **${formatDurationMinutes(entry.totalMinutes)}** (${entry.totalXp.toLocaleString('en-US')} XP)`;
  });

  embed.setDescription(lines.join('\n').slice(0, 4096));

  const footerText = input.userRank
    ? `Page ${clampedPage}/${totalPages} • Your Rank: #${input.userRank.rank} (${formatDurationMinutes(input.userRank.totalMinutes)} • ${input.userRank.totalXp.toLocaleString('en-US')} XP)`
    : `Page ${clampedPage}/${totalPages} • Not ranked yet in this period`;

  embed.setFooter({ text: footerText });
  return embed;
}

export function buildTodoEmbed(
  tasks: TaskRow[],
  completedCountOverride?: number,
): EmbedBuilder {
  const openTasks = tasks.filter((t) => t.is_completed === 0);
  const completedCount =
    completedCountOverride ?? tasks.filter((t) => t.is_completed === 1).length;

  const embed = new EmbedBuilder()
    .setTitle(`📝 Study To-Do List (${openTasks.length}/${LIMITS.MAX_OPEN_TASKS} open)`)
    .setColor(0x3498db);

  if (openTasks.length === 0) {
    embed.setDescription(
      'You have no open tasks! Use `/todo add` to add a study task.',
    );
  } else {
    const lines = openTasks.slice(0, LIMITS.MAX_OPEN_TASKS).map((t, idx) => {
      const safeTitle = sanitizeMentionText(t.title);
      return `${idx + 1}. **${safeTitle}** *(est. ${t.estimated_pomodoros}🍅)*`;
    });
    embed.setDescription(lines.join('\n').slice(0, 4096));
  }

  embed.setFooter({
    text: `Completed tasks: ${completedCount} • Select a task below to mark complete`,
  });
  return embed;
}

export function buildTodoComponents(
  openTasks: TaskRow[],
): ActionRowBuilder<StringSelectMenuBuilder>[] {
  if (openTasks.length === 0) {
    return [];
  }

  const capped = openTasks.slice(0, LIMITS.MAX_OPEN_TASKS);
  const options = capped.map((task) => {
    const safeTitle = sanitizeMentionText(task.title).slice(0, 100) || 'Task';
    return new StringSelectMenuOptionBuilder()
      .setLabel(safeTitle)
      .setValue(String(task.task_id))
      .setDescription(`Est. ${task.estimated_pomodoros} pomodoro(s)`);
  });

  const select = new StringSelectMenuBuilder()
    .setCustomId('todo:toggle')
    .setPlaceholder('Mark a task as completed...')
    .setMinValues(1)
    .setMaxValues(1)
    .addOptions(options);

  return [new ActionRowBuilder<StringSelectMenuBuilder>().addComponents(select)];
}
