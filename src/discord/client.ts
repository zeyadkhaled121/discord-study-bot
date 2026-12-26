import { Client, GatewayIntentBits, Options } from 'discord.js';

export const BOT_INVITE_PERMISSIONS = '274881137664';

export function createDiscordClient(): Client {
  return new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildVoiceStates,
    ],
    allowedMentions: {
      parse: [],
    },
    makeCache: Options.cacheWithLimits({
      ...Options.DefaultMakeCacheSettings,
      GuildMemberManager: {
        maxSize: 0,
        keepOverLimit: (member) => member.id === member.client.user?.id,
      },
      UserManager: 200,
      MessageManager: 25,
      PresenceManager: 0,
      ReactionManager: 0,
      ThreadManager: 0,
      StageInstanceManager: 0,
      GuildEmojiManager: 0,
      GuildStickerManager: 0,
      GuildInviteManager: 0,
      GuildScheduledEventManager: 0,
    }),
    sweepers: {
      ...Options.DefaultSweeperSettings,
      messages: {
        interval: 1_800,
        lifetime: 900,
      },
      users: {
        interval: 3_600,
        filter: () => (user) => user.id !== user.client.user?.id,
      },
    },
  });
}
