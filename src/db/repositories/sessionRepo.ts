import type { Client } from '@libsql/client';
import { computeLocalDate, LIMITS } from '../../config/constants.js';
import { withDbRetry, withExecRetry } from '../client.js';
import { ensureGuildSettings } from './guildRepo.js';
import { ensureUser, getUser, incrementUserStats } from './userRepo.js';
import type {
  SessionSourceType,
  SessionStatus,
  SqlExecutor,
  StudySessionRow,
  UserStatsSummary,
} from './types.js';

function mapSessionRow(row: Record<string, unknown>): StudySessionRow {
  return {
    session_id: Number(row.session_id),
    user_id: String(row.user_id),
    guild_id: String(row.guild_id),
    source_type: String(row.source_type) as SessionSourceType,
    pomodoro_id: row.pomodoro_id === null ? null : Number(row.pomodoro_id),
    channel_id: row.channel_id === null ? null : String(row.channel_id),
    tag: row.tag === null ? null : String(row.tag),
    is_coworking: Number(row.is_coworking),
    started_at: String(row.started_at),
    ended_at: row.ended_at === null ? null : String(row.ended_at),
    local_date: row.local_date === null ? null : String(row.local_date),
    duration_minutes: Number(row.duration_minutes),
    xp_earned: Number(row.xp_earned),
    status: String(row.status) as SessionStatus,
    idempotency_key:
      row.idempotency_key === null ? null : String(row.idempotency_key),
    created_at: String(row.created_at),
  };
}

export async function recordCompletedSessionIdempotent(
  exec: SqlExecutor,
  input: {
    userId: string;
    guildId: string;
    sourceType: SessionSourceType;
    pomodoroId?: number | null;
    channelId?: string | null;
    isCoworking: boolean;
    startedAt: string;
    endedAt: string;
    localDate: string;
    durationMinutes: number;
    idempotencyKey: string;
  },
): Promise<{ inserted: boolean; sessionId?: number }> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `INSERT INTO study_sessions (
              user_id, guild_id, source_type, pomodoro_id, channel_id,
              is_coworking, started_at, ended_at, local_date,
              duration_minutes, xp_earned, status, idempotency_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'completed', ?)
            ON CONFLICT (idempotency_key) DO NOTHING
            RETURNING session_id`,
      args: [
        input.userId,
        input.guildId,
        input.sourceType,
        input.pomodoroId ?? null,
        input.channelId ?? null,
        input.isCoworking ? 1 : 0,
        input.startedAt,
        input.endedAt,
        input.localDate,
        Math.max(0, input.durationMinutes),
        input.idempotencyKey,
      ],
    });

    if (res.rows.length === 0) {
      return { inserted: false };
    }
    return { inserted: true, sessionId: Number(res.rows[0].session_id) };
  });
}

export async function openVcSession(
  client: Client,
  input: {
    userId: string;
    guildId: string;
    channelId: string;
    startedAt: string;
    username?: string;
    displayName?: string;
  },
): Promise<{ opened: boolean; sessionId?: number }> {
  return withDbRetry(async () => {
    await ensureGuildSettings(client, input.guildId);
    await ensureUser(client, input.userId, input.username, input.displayName);

    const res = await client.execute({
      sql: `INSERT INTO study_sessions (
              user_id, guild_id, source_type, channel_id,
              is_coworking, started_at, duration_minutes, xp_earned, status
            ) VALUES (?, ?, 'voice', ?, 0, ?, 0, 0, 'active')
            ON CONFLICT DO NOTHING
            RETURNING session_id`,
      args: [input.userId, input.guildId, input.channelId, input.startedAt],
    });

    if (res.rows.length === 0) {
      return { opened: false };
    }
    return { opened: true, sessionId: Number(res.rows[0].session_id) };
  });
}

export async function getOpenVcSession(
  exec: SqlExecutor,
  userId: string,
  guildId: string,
): Promise<StudySessionRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT * FROM study_sessions
            WHERE user_id = ? AND guild_id = ? AND source_type = 'voice' AND ended_at IS NULL
            LIMIT 1`,
      args: [userId, guildId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapSessionRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function listOpenVcSessionsByGuild(
  client: Client,
  guildId: string,
): Promise<StudySessionRow[]> {
  return withDbRetry(async () => {
    const res = await client.execute({
      sql: `SELECT * FROM study_sessions
            WHERE guild_id = ? AND source_type = 'voice' AND ended_at IS NULL
            ORDER BY started_at ASC`,
      args: [guildId],
    });
    return res.rows.map((row) =>
      mapSessionRow(row as Record<string, unknown>),
    );
  });
}

export async function closeOpenVcSession(
  exec: SqlExecutor,
  sessionId: number,
  input: {
    endedAt: string;
    localDate: string;
    durationMinutes: number;
    status: 'completed' | 'cancelled' | 'recovered_stale';
  },
): Promise<StudySessionRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `UPDATE study_sessions
            SET ended_at = ?,
                local_date = ?,
                duration_minutes = ?,
                xp_earned = 0,
                status = ?
            WHERE session_id = ? AND ended_at IS NULL
            RETURNING *`,
      args: [
        input.endedAt,
        input.localDate,
        Math.max(0, input.durationMinutes),
        input.status,
        sessionId,
      ],
    });

    if (res.rows.length === 0) {
      return null;
    }
    return mapSessionRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function closeAnyOpenVcSessionsForUser(
  client: Client,
  userId: string,
  nowMs: number,
  userTimezoneResolver?: (tz: string) => string,
): Promise<StudySessionRow[]> {
  return withDbRetry(async () => {
    const tx = await client.transaction('write');
    let committed = false;
    try {
      const user = await getUser(tx, userId);
      const rawTz = user?.timezone ?? 'UTC';
      const timezone = userTimezoneResolver
        ? userTimezoneResolver(rawTz)
        : rawTz;

      const openRes = await tx.execute({
        sql: `SELECT * FROM study_sessions
              WHERE user_id = ? AND source_type = 'voice' AND ended_at IS NULL`,
        args: [userId],
      });

      const closedRows: StudySessionRow[] = [];
      const endedAt = new Date(nowMs).toISOString();
      const localDate = computeLocalDate(nowMs, timezone);

      for (const raw of openRes.rows) {
        const row = mapSessionRow(raw as Record<string, unknown>);
        const startedMs = Date.parse(row.started_at);
        const elapsedMin = Math.max(0, Math.floor((nowMs - startedMs) / 60_000));

        if (elapsedMin >= LIMITS.MIN_VALID_SESSION_MIN) {
          const closed = await closeOpenVcSession(tx, row.session_id, {
            endedAt,
            localDate,
            durationMinutes: elapsedMin,
            status: 'completed',
          });
          if (closed) {
            await incrementUserStats(tx, userId, elapsedMin, 1);
            closedRows.push(closed);
          }
        } else {
          const closed = await closeOpenVcSession(tx, row.session_id, {
            endedAt,
            localDate,
            durationMinutes: 0,
            status: 'cancelled',
          });
          if (closed) {
            closedRows.push(closed);
          }
        }
      }

      await tx.commit();
      committed = true;
      return closedRows;
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback().catch(() => {});
      }
    }
  });
}

export async function getUserStats(
  client: Client,
  userId: string,
  nowMs = Date.now(),
): Promise<UserStatsSummary> {
  return withDbRetry(async () => {
    const userRes = await client.execute({
      sql: 'SELECT daily_goal_minutes, timezone FROM users WHERE user_id = ? LIMIT 1',
      args: [userId],
    });
    const dailyGoalMinutes =
      userRes.rows.length > 0
        ? Number(userRes.rows[0].daily_goal_minutes)
        : LIMITS.DEFAULT_DAILY_GOAL_MIN;
    const timezone =
      userRes.rows.length > 0 ? String(userRes.rows[0].timezone) : 'UTC';

    const todayLocalDate = computeLocalDate(nowMs, timezone);
    const weekStartLocalDate = computeLocalDate(
      nowMs - 6 * 86_400_000,
      timezone,
    );

    const res = await client.execute({
      sql: `SELECT source_type, started_at, local_date, duration_minutes
            FROM study_sessions
            WHERE user_id = ? AND status IN ('completed', 'recovered_stale')`,
      args: [userId],
    });

    let todayMinutes = 0;
    let todaySessions = 0;
    let weekMinutes = 0;
    let weekSessions = 0;
    let allTimeMinutes = 0;
    let allTimeSessions = 0;
    let pomodoroMinutes = 0;
    let voiceMinutes = 0;

    for (const raw of res.rows) {
      const mins = Number(raw.duration_minutes);
      const sourceType = String(raw.source_type);
      const rowLocalDate =
        raw.local_date !== null
          ? String(raw.local_date)
          : computeLocalDate(Date.parse(String(raw.started_at)), timezone);

      allTimeMinutes += mins;
      allTimeSessions += 1;

      if (sourceType === 'pomodoro') {
        pomodoroMinutes += mins;
      } else if (sourceType === 'voice') {
        voiceMinutes += mins;
      }

      if (rowLocalDate === todayLocalDate) {
        todayMinutes += mins;
        todaySessions += 1;
      }

      if (
        rowLocalDate >= weekStartLocalDate &&
        rowLocalDate <= todayLocalDate
      ) {
        weekMinutes += mins;
        weekSessions += 1;
      }
    }

    return {
      todayMinutes,
      todaySessions,
      weekMinutes,
      weekSessions,
      allTimeMinutes,
      allTimeSessions,
      pomodoroMinutes,
      voiceMinutes,
      dailyGoalMinutes,
      timezone,
    };
  });
}
