import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { computeLocalDate, getLevelProgress } from '../../config/constants.js';
import {
  getUserAchievements,
  listAllAchievements,
} from '../../db/repositories/achievementRepo.js';
import { getUserStats } from '../../db/repositories/sessionRepo.js';
import {
  getOrInitStreak,
  previewStreakRollover,
} from '../../db/repositories/streakRepo.js';
import { ensureUser, getUser } from '../../db/repositories/userRepo.js';
import { getStatsComebackLine } from '../../services/nudgeService.js';
import { buildStatsEmbed, type StatsPeriod } from '../embeds.js';
import type { BotDeps } from './index.js';
import { extractActorNames } from './pomodoro.js';

export const statsCommandData = new SlashCommandBuilder()
  .setName('stats')
  .setDescription('View your Today, 7-day, and All-Time study statistics')
  .addStringOption((opt) =>
    opt
      .setName('period')
      .setDescription('Time range to highlight')
      .addChoices(
        { name: 'Summary (All)', value: 'summary' },
        { name: 'Today', value: 'today' },
        { name: 'Last 7 Days', value: '7d' },
        { name: 'All-Time', value: 'all' },
      ),
  );

export async function handleStatsCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const actor = extractActorNames(interaction);
  const periodRaw = interaction.options.getString('period') ?? 'summary';
  const period: StatsPeriod =
    periodRaw === 'today' || periodRaw === '7d' || periodRaw === 'all'
      ? periodRaw
      : 'summary';

  await ensureUser(deps.db, actor.userId, actor.username, actor.displayName);
  const nowMs = deps.now ? deps.now() : Date.now();
  const [stats, user, rawStreak, unlockedBadges, allBadges] = await Promise.all([
    getUserStats(deps.db, actor.userId, nowMs),
    getUser(deps.db, actor.userId),
    getOrInitStreak(deps.db, actor.userId),
    getUserAchievements(deps.db, actor.userId),
    listAllAchievements(deps.db),
  ]);

  const todayLocalDate = computeLocalDate(nowMs, stats.timezone);
  const rolledStreak = previewStreakRollover(rawStreak, todayLocalDate).streak;
  const levelProgress = getLevelProgress(user?.total_xp ?? 0);
  const comebackLine = deps.nudges
    ? deps.nudges.getStatsComebackLine({ streak: rolledStreak, todayLocalDate })
    : getStatsComebackLine({ streak: rolledStreak, todayLocalDate });

  const embed = buildStatsEmbed(stats, actor.displayName, period, {
    level: levelProgress.level,
    totalXp: user?.total_xp ?? 0,
    xpIntoLevel: levelProgress.xpIntoLevel,
    xpRequiredForNext: levelProgress.xpRequiredForNext,
    currentStreak: rolledStreak.current_streak,
    longestStreak: rolledStreak.longest_streak,
    freezeTokens: rolledStreak.freeze_tokens,
    unlockedBadgeCount: unlockedBadges.length,
    totalBadgeCount: allBadges.length,
    recentBadges: unlockedBadges.slice(0, 3).map((b) => ({
      badgeEmoji: b.badge_emoji,
      name: b.name,
    })),
    comebackLine,
  });

  await interaction.editReply({ embeds: [embed] });
}
