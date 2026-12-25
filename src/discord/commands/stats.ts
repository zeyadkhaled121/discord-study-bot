import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { getUserStats } from '../../db/repositories/sessionRepo.js';
import { ensureUser } from '../../db/repositories/userRepo.js';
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
  const stats = await getUserStats(deps.db, actor.userId, nowMs);

  const embed = buildStatsEmbed(stats, actor.displayName, period);
  await interaction.editReply({ embeds: [embed] });
}
