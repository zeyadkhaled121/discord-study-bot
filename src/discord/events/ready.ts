import type { Client, Guild } from 'discord.js';
import type { AppLogger } from '../../logging/logger.js';
import type { TimerManager } from '../../services/timerManager.js';
import type { VcTracker, VcVoiceState } from '../../services/vcTracker.js';
import { mapDiscordVoiceState } from './voiceStateUpdate.js';

export interface ReadyEventDeps {
  timerManager: TimerManager;
  vcTracker: VcTracker;
  syncCommands?: () => Promise<{ scope: 'guild' | 'global'; count: number }>;
  logger?: AppLogger;
  onGatewayReady?: () => void;
}

export function extractGuildVoiceStates(guild: Guild): VcVoiceState[] {
  const states: VcVoiceState[] = [];
  for (const vs of guild.voiceStates.cache.values()) {
    states.push(mapDiscordVoiceState(vs));
  }
  return states;
}

export async function handleReadyEvent(
  client: Client<true>,
  deps: ReadyEventDeps,
): Promise<void> {
  deps.onGatewayReady?.();

  deps.logger?.info(
    {
      botTag: client.user.tag,
      guildCount: client.guilds.cache.size,
    },
    'Discord Gateway ready',
  );

  // Run timer recovery BEFORE guild VC reconciliation so active running
  // Pomodoros are resolved and double-counting checks are accurate.
  const recovery = await deps.timerManager.rehydrateOnBoot();
  deps.logger?.info(
    { event: 'recovery', ...recovery },
    'Completed TimerManager boot rehydration',
  );

  for (const guild of client.guilds.cache.values()) {
    try {
      await deps.vcTracker.reconcileGuildOnCreate(
        guild.id,
        extractGuildVoiceStates(guild),
      );
      await deps.vcTracker.recoverIdleChecksOnBoot(guild.id);
    } catch (err) {
      deps.logger?.error(
        {
          guildId: guild.id,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed VC reconciliation for cached guild on ready',
      );
    }
  }

  if (deps.syncCommands) {
    try {
      const deployed = await deps.syncCommands();
      deps.logger?.info(
        { event: 'deploy_commands', ...deployed },
        'Synced Discord slash commands on startup',
      );
    } catch (err) {
      deps.logger?.error(
        {
          event: 'deploy_commands',
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to sync Discord slash commands on startup',
      );
    }
  }
}

export async function handleGuildCreateEvent(
  guild: Guild,
  vcTracker: VcTracker,
  logger?: AppLogger,
): Promise<void> {
  try {
    await vcTracker.reconcileGuildOnCreate(
      guild.id,
      extractGuildVoiceStates(guild),
    );
    await vcTracker.recoverIdleChecksOnBoot(guild.id);
  } catch (err) {
    logger?.error(
      {
        guildId: guild.id,
        err: err instanceof Error ? err.message : String(err),
      },
      'Failed VC reconciliation on GUILD_CREATE',
    );
  }
}
