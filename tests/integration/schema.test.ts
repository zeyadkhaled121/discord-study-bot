import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Client } from '@libsql/client';
import { createDbClient, initSchema } from '../../src/db/client.js';

describe('Database schema & constraints', () => {
  let client: Client;

  beforeEach(async () => {
    client = createDbClient(':memory:');
    await initSchema(client);
  });

  afterEach(() => {
    client.close();
  });

  it('creates all 8 canonical tables and enables foreign_keys', async () => {
    const tablesRes = await client.execute(
      `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`,
    );
    const tableNames = tablesRes.rows.map((r) => String(r.name));
    expect(tableNames).toEqual([
      'achievements',
      'active_pomodoros',
      'guild_settings',
      'streaks',
      'study_sessions',
      'tasks',
      'user_achievements',
      'users',
    ]);

    const fkRes = await client.execute('PRAGMA foreign_keys;');
    expect(Number(fkRes.rows[0].foreign_keys)).toBe(1);

    // Verify FK enforcement rejects orphaned pomodoro insert
    await expect(
      client.execute({
        sql: `INSERT INTO active_pomodoros (
                guild_id, channel_id, host_user_id, phase, work_minutes,
                short_break_minutes, long_break_minutes, started_at, ends_at
              ) VALUES ('missing-guild', 'c1', 'missing-user', 'work', 25, 5, 15, '2026-01-01T00:00:00.000Z', '2026-01-01T00:25:00.000Z')`,
        args: [],
      }),
    ).rejects.toThrow();
  });

  it('stores restore progress metadata on active_pomodoros', async () => {
    const info = await client.execute('PRAGMA table_info(active_pomodoros);');
    const columnNames = info.rows.map((r) => String(r.name));
    expect(columnNames).toContain('remaining_seconds');
    expect(columnNames).toContain('phase_credited_minutes');
  });

  it('seeds all 16 achievements across 4 pillars and is idempotent', async () => {
    await initSchema(client);

    const res = await client.execute(
      'SELECT category, COUNT(*) AS cnt FROM achievements GROUP BY category ORDER BY category',
    );
    expect(res.rows.map((r) => ({ category: r.category, cnt: Number(r.cnt) }))).toEqual([
      { category: 'consistency', cnt: 4 },
      { category: 'deep_work', cnt: 4 },
      { category: 'group_study', cnt: 4 },
      { category: 'milestones', cnt: 4 },
    ]);

    const total = await client.execute('SELECT COUNT(*) AS cnt FROM achievements');
    expect(Number(total.rows[0].cnt)).toBe(16);
  });

  it('enforces CHECK constraints on pomodoros, tasks, and user goals', async () => {
    await client.execute({
      sql: "INSERT INTO guild_settings (guild_id) VALUES ('g1')",
      args: [],
    });
    await client.execute({
      sql: "INSERT INTO users (user_id) VALUES ('u1')",
      args: [],
    });

    // Out-of-range work_minutes (9 < 10)
    await expect(
      client.execute({
        sql: `INSERT INTO active_pomodoros (
                guild_id, channel_id, host_user_id, phase, work_minutes,
                short_break_minutes, long_break_minutes, started_at, ends_at
              ) VALUES ('g1', 'c1', 'u1', 'work', 9, 5, 15, '2026-01-01T00:00:00.000Z', '2026-01-01T00:09:00.000Z')`,
        args: [],
      }),
    ).rejects.toThrow();

    // Out-of-range short_break_minutes (31 > 30)
    await expect(
      client.execute({
        sql: `INSERT INTO active_pomodoros (
                guild_id, channel_id, host_user_id, phase, work_minutes,
                short_break_minutes, long_break_minutes, started_at, ends_at
              ) VALUES ('g1', 'c1', 'u1', 'work', 25, 31, 15, '2026-01-01T00:00:00.000Z', '2026-01-01T00:25:00.000Z')`,
        args: [],
      }),
    ).rejects.toThrow();

    // Out-of-range long_break_minutes (61 > 60)
    await expect(
      client.execute({
        sql: `INSERT INTO active_pomodoros (
                guild_id, channel_id, host_user_id, phase, work_minutes,
                short_break_minutes, long_break_minutes, started_at, ends_at
              ) VALUES ('g1', 'c1', 'u1', 'work', 25, 5, 61, '2026-01-01T00:00:00.000Z', '2026-01-01T00:25:00.000Z')`,
        args: [],
      }),
    ).rejects.toThrow();

    // Out-of-range total_cycles (9 > 8)
    await expect(
      client.execute({
        sql: `INSERT INTO active_pomodoros (
                guild_id, channel_id, host_user_id, phase, total_cycles, work_minutes,
                short_break_minutes, long_break_minutes, started_at, ends_at
              ) VALUES ('g1', 'c1', 'u1', 'work', 9, 25, 5, 15, '2026-01-01T00:00:00.000Z', '2026-01-01T00:25:00.000Z')`,
        args: [],
      }),
    ).rejects.toThrow();

    // Empty task title
    await expect(
      client.execute({
        sql: "INSERT INTO tasks (user_id, title) VALUES ('u1', '')",
        args: [],
      }),
    ).rejects.toThrow();

    // Daily goal out of range (9 < 10)
    await expect(
      client.execute({
        sql: "UPDATE users SET daily_goal_minutes = 9 WHERE user_id = 'u1'",
        args: [],
      }),
    ).rejects.toThrow();
  });
});
