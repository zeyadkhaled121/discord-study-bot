import type { Client as DbClient } from '@libsql/client';
import {
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
} from 'discord.js';
import type { AppLogger } from '../../logging/logger.js';
import type { NotificationService } from '../../services/notificationService.js';
import type { NudgeService } from '../../services/nudgeService.js';
import type { ProgressionService } from '../../services/progressionService.js';
import type { SlidingWindowRateLimiter } from '../../services/rateLimiter.js';
import type { TimerManager } from '../../services/timerManager.js';
import type { VcTracker } from '../../services/vcTracker.js';
import {
  handleLeaderboardCommand,
  leaderboardCommandData,
} from './leaderboard.js';
import {
  handlePomodoroCommand,
  pomodoroCommandData,
} from './pomodoro.js';
import {
  handleSettingsAutocomplete,
  handleSettingsCommand,
  settingsCommandData,
} from './settings.js';
import { handleSetupCommand, setupCommandData } from './setup.js';
import { handleStatsCommand, statsCommandData } from './stats.js';
import { handleTodoCommand, todoCommandData } from './todo.js';

export interface BotDeps {
  db: DbClient;
  timerManager: TimerManager;
  notifications: NotificationService;
  rateLimiter: SlidingWindowRateLimiter;
  vcTracker?: VcTracker;
  progression?: ProgressionService;
  nudges?: NudgeService;
  logger?: AppLogger;
  now?: () => number;
}

export const commandBuilders = [
  pomodoroCommandData,
  setupCommandData,
  todoCommandData,
  statsCommandData,
  settingsCommandData,
  leaderboardCommandData,
] as const;

export async function handleChatInputCommand(
  interaction: ChatInputCommandInteraction,
  deps: BotDeps,
): Promise<void> {
  switch (interaction.commandName) {
    case 'pomodoro':
      await handlePomodoroCommand(interaction, deps);
      return;
    case 'setup':
      await handleSetupCommand(interaction, deps);
      return;
    case 'todo':
      await handleTodoCommand(interaction, deps);
      return;
    case 'stats':
      await handleStatsCommand(interaction, deps);
      return;
    case 'settings':
      await handleSettingsCommand(interaction, deps);
      return;
    case 'leaderboard':
      await handleLeaderboardCommand(interaction, deps);
      return;
    default:
      await interaction.reply({
        content: `Unknown command: \`${interaction.commandName}\`.`,
        flags: MessageFlags.Ephemeral,
      });
  }
}

export async function handleAutocomplete(
  interaction: AutocompleteInteraction,
): Promise<void> {
  if (interaction.commandName === 'settings') {
    await handleSettingsAutocomplete(interaction);
    return;
  }
  await interaction.respond([]);
}

export {
  pomodoroCommandData,
  handlePomodoroCommand,
  setupCommandData,
  handleSetupCommand,
  todoCommandData,
  handleTodoCommand,
  statsCommandData,
  handleStatsCommand,
  settingsCommandData,
  handleSettingsCommand,
  handleSettingsAutocomplete,
  leaderboardCommandData,
  handleLeaderboardCommand,
};
