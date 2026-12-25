import type { Client } from '@libsql/client';
import { LIMITS, sanitizeMentionText } from '../../config/constants.js';
import { withDbRetry } from '../client.js';
import { ensureGuildSettings } from './guildRepo.js';
import { ensureUser } from './userRepo.js';
import type { TaskRow } from './types.js';

function mapTaskRow(row: Record<string, unknown>): TaskRow {
  return {
    task_id: Number(row.task_id),
    user_id: String(row.user_id),
    guild_id: row.guild_id === null ? null : String(row.guild_id),
    title: String(row.title),
    is_completed: Number(row.is_completed),
    estimated_pomodoros: Number(row.estimated_pomodoros),
    completed_pomodoros: Number(row.completed_pomodoros),
    due_at: row.due_at === null ? null : String(row.due_at),
    completed_at: row.completed_at === null ? null : String(row.completed_at),
    created_at: String(row.created_at),
  };
}

export async function listTasks(
  client: Client,
  userId: string,
): Promise<TaskRow[]> {
  return withDbRetry(async () => {
    const res = await client.execute({
      sql: `SELECT * FROM tasks
            WHERE user_id = ?
            ORDER BY is_completed ASC, created_at DESC, task_id DESC`,
      args: [userId],
    });
    return res.rows.map((row) => mapTaskRow(row as Record<string, unknown>));
  });
}

export async function addTask(
  client: Client,
  input: {
    userId: string;
    guildId?: string | null;
    title: string;
    estimatedPomodoros?: number;
    username?: string;
    displayName?: string;
  },
): Promise<
  | { ok: true; task: TaskRow }
  | {
      ok: false;
      reason: 'task_cap_reached' | 'invalid_title' | 'invalid_estimate';
    }
> {
  const cleanTitle = sanitizeMentionText(input.title);
  if (
    cleanTitle.length === 0 ||
    cleanTitle.length > LIMITS.MAX_TASK_TITLE_LENGTH
  ) {
    return { ok: false, reason: 'invalid_title' };
  }

  const estimate = input.estimatedPomodoros ?? 1;
  if (
    !Number.isInteger(estimate) ||
    estimate < LIMITS.MIN_ESTIMATED_POMOS ||
    estimate > LIMITS.MAX_ESTIMATED_POMOS
  ) {
    return { ok: false, reason: 'invalid_estimate' };
  }

  return withDbRetry(async () => {
    const tx = await client.transaction('write');
    let committed = false;
    try {
      await ensureUser(tx, input.userId, input.username, input.displayName);
      if (input.guildId) {
        await ensureGuildSettings(tx, input.guildId);
      }

      const countRes = await tx.execute({
        sql: 'SELECT COUNT(*) AS cnt FROM tasks WHERE user_id = ? AND is_completed = 0',
        args: [input.userId],
      });
      const openCount = Number(countRes.rows[0].cnt);
      if (openCount >= LIMITS.MAX_OPEN_TASKS) {
        await tx.rollback();
        return { ok: false as const, reason: 'task_cap_reached' as const };
      }

      const insertRes = await tx.execute({
        sql: `INSERT INTO tasks (user_id, guild_id, title, estimated_pomodoros)
              VALUES (?, ?, ?, ?)
              RETURNING *`,
        args: [input.userId, input.guildId ?? null, cleanTitle, estimate],
      });

      await tx.commit();
      committed = true;
      return {
        ok: true as const,
        task: mapTaskRow(insertRes.rows[0] as Record<string, unknown>),
      };
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback().catch(() => {});
      }
    }
  });
}

export async function toggleTaskCompleted(
  client: Client,
  userId: string,
  taskId: number,
): Promise<TaskRow | null> {
  return withDbRetry(async () => {
    const res = await client.execute({
      sql: `UPDATE tasks
            SET is_completed = CASE WHEN is_completed = 0 THEN 1 ELSE 0 END,
                completed_at = CASE WHEN is_completed = 0 THEN strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ELSE NULL END
            WHERE task_id = ? AND user_id = ?
            RETURNING *`,
      args: [taskId, userId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapTaskRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function clearTasks(
  client: Client,
  userId: string,
  scope: 'completed' | 'all' = 'completed',
): Promise<number> {
  return withDbRetry(async () => {
    const sql =
      scope === 'all'
        ? 'DELETE FROM tasks WHERE user_id = ?'
        : 'DELETE FROM tasks WHERE user_id = ? AND is_completed = 1';
    const res = await client.execute({
      sql,
      args: [userId],
    });
    return res.rowsAffected;
  });
}
