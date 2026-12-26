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
  )
  .addIntegerOption((opt) =>
    opt
      .setName('reminder_hour')
      .setDescription('Local hour (0–23) for a once-daily study reminder DM')
      .setMinValue(0)
      .setMaxValue(23),
  )
  .addBooleanOption((opt) =>
    opt
      .setName('disable_reminder')
      .setDescription('Disable your daily study reminder DM'),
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
  const reminderHour = interaction.options.getInteger('reminder_hour');
  const disableReminder = interaction.options.getBoolean('disable_reminder');

  if (reminderHour !== null && disableReminder === true) {
    await interaction.reply({
      content: 'Choose either `reminder_hour` or `disable_reminder`, not both.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  if (
    reminderHour !== null &&
    (!Number.isInteger(reminderHour) || reminderHour < 0 || reminderHour > 23)
  ) {
    await interaction.reply({
      content: '`reminder_hour` must be an integer between `0` and `23`.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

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

  const reminderHourPatch: number | null | undefined =
    disableReminder === true
      ? null
      : reminderHour !== null
        ? reminderHour
        : undefined;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const updated = await updateUserSettings(deps.db, actor.userId, {
    ...(timezone !== null ? { timezone } : {}),
    ...(notificationMode !== undefined ? { notificationMode } : {}),
    ...(dailyGoalMinutes !== null ? { dailyGoalMinutes } : {}),
    ...(publicWins !== null ? { publicWins } : {}),
    ...(reminderHourPatch !== undefined
      ? { reminderHourLocal: reminderHourPatch }
      : {}),
    username: actor.username,
    displayName: actor.displayName,
  });

  const reminderDisplay =
    updated.reminder_hour_local !== null
      ? `${String(updated.reminder_hour_local).padStart(2, '0')}:00 local`
      : 'Disabled';

  await interaction.editReply({
    content: [
      '⚙️ **Your Study Settings**',
      `• Timezone: \`${updated.timezone}\``,
      `• Notification Mode: \`${updated.notification_mode}\``,
      `• Daily Goal: **${updated.daily_goal_minutes}m**`,
      `• Public Wins: ${updated.public_wins === 1 ? 'Enabled' : 'Disabled'}`,
      `• Daily Reminder: ${reminderDisplay}`,
    ].join('\n'),
  });
}
