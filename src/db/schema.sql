PRAGMA foreign_keys = ON;

-- 1. USERS
CREATE TABLE IF NOT EXISTS users (
    user_id                   TEXT PRIMARY KEY,
    username                  TEXT NOT NULL DEFAULT 'Student',
    display_name              TEXT NOT NULL DEFAULT 'Student',
    timezone                  TEXT NOT NULL DEFAULT 'UTC',
    total_xp                  INTEGER NOT NULL DEFAULT 0 CHECK (total_xp >= 0),
    level                     INTEGER NOT NULL DEFAULT 1 CHECK (level >= 1),
    total_focus_minutes       INTEGER NOT NULL DEFAULT 0 CHECK (total_focus_minutes >= 0),
    total_sessions            INTEGER NOT NULL DEFAULT 0 CHECK (total_sessions >= 0),
    daily_goal_minutes        INTEGER NOT NULL DEFAULT 60 CHECK (daily_goal_minutes BETWEEN 10 AND 720),
    notification_mode         TEXT NOT NULL DEFAULT 'dm' CHECK (notification_mode IN ('dm', 'channel', 'silent')),
    public_wins               INTEGER NOT NULL DEFAULT 1 CHECK (public_wins IN (0, 1)),
    global_leaderboard_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (global_leaderboard_opt_in IN (0, 1)),
    reminder_hour_local       INTEGER CHECK (reminder_hour_local IS NULL OR reminder_hour_local BETWEEN 0 AND 23),
    last_reminder_date        TEXT,
    created_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at                TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_users_leaderboard_xp ON users (total_xp DESC, user_id);
CREATE INDEX IF NOT EXISTS idx_users_leaderboard_minutes ON users (total_focus_minutes DESC, user_id);

-- 2. GUILD SETTINGS
CREATE TABLE IF NOT EXISTS guild_settings (
    guild_id                 TEXT PRIMARY KEY,
    pomodoro_channel_id      TEXT,
    wins_channel_id          TEXT,
    weekly_recap_channel_id  TEXT,
    log_channel_id           TEXT,
    study_vc_channel_ids     TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(study_vc_channel_ids)),
    default_work_min         INTEGER NOT NULL DEFAULT 25 CHECK (default_work_min BETWEEN 10 AND 120),
    default_short_break_min  INTEGER NOT NULL DEFAULT 5  CHECK (default_short_break_min BETWEEN 1 AND 30),
    default_long_break_min   INTEGER NOT NULL DEFAULT 15 CHECK (default_long_break_min BETWEEN 5 AND 60),
    cycles_before_long_break INTEGER NOT NULL DEFAULT 4  CHECK (cycles_before_long_break BETWEEN 1 AND 8),
    xp_per_minute            INTEGER NOT NULL DEFAULT 1  CHECK (xp_per_minute BETWEEN 0 AND 10),
    allow_vc_tracking        INTEGER NOT NULL DEFAULT 1  CHECK (allow_vc_tracking IN (0, 1)),
    pause_on_deafen          INTEGER NOT NULL DEFAULT 1  CHECK (pause_on_deafen IN (0, 1)),
    leaderboard_public       INTEGER NOT NULL DEFAULT 1  CHECK (leaderboard_public IN (0, 1)),
    created_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at               TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

-- 3. ACTIVE POMODOROS (Persistent Timer State)
CREATE TABLE IF NOT EXISTS active_pomodoros (
    pomodoro_id         INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id            TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
    channel_id          TEXT NOT NULL,
    message_id          TEXT,
    host_user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    mode                TEXT NOT NULL DEFAULT 'solo' CHECK (mode IN ('solo', 'group')),
    session_goal        TEXT CHECK (session_goal IS NULL OR length(session_goal) <= 120),
    phase               TEXT NOT NULL CHECK (phase IN ('work', 'short_break', 'long_break')),
    status              TEXT NOT NULL DEFAULT 'running'
                        CHECK (status IN ('running', 'paused', 'completed', 'cancelled', 'expired_stale')),
    cycle_number        INTEGER NOT NULL DEFAULT 1 CHECK (cycle_number >= 1),
    total_cycles        INTEGER NOT NULL DEFAULT 4 CHECK (total_cycles BETWEEN 1 AND 8),
    work_minutes        INTEGER NOT NULL CHECK (work_minutes BETWEEN 10 AND 120),
    short_break_minutes INTEGER NOT NULL CHECK (short_break_minutes BETWEEN 1 AND 30),
    long_break_minutes  INTEGER NOT NULL CHECK (long_break_minutes BETWEEN 5 AND 60),
    started_at          TEXT NOT NULL,
    ends_at             TEXT NOT NULL,
    remaining_seconds   INTEGER CHECK (remaining_seconds IS NULL OR remaining_seconds >= 0),
    phase_credited_minutes INTEGER NOT NULL DEFAULT 0 CHECK (phase_credited_minutes >= 0),
    participants        TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(participants)),
    version             INTEGER NOT NULL DEFAULT 1,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_group_pomo_per_channel
    ON active_pomodoros (channel_id)
    WHERE mode = 'group' AND status IN ('running', 'paused');

CREATE UNIQUE INDEX IF NOT EXISTS uq_active_solo_pomo_per_host
    ON active_pomodoros (host_user_id)
    WHERE mode = 'solo' AND status IN ('running', 'paused');

CREATE INDEX IF NOT EXISTS idx_active_pomo_recovery
    ON active_pomodoros (ends_at ASC)
    WHERE status = 'running';

CREATE INDEX IF NOT EXISTS idx_active_pomo_guild_status
    ON active_pomodoros (guild_id, status);

-- 4. STUDY SESSIONS (Immutable Ledger + Open VC Sessions)
CREATE TABLE IF NOT EXISTS study_sessions (
    session_id       INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id          TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    guild_id         TEXT NOT NULL REFERENCES guild_settings(guild_id) ON DELETE CASCADE,
    source_type      TEXT NOT NULL CHECK (source_type IN ('pomodoro', 'voice', 'manual')),
    pomodoro_id      INTEGER REFERENCES active_pomodoros(pomodoro_id) ON DELETE SET NULL,
    channel_id       TEXT,
    tag              TEXT CHECK (tag IS NULL OR length(tag) <= 32),
    is_coworking     INTEGER NOT NULL DEFAULT 0 CHECK (is_coworking IN (0, 1)),
    started_at       TEXT NOT NULL,
    ended_at         TEXT,
    local_date       TEXT, -- 'YYYY-MM-DD' in user timezone (with 02:00 grace)
    duration_minutes INTEGER NOT NULL DEFAULT 0 CHECK (duration_minutes >= 0),
    xp_earned        INTEGER NOT NULL DEFAULT 0 CHECK (xp_earned >= 0),
    status           TEXT NOT NULL DEFAULT 'active'
                     CHECK (status IN ('active', 'completed', 'cancelled', 'recovered_stale')),
    idempotency_key  TEXT UNIQUE, -- e.g. 'pomo:42:c1:123456789'
    idle_check_sent_at TEXT,
    idle_confirmed_at  TEXT,
    created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_open_vc_session
    ON study_sessions (user_id, guild_id)
    WHERE source_type = 'voice' AND ended_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_guild_completed
    ON study_sessions (guild_id, ended_at DESC, user_id)
    WHERE status = 'completed';

CREATE INDEX IF NOT EXISTS idx_sessions_user_history
    ON study_sessions (user_id, started_at DESC);

CREATE INDEX IF NOT EXISTS idx_sessions_user_local_date
    ON study_sessions (user_id, local_date, status);

CREATE INDEX IF NOT EXISTS idx_sessions_open_sweep
    ON study_sessions (started_at ASC)
    WHERE ended_at IS NULL;

-- 5. TASKS (Per-User Study To-Do List; max 20 open tasks enforced in app/DB)
CREATE TABLE IF NOT EXISTS tasks (
    task_id             INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id             TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    guild_id            TEXT REFERENCES guild_settings(guild_id) ON DELETE SET NULL,
    title               TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    is_completed        INTEGER NOT NULL DEFAULT 0 CHECK (is_completed IN (0, 1)),
    estimated_pomodoros INTEGER NOT NULL DEFAULT 1 CHECK (estimated_pomodoros BETWEEN 1 AND 20),
    completed_pomodoros INTEGER NOT NULL DEFAULT 0 CHECK (completed_pomodoros >= 0),
    due_at              TEXT,
    completed_at        TEXT,
    created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_tasks_user_active
    ON tasks (user_id, is_completed, created_at DESC);

-- 6. ACHIEVEMENTS (Static Seeded Catalog — 16 Badges across 4 Pillars)
CREATE TABLE IF NOT EXISTS achievements (
    achievement_id  TEXT PRIMARY KEY,
    name            TEXT NOT NULL UNIQUE,
    description     TEXT NOT NULL,
    category        TEXT NOT NULL CHECK (category IN ('consistency', 'milestones', 'group_study', 'deep_work')),
    threshold_value INTEGER NOT NULL CHECK (threshold_value > 0),
    xp_reward       INTEGER NOT NULL DEFAULT 0 CHECK (xp_reward >= 0),
    badge_emoji     TEXT NOT NULL DEFAULT '🏆',
    is_active       INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
);

-- 7. USER ACHIEVEMENTS (Unlocked Badges)
CREATE TABLE IF NOT EXISTS user_achievements (
    user_id        TEXT NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
    achievement_id TEXT NOT NULL REFERENCES achievements(achievement_id) ON DELETE CASCADE,
    unlocked_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    progress_value INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, achievement_id)
);

CREATE INDEX IF NOT EXISTS idx_user_achievements_recent
    ON user_achievements (user_id, unlocked_at DESC);

-- 8. STREAKS (Per-User Daily Study Streak; max 2 freeze tokens)
CREATE TABLE IF NOT EXISTS streaks (
    user_id               TEXT PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
    current_streak        INTEGER NOT NULL DEFAULT 0 CHECK (current_streak >= 0),
    longest_streak        INTEGER NOT NULL DEFAULT 0 CHECK (longest_streak >= 0),
    last_study_date       TEXT, -- 'YYYY-MM-DD' in users.timezone
    freeze_tokens         INTEGER NOT NULL DEFAULT 1 CHECK (freeze_tokens BETWEEN 0 AND 2),
    last_freeze_used_date TEXT,
    updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_streaks_leaderboard
    ON streaks (current_streak DESC, longest_streak DESC, user_id);

-- SEED DATA: 16 Achievements (4 Pillars x 4 Tiers)
INSERT OR IGNORE INTO achievements (achievement_id, name, description, category, threshold_value, xp_reward, badge_emoji) VALUES
    ('streak_3',    'Spark',                 'Maintain a 3-day study streak',                   'consistency', 3,     25,   '🔥'),
    ('streak_7',    'Habit Builder',         'Maintain a 7-day study streak',                   'consistency', 7,     75,   '🔥'),
    ('streak_30',   'Unbreakable',           'Maintain a 30-day study streak',                  'consistency', 30,    300,  '⚡'),
    ('streak_100',  'Centurion',             'Maintain a 100-day study streak',                 'consistency', 100,   1000, '👑'),
    ('hours_10',    'First Steps',           'Log 10 total hours (600 minutes) of study',       'milestones',  600,   50,   '📘'),
    ('hours_50',    'Scholar',               'Log 50 total hours (3,000 minutes) of study',     'milestones',  3000,  150,  '📚'),
    ('hours_250',   'Deep Scholar',          'Log 250 total hours (15,000 minutes) of study',   'milestones',  15000, 500,  '🎓'),
    ('hours_1000',  'Grandmaster',           'Log 1,000 total hours (60,000 minutes) of study', 'milestones',  60000, 1500, '🏛️'),
    ('cowork_1',    'Study Buddy',           'Complete 1 co-working block (>=20m)',             'group_study', 1,     25,   '🤝'),
    ('cowork_10',   'Squad Regular',         'Complete 10 co-working blocks (>=20m)',           'group_study', 10,    100,  '👥'),
    ('cowork_50',   'Accountability Pillar', 'Complete 50 co-working blocks (>=20m)',           'group_study', 50,    250,  '🛡️'),
    ('cowork_200',  'Hall Anchor',           'Complete 200 co-working blocks (>=20m)',          'group_study', 200,   600,  '🌟'),
    ('deep_50_1',   'Locked In',             'Complete 1 uninterrupted >=50m work block',       'deep_work',   1,     30,   '🧠'),
    ('deep_50_5',   'Flow State',            'Complete 5 uninterrupted >=50m work blocks',      'deep_work',   5,     100,  '🌊'),
    ('deep_90_1',   'Ultradian',             'Complete 1 uninterrupted >=90m work block',       'deep_work',   1,     75,   '⏳'),
    ('deep_50_25',  'Monk Mode',             'Complete 25 uninterrupted >=50m work blocks',     'deep_work',   25,    350,  '🧘');
