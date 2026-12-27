import type { Client } from '@libsql/client';
import { TIMER_CONSTANTS } from '../../config/constants.js';
import { withDbRetry, withExecRetry } from '../client.js';
import { ensureGuildSettings } from './guildRepo.js';
import { ensureUser } from './userRepo.js';
import type {
  ActivePomodoroRow,
  PomodoroMode,
  PomodoroPhase,
  PomodoroStatus,
  SqlExecutor,
} from './types.js';

function parseParticipants(raw: unknown): string[] {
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

function mapPomodoroRow(row: Record<string, unknown>): ActivePomodoroRow {
  return {
    pomodoro_id: Number(row.pomodoro_id),
    guild_id: String(row.guild_id),
    channel_id: String(row.channel_id),
    message_id: row.message_id === null ? null : String(row.message_id),
    host_user_id: String(row.host_user_id),
    mode: String(row.mode) as PomodoroMode,
    session_goal:
      row.session_goal === null ? null : String(row.session_goal),
    phase: String(row.phase) as PomodoroPhase,
    status: String(row.status) as PomodoroStatus,
    cycle_number: Number(row.cycle_number),
    total_cycles: Number(row.total_cycles),
    work_minutes: Number(row.work_minutes),
    short_break_minutes: Number(row.short_break_minutes),
    long_break_minutes: Number(row.long_break_minutes),
    started_at: String(row.started_at),
    ends_at: String(row.ends_at),
    remaining_seconds:
      row.remaining_seconds === null ? null : Number(row.remaining_seconds),
    phase_credited_minutes:
      row.phase_credited_minutes === undefined ||
      row.phase_credited_minutes === null
        ? 0
        : Number(row.phase_credited_minutes),
    participants: parseParticipants(row.participants),
    version: Number(row.version),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export interface CreatePomodoroInput {
  guildId: string;
  channelId: string;
  hostUserId: string;
  hostUsername?: string;
  hostDisplayName?: string;
  mode: PomodoroMode;
  sessionGoal?: string | null;
  workMinutes: number;
  shortBreakMinutes: number;
  longBreakMinutes: number;
  totalCycles: number;
  nowMs?: number;
}

export async function findUserActivePomodoro(
  exec: SqlExecutor,
  userId: string,
): Promise<ActivePomodoroRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT * FROM active_pomodoros
            WHERE status IN ('running', 'paused')
              AND (
                host_user_id = ?
                OR EXISTS (SELECT 1 FROM json_each(participants) WHERE json_each.value = ?)
              )
            ORDER BY pomodoro_id DESC
            LIMIT 1`,
      args: [userId, userId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function hasRunningPomodoro(
  exec: SqlExecutor,
  userId: string,
): Promise<boolean> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT 1 AS found FROM active_pomodoros
            WHERE status = 'running'
              AND (
                host_user_id = ?
                OR EXISTS (SELECT 1 FROM json_each(participants) WHERE json_each.value = ?)
              )
            LIMIT 1`,
      args: [userId, userId],
    });
    return res.rows.length > 0;
  });
}

export async function findChannelActiveGroupPomodoro(
  exec: SqlExecutor,
  channelId: string,
): Promise<ActivePomodoroRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT * FROM active_pomodoros
            WHERE channel_id = ? AND mode = 'group' AND status IN ('running', 'paused')
            LIMIT 1`,
      args: [channelId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function findLatestCancelledPomodoroForUserOrChannel(
  exec: SqlExecutor,
  guildId: string,
  userId: string,
  channelId: string,
): Promise<ActivePomodoroRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: `SELECT * FROM active_pomodoros
            WHERE guild_id = ?
              AND status = 'cancelled'
              AND (
                host_user_id = ?
                OR (mode = 'group' AND channel_id = ?)
              )
            ORDER BY updated_at DESC, pomodoro_id DESC
            LIMIT 1`,
      args: [guildId, userId, channelId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function getPomodoroById(
  exec: SqlExecutor,
  pomodoroId: number,
): Promise<ActivePomodoroRow | null> {
  return withExecRetry(exec, async () => {
    const res = await exec.execute({
      sql: 'SELECT * FROM active_pomodoros WHERE pomodoro_id = ? LIMIT 1',
      args: [pomodoroId],
    });
    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function listRunningPomodoros(
  client: Client,
): Promise<ActivePomodoroRow[]> {
  return withDbRetry(async () => {
    const res = await client.execute({
      sql: "SELECT * FROM active_pomodoros WHERE status = 'running' ORDER BY ends_at ASC",
      args: [],
    });
    return res.rows.map((row) =>
      mapPomodoroRow(row as Record<string, unknown>),
    );
  });
}

export async function createPomodoro(
  client: Client,
  input: CreatePomodoroInput,
): Promise<
  | { ok: true; pomodoro: ActivePomodoroRow }
  | { ok: false; reason: 'already_in_pomodoro' | 'channel_group_exists' }
> {
  return withDbRetry(async () => {
    const tx = await client.transaction('write');
    let committed = false;
    try {
      await ensureGuildSettings(tx, input.guildId);
      await ensureUser(
        tx,
        input.hostUserId,
        input.hostUsername,
        input.hostDisplayName,
      );

      const existingUserPomo = await findUserActivePomodoro(
        tx,
        input.hostUserId,
      );
      if (existingUserPomo) {
        await tx.rollback();
        return { ok: false, reason: 'already_in_pomodoro' };
      }

      if (input.mode === 'group') {
        const existingGroup = await findChannelActiveGroupPomodoro(
          tx,
          input.channelId,
        );
        if (existingGroup) {
          await tx.rollback();
          return { ok: false, reason: 'channel_group_exists' };
        }
      }

      const nowMs = input.nowMs ?? Date.now();
      const startedAt = new Date(nowMs).toISOString();
      const endsAt = new Date(
        nowMs + input.workMinutes * 60_000,
      ).toISOString();

      const res = await tx.execute({
        sql: `INSERT INTO active_pomodoros (
                guild_id, channel_id, host_user_id, mode, session_goal,
                phase, status, cycle_number, total_cycles,
                work_minutes, short_break_minutes, long_break_minutes,
                started_at, ends_at, participants
              ) VALUES (?, ?, ?, ?, ?, 'work', 'running', 1, ?, ?, ?, ?, ?, ?, ?)
              RETURNING *`,
        args: [
          input.guildId,
          input.channelId,
          input.hostUserId,
          input.mode,
          input.sessionGoal ?? null,
          input.totalCycles,
          input.workMinutes,
          input.shortBreakMinutes,
          input.longBreakMinutes,
          startedAt,
          endsAt,
          JSON.stringify([input.hostUserId]),
        ],
      });

      await tx.commit();
      committed = true;
      return {
        ok: true,
        pomodoro: mapPomodoroRow(res.rows[0] as Record<string, unknown>),
      };
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback().catch(() => {});
      }
    }
  });
}

export async function setPomodoroMessageId(
  client: Client,
  pomodoroId: number,
  messageId: string,
): Promise<void> {
  return withDbRetry(async () => {
    await client.execute({
      sql: `UPDATE active_pomodoros
            SET message_id = ?, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
            WHERE pomodoro_id = ?`,
      args: [messageId, pomodoroId],
    });
  });
}

export async function joinGroupPomodoro(
  client: Client,
  pomodoroId: number,
  userId: string,
  username?: string,
  displayName?: string,
): Promise<
  | { ok: true; pomodoro: ActivePomodoroRow }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'not_group'
        | 'not_active'
        | 'already_in_pomodoro'
        | 'already_joined'
        | 'conflict';
    }
> {
  for (
    let attempt = 0;
    attempt < TIMER_CONSTANTS.OPTIMISTIC_UPDATE_RETRIES;
    attempt++
  ) {
    const attemptResult = await withDbRetry(async () => {
      const tx = await client.transaction('write');
      let committed = false;
      try {
        await ensureUser(tx, userId, username, displayName);
        const current = await getPomodoroById(tx, pomodoroId);
        if (!current) {
          await tx.rollback();
          return { ok: false as const, reason: 'not_found' as const };
        }
        if (current.mode !== 'group') {
          await tx.rollback();
          return { ok: false as const, reason: 'not_group' as const };
        }
        if (current.status !== 'running' && current.status !== 'paused') {
          await tx.rollback();
          return { ok: false as const, reason: 'not_active' as const };
        }
        if (current.participants.includes(userId)) {
          await tx.rollback();
          return { ok: false as const, reason: 'already_joined' as const };
        }

        const existingOther = await findUserActivePomodoro(tx, userId);
        if (existingOther && existingOther.pomodoro_id !== pomodoroId) {
          await tx.rollback();
          return {
            ok: false as const,
            reason: 'already_in_pomodoro' as const,
          };
        }

        const nextParticipants = [...current.participants, userId];
        const nowIso = new Date().toISOString();
        const res = await tx.execute({
          sql: `UPDATE active_pomodoros
                SET participants = ?, version = version + 1, updated_at = ?
                WHERE pomodoro_id = ? AND version = ?
                RETURNING *`,
          args: [
            JSON.stringify(nextParticipants),
            nowIso,
            pomodoroId,
            current.version,
          ],
        });

        if (res.rows.length === 0) {
          await tx.rollback();
          return 'conflict' as const;
        }

        await tx.commit();
        committed = true;
        return {
          ok: true as const,
          pomodoro: mapPomodoroRow(res.rows[0] as Record<string, unknown>),
        };
      } finally {
        if (!committed && !tx.closed) {
          await tx.rollback().catch(() => {});
        }
      }
    });

    if (attemptResult !== 'conflict') {
      return attemptResult;
    }
  }

  return { ok: false, reason: 'conflict' };
}

export async function leaveGroupPomodoro(
  client: Client,
  pomodoroId: number,
  userId: string,
): Promise<
  | { ok: true; pomodoro: ActivePomodoroRow }
  | {
      ok: false;
      reason:
        | 'not_found'
        | 'not_group'
        | 'not_active'
        | 'host_cannot_leave'
        | 'not_participant'
        | 'conflict';
    }
> {
  for (
    let attempt = 0;
    attempt < TIMER_CONSTANTS.OPTIMISTIC_UPDATE_RETRIES;
    attempt++
  ) {
    const attemptResult = await withDbRetry(async () => {
      const tx = await client.transaction('write');
      let committed = false;
      try {
        const current = await getPomodoroById(tx, pomodoroId);
        if (!current) {
          await tx.rollback();
          return { ok: false as const, reason: 'not_found' as const };
        }
        if (current.mode !== 'group') {
          await tx.rollback();
          return { ok: false as const, reason: 'not_group' as const };
        }
        if (current.status !== 'running' && current.status !== 'paused') {
          await tx.rollback();
          return { ok: false as const, reason: 'not_active' as const };
        }
        if (current.host_user_id === userId) {
          await tx.rollback();
          return { ok: false as const, reason: 'host_cannot_leave' as const };
        }
        if (!current.participants.includes(userId)) {
          await tx.rollback();
          return { ok: false as const, reason: 'not_participant' as const };
        }

        const nextParticipants = current.participants.filter(
          (id) => id !== userId,
        );
        const nowIso = new Date().toISOString();
        const res = await tx.execute({
          sql: `UPDATE active_pomodoros
                SET participants = ?, version = version + 1, updated_at = ?
                WHERE pomodoro_id = ? AND version = ?
                RETURNING *`,
          args: [
            JSON.stringify(nextParticipants),
            nowIso,
            pomodoroId,
            current.version,
          ],
        });

        if (res.rows.length === 0) {
          await tx.rollback();
          return 'conflict' as const;
        }

        await tx.commit();
        committed = true;
        return {
          ok: true as const,
          pomodoro: mapPomodoroRow(res.rows[0] as Record<string, unknown>),
        };
      } finally {
        if (!committed && !tx.closed) {
          await tx.rollback().catch(() => {});
        }
      }
    });

    if (attemptResult !== 'conflict') {
      return attemptResult;
    }
  }

  return { ok: false, reason: 'conflict' };
}

export async function pausePomodoro(
  client: Client,
  pomodoroId: number,
  nowMs: number,
): Promise<ActivePomodoroRow | null> {
  return withDbRetry(async () => {
    const tx = await client.transaction('write');
    let committed = false;
    try {
      const current = await getPomodoroById(tx, pomodoroId);
      if (!current || current.status !== 'running') {
        await tx.rollback();
        return null;
      }

      const remainingSeconds = Math.max(
        0,
        Math.ceil((Date.parse(current.ends_at) - nowMs) / 1000),
      );
      const nowIso = new Date(nowMs).toISOString();

      const res = await tx.execute({
        sql: `UPDATE active_pomodoros
              SET status = 'paused',
                  remaining_seconds = ?,
                  version = version + 1,
                  updated_at = ?
              WHERE pomodoro_id = ? AND status = 'running'
              RETURNING *`,
        args: [remainingSeconds, nowIso, pomodoroId],
      });

      if (res.rows.length === 0) {
        await tx.rollback();
        return null;
      }

      await tx.commit();
      committed = true;
      return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback().catch(() => {});
      }
    }
  });
}

export async function resumePomodoro(
  client: Client,
  pomodoroId: number,
  nowMs: number,
): Promise<ActivePomodoroRow | null> {
  return withDbRetry(async () => {
    const tx = await client.transaction('write');
    let committed = false;
    try {
      const current = await getPomodoroById(tx, pomodoroId);
      if (!current || current.status !== 'paused') {
        await tx.rollback();
        return null;
      }

      const remainingSeconds = current.remaining_seconds ?? 0;
      const newEndsAt = new Date(
        nowMs + remainingSeconds * 1000,
      ).toISOString();
      const nowIso = new Date(nowMs).toISOString();

      const res = await tx.execute({
        sql: `UPDATE active_pomodoros
              SET status = 'running',
                  ends_at = ?,
                  remaining_seconds = NULL,
                  version = version + 1,
                  updated_at = ?
              WHERE pomodoro_id = ? AND status = 'paused'
              RETURNING *`,
        args: [newEndsAt, nowIso, pomodoroId],
      });

      if (res.rows.length === 0) {
        await tx.rollback();
        return null;
      }

      await tx.commit();
      committed = true;
      return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
    } finally {
      if (!committed && !tx.closed) {
        await tx.rollback().catch(() => {});
      }
    }
  });
}

export async function transitionStatusAtomic(
  exec: SqlExecutor,
  pomodoroId: number,
  fromStatuses: PomodoroStatus[],
  toStatus: PomodoroStatus,
  expectedVersion?: number,
): Promise<ActivePomodoroRow | null> {
  if (fromStatuses.length === 0) {
    return null;
  }

  return withExecRetry(exec, async () => {
    const placeholders = fromStatuses.map(() => '?').join(', ');
    const nowIso = new Date().toISOString();
    const args: Array<string | number> = [
      toStatus,
      nowIso,
      pomodoroId,
      ...fromStatuses,
    ];

    let versionClause = '';
    if (expectedVersion !== undefined) {
      versionClause = ' AND version = ?';
      args.push(expectedVersion);
    }

    const res = await exec.execute({
      sql: `UPDATE active_pomodoros
            SET status = ?,
                version = version + 1,
                updated_at = ?
            WHERE pomodoro_id = ?
              AND status IN (${placeholders})${versionClause}
            RETURNING *`,
      args,
    });

    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}

export async function cancelPomodoroAtomic(
  exec: SqlExecutor,
  pomodoroId: number,
  expectedVersion: number,
  remainingSeconds: number,
  phaseCreditedMinutes: number,
  nowMs: number,
): Promise<ActivePomodoroRow | null> {
  return withExecRetry(exec, async () => {
    const nowIso = new Date(nowMs).toISOString();
    const res = await exec.execute({
      sql: `UPDATE active_pomodoros
            SET status = 'cancelled',
                remaining_seconds = ?,
                phase_credited_minutes = ?,
                version = version + 1,
                updated_at = ?
            WHERE pomodoro_id = ?
              AND status IN ('running', 'paused')
              AND version = ?
            RETURNING *`,
      args: [
        Math.max(0, Math.floor(remainingSeconds)),
        Math.max(0, Math.floor(phaseCreditedMinutes)),
        nowIso,
        pomodoroId,
        expectedVersion,
      ],
    });

    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}

export type RestorePomodoroReason =
  | 'not_found'
  | 'not_cancelled'
  | 'already_in_pomodoro'
  | 'channel_group_exists'
  | 'conflict';

export type RestorePomodoroOutcome =
  | { ok: true; pomodoro: ActivePomodoroRow }
  | { ok: false; reason: RestorePomodoroReason };

function getPhaseDurationSeconds(pomodoro: ActivePomodoroRow): number {
  if (pomodoro.phase === 'work') {
    return pomodoro.work_minutes * 60;
  }
  if (pomodoro.phase === 'short_break') {
    return pomodoro.short_break_minutes * 60;
  }
  return pomodoro.long_break_minutes * 60;
}

function resolveRestoredRemainingSeconds(
  pomodoro: ActivePomodoroRow,
): number {
  const maxSeconds = getPhaseDurationSeconds(pomodoro);
  if (
    pomodoro.remaining_seconds !== null &&
    Number.isFinite(pomodoro.remaining_seconds)
  ) {
    return Math.max(
      0,
      Math.min(maxSeconds, Math.floor(pomodoro.remaining_seconds)),
    );
  }

  // Backward compatibility for rows cancelled before remaining_seconds was
  // persisted: transitionStatusAtomic stamps updated_at at cancellation time.
  const endsAtMs = Date.parse(pomodoro.ends_at);
  const cancelledAtMs = Date.parse(pomodoro.updated_at);
  if (Number.isFinite(endsAtMs) && Number.isFinite(cancelledAtMs)) {
    const derived = Math.max(
      0,
      Math.min(maxSeconds, Math.ceil((endsAtMs - cancelledAtMs) / 1000)),
    );
    return derived;
  }
  return maxSeconds;
}

function isUniqueConstraintFailure(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const msg =
    'message' in err && typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : String(err);
  return /UNIQUE constraint failed/i.test(msg) || /SQLITE_CONSTRAINT/i.test(msg);
}

function uniqueConflictReason(err: unknown): RestorePomodoroReason {
  const msg =
    err && typeof err === 'object' && 'message' in err
      ? String((err as { message?: unknown }).message)
      : String(err);
  return /uq_active_group_pomo_per_channel/i.test(msg)
    ? 'channel_group_exists'
    : 'already_in_pomodoro';
}

export async function restoreCancelledPomodoro(
  client: Client,
  pomodoroId: number,
  nowMs: number,
): Promise<RestorePomodoroOutcome> {
  try {
    return await withDbRetry(async () => {
      const tx = await client.transaction('write');
      let committed = false;
      try {
        const current = await getPomodoroById(tx, pomodoroId);
        if (!current) {
          await tx.rollback();
          return { ok: false as const, reason: 'not_found' as const };
        }
        if (current.status !== 'cancelled') {
          await tx.rollback();
          return { ok: false as const, reason: 'not_cancelled' as const };
        }

        if (current.mode === 'group') {
          const existingGroup = await findChannelActiveGroupPomodoro(
            tx,
            current.channel_id,
          );
          if (existingGroup) {
            await tx.rollback();
            return {
              ok: false as const,
              reason: 'channel_group_exists' as const,
            };
          }
        }

        const participantIds =
          current.participants.length > 0
            ? current.participants
            : [current.host_user_id];
        const checked = new Set<string>();
        for (const uid of [...participantIds, current.host_user_id]) {
          if (checked.has(uid)) {
            continue;
          }
          checked.add(uid);
          const active = await findUserActivePomodoro(tx, uid);
          if (active && active.pomodoro_id !== current.pomodoro_id) {
            await tx.rollback();
            return {
              ok: false as const,
              reason: 'already_in_pomodoro' as const,
            };
          }
        }

        const remainingSeconds = resolveRestoredRemainingSeconds(current);
        const nowIso = new Date(nowMs).toISOString();
        const newEndsAt = new Date(
          nowMs + remainingSeconds * 1000,
        ).toISOString();

        const res = await tx.execute({
          sql: `UPDATE active_pomodoros
                SET status = 'running',
                    ends_at = ?,
                    remaining_seconds = NULL,
                    version = version + 1,
                    updated_at = ?
                WHERE pomodoro_id = ?
                  AND status = 'cancelled'
                  AND version = ?
                RETURNING *`,
          args: [newEndsAt, nowIso, pomodoroId, current.version],
        });
        if (res.rows.length === 0) {
          await tx.rollback();
          return { ok: false as const, reason: 'conflict' as const };
        }

        await tx.commit();
        committed = true;
        return {
          ok: true as const,
          pomodoro: mapPomodoroRow(res.rows[0] as Record<string, unknown>),
        };
      } finally {
        if (!committed && !tx.closed) {
          await tx.rollback().catch(() => {});
        }
      }
    });
  } catch (err) {
    if (isUniqueConstraintFailure(err)) {
      return { ok: false, reason: uniqueConflictReason(err) };
    }
    throw err;
  }
}

export type EliminatePomodoroReason = 'not_found' | 'not_cancelled';

export type EliminatePomodoroOutcome =
  | { ok: true; pomodoro: ActivePomodoroRow }
  | { ok: false; reason: EliminatePomodoroReason };

export async function eliminateCancelledPomodoro(
  client: Client,
  pomodoroId: number,
): Promise<EliminatePomodoroOutcome> {
  return withDbRetry(async () => {
    const res = await client.execute({
      sql: `DELETE FROM active_pomodoros
            WHERE pomodoro_id = ?
              AND status = 'cancelled'
            RETURNING *`,
      args: [pomodoroId],
    });
    if (res.rows.length > 0) {
      return {
        ok: true as const,
        pomodoro: mapPomodoroRow(res.rows[0] as Record<string, unknown>),
      };
    }

    const existing = await getPomodoroById(client, pomodoroId);
    if (!existing) {
      return { ok: false as const, reason: 'not_found' as const };
    }
    return { ok: false as const, reason: 'not_cancelled' as const };
  });
}

export async function advancePhaseAtomic(
  exec: SqlExecutor,
  pomodoroId: number,
  expectedCycle: number,
  expectedPhase: PomodoroPhase,
  nextPhase: PomodoroPhase,
  nextCycle: number,
  startedAt: string,
  endsAt: string,
): Promise<ActivePomodoroRow | null> {
  return withExecRetry(exec, async () => {
    const nowIso = new Date().toISOString();
    const res = await exec.execute({
      sql: `UPDATE active_pomodoros
            SET phase = ?,
                cycle_number = ?,
                started_at = ?,
                ends_at = ?,
                remaining_seconds = NULL,
                phase_credited_minutes = 0,
                version = version + 1,
                updated_at = ?
            WHERE pomodoro_id = ?
              AND status = 'running'
              AND cycle_number = ?
              AND phase = ?
            RETURNING *`,
      args: [
        nextPhase,
        nextCycle,
        startedAt,
        endsAt,
        nowIso,
        pomodoroId,
        expectedCycle,
        expectedPhase,
      ],
    });

    if (res.rows.length === 0) {
      return null;
    }
    return mapPomodoroRow(res.rows[0] as Record<string, unknown>);
  });
}
