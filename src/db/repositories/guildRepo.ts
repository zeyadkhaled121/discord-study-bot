import type { Client } from '@libsql/client';
import { withDbRetry } from '../client.js';
import type { GuildSettingsRow, SqlExecutor } from './types.js';

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function mapGuildRow(row: Record<string, unknown>): GuildSettingsRow {
  return {
    guild_id: String(row.guild_id),
    pomodoro_channel_id:
      row.pomodoro_channel_id === null ? null : String(row.pomodoro_channel_id),
    wins_channel_id:
      row.wins_channel_id === null ? null : String(row.wins_channel_id),
    weekly_recap_channel_id:
      row.weekly_recap_channel_id === null
        ? null
        : String(row.weekly_recap_channel_id),
    log_channel_id:
      row.log_channel_id === null ? null : String(row.log_channel_id),
    study_vc_channel_ids: parseStringArray(row.study_vc_channel_ids),
    default_work_min: Number(row.default_work_min),
    default_short_break_min: Number(row.default_short_break_min),
    default_long_break_min: Number(row.default_long_break_min),
    cycles_before_long_break: Number(row.cycles_before_long_break),
    xp_per_minute: Number(row.xp_per_minute),
    allow_vc_tracking: Number(row.allow_vc_tracking),
    pause_on_deafen: Number(row.pause_on_deafen),
    leaderboard_public: Number(row.leaderboard_public),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export async function ensureGuildSettings(
  exec: SqlExecutor,
  guildId: string,
): Promise<void> {
  await exec.execute({
    sql: 'INSERT OR IGNORE INTO guild_settings (guild_id) VALUES (?)',
    args: [guildId],
  });
}

export async function getGuildSettings(
  client: Client,
  guildId: string,
): Promise<GuildSettingsRow> {
  return withDbRetry(async () => {
    await ensureGuildSettings(client, guildId);
    const res = await client.execute({
      sql: 'SELECT * FROM guild_settings WHERE guild_id = ? LIMIT 1',
      args: [guildId],
    });
    return mapGuildRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function upsertGuildSettings(
  client: Client,
  guildId: string,
  patch: Partial<Omit<GuildSettingsRow, 'guild_id' | 'created_at' | 'updated_at'>>,
): Promise<GuildSettingsRow> {
  const sets: string[] = [];
  const args: Array<string | number | null> = [];

  if (patch.pomodoro_channel_id !== undefined) {
    sets.push('pomodoro_channel_id = ?');
    args.push(patch.pomodoro_channel_id);
  }
  if (patch.wins_channel_id !== undefined) {
    sets.push('wins_channel_id = ?');
    args.push(patch.wins_channel_id);
  }
  if (patch.weekly_recap_channel_id !== undefined) {
    sets.push('weekly_recap_channel_id = ?');
    args.push(patch.weekly_recap_channel_id);
  }
  if (patch.log_channel_id !== undefined) {
    sets.push('log_channel_id = ?');
    args.push(patch.log_channel_id);
  }
  if (patch.study_vc_channel_ids !== undefined) {
    sets.push('study_vc_channel_ids = ?');
    args.push(JSON.stringify(patch.study_vc_channel_ids));
  }
  if (patch.default_work_min !== undefined) {
    sets.push('default_work_min = ?');
    args.push(patch.default_work_min);
  }
  if (patch.default_short_break_min !== undefined) {
    sets.push('default_short_break_min = ?');
    args.push(patch.default_short_break_min);
  }
  if (patch.default_long_break_min !== undefined) {
    sets.push('default_long_break_min = ?');
    args.push(patch.default_long_break_min);
  }
  if (patch.cycles_before_long_break !== undefined) {
    sets.push('cycles_before_long_break = ?');
    args.push(patch.cycles_before_long_break);
  }
  if (patch.xp_per_minute !== undefined) {
    sets.push('xp_per_minute = ?');
    args.push(patch.xp_per_minute);
  }
  if (patch.allow_vc_tracking !== undefined) {
    sets.push('allow_vc_tracking = ?');
    args.push(patch.allow_vc_tracking);
  }
  if (patch.pause_on_deafen !== undefined) {
    sets.push('pause_on_deafen = ?');
    args.push(patch.pause_on_deafen);
  }
  if (patch.leaderboard_public !== undefined) {
    sets.push('leaderboard_public = ?');
    args.push(patch.leaderboard_public);
  }

  if (sets.length === 0) {
    return getGuildSettings(client, guildId);
  }

  sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
  args.push(guildId);

  return withDbRetry(async () => {
    await ensureGuildSettings(client, guildId);
    const res = await client.execute({
      sql: `UPDATE guild_settings SET ${sets.join(', ')} WHERE guild_id = ? RETURNING *`,
      args,
    });

    return mapGuildRow(res.rows[0] as Record<string, unknown>);
  });
}
