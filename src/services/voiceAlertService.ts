import {
  constants as fsConstants,
  createReadStream,
  type ReadStream,
} from 'node:fs';
import { access } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  AudioPlayerStatus,
  NoSubscriberBehavior,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type AudioPlayerError,
  type AudioPlayerState,
  type PlayerSubscription,
  type VoiceConnection,
  type VoiceConnectionState,
} from '@discordjs/voice';
import {
  ChannelType,
  PermissionFlagsBits,
  type Client,
  type Guild,
  type VoiceState,
} from 'discord.js';
import { VOICE_ALERT_CONSTANTS } from '../config/constants.js';
import type { AppLogger } from '../logging/logger.js';

export type VoiceAlertReason =
  | 'work_complete'
  | 'break_complete'
  | 'pomodoro_complete';

export interface VoiceAlertRequest {
  guildId: string;
  participantIds: string[];
  hostUserId: string;
  reason: VoiceAlertReason;
  pomodoroId?: number;
}

export interface VoiceAlertPort {
  enqueuePomodoroAlert(request: VoiceAlertRequest): Promise<void>;
  stop(): void;
}

export interface VoiceTransportPlayParams {
  guild: Guild;
  channelId: string;
  audioPath: string;
  durationMs: number;
  connectTimeoutMs: number;
  signal: AbortSignal;
}

export interface VoiceTransport {
  play(params: VoiceTransportPlayParams): Promise<void>;
}

export interface VoiceAlertServiceOptions {
  client: Client;
  logger?: AppLogger;
  transport?: VoiceTransport;
  audioPath?: string;
  now?: () => number;
  bellDurationMs?: number;
  connectTimeoutMs?: number;
  dedupWindowMs?: number;
  maxQueuePerGuild?: number;
}

interface QueuedVoiceAlert {
  request: VoiceAlertRequest;
  channelId: string;
  resolve: () => void;
}

interface GuildQueueState {
  active: boolean;
  abortController: AbortController | null;
  queue: QueuedVoiceAlert[];
}

const DEFAULT_AUDIO_PATH = fileURLToPath(
  new URL('../../assets/bell.ogg', import.meta.url),
);

async function canJoinAndSpeakInVoiceChannel(
  guild: Guild,
  channelId: string,
  logger?: AppLogger,
): Promise<boolean> {
  if (guild.afkChannelId !== null && channelId === guild.afkChannelId) {
    return false;
  }

  const channel = guild.channels.cache.get(channelId);
  if (!channel || channel.type !== ChannelType.GuildVoice) {
    return false;
  }

  const me =
    guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
  if (!me) {
    logger?.warn(
      { guildId: guild.id, channelId },
      'Skipping voice alert: bot guild member unavailable',
    );
    return false;
  }

  const perms = channel.permissionsFor(me);
  if (!perms) {
    logger?.warn(
      { guildId: guild.id, channelId },
      'Skipping voice alert: unable to resolve channel permissions',
    );
    return false;
  }

  const missingPermissions: string[] = [];
  if (!perms.has(PermissionFlagsBits.ViewChannel)) {
    missingPermissions.push('ViewChannel');
  }
  if (!perms.has(PermissionFlagsBits.Connect)) {
    missingPermissions.push('Connect');
  }
  if (!perms.has(PermissionFlagsBits.Speak)) {
    missingPermissions.push('Speak');
  }

  if (missingPermissions.length > 0) {
    logger?.warn(
      { guildId: guild.id, channelId, missingPermissions },
      'Skipping voice alert: missing ViewChannel, Connect, or Speak permission',
    );
    return false;
  }

  if (typeof channel.userLimit === 'number' && channel.userLimit > 0) {
    const canBypassLimit =
      perms.has(PermissionFlagsBits.Administrator) ||
      perms.has(PermissionFlagsBits.MoveMembers);

    if (!canBypassLimit) {
      let occupantCount = 0;
      for (const vs of guild.voiceStates.cache.values()) {
        if (vs.channelId === channelId && vs.id !== me.id) {
          occupantCount += 1;
        }
      }
      if (occupantCount >= channel.userLimit) {
        logger?.warn(
          {
            guildId: guild.id,
            channelId,
            occupantCount,
            userLimit: channel.userLimit,
          },
          'Skipping voice alert: voice channel is at userLimit',
        );
        return false;
      }
    }
  }

  return true;
}

export async function resolveTargetVoiceChannel(params: {
  guild: Guild;
  participantIds: string[];
  hostUserId: string;
  logger?: AppLogger;
}): Promise<string | null> {
  const { guild, participantIds, hostUserId, logger } = params;

  const uniqueParticipants = Array.from(
    new Set(participantIds.filter((id) => id.length > 0)),
  );
  const targetUserIds =
    uniqueParticipants.length > 0 ? uniqueParticipants : [hostUserId];

  const voteCounts = new Map<string, number>();

  for (const uid of targetUserIds) {
    const vs = guild.voiceStates.cache.get(uid);
    const channelId = vs?.channelId ?? null;
    if (!channelId) {
      continue;
    }
    if (guild.afkChannelId !== null && channelId === guild.afkChannelId) {
      continue;
    }
    const channel = guild.channels.cache.get(channelId);
    if (!channel || channel.type !== ChannelType.GuildVoice) {
      continue;
    }
    voteCounts.set(channelId, (voteCounts.get(channelId) ?? 0) + 1);
  }

  if (voteCounts.size === 0) {
    logger?.info(
      {
        guildId: guild.id,
        participantCount: targetUserIds.length,
        cachedVoiceStates: guild.voiceStates.cache.size,
      },
      'Skipping voice alert: no eligible participant found in a standard voice channel',
    );
    return null;
  }

  let maxVotes = 0;
  for (const count of voteCounts.values()) {
    if (count > maxVotes) {
      maxVotes = count;
    }
  }

  const tiedChannels: string[] = [];
  for (const [channelId, count] of voteCounts.entries()) {
    if (count === maxVotes) {
      tiedChannels.push(channelId);
    }
  }

  let winningChannelId: string;
  if (tiedChannels.length === 1) {
    winningChannelId = tiedChannels[0]!;
  } else {
    const hostChannelId =
      guild.voiceStates.cache.get(hostUserId)?.channelId ?? null;
    if (hostChannelId !== null && tiedChannels.includes(hostChannelId)) {
      winningChannelId = hostChannelId;
    } else {
      tiedChannels.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      winningChannelId = tiedChannels[0]!;
    }
  }

  const allowed = await canJoinAndSpeakInVoiceChannel(
    guild,
    winningChannelId,
    logger,
  );
  return allowed ? winningChannelId : null;
}

export function createDiscordVoiceTransport(logger?: AppLogger): VoiceTransport {
  return {
    async play(params: VoiceTransportPlayParams): Promise<void> {
      const { guild, channelId, audioPath, durationMs, connectTimeoutMs, signal } =
        params;

      if (signal.aborted) {
        return;
      }

      try {
        await access(audioPath, fsConstants.R_OK);
      } catch (err) {
        logger?.warn(
          {
            guildId: guild.id,
            channelId,
            audioPath,
            err: err instanceof Error ? err.message : String(err),
          },
          'Voice alert audio file missing or unreadable; skipping voice join',
        );
        return;
      }

      if (signal.aborted) {
        return;
      }

      let connection: VoiceConnection | null = null;
      let player: AudioPlayer | null = null;
      let stream: ReadStream | null = null;
      let subscription: PlayerSubscription | undefined;
      let playbackTimer: ReturnType<typeof setTimeout> | null = null;
      let failsafeTimer: ReturnType<typeof setTimeout> | null = null;

      let onConnectionError: ((err: Error) => void) | null = null;
      let onPlayerError: ((err: AudioPlayerError) => void) | null = null;
      let onStreamError: ((err: Error) => void) | null = null;
      let onPlayerStateChange:
        | ((oldState: AudioPlayerState, newState: AudioPlayerState) => void)
        | null = null;
      let onConnectionStateChange:
        | ((oldState: VoiceConnectionState, newState: VoiceConnectionState) => void)
        | null = null;
      let onAbort: (() => void) | null = null;

      let settled = false;
      let settlePlayback: (() => void) | null = null;
      let endReason = 'unknown';
      const triggerSettle = (reason = 'unknown') => {
        if (settled) {
          return;
        }
        settled = true;
        endReason = reason;
        settlePlayback?.();
      };

      const waitForDaveSettle = async (
        conn: VoiceConnection,
        abortSignal: AbortSignal,
      ): Promise<{
        encryptionMode?: string;
        daveProtocolVersion?: number;
        daveReady?: boolean;
      }> => {
        const readNetInfo = () => {
          const netState = (
            conn.state as unknown as {
              networking?: {
                state?: {
                  connectionData?: { encryptionMode?: string };
                  dave?: {
                    protocolVersion?: number;
                    session?: { ready?: boolean };
                  };
                };
              };
            }
          ).networking?.state;
          return {
            encryptionMode: netState?.connectionData?.encryptionMode,
            daveProtocolVersion: netState?.dave?.protocolVersion,
            daveReady: netState?.dave?.session?.ready,
          };
        };

        const deadlineMs = Date.now() + 1_500;
        let info = readNetInfo();
        while (
          !abortSignal.aborted &&
          conn.state.status === VoiceConnectionStatus.Ready &&
          (info.daveProtocolVersion ?? 0) > 0 &&
          !info.daveReady &&
          Date.now() < deadlineMs
        ) {
          await new Promise<void>((r) => {
            const onCancel = () => {
              clearTimeout(t);
              r();
            };
            const t = setTimeout(() => {
              abortSignal.removeEventListener('abort', onCancel);
              r();
            }, 50);
            abortSignal.addEventListener('abort', onCancel, { once: true });
          });
          info = readNetInfo();
        }
        return info;
      };

      try {
        logger?.info(
          { guildId: guild.id, channelId, durationMs },
          'Joining voice channel for bell alert',
        );

        connection = joinVoiceChannel({
          channelId,
          guildId: guild.id,
          adapterCreator: guild.voiceAdapterCreator,
          selfDeaf: true,
          selfMute: false,
        });

        onConnectionError = (err: Error) => {
          logger?.warn(
            {
              guildId: guild.id,
              channelId,
              err: err.message,
            },
            'Voice connection error during alert playback',
          );
          triggerSettle('connection_error');
        };
        connection.on('error', onConnectionError);

        await entersState(
          connection,
          VoiceConnectionStatus.Ready,
          AbortSignal.any([signal, AbortSignal.timeout(connectTimeoutMs)]),
        );

        if (signal.aborted || settled) {
          return;
        }

        const netInfo = await waitForDaveSettle(connection, signal);
        logger?.info(
          {
            guildId: guild.id,
            channelId,
            encryptionMode: netInfo.encryptionMode ?? 'unknown',
            daveProtocolVersion: netInfo.daveProtocolVersion ?? 0,
            daveReady: Boolean(netInfo.daveReady),
          },
          'Voice connection ready for bell alert',
        );

        if (signal.aborted || settled) {
          return;
        }

        player = createAudioPlayer({
          behaviors: {
            noSubscriber: NoSubscriberBehavior.Stop,
          },
        });

        onPlayerError = (err: AudioPlayerError) => {
          logger?.warn(
            {
              guildId: guild.id,
              channelId,
              err: err.message,
            },
            'Audio player error during voice alert playback',
          );
          triggerSettle('player_error');
        };
        player.on('error', onPlayerError);

        stream = createReadStream(audioPath);

        onStreamError = (err: Error) => {
          logger?.warn(
            {
              guildId: guild.id,
              channelId,
              audioPath,
              err: err.message,
            },
            'Audio stream error during voice alert playback',
          );
          triggerSettle('stream_error');
        };
        stream.on('error', onStreamError);

        const resource = createAudioResource(stream, {
          inputType: StreamType.OggOpus,
          inlineVolume: false,
        });

        await new Promise<void>((resolve) => {
          settlePlayback = resolve;

          if (settled || signal.aborted) {
            settled = true;
            resolve();
            return;
          }

          onAbort = () => {
            triggerSettle('aborted');
          };
          signal.addEventListener('abort', onAbort, { once: true });

          onConnectionStateChange = (_oldState, newState) => {
            if (
              newState.status === VoiceConnectionStatus.Disconnected ||
              newState.status === VoiceConnectionStatus.Destroyed
            ) {
              triggerSettle(`connection_${newState.status}`);
            }
          };
          connection!.on('stateChange', onConnectionStateChange);

          if (
            connection!.state.status === VoiceConnectionStatus.Disconnected ||
            connection!.state.status === VoiceConnectionStatus.Destroyed
          ) {
            triggerSettle(`connection_${connection!.state.status}`);
            return;
          }

          onPlayerStateChange = (_oldState, newState) => {
            if (newState.status === AudioPlayerStatus.Playing) {
              logger?.info(
                { guildId: guild.id, channelId, durationMs },
                'Voice bell alert playback started',
              );
              if (playbackTimer === null) {
                playbackTimer = setTimeout(() => {
                  triggerSettle('duration_complete');
                }, durationMs);
              }
            } else if (newState.status === AudioPlayerStatus.Idle) {
              triggerSettle('audio_idle');
            }
          };
          player!.on('stateChange', onPlayerStateChange);

          failsafeTimer = setTimeout(() => {
            logger?.warn(
              {
                guildId: guild.id,
                channelId,
                durationMs,
              },
              'Voice alert playback failsafe timer triggered',
            );
            triggerSettle('failsafe_timeout');
          }, durationMs + VOICE_ALERT_CONSTANTS.PLAYBACK_FAILSAFE_BUFFER_MS);

          subscription = connection!.subscribe(player!);
          player!.play(resource);
        });

        logger?.info(
          { guildId: guild.id, channelId, endReason },
          'Voice bell alert finished; disconnecting',
        );
      } catch (err) {
        if (!signal.aborted) {
          logger?.warn(
            {
              guildId: guild.id,
              channelId,
              connectionStatus: connection?.state.status ?? 'none',
              err: err instanceof Error ? err.message : String(err),
            },
            'Voice alert playback failed',
          );
        }
      } finally {
        settled = true;

        if (playbackTimer !== null) {
          clearTimeout(playbackTimer);
          playbackTimer = null;
        }
        if (failsafeTimer !== null) {
          clearTimeout(failsafeTimer);
          failsafeTimer = null;
        }

        if (player && onPlayerStateChange) {
          player.off('stateChange', onPlayerStateChange);
        }
        if (player && onPlayerError) {
          player.off('error', onPlayerError);
        }
        if (connection && onConnectionStateChange) {
          connection.off('stateChange', onConnectionStateChange);
        }
        if (connection && onConnectionError) {
          connection.off('error', onConnectionError);
        }
        if (stream && onStreamError) {
          stream.off('error', onStreamError);
        }
        if (onAbort) {
          signal.removeEventListener('abort', onAbort);
        }

        if (stream && !stream.destroyed) {
          stream.destroy();
        }

        player?.stop(true);
        subscription?.unsubscribe();

        if (
          connection &&
          connection.state.status !== VoiceConnectionStatus.Destroyed
        ) {
          connection.destroy();
        }
      }
    },
  };
}

export class VoiceAlertService implements VoiceAlertPort {
  private readonly client: Client;
  private readonly logger?: AppLogger;
  private readonly transport: VoiceTransport;
  private readonly audioPath: string;
  private readonly now: () => number;
  private readonly bellDurationMs: number;
  private readonly connectTimeoutMs: number;
  private readonly dedupWindowMs: number;
  private readonly maxQueuePerGuild: number;

  private readonly dedupMap = new Map<string, number>();
  private readonly guildQueues = new Map<string, GuildQueueState>();
  private stopped = false;

  constructor(options: VoiceAlertServiceOptions) {
    this.client = options.client;
    this.logger = options.logger;
    this.transport =
      options.transport ?? createDiscordVoiceTransport(options.logger);
    this.audioPath = options.audioPath ?? DEFAULT_AUDIO_PATH;
    this.now = options.now ?? (() => Date.now());
    this.bellDurationMs =
      options.bellDurationMs ?? VOICE_ALERT_CONSTANTS.BELL_DURATION_MS;
    this.connectTimeoutMs =
      options.connectTimeoutMs ?? VOICE_ALERT_CONSTANTS.CONNECT_TIMEOUT_MS;
    this.dedupWindowMs =
      options.dedupWindowMs ?? VOICE_ALERT_CONSTANTS.DEDUP_WINDOW_MS;
    this.maxQueuePerGuild =
      options.maxQueuePerGuild ?? VOICE_ALERT_CONSTANTS.MAX_QUEUE_PER_GUILD;
  }

  private evictExpiredDedup(currentMs: number): void {
    for (const [key, ts] of this.dedupMap.entries()) {
      if (currentMs - ts >= this.dedupWindowMs) {
        this.dedupMap.delete(key);
      }
    }
  }

  private hasHumanOccupant(guild: Guild, channelId: string): boolean {
    const botUserId = this.client.user?.id ?? null;
    for (const vs of guild.voiceStates.cache.values()) {
      if (vs.channelId !== channelId) {
        continue;
      }
      const user = vs.member?.user ?? this.client.users.cache.get(vs.id);
      const isBot = Boolean(
        user?.bot || (botUserId !== null && vs.id === botUserId),
      );
      if (!isBot) {
        return true;
      }
    }
    return false;
  }

  async enqueuePomodoroAlert(request: VoiceAlertRequest): Promise<void> {
    if (this.stopped) {
      return;
    }

    this.evictExpiredDedup(this.now());

    const guild = this.client.guilds.cache.get(request.guildId);
    if (!guild) {
      return;
    }

    const channelId = await resolveTargetVoiceChannel({
      guild,
      participantIds: request.participantIds,
      hostUserId: request.hostUserId,
      logger: this.logger,
    });

    if (!channelId || this.stopped) {
      return;
    }

    const currentMs = this.now();
    this.evictExpiredDedup(currentMs);

    const dedupKey = `${request.guildId}:${channelId}`;
    const lastAlertAtMs = this.dedupMap.get(dedupKey);
    if (
      lastAlertAtMs !== undefined &&
      currentMs - lastAlertAtMs < this.dedupWindowMs
    ) {
      this.logger?.debug(
        {
          guildId: request.guildId,
          channelId,
          reason: request.reason,
          pomodoroId: request.pomodoroId,
        },
        'Skipping duplicate voice alert within dedup window',
      );
      return;
    }

    let state = this.guildQueues.get(request.guildId);
    if (!state) {
      state = {
        active: false,
        abortController: null,
        queue: [],
      };
      this.guildQueues.set(request.guildId, state);
    }

    if (state.queue.length >= this.maxQueuePerGuild) {
      this.logger?.warn(
        {
          guildId: request.guildId,
          channelId,
          queueLength: state.queue.length,
          maxQueuePerGuild: this.maxQueuePerGuild,
        },
        'Dropping voice alert: per-guild queue cap reached',
      );
      return;
    }

    this.dedupMap.set(dedupKey, currentMs);

    let resolveItem!: () => void;
    const itemDone = new Promise<void>((resolve) => {
      resolveItem = resolve;
    });

    state.queue.push({
      request,
      channelId,
      resolve: resolveItem,
    });

    if (!state.active) {
      void this.processGuildQueue(request.guildId, state);
    }

    await itemDone;
  }

  private async processGuildQueue(
    guildId: string,
    state: GuildQueueState,
  ): Promise<void> {
    if (state.active) {
      return;
    }
    state.active = true;

    try {
      while (!this.stopped && state.queue.length > 0) {
        const item = state.queue.shift()!;
        try {
          if (this.stopped) {
            break;
          }

          const guild = this.client.guilds.cache.get(guildId);
          if (!guild) {
            continue;
          }

          const stillEligible = await canJoinAndSpeakInVoiceChannel(
            guild,
            item.channelId,
            this.logger,
          );
          if (!stillEligible || this.stopped) {
            continue;
          }

          if (!this.hasHumanOccupant(guild, item.channelId)) {
            this.logger?.debug(
              {
                guildId,
                channelId: item.channelId,
                pomodoroId: item.request.pomodoroId,
              },
              'Skipping voice alert: no human occupant remains in channel',
            );
            continue;
          }

          const abortController = new AbortController();
          state.abortController = abortController;

          await this.transport.play({
            guild,
            channelId: item.channelId,
            audioPath: this.audioPath,
            durationMs: this.bellDurationMs,
            connectTimeoutMs: this.connectTimeoutMs,
            signal: abortController.signal,
          });
        } catch (err) {
          this.logger?.warn(
            {
              guildId,
              channelId: item.channelId,
              reason: item.request.reason,
              pomodoroId: item.request.pomodoroId,
              err: err instanceof Error ? err.message : String(err),
            },
            'Voice alert transport failed',
          );
        } finally {
          state.abortController = null;
          item.resolve();
        }
      }
    } finally {
      state.active = false;
      state.abortController = null;
      while (state.queue.length > 0) {
        const remaining = state.queue.shift();
        remaining?.resolve();
      }
      if (this.guildQueues.get(guildId) === state) {
        this.guildQueues.delete(guildId);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.dedupMap.clear();

    for (const state of this.guildQueues.values()) {
      const pending = state.queue.splice(0);
      for (const item of pending) {
        item.resolve();
      }
      state.abortController?.abort();
    }
    this.guildQueues.clear();
  }
}

export function createVoiceAlertService(
  options: VoiceAlertServiceOptions,
): VoiceAlertService {
  return new VoiceAlertService(options);
}
