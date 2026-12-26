import type { VoiceState } from 'discord.js';
import type { AppLogger } from '../../logging/logger.js';
import type { VcTracker, VcVoiceState } from '../../services/vcTracker.js';

export function mapDiscordVoiceState(state: VoiceState): VcVoiceState {
  const user = state.member?.user ?? state.client.users.cache.get(state.id);
  const username = user?.username ?? 'Student';
  const displayName =
    state.member?.displayName ?? user?.globalName ?? username;

  return {
    guildId: state.guild.id,
    userId: state.id,
    username,
    displayName,
    isBot: Boolean(
      user?.bot || (state.client?.user != null && state.id === state.client.user.id),
    ),
    channelId: state.channelId ?? null,
    channelType: state.channel?.type ?? null,
    afkChannelId: state.guild.afkChannelId ?? null,
    selfDeaf: Boolean(state.selfDeaf),
    serverDeaf: Boolean(state.serverDeaf),
    selfMute: Boolean(state.selfMute),
    suppress: Boolean(state.suppress),
  };
}

export async function handleVoiceStateUpdateEvent(
  oldState: VoiceState,
  newState: VoiceState,
  vcTracker: VcTracker,
  logger?: AppLogger,
): Promise<void> {
  try {
    const mappedOld = mapDiscordVoiceState(oldState);
    const mappedNew = mapDiscordVoiceState(newState);
    await vcTracker.handleVoiceStateUpdate(mappedOld, mappedNew);
  } catch (err) {
    logger?.error(
      {
        guildId: newState.guild.id,
        userId: newState.id,
        err: err instanceof Error ? err.message : String(err),
      },
      'Error handling VOICE_STATE_UPDATE',
    );
  }
}
