import type { Client } from '@libsql/client';
import {
  computeLocalDate,
  LEADERBOARD_CONSTANTS,
  LIMITS,
} from '../../config/constants.js';
import { withDbRetry, withExecRetry } from '../client.js';
import { ensureGuildSettings } from './guildRepo.js';
import { ensureUser, getUser, incrementUserStats } from './userRepo.js';
import type {
  GuildLeaderboardResult,
  LeaderboardEntry,
  LeaderboardPeriod,
  LeaderboardSortBy,
  SessionSourceType,
  SessionStatus,
  SqlExecutor,
  StudySessionRow,
  UserLeaderboardRank,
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
    idle_check_sent_at:
      row.idle_check_sent_at === null || row.idle_check_sent_at === undefined
        ? null
        : String(row.idle_check_sent_at),
    idle_confirmed_at:
      row.idle_confirmed_at === null || row.idle_confirmed_at === undefined
        ? null
        : String(row.idle_confirmed_at),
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
    xpEarned?: number;
    idempotencyKey: string;
  },
): Promise<{ inserted: boolean; sessionId?: number }> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `INSERT INTO study_sessions (
              user_id, guild_id, source_type, pomodoro_id, channel_id,
              is_coworking, started_at, ended_at, local_date,
              duration_minutes, xp_earned, status, idempotency_key
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'completed', ?)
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
        Math.max(0, Math.floor(input.xpEarned ?? 0)),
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
    xpEarned?: number;
    status: 'completed' | 'cancelled' | 'recovered_stale';
  },
): Promise<StudySessionRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `UPDATE study_sessions
            SET ended_at = ?,
                local_date = ?,
                duration_minutes = ?,
                xp_earned = ?,
                status = ?
            WHERE session_id = ? AND ended_at IS NULL
            RETURNING *`,
      args: [
        input.endedAt,
        input.localDate,
        Math.max(0, input.durationMinutes),
        Math.max(0, Math.floor(input.xpEarned ?? 0)),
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

export async function getSessionById(
  exec: SqlExecutor,
  sessionId: number,
): Promise<StudySessionRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: 'SELECT * FROM study_sessions WHERE session_id = ? LIMIT 1',
      args: [sessionId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapSessionRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function getUserDailyMinutesOnLocalDate(
  exec: SqlExecutor,
  userId: string,
  localDate: string,
): Promise<number> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT COALESCE(SUM(duration_minutes), 0) AS total_minutes
            FROM study_sessions
            WHERE user_id = ?
              AND local_date = ?
              AND status = 'completed'`,
      args: [userId, localDate],
    });
    return Number(res.rows[0]?.total_minutes ?? 0);
  });
}

export async function getCoworkingBlockCount(
  exec: SqlExecutor,
  userId: string,
): Promise<number> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT COUNT(*) AS cnt
            FROM study_sessions
            WHERE user_id = ?
              AND is_coworking = 1
              AND duration_minutes >= ?
              AND status IN ('completed', 'recovered_stale')`,
      args: [userId, LIMITS.COWORKING_MIN_BLOCK_MIN],
    });
    return Number(res.rows[0]?.cnt ?? 0);
  });
}

export async function getDeepWorkCounts(
  exec: SqlExecutor,
  userId: string,
): Promise<{ count50Plus: number; count90Plus: number }> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT
              COALESCE(SUM(CASE WHEN duration_minutes >= 50 THEN 1 ELSE 0 END), 0) AS cnt50,
              COALESCE(SUM(CASE WHEN duration_minutes >= 90 THEN 1 ELSE 0 END), 0) AS cnt90
            FROM study_sessions
            WHERE user_id = ?
              AND source_type = 'pomodoro'
              AND status = 'completed'`,
      args: [userId],
    });
    return {
      count50Plus: Number(res.rows[0]?.cnt50 ?? 0),
      count90Plus: Number(res.rows[0]?.cnt90 ?? 0),
    };
  });
}

export async function updateVcIdleCheckState(
  exec: SqlExecutor,
  sessionId: number,
  action:
    | { type: 'mark_sent'; sentAt: string }
    | { type: 'confirm'; confirmedAt: string },
): Promise<StudySessionRow | null> {
  return withExecRetry(exec, async () => {
    if (action.type === 'mark_sent') {
      const res = await exec.execute({
        sql: `UPDATE study_sessions
              SET idle_check_sent_at = ?
              WHERE session_id = ?
                AND ended_at IS NULL
                AND idle_check_sent_at IS NULL
              RETURNING *`,
        args: [action.sentAt, sessionId],
      });
      if (res.rows.length === 0) {
        return null;
      }
      return mapSessionRow(res.rows[0] as Record<string, unknown>);
    }

    const res = await exec.execute({
      sql: `UPDATE study_sessions
            SET idle_confirmed_at = ?,
                idle_check_sent_at = NULL
            WHERE session_id = ?
              AND ended_at IS NULL
              AND idle_check_sent_at IS NOT NULL
            RETURNING *`,
      args: [action.confirmedAt, sessionId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapSessionRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function closeExpiredIdleVcSession(
  exec: SqlExecutor,
  sessionId: number,
  input: {
    endedAt: string;
    localDate: string;
    durationMinutes: number;
    xpEarned?: number;
    status?: 'completed' | 'cancelled';
  },
): Promise<StudySessionRow | null> {
  return withExecRetry(exec, async () => {
    const status = input.status ?? 'completed';
    const res = await exec.execute({
      sql: `UPDATE study_sessions
            SET ended_at = ?,
                local_date = ?,
                duration_minutes = ?,
                xp_earned = ?,
                status = ?
            WHERE session_id = ?
              AND ended_at IS NULL
              AND idle_check_sent_at IS NOT NULL
            RETURNING *`,
      args: [
        input.endedAt,
        input.localDate,
        Math.max(0, input.durationMinutes),
        Math.max(0, Math.floor(input.xpEarned ?? 0)),
        status,
        sessionId,
      ],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapSessionRow(res.rows[0] as Record<string, unknown>);
  });
}

function getLeaderboardCutoffIso(
  period: LeaderboardPeriod,
  nowMs: number,
): string | null {
  if (period === 'daily') {
    const d = new Date(nowMs);
    return new Date(
      Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()),
    ).toISOString();
  }
  if (period === 'weekly') {
    return new Date(nowMs - 7 * 86_400_000).toISOString();
  }
  return null;
}

export async function getGuildLeaderboard(
  exec: SqlExecutor,
  params: {
    guildId: string;
    period: LeaderboardPeriod;
    sortBy: LeaderboardSortBy;
    page?: number;
    pageSize?: number;
    nowMs?: number;
  },
): Promise<GuildLeaderboardResult> {
  return withExecRetry(exec, async () => {
    const nowMs = params.nowMs ?? Date.now();
    const pageSize = Math.max(
      1,
      Math.floor(params.pageSize ?? LEADERBOARD_CONSTANTS.PAGE_SIZE),
    );
    const cutoffIso = getLeaderboardCutoffIso(params.period, nowMs);
    const cutoffClause = cutoffIso ? 'AND s.ended_at >= ?' : '';
    const orderByClause =
      params.sortBy === 'xp'
        ? 'total_xp DESC, total_minutes DESC, user_id ASC'
        : 'total_minutes DESC, total_xp DESC, user_id ASC';

    const baseArgs: Array<string | number> = cutoffIso
      ? [params.guildId, cutoffIso]
      : [params.guildId];

    const countRes = await exec.execute({
      sql: `WITH ranked AS (
              SELECT
                u.user_id,
                COALESCE(SUM(s.duration_minutes), 0) AS total_minutes,
                COALESCE(SUM(s.xp_earned), 0) AS total_xp
              FROM study_sessions s
              INNER JOIN users u ON u.user_id = s.user_id
              WHERE s.guild_id = ?
                AND s.status IN ('completed', 'recovered_stale')
                ${cutoffClause}
              GROUP BY s.user_id
              HAVING total_minutes > 0 OR total_xp > 0
            )
            SELECT COUNT(*) AS total_count FROM ranked`,
      args: baseArgs,
    });

    const totalCount = Number(countRes.rows[0]?.total_count ?? 0);
    const totalPages = Math.max(1, Math.ceil(totalCount / pageSize));
    const requestedPage = Math.floor(params.page ?? 1);
    const page = Math.min(Math.max(1, requestedPage), totalPages);
    const offset = (page - 1) * pageSize;

    if (totalCount === 0) {
      return {
        entries: [],
        totalCount: 0,
        page: 1,
        totalPages: 1,
      };
    }

    const rowsRes = await exec.execute({
      sql: `WITH ranked AS (
              SELECT
                u.user_id,
                u.username,
                u.display_name,
                u.level,
                COALESCE(SUM(s.duration_minutes), 0) AS total_minutes,
                COALESCE(SUM(s.xp_earned), 0) AS total_xp,
                COUNT(*) AS session_count
              FROM study_sessions s
              INNER JOIN users u ON u.user_id = s.user_id
              WHERE s.guild_id = ?
                AND s.status IN ('completed', 'recovered_stale')
                ${cutoffClause}
              GROUP BY s.user_id
              HAVING total_minutes > 0 OR total_xp > 0
            )
            SELECT *
            FROM ranked
            ORDER BY ${orderByClause}
            LIMIT ? OFFSET ?`,
      args: [...baseArgs, pageSize, offset],
    });

    const entries: LeaderboardEntry[] = rowsRes.rows.map((row, idx) => ({
      rank: offset + idx + 1,
      userId: String(row.user_id),
      username: String(row.username),
      displayName: String(row.display_name),
      level: Number(row.level),
      totalMinutes: Number(row.total_minutes),
      totalXp: Number(row.total_xp),
      sessionCount: Number(row.session_count),
    }));

    return {
      entries,
      totalCount,
      page,
      totalPages,
    };
  });
}

export async function getGuildUserLeaderboardRank(
  exec: SqlExecutor,
  params: {
    guildId: string;
    userId: string;
    period: LeaderboardPeriod;
    sortBy: LeaderboardSortBy;
    nowMs?: number;
  },
): Promise<UserLeaderboardRank | null> {
  return withExecRetry(exec, async () => {
    const nowMs = params.nowMs ?? Date.now();
    const cutoffIso = getLeaderboardCutoffIso(params.period, nowMs);
    const cutoffClause = cutoffIso ? 'AND s.ended_at >= ?' : '';
    const orderByClause =
      params.sortBy === 'xp'
        ? 'total_xp DESC, total_minutes DESC, user_id ASC'
        : 'total_minutes DESC, total_xp DESC, user_id ASC';

    const args: Array<string | number> = cutoffIso
      ? [params.guildId, cutoffIso, params.userId]
      : [params.guildId, params.userId];

    const res = await exec.execute({
      sql: `WITH ranked AS (
              SELECT
                u.user_id,
                COALESCE(SUM(s.duration_minutes), 0) AS total_minutes,
                COALESCE(SUM(s.xp_earned), 0) AS total_xp,
                COUNT(*) AS session_count
              FROM study_sessions s
              INNER JOIN users u ON u.user_id = s.user_id
              WHERE s.guild_id = ?
                AND s.status IN ('completed', 'recovered_stale')
                ${cutoffClause}
              GROUP BY s.user_id
              HAVING total_minutes > 0 OR total_xp > 0
            ),
            numbered AS (
              SELECT
                user_id,
                total_minutes,
                total_xp,
                session_count,
                ROW_NUMBER() OVER (ORDER BY ${orderByClause}) AS rank,
                COUNT(*) OVER () AS total_count
              FROM ranked
            )
            SELECT rank, total_count, total_minutes, total_xp, session_count
            FROM numbered
            WHERE user_id = ?
            LIMIT 1`,
      args,
    });

    if (res.rows.length === 0) {
      return null;
    }

    const row = res.rows[0];
    return {
      rank: Number(row.rank),
      totalCount: Number(row.total_count),
      totalMinutes: Number(row.total_minutes),
      totalXp: Number(row.total_xp),
      sessionCount: Number(row.session_count),
    };
  });
}

export async function hasUserStudiedOrActiveOnLocalDate(
  exec: SqlExecutor,
  userId: string,
  studyLocalDate: string,
): Promise<boolean> {
  return withExecRetry(exec, async () => {
    const studiedRes = await exec.execute({
      sql: `SELECT 1 AS found
            FROM study_sessions
            WHERE user_id = ?
              AND local_date = ?
              AND duration_minutes > 0
              AND status IN ('completed', 'recovered_stale')
            LIMIT 1`,
      args: [userId, studyLocalDate],
    });
    if (studiedRes.rows.length > 0) {
      return true;
    }

    const openVcRes = await exec.execute({
      sql: `SELECT 1 AS found
            FROM study_sessions
            WHERE user_id = ?
              AND source_type = 'voice'
              AND ended_at IS NULL
            LIMIT 1`,
      args: [userId],
    });
    if (openVcRes.rows.length > 0) {
      return true;
    }

    const activePomoRes = await exec.execute({
      sql: `SELECT 1 AS found
            FROM active_pomodoros
            WHERE status IN ('running', 'paused')
              AND (
                host_user_id = ?
                OR EXISTS (SELECT 1 FROM json_each(participants) WHERE json_each.value = ?)
              )
            LIMIT 1`,
      args: [userId, userId],
    });
    return activePomoRes.rows.length > 0;
  });
}
