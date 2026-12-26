import { Routes, type Client } from 'discord.js';
import { TIMER_CONSTANTS } from '../config/constants.js';
import type { NotificationMode } from '../db/repositories/types.js';
import type { AppLogger } from '../logging/logger.js';

export interface AllowedMentionsPayload {
  parse: string[];
  users?: string[];
}

export interface MessagePayload {
  content?: string;
  embeds?: unknown[];
  components?: unknown[];
  allowed_mentions?: AllowedMentionsPayload;
}

export type MessageEditPayload = MessagePayload;

export interface DiscordRestAdapter {
  sendDm(userId: string, payload: MessagePayload): Promise<void>;
  sendChannelMessage(channelId: string, payload: MessagePayload): Promise<void>;
  editChannelMessage(
    channelId: string,
    messageId: string,
    payload: MessageEditPayload,
  ): Promise<void>;
}

export interface NotifyUserParams {
  userId: string;
  mode: NotificationMode;
  fallbackChannelId: string;
  content: string;
  embeds?: unknown[];
  components?: unknown[];
}

export interface NotifyResult {
  deliveredVia: 'dm' | 'channel' | 'channel_fallback' | 'silent' | 'failed';
}

interface PendingDebouncedEdit {
  channelId: string;
  messageId: string;
  renderPayload: () => MessageEditPayload;
  timer: ReturnType<typeof setTimeout>;
}

function serializeItems(items: unknown[] | undefined): unknown[] | undefined {
  if (!items) {
    return undefined;
  }
  return items.map((item) => {
    if (
      item !== null &&
      typeof item === 'object' &&
      'toJSON' in item &&
      typeof (item as { toJSON?: unknown }).toJSON === 'function'
    ) {
      return (item as { toJSON: () => unknown }).toJSON();
    }
    return item;
  });
}

function normalizePayload(
  payload: MessagePayload,
  mentionUserIds?: string[],
): MessagePayload {
  const uniqueMentionUsers =
    mentionUserIds && mentionUserIds.length > 0
      ? Array.from(new Set(mentionUserIds))
      : undefined;

  return {
    ...(payload.content !== undefined ? { content: payload.content } : {}),
    ...(payload.embeds !== undefined
      ? { embeds: serializeItems(payload.embeds) }
      : {}),
    ...(payload.components !== undefined
      ? { components: serializeItems(payload.components) }
      : {}),
    allowed_mentions: uniqueMentionUsers
      ? { parse: [], users: uniqueMentionUsers }
      : { parse: [] },
  };
}

export function isDiscordErrorCode(err: unknown, targetCode: number): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const anyErr = err as {
    code?: unknown;
    rawError?: { code?: unknown } | null;
  };
  return (
    anyErr.code === targetCode ||
    (anyErr.rawError !== null &&
      typeof anyErr.rawError === 'object' &&
      anyErr.rawError.code === targetCode)
  );
}

export function createDiscordRestAdapter(client: Client): DiscordRestAdapter {
  return {
    async sendDm(userId: string, payload: MessagePayload): Promise<void> {
      const dmChannel = (await client.rest.post(Routes.userChannels(), {
        body: { recipient_id: userId },
      })) as { id: string };
      await client.rest.post(Routes.channelMessages(dmChannel.id), {
        body: normalizePayload(payload),
      });
    },
    async sendChannelMessage(
      channelId: string,
      payload: MessagePayload,
    ): Promise<void> {
      await client.rest.post(Routes.channelMessages(channelId), {
        body: normalizePayload(
          payload,
          payload.allowed_mentions?.users,
        ),
      });
    },
    async editChannelMessage(
      channelId: string,
      messageId: string,
      payload: MessageEditPayload,
    ): Promise<void> {
      await client.rest.patch(Routes.channelMessage(channelId, messageId), {
        body: normalizePayload(
          payload,
          payload.allowed_mentions?.users,
        ),
      });
    },
  };
}

export interface NotificationServiceOptions {
  adapter: DiscordRestAdapter;
  logger?: AppLogger;
  debounceMs?: number;
}

export class NotificationService {
  private readonly adapter: DiscordRestAdapter;
  private readonly logger?: AppLogger;
  private readonly debounceMs: number;
  private readonly pendingEdits = new Map<number, PendingDebouncedEdit>();

  constructor(options: NotificationServiceOptions) {
    this.adapter = options.adapter;
    this.logger = options.logger;
    this.debounceMs =
      options.debounceMs ?? TIMER_CONSTANTS.EMBED_EDIT_DEBOUNCE_MS;
  }

  scheduleEmbedEdit(
    pomodoroId: number,
    channelId: string,
    messageId: string,
    renderPayload: () => MessageEditPayload,
  ): void {
    const existing = this.pendingEdits.get(pomodoroId);
    if (existing) {
      clearTimeout(existing.timer);
    }

    const timer = setTimeout(() => {
      this.pendingEdits.delete(pomodoroId);
      void this.dispatchEdit(pomodoroId, channelId, messageId, renderPayload);
    }, this.debounceMs);

    this.pendingEdits.set(pomodoroId, {
      channelId,
      messageId,
      renderPayload,
      timer,
    });
  }

  private async dispatchEdit(
    pomodoroId: number,
    channelId: string,
    messageId: string,
    renderPayload: () => MessageEditPayload,
  ): Promise<void> {
    try {
      const raw = renderPayload();
      const normalized = normalizePayload(raw, raw.allowed_mentions?.users);
      await this.adapter.editChannelMessage(channelId, messageId, normalized);
    } catch (err) {
      this.logger?.warn(
        {
          pomodoroId,
          channelId,
          messageId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to dispatch debounced embed edit',
      );
    }
  }

  cancel(pomodoroId: number): void {
    const existing = this.pendingEdits.get(pomodoroId);
    if (existing) {
      clearTimeout(existing.timer);
      this.pendingEdits.delete(pomodoroId);
    }
  }

  async flushAll(): Promise<void> {
    const entries = Array.from(this.pendingEdits.entries());
    this.pendingEdits.clear();

    await Promise.all(
      entries.map(([pomodoroId, entry]) => {
        clearTimeout(entry.timer);
        return this.dispatchEdit(
          pomodoroId,
          entry.channelId,
          entry.messageId,
          entry.renderPayload,
        );
      }),
    );
  }

  async sendChannelMessage(
    channelId: string,
    payload: MessagePayload,
    mentionUserIds?: string[],
  ): Promise<boolean> {
    try {
      const normalized = normalizePayload(
        payload,
        mentionUserIds ?? payload.allowed_mentions?.users,
      );
      await this.adapter.sendChannelMessage(channelId, normalized);
      return true;
    } catch (err) {
      this.logger?.warn(
        {
          channelId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to send channel message',
      );
      return false;
    }
  }

  async editChannelMessage(
    channelId: string,
    messageId: string,
    payload: MessageEditPayload,
  ): Promise<boolean> {
    try {
      const normalized = normalizePayload(
        payload,
        payload.allowed_mentions?.users,
      );
      await this.adapter.editChannelMessage(channelId, messageId, normalized);
      return true;
    } catch (err) {
      this.logger?.warn(
        {
          channelId,
          messageId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to edit channel message',
      );
      return false;
    }
  }

  async sendDm(
    userId: string,
    payload: MessagePayload,
  ): Promise<{ sent: boolean; closedDm: boolean }> {
    try {
      const dmPayload = normalizePayload(
        payload,
        payload.allowed_mentions?.users,
      );
      await this.adapter.sendDm(userId, dmPayload);
      return { sent: true, closedDm: false };
    } catch (err) {
      if (isDiscordErrorCode(err, 50007)) {
        this.logger?.debug(
          { userId },
          'DM closed (Discord 50007); skipping without channel fallback',
        );
        return { sent: false, closedDm: true };
      }

      this.logger?.warn(
        {
          userId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to send DM',
      );
      return { sent: false, closedDm: false };
    }
  }

  async notifyUserWithFallback(params: NotifyUserParams): Promise<NotifyResult> {
    if (params.mode === 'silent') {
      return { deliveredVia: 'silent' };
    }

    if (params.mode === 'channel') {
      const sent = await this.sendChannelMessage(
        params.fallbackChannelId,
        {
          content: `<@${params.userId}> ${params.content}`,
          embeds: params.embeds,
          components: params.components,
        },
        [params.userId],
      );
      return { deliveredVia: sent ? 'channel' : 'failed' };
    }

    // mode === 'dm'
    try {
      const dmPayload = normalizePayload({
        content: params.content,
        embeds: params.embeds,
        components: params.components,
      });
      await this.adapter.sendDm(params.userId, dmPayload);
      return { deliveredVia: 'dm' };
    } catch (err) {
      if (isDiscordErrorCode(err, 50007)) {
        const fallbackSent = await this.sendChannelMessage(
          params.fallbackChannelId,
          {
            content: `<@${params.userId}> ${params.content} *(DMs are closed; enable DMs or switch \`/settings notification_mode\`)*`,
            embeds: params.embeds,
            components: params.components,
          },
          [params.userId],
        );
        return {
          deliveredVia: fallbackSent ? 'channel_fallback' : 'failed',
        };
      }

      this.logger?.warn(
        {
          userId: params.userId,
          err: err instanceof Error ? err.message : String(err),
        },
        'Failed to send DM notification',
      );
      return { deliveredVia: 'failed' };
    }
  }
}

export function createNotificationService(
  options: NotificationServiceOptions,
): NotificationService {
  return new NotificationService(options);
}
