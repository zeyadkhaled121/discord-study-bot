import { Events } from 'discord.js';
import { HEALTH_CONSTANTS } from './config/constants.js';
import { loadDotEnvIfPresent, loadEnv } from './config/env.js';
import {
  createDbClient,
  getConsecutiveDbFailures,
  initSchema,
  pingDb,
} from './db/client.js';
import { createDiscordClient } from './discord/client.js';
import type { BotDeps } from './discord/commands/index.js';
import { deployCommands } from './discord/deployCommands.js';
import { buildPomodoroActionRows, buildPomodoroEmbed } from './discord/embeds.js';
import { handleInteractionCreate } from './discord/events/interactionCreate.js';
import {
  handleGuildCreateEvent,
  handleReadyEvent,
} from './discord/events/ready.js';
import { handleVoiceStateUpdateEvent } from './discord/events/voiceStateUpdate.js';
import { HealthcheckHeartbeat } from './health/heartbeat.js';
import { createHealthServer } from './health/server.js';
import { createLogger } from './logging/logger.js';
import { createCelebrationService } from './services/celebrationService.js';
import {
  createDiscordRestAdapter,
  createNotificationService,
} from './services/notificationService.js';
import { createNudgeService } from './services/nudgeService.js';
import { createProgressionService } from './services/progressionService.js';
import { SlidingWindowRateLimiter } from './services/rateLimiter.js';
import { createReminderService } from './services/reminderService.js';
import { createTimerManager } from './services/timerManager.js';
import { createVcTracker } from './services/vcTracker.js';
import { createVoiceAlertService } from './services/voiceAlertService.js';

async function main(): Promise<void> {
  loadDotEnvIfPresent();
  const env = loadEnv();
  const logger = createLogger({
    level: env.LOG_LEVEL,
    axiomToken: env.AXIOM_TOKEN,
    axiomDataset: env.AXIOM_DATASET,
  });

  const db = createDbClient(env.TURSO_DATABASE_URL, env.TURSO_AUTH_TOKEN);
  await initSchema(db);

  let gatewayReady = false;
  let disconnectedSinceMs: number | null = Date.now();
  let initialReadyDone = false;

  const markGatewayReady = () => {
    gatewayReady = true;
    disconnectedSinceMs = null;
  };

  const markGatewayDisconnected = () => {
    gatewayReady = false;
    if (disconnectedSinceMs === null) {
      disconnectedSinceMs = Date.now();
    }
  };

  const getGatewayDisconnectedMs = () =>
    gatewayReady || disconnectedSinceMs === null
      ? 0
      : Math.max(0, Date.now() - disconnectedSinceMs);

  const discordClient = createDiscordClient();
  const notifications = createNotificationService({
    adapter: createDiscordRestAdapter(discordClient),
    logger,
  });

  const rateLimiter = new SlidingWindowRateLimiter();
  rateLimiter.startAutoPrune();

  const voiceAlerts = createVoiceAlertService({
    client: discordClient,
    logger,
  });

  const progressionService = createProgressionService();
  const celebrationService = createCelebrationService({
    client: db,
    notifications,
    logger,
  });
  const nudgeService = createNudgeService();
  const reminderService = createReminderService({
    client: db,
    notifications,
    logger,
  });

  const timerManager = createTimerManager({
    client: db,
    notifications,
    voiceAlerts,
    progression: progressionService,
    celebrations: celebrationService,
    nudges: nudgeService,
    logger,
    onGroupPomodoroUpdated: async (pomo) => {
      if (pomo.mode === 'group' && pomo.message_id) {
        notifications.cancel(pomo.pomodoro_id);
        await notifications.editChannelMessage(
          pomo.channel_id,
          pomo.message_id,
          {
            embeds: [buildPomodoroEmbed(pomo)],
            components: buildPomodoroActionRows(pomo),
          },
        );
      }
    },
  });

  const vcTracker = createVcTracker({
    client: db,
    notifications,
    progression: progressionService,
    celebrations: celebrationService,
    nudges: nudgeService,
    logger,
  });

  const healthServer = createHealthServer({
    port: env.PORT,
    healthSecret: env.HEALTH_SECRET,
    isGatewayReady: () => gatewayReady,
    getGatewayDisconnectedMs,
    getConsecutiveDbFailures,
    getActiveTimersCount: () => timerManager.getActiveCount(),
    pingDb: () => pingDb(db),
    logger,
  });
  await healthServer.start();
  logger.info({ port: healthServer.getPort() }, 'HTTP health server listening');

  const heartbeat = new HealthcheckHeartbeat({
    pingUrl: env.HEALTHCHECK_PING_URL,
    isHealthy: () =>
      (gatewayReady ||
        getGatewayDisconnectedMs() <=
          HEALTH_CONSTANTS.GATEWAY_DISCONNECT_DEGRADED_MS) &&
      getConsecutiveDbFailures() < HEALTH_CONSTANTS.MAX_CONSECUTIVE_DB_FAILURES,
    logger,
  });

  const deps: BotDeps = {
    db,
    timerManager,
    notifications,
    rateLimiter,
    vcTracker,
    progression: progressionService,
    nudges: nudgeService,
    logger,
  };

  discordClient.once(Events.ClientReady, (readyClient) => {
    void handleReadyEvent(readyClient, {
      timerManager,
      vcTracker,
      syncCommands: () =>
        deployCommands(
          {
            DISCORD_TOKEN: env.DISCORD_TOKEN,
            DISCORD_CLIENT_ID: env.DISCORD_CLIENT_ID,
            DISCORD_GUILD_ID: env.DISCORD_GUILD_ID,
          },
          discordClient.rest,
        ),
      logger,
      onGatewayReady: markGatewayReady,
    })
      .then(() => {
        initialReadyDone = true;
        heartbeat.start();
        reminderService.start();
      })
      .catch((err) => {
        logger.error(
          { err: err instanceof Error ? err.message : String(err) },
          'Failed during ClientReady initialization',
        );
      });
  });

  discordClient.on(Events.GuildCreate, (guild) => {
    if (!initialReadyDone) {
      return;
    }
    void handleGuildCreateEvent(guild, vcTracker, logger);
  });

  discordClient.on(Events.VoiceStateUpdate, (oldState, newState) => {
    void handleVoiceStateUpdateEvent(oldState, newState, vcTracker, logger);
  });

  discordClient.on(Events.InteractionCreate, (interaction) => {
    void handleInteractionCreate(interaction, deps);
  });

  discordClient.on(Events.ShardDisconnect, () => {
    markGatewayDisconnected();
  });

  discordClient.on(Events.ShardReconnecting, () => {
    markGatewayDisconnected();
  });

  discordClient.on(Events.ShardResume, () => {
    markGatewayReady();
  });

  discordClient.on(Events.ShardReady, () => {
    markGatewayReady();
  });

  discordClient.on(Events.Error, (err) => {
    logger.error({ err: err.message }, 'Discord client error');
  });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    logger.info({ signal }, 'Graceful shutdown initiated');

    heartbeat.stop();
    reminderService.stop();
    vcTracker.stop();
    timerManager.stop();
    rateLimiter.stopAutoPrune();
    voiceAlerts.stop();
    await notifications.flushAll();
    discordClient.destroy();
    await healthServer.stop().catch(() => {});
    db.close();
    await logger.stop();
  };

  process.once('SIGINT', () => {
    void shutdown('SIGINT').finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    void shutdown('SIGTERM').finally(() => process.exit(0));
  });

  await discordClient.login(env.DISCORD_TOKEN);
}

main().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
