import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createNotificationService,
  type DiscordRestAdapter,
} from '../../src/services/notificationService.js';

function createMockAdapter(): {
  adapter: DiscordRestAdapter;
  sendDm: ReturnType<typeof vi.fn>;
  sendChannelMessage: ReturnType<typeof vi.fn>;
  editChannelMessage: ReturnType<typeof vi.fn>;
} {
  const sendDm = vi.fn().mockResolvedValue(undefined);
  const sendChannelMessage = vi.fn().mockResolvedValue(undefined);
  const editChannelMessage = vi.fn().mockResolvedValue(undefined);
  return {
    adapter: {
      sendDm,
      sendChannelMessage,
      editChannelMessage,
    },
    sendDm,
    sendChannelMessage,
    editChannelMessage,
  };
}

describe('NotificationService', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('debounces rapid scheduleEmbedEdit calls over 1.5s into a single edit with latest payload', async () => {
    vi.useFakeTimers();
    const { adapter, editChannelMessage } = createMockAdapter();
    const service = createNotificationService({ adapter });

    for (let i = 1; i <= 5; i++) {
      service.scheduleEmbedEdit(42, 'ch-1', 'msg-1', () => ({
        content: `Participants: ${i}`,
      }));
      vi.advanceTimersByTime(200);
    }

    // Total elapsed: 1000ms (still within 1500ms after the 5th click at 800ms)
    expect(editChannelMessage).not.toHaveBeenCalled();

    // Advance remaining 1500ms from the 5th click
    await vi.advanceTimersByTimeAsync(1_500);

    expect(editChannelMessage).toHaveBeenCalledTimes(1);
    expect(editChannelMessage).toHaveBeenCalledWith('ch-1', 'msg-1', {
      content: 'Participants: 5',
      allowed_mentions: { parse: [] },
    });
  });

  it('cancels pending debounced edits and flushes all on demand', async () => {
    vi.useFakeTimers();
    const { adapter, editChannelMessage } = createMockAdapter();
    const service = createNotificationService({ adapter });

    service.scheduleEmbedEdit(1, 'ch-1', 'msg-1', () => ({ content: 'one' }));
    service.scheduleEmbedEdit(2, 'ch-2', 'msg-2', () => ({ content: 'two' }));

    service.cancel(1);
    await service.flushAll();

    expect(editChannelMessage).toHaveBeenCalledTimes(1);
    expect(editChannelMessage).toHaveBeenCalledWith('ch-2', 'msg-2', {
      content: 'two',
      allowed_mentions: { parse: [] },
    });
  });

  it('enforces allowed_mentions: { parse: [] } by default and explicit user mention only when requested', async () => {
    const { adapter, sendChannelMessage } = createMockAdapter();
    const service = createNotificationService({ adapter });

    await service.sendChannelMessage('ch-1', {
      content: 'hello @everyone',
      allowed_mentions: { parse: ['everyone', 'roles'] },
    });

    expect(sendChannelMessage).toHaveBeenCalledWith('ch-1', {
      content: 'hello @everyone',
      allowed_mentions: { parse: [] },
    });

    await service.sendChannelMessage(
      'ch-1',
      { content: '<@u-9> done!' },
      ['u-9'],
    );
    expect(sendChannelMessage).toHaveBeenLastCalledWith('ch-1', {
      content: '<@u-9> done!',
      allowed_mentions: { parse: [], users: ['u-9'] },
    });
  });

  it('handles dm, 50007 closed-DM fallback, channel mode, and silent mode', async () => {
    const { adapter, sendDm, sendChannelMessage } = createMockAdapter();
    const service = createNotificationService({ adapter });

    // Silent mode -> no-op
    const silentRes = await service.notifyUserWithFallback({
      userId: 'u-1',
      mode: 'silent',
      fallbackChannelId: 'ch-fallback',
      content: 'Focus complete',
    });
    expect(silentRes).toEqual({ deliveredVia: 'silent' });
    expect(sendDm).not.toHaveBeenCalled();
    expect(sendChannelMessage).not.toHaveBeenCalled();

    // Channel mode -> sends directly to fallbackChannelId with explicit user mention
    const channelRes = await service.notifyUserWithFallback({
      userId: 'u-1',
      mode: 'channel',
      fallbackChannelId: 'ch-fallback',
      content: 'Focus complete',
    });
    expect(channelRes).toEqual({ deliveredVia: 'channel' });
    expect(sendChannelMessage).toHaveBeenCalledWith('ch-fallback', {
      content: '<@u-1> Focus complete',
      allowed_mentions: { parse: [], users: ['u-1'] },
    });

    // DM mode succeeds
    const dmOk = await service.notifyUserWithFallback({
      userId: 'u-2',
      mode: 'dm',
      fallbackChannelId: 'ch-fallback',
      content: 'Focus complete',
    });
    expect(dmOk).toEqual({ deliveredVia: 'dm' });
    expect(sendDm).toHaveBeenCalledWith('u-2', {
      content: 'Focus complete',
      allowed_mentions: { parse: [] },
    });

    // DM mode fails with Discord 50007 -> falls back to channel
    sendDm.mockRejectedValueOnce({ code: 50007, message: 'Cannot send messages to this user' });
    const dmFallback = await service.notifyUserWithFallback({
      userId: 'u-3',
      mode: 'dm',
      fallbackChannelId: 'ch-fallback',
      content: 'Focus complete',
    });
    expect(dmFallback).toEqual({ deliveredVia: 'channel_fallback' });
    expect(sendChannelMessage).toHaveBeenLastCalledWith(
      'ch-fallback',
      expect.objectContaining({
        content: expect.stringContaining('<@u-3> Focus complete'),
        allowed_mentions: { parse: [], users: ['u-3'] },
      }),
    );

    // DM mode fails with rawError.code === 50007 -> also falls back
    sendDm.mockRejectedValueOnce({ rawError: { code: 50007 } });
    const dmRawFallback = await service.notifyUserWithFallback({
      userId: 'u-4',
      mode: 'dm',
      fallbackChannelId: 'ch-fallback',
      content: 'Focus complete',
    });
    expect(dmRawFallback).toEqual({ deliveredVia: 'channel_fallback' });
  });
});
