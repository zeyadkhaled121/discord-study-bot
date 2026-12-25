import type { Client } from '@libsql/client';
import { withDbRetry, withExecRetry } from '../client.js';
import type { NotificationMode, SqlExecutor, UserRow } from './types.js';

function mapUserRow(row: Record<string, unknown>): UserRow {
  return {
    user_id: String(row.user_id),
    username: String(row.username),
    display_name: String(row.display_name),
    timezone: String(row.timezone),
    total_xp: Number(row.total_xp),
    level: Number(row.level),
    total_focus_minutes: Number(row.total_focus_minutes),
    total_sessions: Number(row.total_sessions),
    daily_goal_minutes: Number(row.daily_goal_minutes),
    notification_mode: String(row.notification_mode) as NotificationMode,
    public_wins: Number(row.public_wins),
    global_leaderboard_opt_in: Number(row.global_leaderboard_opt_in),
    reminder_hour_local:
      row.reminder_hour_local === null ? null : Number(row.reminder_hour_local),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export async function ensureUser(
  exec: SqlExecutor,
  userId: string,
  username = 'Student',
  displayName = 'Student',
): Promise<void> {
  const safeUsername = username.trim() || 'Student';
  const safeDisplayName = displayName.trim() || 'Student';

  await exec.execute({
    sql: 'INSERT OR IGNORE INTO users (user_id, username, display_name) VALUES (?, ?, ?)',
    args: [userId, safeUsername, safeDisplayName],
  });

  if (safeUsername !== 'Student' || safeDisplayName !== 'Student') {
    await exec.execute({
      sql: `UPDATE users
            SET username = CASE WHEN ? != 'Student' AND username != ? THEN ? ELSE username END,
                display_name = CASE WHEN ? != 'Student' AND display_name != ? THEN ? ELSE display_name END,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE user_id = ?
              AND ((? != 'Student' AND username != ?) OR (? != 'Student' AND display_name != ?))`,
      args: [
        safeUsername,
        safeUsername,
        safeUsername,
        safeDisplayName,
        safeDisplayName,
        safeDisplayName,
        userId,
        safeUsername,
        safeUsername,
        safeDisplayName,
        safeDisplayName,
      ],
    });
  }
}

export async function getUser(
  exec: SqlExecutor,
  userId: string,
): Promise<UserRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: 'SELECT * FROM users WHERE user_id = ? LIMIT 1',
      args: [userId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapUserRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function updateUserSettings(
  client: Client,
  userId: string,
  patch: {
    timezone?: string;
    notificationMode?: NotificationMode;
    dailyGoalMinutes?: number;
    publicWins?: boolean;
    username?: string;
    displayName?: string;
  },
): Promise<UserRow> {
  return withDbRetry(async () => {
    await ensureUser(client, userId, patch.username, patch.displayName);

    const sets: string[] = [];
    const args: Array<string | number> = [];

    if (patch.timezone !== undefined) {
      sets.push('timezone = ?');
      args.push(patch.timezone);
    }
    if (patch.notificationMode !== undefined) {
      sets.push('notification_mode = ?');
      args.push(patch.notificationMode);
    }
    if (patch.dailyGoalMinutes !== undefined) {
      sets.push('daily_goal_minutes = ?');
      args.push(patch.dailyGoalMinutes);
    }
    if (patch.publicWins !== undefined) {
      sets.push('public_wins = ?');
      args.push(patch.publicWins ? 1 : 0);
    }

    if (sets.length === 0) {
      const res = await client.execute({
        sql: 'SELECT * FROM users WHERE user_id = ? LIMIT 1',
        args: [userId],
      });
      if (res.rows.length === 0) {
        throw new Error(`User ${userId} missing after ensureUser`);
      }
      return mapUserRow(res.rows[0] as Record<string, unknown>);
    }

    sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");
    args.push(userId);

    const res = await client.execute({
      sql: `UPDATE users SET ${sets.join(', ')} WHERE user_id = ? RETURNING *`,
      args,
    });

    return mapUserRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function incrementUserStats(
  exec: SqlExecutor,
  userId: string,
  addMinutes: number,
  addSessions: number,
): Promise<void> {
  return withExecRetry(exec, async () => {
    await exec.execute({
      sql: `UPDATE users
            SET total_focus_minutes = total_focus_minutes + ?,
                total_sessions = total_sessions + ?,
                total_xp = total_xp + 0,
                updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE user_id = ?`,
      args: [Math.max(0, addMinutes), Math.max(0, addSessions), userId],
    });
  });
}
