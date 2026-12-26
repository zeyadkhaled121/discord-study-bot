import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { LEADERBOARD_CONSTANTS } from '../../config/constants.js';
import { getGuildSettings } from '../../db/repositories/guildRepo.js';
import {
  getGuildLeaderboard,
  getGuildUserLeaderboardRank,
} from '../../db/repositories/sessionRepo.js';
import type {
  LeaderboardPeriod,
  LeaderboardSortBy,
} from '../../db/repositories/types.js';
import { ensureUser } from '../../db/repositories/userRepo.js';
import { buildLeaderboardEmbed } from '../embeds.js';
import type { BotDeps } from './index.js';
import { extractActorNames } from './pomodoro.js';

export const leaderboardCommandData = new SlashCommandBuilder()
  .setName('leaderboard')
  .setDescription('View server study rankings by focus hours or XP')
  .setDMPermission(false)
  .addStringOption((opt) =>
    opt
      .setName('period')
      .setDescription('Ranking timeframe (default: Weekly)')
      .addChoices(
        { name: 'Daily', value: 'daily' },
        { name: 'Weekly', value: 'weekly' },
        { name: 'All-Time', value: 'all' },
      ),
  )
  .addStringOption((opt) =>
    opt
      .setName('sort_by')
      .setDescription('Metric to rank by (default: Focus Hours)')
      .addChoices(
        { name: 'Focus Hours', value: 'hours' },
        { name: 'XP', value: 'xp' },
      ),
  )
  .addIntegerOption((opt) =>
    opt
      .setName('page')
      .setDescription('Page number (default: 1)')
      .setMinValue(1),
  );

export async function handleLeaderboardCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  if (!interaction.guildId) {
    await interaction.reply({
      content: '`/leaderboard` can only be used inside a server.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const guildSettings = await getGuildSettings(deps.db, interaction.guildId);
  const isEphemeral = guildSettings.leaderboard_public === 0;
  await interaction.deferReply(
    isEphemeral ? { flags: MessageFlags.Ephemeral } : undefined,
  );

  const actor = extractActorNames(interaction);
  await ensureUser(deps.db, actor.userId, actor.username, actor.displayName);

  const periodRaw = interaction.options.getString('period') ?? 'weekly';
  const period: LeaderboardPeriod =
    periodRaw === 'daily' || periodRaw === 'weekly' || periodRaw === 'all'
      ? periodRaw
      : 'weekly';

  const sortByRaw = interaction.options.getString('sort_by') ?? 'hours';
  const sortBy: LeaderboardSortBy = sortByRaw === 'xp' ? 'xp' : 'hours';

  const requestedPageRaw = interaction.options.getInteger('page') ?? 1;
  const requestedPage = Math.max(1, Math.floor(requestedPageRaw));
  const nowMs = deps.now ? deps.now() : Date.now();

  const leaderboard = await getGuildLeaderboard(deps.db, {
    guildId: interaction.guildId,
    period,
    sortBy,
    page: requestedPage,
    pageSize: LEADERBOARD_CONSTANTS.PAGE_SIZE,
    nowMs,
  });

  const userRank = await getGuildUserLeaderboardRank(deps.db, {
    guildId: interaction.guildId,
    userId: actor.userId,
    period,
    sortBy,
    nowMs,
  });

  const guildName =
    interaction.guild && typeof interaction.guild.name === 'string'
      ? interaction.guild.name
      : undefined;

  const embed = buildLeaderboardEmbed({
    guildName,
    period,
    sortBy,
    leaderboard,
    userRank,
  });

  await interaction.editReply({ embeds: [embed] });
}
