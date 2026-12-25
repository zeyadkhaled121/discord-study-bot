import {
  MessageFlags,
  SlashCommandBuilder,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import { isValidTimezone, LIMITS } from '../../config/constants.js';
import type { NotificationMode } from '../../db/repositories/types.js';
import { updateUserSettings } from '../../db/repositories/userRepo.js';
import type { BotDeps } from './index.js';
import { extractActorNames } from './pomodoro.js';

export const settingsCommandData = new SlashCommandBuilder()
  .setName('settings')
  .setDescription('Configure your timezone, notifications, and daily study goal')
  .addStringOption((opt) =>
    opt
      .setName('timezone')
      .setDescription('Your IANA timezone (e.g. America/New_York, Asia/Tokyo, UTC)')
      .setAutocomplete(true),
  )
  .addStringOption((opt) =>
    opt
      .setName('notification_mode')
      .setDescription('Where to receive Pomodoro completion alerts')
      .addChoices(
        { name: 'Direct Message (with channel fallback)', value: 'dm' },
        { name: 'Channel Ping', value: 'channel' },
        { name: 'Silent (No Ping)', value: 'silent' },
      ),
  )
  .addIntegerOption((opt) =>
    opt
      .setName('daily_goal_minutes')
      .setDescription('Daily study goal in minutes (10–720)')
      .setMinValue(LIMITS.MIN_DAILY_GOAL_MIN)
      .setMaxValue(LIMITS.MAX_DAILY_GOAL_MIN),
  )
  .addBooleanOption((opt) =>
    opt
      .setName('public_wins')
      .setDescription('Opt in to celebrating milestones in #study-wins'),
  );

let cachedTimezones: string[] | null = null;

function getSupportedTimezones(): string[] {
  if (cachedTimezones) {
    return cachedTimezones;
  }
  const zones = Intl.supportedValuesOf('timeZone');
  if (!zones.includes('UTC')) {
    cachedTimezones = ['UTC', ...zones];
  } else {
    cachedTimezones = zones;
  }
  return cachedTimezones;
}

export async function handleSettingsAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  const focused = interaction.options.getFocused(true);
  if (focused.name !== 'timezone') {
    await interaction.respond([]);
    return;
  }

  const query = focused.value.trim().toLowerCase();
  const zones = getSupportedTimezones();
  const matches = (
    query.length === 0
      ? zones
      : zones.filter((tz) => tz.toLowerCase().includes(query))
  )
    .slice(0, 25)
    .map((tz) => ({ name: tz, value: tz }));

  await interaction.respond(matches);
}

export async function handleSettingsCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  const actor = extractActorNames(interaction);
  const timezone = interaction.options.getString('timezone');
  const notificationModeRaw = interaction.options.getString('notification_mode');
  const dailyGoalMinutes = interaction.options.getInteger('daily_goal_minutes');
  const publicWins = interaction.options.getBoolean('public_wins');

  if (timezone !== null && !isValidTimezone(timezone)) {
    await interaction.reply({
      content: `Invalid IANA timezone \`${timezone}\`. Use autocomplete to choose a valid timezone (e.g., \`America/New_York\` or \`UTC\`).`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    dailyGoalMinutes !== null &&
    (!Number.isInteger(dailyGoalMinutes) ||
      dailyGoalMinutes < LIMITS.MIN_DAILY_GOAL_MIN ||
      dailyGoalMinutes > LIMITS.MAX_DAILY_GOAL_MIN)
  ) {
    await interaction.reply({
      content: `\`daily_goal_minutes\` must be between ${LIMITS.MIN_DAILY_GOAL_MIN} and ${LIMITS.MAX_DAILY_GOAL_MIN}.`,
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  let notificationMode: NotificationMode | undefined;
  if (notificationModeRaw !== null) {
    if (
      notificationModeRaw !== 'dm' &&
      notificationModeRaw !== 'channel' &&
      notificationModeRaw !== 'silent'
    ) {
      await interaction.reply({
        content: 'Invalid `notification_mode`. Choose `dm`, `channel`, or `silent`.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }
    notificationMode = notificationModeRaw;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const updated = await updateUserSettings(deps.db, actor.userId, {
    ...(timezone !== null ? { timezone } : {}),
    ...(notificationMode !== undefined ? { notificationMode } : {}),
    ...(dailyGoalMinutes !== null ? { dailyGoalMinutes } : {}),
    ...(publicWins !== null ? { publicWins } : {}),
    username: actor.username,
    displayName: actor.displayName,
  });

  await interaction.editReply({
    content: [
      '⚙️ **Your Study Settings**',
      `• Timezone: \`${updated.timezone}\``,
      `• Notification Mode: \`${updated.notification_mode}\``,
      `• Daily Goal: **${updated.daily_goal_minutes}m**`,
      `• Public Wins: ${updated.public_wins === 1 ? 'Enabled' : 'Disabled'}`,
    ].join('\n'),
  });
}
