import type { Client as DbClient } from '@libsql/client';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  type ButtonInteraction,
} from 'discord.js';
import { VC_IDLE_CONSTANTS } from '../../config/constants.js';
import {
  getSessionById,
  updateVcIdleCheckState,
} from '../../db/repositories/sessionRepo.js';
import type { StudySessionRow } from '../../db/repositories/types.js';

export const VC_IDLE_CONFIRM_PREFIX = 'vc:idle_confirm:';

export type ConfirmIdleCheckResult =
  | { ok: true; session: StudySessionRow }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'not_owner'
        | 'already_ended'
        | 'no_pending_check'
        | 'expired';
    };

export interface VcIdleTrackerPort {
  confirmIdleCheckIn(
    sessionId: number,
    actorUserId: string,
  ): Promise<ConfirmIdleCheckResult>;
}

export interface VcIdleComponentDeps {
  db: DbClient;
  vcTracker?: VcIdleTrackerPort;
  now?: () => number;
}

export function buildVcIdleCheckActionRow(
  sessionId: number,
): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(`${VC_IDLE_CONFIRM_PREFIX}${sessionId}`)
    .setLabel("I'm still studying!")
    .setStyle(ButtonStyle.Success);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

export function buildVcIdleConfirmedActionRow(
  sessionId: number,
): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(`${VC_IDLE_CONFIRM_PREFIX}${sessionId}`)
    .setLabel('Confirmed! Keep studying 📚')
    .setStyle(ButtonStyle.Success)
    .setDisabled(true);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

export function buildVcIdleExpiredActionRow(
  sessionId: number,
): ActionRowBuilder<ButtonBuilder> {
  const button = new ButtonBuilder()
    .setCustomId(`${VC_IDLE_CONFIRM_PREFIX}${sessionId}`)
    .setLabel('Idle Check Expired')
    .setStyle(ButtonStyle.Secondary)
    .setDisabled(true);

  return new ActionRowBuilder<ButtonBuilder>().addComponents(button);
}

async function confirmIdleCheckInFallback(
  db: DbClient,
  sessionId: number,
  actorUserId: string,
  nowMs: number,
): Promise<ConfirmIdleCheckResult> {
  const session = await getSessionById(db, sessionId);
  if (!session) {
    return { ok: false, reason: 'not_found' };
  }
  if (session.user_id !== actorUserId) {
    return { ok: false, reason: 'not_owner' };
  }
  if (session.ended_at !== null) {
    return { ok: false, reason: 'already_ended' };
  }
  if (session.idle_check_sent_at === null) {
    return { ok: false, reason: 'no_pending_check' };
  }

  const sentMs = Date.parse(session.idle_check_sent_at);
  if (
    Number.isFinite(sentMs) &&
    nowMs > sentMs + VC_IDLE_CONSTANTS.RESPONSE_WINDOW_MS
  ) {
    return { ok: false, reason: 'expired' };
  }

  const updated = await updateVcIdleCheckState(db, sessionId, {
    type: 'confirm',
    confirmedAt: new Date(nowMs).toISOString(),
  });
  if (!updated) {
    return { ok: false, reason: 'already_ended' };
  }
  return { ok: true, session: updated };
}

export async function handleVcIdleButton(
  interaction: ButtonInteraction,
  deps: VcIdleComponentDeps,
): Promise<void> {
  if (!interaction.customId.startsWith(VC_IDLE_CONFIRM_PREFIX)) {
    return;
  }

  const rawId = interaction.customId.slice(VC_IDLE_CONFIRM_PREFIX.length);
  if (!/^\d+$/.test(rawId)) {
    await interaction.reply({
      content: 'Invalid idle check-in reference.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const sessionId = Number(rawId);
  if (!Number.isSafeInteger(sessionId) || sessionId <= 0) {
    await interaction.reply({
      content: 'Invalid idle check-in reference.',
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const result = deps.vcTracker
    ? await deps.vcTracker.confirmIdleCheckIn(sessionId, interaction.user.id)
    : await confirmIdleCheckInFallback(
        deps.db,
        sessionId,
        interaction.user.id,
        deps.now ? deps.now() : Date.now(),
      );

  if (result.ok) {
    await interaction.update({
      content:
        '✅ Confirmed! Keep studying — your next check-in will be in 2 hours.',
      components: [buildVcIdleConfirmedActionRow(sessionId)],
    });
    return;
  }

  switch (result.reason) {
    case 'not_owner':
      await interaction.reply({
        content: 'Only the studying member can confirm this idle check-in.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    case 'not_found':
    case 'already_ended':
      await interaction.reply({
        content: 'This voice study session has already ended.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    case 'no_pending_check':
      await interaction.reply({
        content: 'This idle check-in has already been confirmed.',
        flags: MessageFlags.Ephemeral,
      });
      return;
    case 'expired':
      await interaction.update({
        content:
          '⌛ This voice study idle check-in expired after 10 minutes and the session was saved up to the check-in time.',
        components: [buildVcIdleExpiredActionRow(sessionId)],
      });
      return;
  }
}
