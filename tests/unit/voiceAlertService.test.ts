import { readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ChannelType,
  PermissionsBitField,
  type Client,
  type Guild,
} from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VOICE_ALERT_CONSTANTS } from '../../src/config/constants.js';
import type { AppLogger } from '../../src/logging/logger.js';

const voiceMocks = vi.hoisted(() => {
  class MockEmitter {
    private readonly listeners = new Map<string, Array<(...args: any[]) => void>>();

    on(event: string, fn: (...args: any[]) => void): this {
      const list = this.listeners.get(event) ?? [];
      list.push(fn);
      this.listeners.set(event, list);
      return this;
    }

    off(event: string, fn: (...args: any[]) => void): this {
      const list = this.listeners.get(event);
      if (!list) return this;
      this.listeners.set(
        event,
        list.filter((l) => l !== fn),
      );
      return this;
    }

    emit(event: string, ...args: any[]): boolean {
      const list = [...(this.listeners.get(event) ?? [])];
      for (const fn of list) {
        fn(...args);
      }
      return list.length > 0;
    }

    listenerCount(event: string): number {
      return (this.listeners.get(event) ?? []).length;
    }
  }

  const state = {
    connections: [] as Array<MockVoiceConnection>,
    players: [] as Array<MockAudioPlayer>,
    streams: [] as Array<NodeJS.EventEmitter & { destroyed: boolean; destroy: ReturnType<typeof vi.fn> }>,
    joinVoiceChannelImpl: null as null | ((opts: unknown) => MockVoiceConnection),
    entersStateImpl: null as
      | null
      | ((connection: unknown, status: string, signal?: AbortSignal) => Promise<void>),
    playerWaiters: [] as Array<() => void>,
  };

  class MockVoiceConnection extends MockEmitter {
    state: { status: string } = { status: 'signalling' };
    destroy = vi.fn(() => {
      this.state = { status: 'destroyed' };
    });
    subscribe = vi.fn((player: MockAudioPlayer) => ({
      connection: this,
      player,
      unsubscribe: vi.fn(),
    }));
  }

  class MockAudioPlayer extends MockEmitter {
    state: { status: string } = { status: 'idle' };
    play = vi.fn();
    stop = vi.fn((_force?: boolean) => {
      this.state = { status: 'idle' };
      return true;
    });
  }

  const joinVoiceChannel = vi.fn((opts: unknown) => {
    if (state.joinVoiceChannelImpl) {
      return state.joinVoiceChannelImpl(opts);
    }
    const conn = new MockVoiceConnection();
    state.connections.push(conn);
    return conn;
  });

  const entersState = vi.fn(
    async (connection: MockVoiceConnection, status: string, signal?: AbortSignal) => {
      if (state.entersStateImpl) {
        return state.entersStateImpl(connection, status, signal);
      }
      connection.state = { status };
    },
  );

  const createAudioPlayer = vi.fn(() => {
    const player = new MockAudioPlayer();
    state.players.push(player);
    while (state.playerWaiters.length > 0) {
      state.playerWaiters.shift()?.();
    }
    return player;
  });

  const createAudioResource = vi.fn((stream: NodeJS.EventEmitter & { destroyed: boolean; destroy: ReturnType<typeof vi.fn> }) => {
    if (stream && typeof stream.destroy === 'function') {
      vi.spyOn(stream, 'destroy');
    }
    state.streams.push(stream);
    return { stream };
  });

  return {
    state,
    MockVoiceConnection,
    MockAudioPlayer,
    joinVoiceChannel,
    entersState,
    createAudioPlayer,
    createAudioResource,
  };
});

vi.mock('@discordjs/voice', () => ({
  AudioPlayerStatus: {
    Idle: 'idle',
    Buffering: 'buffering',
    Paused: 'paused',
    Playing: 'playing',
    AutoPaused: 'autopaused',
  },
  NoSubscriberBehavior: {
    Stop: 'stop',
    Pause: 'pause',
    Play: 'play',
  },
  StreamType: {
    OggOpus: 'ogg/opus',
  },
  VoiceConnectionStatus: {
    Signalling: 'signalling',
    Connecting: 'connecting',
    Ready: 'ready',
    Disconnected: 'disconnected',
    Destroyed: 'destroyed',
  },
  joinVoiceChannel: voiceMocks.joinVoiceChannel,
  entersState: voiceMocks.entersState,
  createAudioPlayer: voiceMocks.createAudioPlayer,
  createAudioResource: voiceMocks.createAudioResource,
}));

import {
  AudioPlayerStatus,
  VoiceConnectionStatus,
} from '@discordjs/voice';
import {
  VoiceAlertService,
  createDiscordVoiceTransport,
  createVoiceAlertService,
  resolveTargetVoiceChannel,
  type VoiceTransport,
  type VoiceTransportPlayParams,
} from '../../src/services/voiceAlertService.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const BELL_ASSET_PATH = join(REPO_ROOT, 'assets', 'bell.ogg');

interface MockVoiceStateInput {
  id: string;
  channelId: string | null;
  bot?: boolean;
  cachedMemberBot?: boolean;
}

interface MockChannelInput {
  id: string;
  type?: ChannelType;
  userLimit?: number;
  permissions?: bigint[];
}

function createMockLogger(): AppLogger {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    stop: vi.fn(async () => {}),
  } as unknown as AppLogger;
}

function createMockGuild(opts: {
  id?: string;
  afkChannelId?: string | null;
  channels?: MockChannelInput[];
  voiceStates?: MockVoiceStateInput[];
  botId?: string;
  hasMe?: boolean;
  fetchMeResult?: { id: string } | null | Error;
  defaultPermissions?: bigint[];
}): Guild {
  const guildId = opts.id ?? 'guild-1';
  const botId = opts.botId ?? 'bot-1';
  const meMember = opts.hasMe === false ? null : { id: botId };

  const defaultPerms = opts.defaultPermissions ?? [
    PermissionsBitField.Flags.ViewChannel,
    PermissionsBitField.Flags.Connect,
    PermissionsBitField.Flags.Speak,
  ];

  const channelsCache = new Map<string, unknown>();
  for (const ch of opts.channels ?? []) {
    const perms = new PermissionsBitField(ch.permissions ?? defaultPerms);
    channelsCache.set(ch.id, {
      id: ch.id,
      type: ch.type ?? ChannelType.GuildVoice,
      userLimit: ch.userLimit ?? 0,
      permissionsFor: vi.fn((member: unknown) => (member ? perms : null)),
    });
  }

  const voiceStatesCache = new Map<string, unknown>();
  for (const vs of opts.voiceStates ?? []) {
    voiceStatesCache.set(vs.id, {
      id: vs.id,
      channelId: vs.channelId,
      member:
        vs.cachedMemberBot !== undefined
          ? { user: { bot: vs.cachedMemberBot } }
          : vs.bot !== undefined
            ? { user: { bot: vs.bot } }
            : undefined,
    });
  }

  const fetchMe = vi.fn(async () => {
    if (opts.fetchMeResult instanceof Error) {
      throw opts.fetchMeResult;
    }
    return opts.fetchMeResult ?? { id: botId };
  });

  return {
    id: guildId,
    afkChannelId: opts.afkChannelId ?? null,
    voiceAdapterCreator: vi.fn(),
    channels: { cache: channelsCache },
    voiceStates: { cache: voiceStatesCache },
    members: {
      me: meMember,
      fetchMe,
    },
  } as unknown as Guild;
}

function createMockClient(opts: {
  botId?: string;
  guilds?: Guild[];
  cachedUsers?: Array<{ id: string; bot: boolean }>;
}): Client {
  const guildCache = new Map<string, Guild>();
  for (const guild of opts.guilds ?? []) {
    guildCache.set(guild.id, guild);
  }
  const userCache = new Map<string, { id: string; bot: boolean }>();
  for (const u of opts.cachedUsers ?? []) {
    userCache.set(u.id, u);
  }

  return {
    user: { id: opts.botId ?? 'bot-1' },
    guilds: { cache: guildCache },
    users: { cache: userCache },
  } as unknown as Client;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitForPlayerCreated(): Promise<void> {
  if (voiceMocks.state.players.length > 0) {
    return;
  }
  await new Promise<void>((resolve) => {
    voiceMocks.state.playerWaiters.push(resolve);
  });
  // Allow the synchronous remainder of play() after createAudioPlayer() to register listeners/timers
  await Promise.resolve();
}

describe('VoiceAlertService unit tests', () => {
  beforeEach(() => {
    voiceMocks.state.connections.length = 0;
    voiceMocks.state.players.length = 0;
    voiceMocks.state.streams.length = 0;
    voiceMocks.state.playerWaiters.length = 0;
    voiceMocks.state.joinVoiceChannelImpl = null;
    voiceMocks.state.entersStateImpl = null;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('resolveTargetVoiceChannel', () => {
    it('resolves solo participant VC and falls back to hostUserId when participantIds is empty', async () => {
      const guild = createMockGuild({
        channels: [{ id: 'vc-1' }],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });

      await expect(
        resolveTargetVoiceChannel({
          guild,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBe('vc-1');

      await expect(
        resolveTargetVoiceChannel({
          guild,
          participantIds: [],
          hostUserId: 'u1',
        }),
      ).resolves.toBe('vc-1');
    });

    it('uses majority vote for group sessions and breaks ties by host VC then lowest channel ID', async () => {
      // Majority vote: vc-2 has 2 votes vs vc-1 has 1 vote
      const majorityGuild = createMockGuild({
        channels: [{ id: 'vc-1' }, { id: 'vc-2' }],
        voiceStates: [
          { id: 'host', channelId: 'vc-1' },
          { id: 'u2', channelId: 'vc-2' },
          { id: 'u3', channelId: 'vc-2' },
        ],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: majorityGuild,
          participantIds: ['host', 'u2', 'u3'],
          hostUserId: 'host',
        }),
      ).resolves.toBe('vc-2');

      // Tie-break to host VC (even though 'vc-1' < 'vc-2')
      const hostTieGuild = createMockGuild({
        channels: [{ id: 'vc-1' }, { id: 'vc-2' }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'host', channelId: 'vc-2' },
        ],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: hostTieGuild,
          participantIds: ['u1', 'host'],
          hostUserId: 'host',
        }),
      ).resolves.toBe('vc-2');

      // Tie-break to lowest channel ID when host is not in any tied channel
      const idTieGuild = createMockGuild({
        channels: [{ id: 'vc-10' }, { id: 'vc-20' }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-20' },
          { id: 'u2', channelId: 'vc-10' },
          { id: 'host', channelId: null },
        ],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: idTieGuild,
          participantIds: ['host', 'u1', 'u2'],
          hostUserId: 'host',
        }),
      ).resolves.toBe('vc-10');
    });

    it('excludes AFK channels, Stage channels, and returns null when no participant is in an eligible VC', async () => {
      const guild = createMockGuild({
        afkChannelId: 'vc-afk',
        channels: [
          { id: 'vc-afk', type: ChannelType.GuildVoice },
          { id: 'vc-stage', type: ChannelType.GuildStageVoice },
          { id: 'vc-study', type: ChannelType.GuildVoice },
        ],
        voiceStates: [
          { id: 'u-afk', channelId: 'vc-afk' },
          { id: 'u-stage', channelId: 'vc-stage' },
          { id: 'u-none', channelId: null },
        ],
      });

      await expect(
        resolveTargetVoiceChannel({
          guild,
          participantIds: ['u-afk', 'u-stage', 'u-none', 'u-missing'],
          hostUserId: 'u-afk',
        }),
      ).resolves.toBeNull();
    });

    it.each([
      {
        label: 'missing ViewChannel',
        permissions: [
          PermissionsBitField.Flags.Connect,
          PermissionsBitField.Flags.Speak,
        ],
      },
      {
        label: 'missing Connect',
        permissions: [
          PermissionsBitField.Flags.ViewChannel,
          PermissionsBitField.Flags.Speak,
        ],
      },
      {
        label: 'missing Speak',
        permissions: [
          PermissionsBitField.Flags.ViewChannel,
          PermissionsBitField.Flags.Connect,
        ],
      },
    ])('returns null when bot is $label', async ({ permissions }) => {
      const guild = createMockGuild({
        channels: [{ id: 'vc-1', permissions }],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });

      await expect(
        resolveTargetVoiceChannel({
          guild,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBeNull();
    });

    it('falls back to guild.members.fetchMe() when guild.members.me is null', async () => {
      const guildSuccess = createMockGuild({
        hasMe: false,
        fetchMeResult: { id: 'bot-1' },
        channels: [{ id: 'vc-1' }],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: guildSuccess,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBe('vc-1');
      expect(guildSuccess.members.fetchMe).toHaveBeenCalledTimes(1);

      const guildFail = createMockGuild({
        hasMe: false,
        fetchMeResult: new Error('Missing Access'),
        channels: [{ id: 'vc-1' }],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: guildFail,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBeNull();
    });

    it('enforces channel userLimit via voiceStates.cache and allows MoveMembers or Administrator bypass', async () => {
      // 2 occupants >= userLimit 2 -> blocked
      const fullGuild = createMockGuild({
        channels: [{ id: 'vc-1', userLimit: 2 }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'u2', channelId: 'vc-1' },
        ],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: fullGuild,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBeNull();

      // 1 human + bot itself in voiceStates.cache with userLimit 2 -> allowed (1 < 2)
      const roomGuild = createMockGuild({
        botId: 'bot-1',
        channels: [{ id: 'vc-1', userLimit: 2 }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'bot-1', channelId: 'vc-1' },
        ],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: roomGuild,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBe('vc-1');

      // Full channel bypassed with MoveMembers
      const moveBypassGuild = createMockGuild({
        channels: [
          {
            id: 'vc-1',
            userLimit: 1,
            permissions: [
              PermissionsBitField.Flags.ViewChannel,
              PermissionsBitField.Flags.Connect,
              PermissionsBitField.Flags.Speak,
              PermissionsBitField.Flags.MoveMembers,
            ],
          },
        ],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: moveBypassGuild,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBe('vc-1');

      // Full channel bypassed with Administrator
      const adminBypassGuild = createMockGuild({
        channels: [
          {
            id: 'vc-1',
            userLimit: 1,
            permissions: [PermissionsBitField.Flags.Administrator],
          },
        ],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });
      await expect(
        resolveTargetVoiceChannel({
          guild: adminBypassGuild,
          participantIds: ['u1'],
          hostUserId: 'u1',
        }),
      ).resolves.toBe('vc-1');
    });
  });

  describe('createDiscordVoiceTransport', () => {
    it('enforces exact 5s cutoff started on Playing, ignores AutoPaused->Playing reset, and cleans up only own listeners', async () => {
      vi.useFakeTimers();
      const logger = createMockLogger();
      const transport = createDiscordVoiceTransport(logger);
      const guild = createMockGuild({ channels: [{ id: 'vc-1' }] });
      const controller = new AbortController();

      // Pre-register internal library listeners to confirm removeAllListeners() is NOT called
      const internalConnListener = vi.fn();
      const internalPlayerListener = vi.fn();
      voiceMocks.state.joinVoiceChannelImpl = () => {
        const conn = new voiceMocks.MockVoiceConnection();
        conn.on('stateChange', internalConnListener);
        voiceMocks.state.connections.push(conn);
        return conn;
      };

      const playPromise = transport.play({
        guild,
        channelId: 'vc-1',
        audioPath: BELL_ASSET_PATH,
        durationMs: 5_000,
        connectTimeoutMs: 10_000,
        signal: controller.signal,
      });

      // Wait for async access + entersState
      await waitForPlayerCreated();

      const conn = voiceMocks.state.connections[0]!;
      const player = voiceMocks.state.players[0]!;
      const stream = voiceMocks.state.streams[0]!;
      player.on('stateChange', internalPlayerListener);
      const subscription = conn.subscribe.mock.results[0]!.value;

      let resolved = false;
      void playPromise.then(() => {
        resolved = true;
      });

      // Enter Playing at t=0
      player.state = { status: AudioPlayerStatus.Playing };
      player.emit('stateChange', { status: AudioPlayerStatus.Buffering }, player.state);

      await vi.advanceTimersByTimeAsync(3_000);
      expect(resolved).toBe(false);

      // AutoPaused -> Playing at t=3000ms must NOT reset the 5000ms cutoff timer
      player.state = { status: AudioPlayerStatus.AutoPaused };
      player.emit('stateChange', { status: AudioPlayerStatus.Playing }, player.state);
      player.state = { status: AudioPlayerStatus.Playing };
      player.emit('stateChange', { status: AudioPlayerStatus.AutoPaused }, player.state);

      await vi.advanceTimersByTimeAsync(1_999);
      expect(resolved).toBe(false);

      // At t=5000ms, cutoff fires
      await vi.advanceTimersByTimeAsync(1);
      await playPromise;
      expect(resolved).toBe(true);

      // Teardown assertions
      expect(player.stop).toHaveBeenCalledWith(true);
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      expect(conn.destroy).toHaveBeenCalledTimes(1);
      expect(stream.destroy).toHaveBeenCalledTimes(1);
      expect(conn.listenerCount('stateChange')).toBe(1);
      expect(player.listenerCount('stateChange')).toBe(1);
      expect(conn.listenerCount('error')).toBe(0);
      expect(player.listenerCount('error')).toBe(0);
      expect(stream.listenerCount('error')).toBe(0);
    });

    it('settles early on AudioPlayerStatus.Idle and cleans up timers and connection', async () => {
      vi.useFakeTimers();
      const transport = createDiscordVoiceTransport(createMockLogger());
      const guild = createMockGuild({ channels: [{ id: 'vc-1' }] });
      const controller = new AbortController();

      const playPromise = transport.play({
        guild,
        channelId: 'vc-1',
        audioPath: BELL_ASSET_PATH,
        durationMs: 5_000,
        connectTimeoutMs: 10_000,
        signal: controller.signal,
      });

      await waitForPlayerCreated();

      const conn = voiceMocks.state.connections[0]!;
      const player = voiceMocks.state.players[0]!;

      player.state = { status: AudioPlayerStatus.Playing };
      player.emit('stateChange', { status: AudioPlayerStatus.Buffering }, player.state);

      await vi.advanceTimersByTimeAsync(1_200);
      player.state = { status: AudioPlayerStatus.Idle };
      player.emit('stateChange', { status: AudioPlayerStatus.Playing }, player.state);

      await playPromise;
      expect(player.stop).toHaveBeenCalledWith(true);
      expect(conn.destroy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it('settles via outer failsafe timer when player never enters Playing or Idle', async () => {
      vi.useFakeTimers();
      const logger = createMockLogger();
      const transport = createDiscordVoiceTransport(logger);
      const guild = createMockGuild({ channels: [{ id: 'vc-1' }] });
      const controller = new AbortController();

      const playPromise = transport.play({
        guild,
        channelId: 'vc-1',
        audioPath: BELL_ASSET_PATH,
        durationMs: 5_000,
        connectTimeoutMs: 10_000,
        signal: controller.signal,
      });

      await waitForPlayerCreated();

      let settled = false;
      void playPromise.then(() => {
        settled = true;
      });

      const totalFailsafeMs =
        5_000 + VOICE_ALERT_CONSTANTS.PLAYBACK_FAILSAFE_BUFFER_MS;
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(totalFailsafeMs - 1);
      expect(logger.warn).not.toHaveBeenCalled();
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await playPromise;
      expect(settled).toBe(true);
      expect(logger.warn).toHaveBeenCalled();
      expect(voiceMocks.state.connections[0]!.destroy).toHaveBeenCalledTimes(1);
    });

    it.each([
      { trigger: 'playerError' },
      { trigger: 'connectionError' },
      { trigger: 'streamError' },
      { trigger: 'connectionDisconnected' },
      { trigger: 'connectionDestroyed' },
      { trigger: 'abortSignal' },
    ])('cleans up cleanly on $trigger', async ({ trigger }) => {
      vi.useFakeTimers();
      const logger = createMockLogger();
      const transport = createDiscordVoiceTransport(logger);
      const guild = createMockGuild({ channels: [{ id: 'vc-1' }] });
      const controller = new AbortController();

      const playPromise = transport.play({
        guild,
        channelId: 'vc-1',
        audioPath: BELL_ASSET_PATH,
        durationMs: 5_000,
        connectTimeoutMs: 10_000,
        signal: controller.signal,
      });

      await waitForPlayerCreated();

      const conn = voiceMocks.state.connections[0]!;
      const player = voiceMocks.state.players[0]!;
      const stream = voiceMocks.state.streams[0]!;

      if (trigger === 'playerError') {
        player.emit('error', new Error('player failed'));
      } else if (trigger === 'connectionError') {
        conn.emit('error', new Error('socket failed'));
      } else if (trigger === 'streamError') {
        stream.emit('error', new Error('stream failed'));
      } else if (trigger === 'connectionDisconnected') {
        conn.state = { status: VoiceConnectionStatus.Disconnected };
        conn.emit('stateChange', { status: VoiceConnectionStatus.Ready }, conn.state);
      } else if (trigger === 'connectionDestroyed') {
        conn.state = { status: VoiceConnectionStatus.Destroyed };
        conn.emit('stateChange', { status: VoiceConnectionStatus.Ready }, conn.state);
      } else if (trigger === 'abortSignal') {
        controller.abort();
      }

      await playPromise;

      expect(player.stop).toHaveBeenCalledWith(true);
      expect(stream.destroy).toHaveBeenCalledTimes(1);
      if (trigger === 'connectionDestroyed') {
        expect(conn.destroy).not.toHaveBeenCalled();
      } else {
        expect(conn.destroy).toHaveBeenCalledTimes(1);
      }
      expect(vi.getTimerCount()).toBe(0);
    });

    it('cleans up connection if AbortSignal fires during entersState handshake', async () => {
      const transport = createDiscordVoiceTransport(createMockLogger());
      const guild = createMockGuild({ channels: [{ id: 'vc-1' }] });
      const controller = new AbortController();

      voiceMocks.state.entersStateImpl = (_conn, _status, signal) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener(
            'abort',
            () => reject(new Error('Aborted')),
            { once: true },
          );
        });

      const playPromise = transport.play({
        guild,
        channelId: 'vc-1',
        audioPath: BELL_ASSET_PATH,
        durationMs: 5_000,
        connectTimeoutMs: 10_000,
        signal: controller.signal,
      });

      await vi.waitFor(() => {
        expect(voiceMocks.state.connections).toHaveLength(1);
      });

      controller.abort();
      await playPromise;

      expect(voiceMocks.state.connections[0]!.destroy).toHaveBeenCalledTimes(1);
      expect(voiceMocks.state.players).toHaveLength(0);
    });

    it('skips joining VC cleanly when audio file is missing or unreadable', async () => {
      const logger = createMockLogger();
      const transport = createDiscordVoiceTransport(logger);
      const guild = createMockGuild({ channels: [{ id: 'vc-1' }] });
      const missingPath = join(tmpdir(), `missing-bell-${Date.now()}.ogg`);

      await expect(
        transport.play({
          guild,
          channelId: 'vc-1',
          audioPath: missingPath,
          durationMs: 5_000,
          connectTimeoutMs: 10_000,
          signal: new AbortController().signal,
        }),
      ).resolves.toBeUndefined();

      expect(voiceMocks.joinVoiceChannel).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });
  });

  describe('VoiceAlertService queueing, dedup, re-verification & shutdown', () => {
    it('serializes alerts per guild while executing different guilds in parallel', async () => {
      const g1 = createMockGuild({
        id: 'g1',
        channels: [{ id: 'vc-1a' }, { id: 'vc-1b' }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1a' },
          { id: 'u2', channelId: 'vc-1b' },
        ],
      });
      const g2 = createMockGuild({
        id: 'g2',
        channels: [{ id: 'vc-2a' }],
        voiceStates: [{ id: 'u3', channelId: 'vc-2a' }],
      });
      const client = createMockClient({ guilds: [g1, g2] });

      const deferreds = new Map<string, ReturnType<typeof createDeferred>>();
      const events: string[] = [];
      const transport: VoiceTransport = {
        play: vi.fn(async ({ channelId }) => {
          events.push(`start:${channelId}`);
          const d = createDeferred();
          deferreds.set(channelId, d);
          await d.promise;
          events.push(`end:${channelId}`);
        }),
      };

      const service = createVoiceAlertService({ client, transport });

      const p1a = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'work_complete',
      });
      const p1b = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u2'],
        hostUserId: 'u2',
        reason: 'break_complete',
      });
      const p2a = service.enqueuePomodoroAlert({
        guildId: 'g2',
        participantIds: ['u3'],
        hostUserId: 'u3',
        reason: 'pomodoro_complete',
      });

      await vi.waitFor(() => {
        expect(events).toContain('start:vc-1a');
        expect(events).toContain('start:vc-2a');
      });

      // vc-1b must wait for vc-1a, while vc-2a runs in parallel
      expect(events).not.toContain('start:vc-1b');

      deferreds.get('vc-2a')!.resolve();
      await p2a;
      expect(events).toContain('end:vc-2a');
      expect(events).not.toContain('start:vc-1b');

      deferreds.get('vc-1a')!.resolve();
      await vi.waitFor(() => {
        expect(events).toContain('start:vc-1b');
      });
      deferreds.get('vc-1b')!.resolve();
      await Promise.all([p1a, p1b]);

      expect(events.indexOf('end:vc-1a')).toBeLessThan(
        events.indexOf('start:vc-1b'),
      );
    });

    it('deduplicates same-channel alerts within 6s window and evicts expired entries', async () => {
      let nowMs = 1_000_000;
      const guild = createMockGuild({
        id: 'g1',
        channels: [{ id: 'vc-1' }],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });
      const client = createMockClient({ guilds: [guild] });
      const transport: VoiceTransport = {
        play: vi.fn(async () => {}),
      };

      const service = createVoiceAlertService({
        client,
        transport,
        now: () => nowMs,
      });

      await service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'work_complete',
      });
      expect(transport.play).toHaveBeenCalledTimes(1);

      // Within 6s window -> skipped
      nowMs += 5_999;
      await service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'break_complete',
      });
      expect(transport.play).toHaveBeenCalledTimes(1);

      // At >= 6s -> allowed again
      nowMs += 1;
      await service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'pomodoro_complete',
      });
      expect(transport.play).toHaveBeenCalledTimes(2);
    });

    it('caps pending queue per guild at 3 items and drops excess requests', async () => {
      const guild = createMockGuild({
        id: 'g1',
        channels: [
          { id: 'vc-1' },
          { id: 'vc-2' },
          { id: 'vc-3' },
          { id: 'vc-4' },
          { id: 'vc-5' },
        ],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'u2', channelId: 'vc-2' },
          { id: 'u3', channelId: 'vc-3' },
          { id: 'u4', channelId: 'vc-4' },
          { id: 'u5', channelId: 'vc-5' },
        ],
      });
      const client = createMockClient({ guilds: [guild] });
      const logger = createMockLogger();

      const firstPlay = createDeferred();
      const playedChannels: string[] = [];
      const transport: VoiceTransport = {
        play: vi.fn(async ({ channelId }) => {
          playedChannels.push(channelId);
          if (channelId === 'vc-1') {
            await firstPlay.promise;
          }
        }),
      };

      const service = createVoiceAlertService({
        client,
        logger,
        transport,
      });

      const p1 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'work_complete',
      });
      await vi.waitFor(() => {
        expect(playedChannels).toEqual(['vc-1']);
      });

      // Queue 3 pending items (vc-2, vc-3, vc-4) -> accepted
      const p2 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u2'],
        hostUserId: 'u2',
        reason: 'work_complete',
      });
      const p3 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u3'],
        hostUserId: 'u3',
        reason: 'work_complete',
      });
      const p4 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u4'],
        hostUserId: 'u4',
        reason: 'work_complete',
      });

      // Allow pre-queue async resolveTargetVoiceChannel ticks to settle
      await Promise.resolve();
      await Promise.resolve();

      // 4th pending item (vc-5) exceeds MAX_QUEUE_PER_GUILD (3) -> dropped
      const p5 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u5'],
        hostUserId: 'u5',
        reason: 'work_complete',
      });

      await p5;
      expect(logger.warn).toHaveBeenCalled();

      firstPlay.resolve();
      await Promise.all([p1, p2, p3, p4]);

      expect(playedChannels).toEqual(['vc-1', 'vc-2', 'vc-3', 'vc-4']);
    });

    it('re-verifies resolved channel and human occupants before joining queued items (ignoring bots)', async () => {
      const guild = createMockGuild({
        id: 'g1',
        botId: 'bot-self',
        channels: [{ id: 'vc-1' }, { id: 'vc-2' }, { id: 'vc-3' }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'u2', channelId: 'vc-2' },
          { id: 'u3', channelId: 'vc-3' },
        ],
      });
      const client = createMockClient({
        botId: 'bot-self',
        guilds: [guild],
        cachedUsers: [{ id: 'cached-bot', bot: true }],
      });

      const firstPlay = createDeferred();
      const played: string[] = [];
      const transport: VoiceTransport = {
        play: vi.fn(async ({ channelId }) => {
          played.push(channelId);
          if (channelId === 'vc-1') {
            await firstPlay.promise;
          }
        }),
      };

      const service = createVoiceAlertService({ client, transport });

      const p1 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'work_complete',
      });
      await vi.waitFor(() => {
        expect(played).toEqual(['vc-1']);
      });

      const p2 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u2'],
        hostUserId: 'u2',
        reason: 'work_complete',
      });
      const p3 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u3'],
        hostUserId: 'u3',
        reason: 'work_complete',
      });

      await Promise.resolve();
      await Promise.resolve();

      // While vc-1 is playing:
      // - vc-2 becomes empty (u2 moved to vc-3, so vc-2 must NOT switch to vc-3 and must be skipped)
      const vsCache = guild.voiceStates.cache as unknown as Map<string, unknown>;
      vsCache.set('u2', { id: 'u2', channelId: null });
      // - vc-3 loses human u3 and only has bots left (cached-bot from client.users.cache + bot-self)
      vsCache.delete('u3');
      vsCache.set('cached-bot', { id: 'cached-bot', channelId: 'vc-3' });
      vsCache.set('bot-self', { id: 'bot-self', channelId: 'vc-3' });

      firstPlay.resolve();
      await Promise.all([p1, p2, p3]);

      expect(played).toEqual(['vc-1']);
    });

    it('recovers from transport failures and continues processing subsequent queued alerts', async () => {
      const guild = createMockGuild({
        id: 'g1',
        channels: [{ id: 'vc-1' }, { id: 'vc-2' }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'u2', channelId: 'vc-2' },
        ],
      });
      const client = createMockClient({ guilds: [guild] });
      const logger = createMockLogger();

      const played: string[] = [];
      const transport: VoiceTransport = {
        play: vi.fn(async ({ channelId }) => {
          played.push(channelId);
          if (channelId === 'vc-1') {
            throw new Error('simulated transport crash');
          }
        }),
      };

      const service = createVoiceAlertService({ client, logger, transport });

      await Promise.all([
        service.enqueuePomodoroAlert({
          guildId: 'g1',
          participantIds: ['u1'],
          hostUserId: 'u1',
          reason: 'work_complete',
        }),
        service.enqueuePomodoroAlert({
          guildId: 'g1',
          participantIds: ['u2'],
          hostUserId: 'u2',
          reason: 'break_complete',
        }),
      ]);

      expect(played).toEqual(['vc-1', 'vc-2']);
      expect(logger.warn).toHaveBeenCalled();
    });

    it('handles missing audioPath cleanly inside VoiceAlertService without crashing queue', async () => {
      const guild = createMockGuild({
        id: 'g1',
        channels: [{ id: 'vc-1' }],
        voiceStates: [{ id: 'u1', channelId: 'vc-1' }],
      });
      const client = createMockClient({ guilds: [guild] });
      const logger = createMockLogger();

      const service = new VoiceAlertService({
        client,
        logger,
        audioPath: join(tmpdir(), `missing-bell-service-${Date.now()}.ogg`),
      });

      await expect(
        service.enqueuePomodoroAlert({
          guildId: 'g1',
          participantIds: ['u1'],
          hostUserId: 'u1',
          reason: 'work_complete',
        }),
      ).resolves.toBeUndefined();

      expect(voiceMocks.joinVoiceChannel).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalled();
    });

    it('stop() aborts active playback, clears queued items, and ignores subsequent requests', async () => {
      const guild = createMockGuild({
        id: 'g1',
        channels: [{ id: 'vc-1' }, { id: 'vc-2' }],
        voiceStates: [
          { id: 'u1', channelId: 'vc-1' },
          { id: 'u2', channelId: 'vc-2' },
        ],
      });
      const client = createMockClient({ guilds: [guild] });

      const activeStarted = createDeferred();
      let observedSignal: AbortSignal | null = null;
      const transport: VoiceTransport = {
        play: vi.fn(
          ({ signal }: VoiceTransportPlayParams) =>
            new Promise<void>((resolve) => {
              observedSignal = signal;
              activeStarted.resolve();
              if (signal.aborted) {
                resolve();
                return;
              }
              signal.addEventListener('abort', () => resolve(), { once: true });
            }),
        ),
      };

      const service = createVoiceAlertService({ client, transport });

      const p1 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u1'],
        hostUserId: 'u1',
        reason: 'work_complete',
      });
      await activeStarted.promise;

      const p2 = service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u2'],
        hostUserId: 'u2',
        reason: 'break_complete',
      });
      await Promise.resolve();

      service.stop();
      await Promise.all([p1, p2]);

      expect(observedSignal?.aborted).toBe(true);
      expect(transport.play).toHaveBeenCalledTimes(1);

      // Post-stop enqueue is ignored
      await service.enqueuePomodoroAlert({
        guildId: 'g1',
        participantIds: ['u2'],
        hostUserId: 'u2',
        reason: 'pomodoro_complete',
      });
      expect(transport.play).toHaveBeenCalledTimes(1);
    });
  });

  describe('assets/bell.ogg binary asset verification', () => {
    it('exists, has ~40-60 KB size, starts with OggS, and contains OpusHead', async () => {
      const info = await stat(BELL_ASSET_PATH);
      expect(info.isFile()).toBe(true);
      expect(info.size).toBeGreaterThanOrEqual(40_000);
      expect(info.size).toBeLessThanOrEqual(65_000);

      const buf = await readFile(BELL_ASSET_PATH);
      expect(buf.subarray(0, 4).toString('ascii')).toBe('OggS');
      expect(buf.includes(Buffer.from('OpusHead', 'ascii'))).toBe(true);
    });
  });
});
