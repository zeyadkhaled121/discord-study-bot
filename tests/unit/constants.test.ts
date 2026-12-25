import { describe, expect, it } from 'vitest';
import {
  computeLocalDate,
  computePhase1Xp,
  HEALTH_CONSTANTS,
  isValidTimezone,
  LIMITS,
  POMODORO_PRESETS,
  RATE_LIMITS,
  renderProgressBar,
  sanitizeMentionText,
  TIMER_CONSTANTS,
  xpForLevel,
} from '../../src/config/constants.js';
import { loadDeployEnv, loadEnv } from '../../src/config/env.js';

describe('constants & pure helpers', () => {
  it('defines canonical Phase 1 bounds and presets', () => {
    expect(LIMITS.MIN_WORK_MIN).toBe(10);
    expect(LIMITS.MAX_WORK_MIN).toBe(120);
    expect(LIMITS.MIN_SHORT_BREAK_MIN).toBe(1);
    expect(LIMITS.MAX_SHORT_BREAK_MIN).toBe(30);
    expect(LIMITS.MIN_LONG_BREAK_MIN).toBe(5);
    expect(LIMITS.MAX_LONG_BREAK_MIN).toBe(60);
    expect(LIMITS.MIN_CYCLES).toBe(1);
    expect(LIMITS.MAX_CYCLES).toBe(8);
    expect(LIMITS.MAX_OPEN_TASKS).toBe(20);
    expect(LIMITS.MIN_VALID_SESSION_MIN).toBe(10);
    expect(LIMITS.COWORKING_MIN_BLOCK_MIN).toBe(20);

    expect(TIMER_CONSTANTS.MAX_TIMEOUT_MS).toBe(21_600_000);
    expect(TIMER_CONSTANTS.EMBED_EDIT_DEBOUNCE_MS).toBe(1_500);
    expect(TIMER_CONSTANTS.OPTIMISTIC_UPDATE_RETRIES).toBe(3);

    expect(RATE_LIMITS.POMO_BUTTON).toEqual({ max: 1, windowMs: 2_000 });
    expect(HEALTH_CONSTANTS.MAX_CONSECUTIVE_DB_FAILURES).toBe(3);
    expect(POMODORO_PRESETS['25_5'].work).toBe(25);
    expect(POMODORO_PRESETS['50_10'].work).toBe(50);
    expect(POMODORO_PRESETS['90_20'].work).toBe(90);
  });

  it('computes Phase 1 XP as 0 and quadratic xpForLevel', () => {
    expect(computePhase1Xp()).toBe(0);
    expect(xpForLevel(1)).toBe(100);
    expect(xpForLevel(3)).toBe(450);
    expect(xpForLevel(5)).toBe(1000);
    expect(xpForLevel(10)).toBe(3250);
    expect(xpForLevel(0)).toBe(0);
  });

  it('renders Unicode progress bars accurately', () => {
    expect(renderProgressBar(36, 60)).toBe('██████░░░░ 60%');
    expect(renderProgressBar(0, 60)).toBe('░░░░░░░░░░ 0%');
    expect(renderProgressBar(120, 60)).toBe('██████████ 100%');
    expect(renderProgressBar(10, 0)).toBe('██████████ 100%');
  });

  it('neutralizes @everyone, @here, and role mentions', () => {
    const out = sanitizeMentionText('Study @everyone and @HERE with <@&987654321>');
    expect(out).not.toContain('@everyone');
    expect(out).not.toContain('@here');
    expect(out).not.toContain('@HERE');
    expect(out).not.toContain('<@&987654321>');
    expect(out).toContain('@\u200beveryone');
    expect(out).toContain('@\u200bHERE');
  });

  it('validates IANA timezones', () => {
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('Asia/Tokyo')).toBe(true);
    expect(isValidTimezone('')).toBe(false);
    expect(isValidTimezone('Mars/Olympus_Mons')).toBe(false);
  });

  it('computes local date with 02:00 spillover grace', () => {
    // 2026-03-15T01:30:00Z -> minus 2h = 2026-03-14T23:30:00Z -> '2026-03-14' in UTC
    const beforeGrace = Date.UTC(2026, 2, 15, 1, 30, 0);
    expect(computeLocalDate(beforeGrace, 'UTC')).toBe('2026-03-14');

    // 2026-03-15T02:15:00Z -> minus 2h = 2026-03-15T00:15:00Z -> '2026-03-15' in UTC
    const afterGrace = Date.UTC(2026, 2, 15, 2, 15, 0);
    expect(computeLocalDate(afterGrace, 'UTC')).toBe('2026-03-15');

    // Invalid timezone falls back safely to UTC
    expect(computeLocalDate(beforeGrace, 'Invalid/Zone')).toBe('2026-03-14');
  });

  it('preprocesses empty strings in env config cleanly', () => {
    const cfg = loadEnv({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: 'cid',
      DISCORD_GUILD_ID: '',
      TURSO_DATABASE_URL: ':memory:',
      TURSO_AUTH_TOKEN: '',
      AXIOM_TOKEN: '',
      AXIOM_DATASET: '',
      HEALTH_SECRET: '',
      HEALTHCHECK_PING_URL: '',
      PORT: '',
      NODE_ENV: '',
      LOG_LEVEL: '',
    });
    expect(cfg.PORT).toBe(10000);
    expect(cfg.NODE_ENV).toBe('development');
    expect(cfg.LOG_LEVEL).toBe('info');
    expect(cfg.AXIOM_DATASET).toBe('study-bot-logs');
    expect(cfg.HEALTHCHECK_PING_URL).toBeUndefined();
    expect(cfg.DISCORD_GUILD_ID).toBeUndefined();

    const deployCfg = loadDeployEnv({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: 'cid',
      DISCORD_GUILD_ID: '',
    });
    expect(deployCfg.DISCORD_GUILD_ID).toBeUndefined();
  });

  it('falls back to Wispbyte/Pterodactyl SERVER_PORT when PORT is unset', () => {
    const withServerPort = loadEnv({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: 'cid',
      TURSO_DATABASE_URL: ':memory:',
      SERVER_PORT: '25614',
    });
    expect(withServerPort.PORT).toBe(25614);

    const withBoth = loadEnv({
      DISCORD_TOKEN: 'tok',
      DISCORD_CLIENT_ID: 'cid',
      TURSO_DATABASE_URL: ':memory:',
      PORT: '8080',
      SERVER_PORT: '25614',
    });
    expect(withBoth.PORT).toBe(8080);
  });
});
