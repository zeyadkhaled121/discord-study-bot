import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createClient,
  LibsqlError,
  type Client,
  type InStatement,
  type ResultSet,
  type Transaction,
  type TransactionMode,
} from '@libsql/client';
import type { AppLogger } from '../logging/logger.js';
import type { SqlExecutor } from './repositories/types.js';

let consecutiveDbFailures = 0;

export function getConsecutiveDbFailures(): number {
  return consecutiveDbFailures;
}

export function resetConsecutiveDbFailures(): void {
  consecutiveDbFailures = 0;
}

/**
 * In `@libsql/client`'s local sqlite3 driver, `client.transaction()` detaches
 * the underlying connection (`this.#db = null`), which causes `:memory:`
 * databases to lose all tables on the very next `client.execute()` and resets
 * per-connection PRAGMAs like `PRAGMA foreign_keys = ON`.
 * Serializing transactions over the single local connection preserves state
 * and foreign-key enforcement while keeping remote LibSQL clients untouched.
 */
function wrapLocalFileClient(rawClient: Client): Client {
  let lockTail: Promise<void> = Promise.resolve();

  const acquireLock = async (): Promise<() => void> => {
    let release!: () => void;
    const prev = lockTail;
    lockTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    return release;
  };

  const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
    const release = await acquireLock();
    try {
      return await fn();
    } finally {
      release();
    }
  };

  const beginSqlFor = (mode: TransactionMode = 'write'): string => {
    if (mode === 'read') {
      return 'BEGIN DEFERRED';
    }
    if (mode === 'deferred') {
      return 'BEGIN DEFERRED';
    }
    return 'BEGIN IMMEDIATE';
  };

  return {
    get closed() {
      return rawClient.closed;
    },
    get protocol() {
      return rawClient.protocol;
    },
    execute(stmt: InStatement): Promise<ResultSet> {
      return withLock(() => rawClient.execute(stmt));
    },
    batch(
      stmts: Array<InStatement>,
      mode?: TransactionMode,
    ): Promise<Array<ResultSet>> {
      return withLock(() => rawClient.batch(stmts, mode));
    },
    migrate(stmts: Array<InStatement>): Promise<Array<ResultSet>> {
      return withLock(() => rawClient.migrate(stmts));
    },
    executeMultiple(sql: string): Promise<void> {
      return withLock(() => rawClient.executeMultiple(sql));
    },
    sync() {
      return rawClient.sync();
    },
    close(): void {
      rawClient.close();
    },
    async transaction(mode: TransactionMode = 'write'): Promise<Transaction> {
      const release = await acquireLock();
      try {
        await rawClient.execute(beginSqlFor(mode));
      } catch (err) {
        release();
        throw err;
      }

      let txClosed = false;
      const assertOpen = () => {
        if (txClosed) {
          throw new LibsqlError(
            'The transaction is closed',
            'TRANSACTION_CLOSED',
          );
        }
      };

      return {
        get closed() {
          return txClosed;
        },
        async execute(stmt: InStatement): Promise<ResultSet> {
          assertOpen();
          return rawClient.execute(stmt);
        },
        async batch(stmts: Array<InStatement>): Promise<Array<ResultSet>> {
          assertOpen();
          const results: ResultSet[] = [];
          for (const stmt of stmts) {
            results.push(await rawClient.execute(stmt));
          }
          return results;
        },
        async executeMultiple(sql: string): Promise<void> {
          assertOpen();
          await rawClient.executeMultiple(sql);
        },
        async commit(): Promise<void> {
          assertOpen();
          try {
            await rawClient.execute('COMMIT');
            txClosed = true;
          } catch (err) {
            if (!rawClient.closed) {
              try {
                await rawClient.execute('ROLLBACK');
              } catch {
                // Ignore rollback errors if transaction is already rolled back or failed
              }
            }
            txClosed = true;
            throw err;
          } finally {
            release();
          }
        },
        async rollback(): Promise<void> {
          if (txClosed) {
            return;
          }
          txClosed = true;
          try {
            if (!rawClient.closed) {
              await rawClient.execute('ROLLBACK');
            }
          } finally {
            release();
          }
        },
        close(): void {
          if (txClosed) {
            return;
          }
          txClosed = true;
          if (!rawClient.closed) {
            void rawClient
              .execute('ROLLBACK')
              .catch(() => {})
              .finally(release);
          } else {
            release();
          }
        },
      };
    },
  };
}

export function createDbClient(url: string, authToken?: string): Client {
  const client = createClient({
    url,
    ...(authToken ? { authToken } : {}),
  });
  if (client.protocol === 'file') {
    return wrapLocalFileClient(client);
  }
  return client;
}

const PHASE2_COLUMN_MIGRATIONS: ReadonlyArray<{
  table: 'users' | 'study_sessions' | 'active_pomodoros';
  column: string;
  definition: string;
}> = [
  { table: 'users', column: 'last_reminder_date', definition: 'TEXT' },
  {
    table: 'study_sessions',
    column: 'idle_check_sent_at',
    definition: 'TEXT',
  },
  {
    table: 'study_sessions',
    column: 'idle_confirmed_at',
    definition: 'TEXT',
  },
  {
    table: 'active_pomodoros',
    column: 'phase_credited_minutes',
    definition: 'INTEGER NOT NULL DEFAULT 0',
  },
];

function isDuplicateColumnError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const msg =
    'message' in err && typeof (err as { message?: unknown }).message === 'string'
      ? (err as { message: string }).message
      : String(err);
  return /duplicate column name/i.test(msg);
}

async function applyIdempotentColumnMigrations(client: Client): Promise<void> {
  const columnsByTable = new Map<string, Set<string>>();

  for (const table of [
    'users',
    'study_sessions',
    'active_pomodoros',
  ] as const) {
    const info = await client.execute(`PRAGMA table_info(${table});`);
    if (info.rows.length > 0) {
      columnsByTable.set(
        table,
        new Set(info.rows.map((row) => String(row.name))),
      );
    }
  }

  for (const migration of PHASE2_COLUMN_MIGRATIONS) {
    const existingCols = columnsByTable.get(migration.table);
    if (!existingCols || existingCols.has(migration.column)) {
      continue;
    }
    try {
      await client.execute(
        `ALTER TABLE ${migration.table} ADD COLUMN ${migration.column} ${migration.definition};`,
      );
      existingCols.add(migration.column);
    } catch (err) {
      if (!isDuplicateColumnError(err)) {
        throw err;
      }
      existingCols.add(migration.column);
    }
  }
}

export async function initSchema(
  client: Client,
  schemaPathOrSql?: string,
): Promise<void> {
  let sql: string;
  if (!schemaPathOrSql) {
    const schemaPath = fileURLToPath(new URL('./schema.sql', import.meta.url));
    sql = readFileSync(schemaPath, 'utf8');
  } else if (
    schemaPathOrSql.includes('CREATE TABLE') ||
    schemaPathOrSql.includes(';')
  ) {
    sql = schemaPathOrSql;
  } else {
    sql = readFileSync(schemaPathOrSql, 'utf8');
  }

  await client.execute('PRAGMA foreign_keys = ON;');
  await client.executeMultiple(sql);
  await applyIdempotentColumnMigrations(client);
}

function isConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const anyErr = err as { code?: unknown; message?: unknown };
  const code = typeof anyErr.code === 'string' ? anyErr.code : '';
  const msg = typeof anyErr.message === 'string' ? anyErr.message : '';
  if (code.includes('SQLITE_CONSTRAINT')) {
    return true;
  }
  return (
    /UNIQUE constraint failed/i.test(msg) ||
    /CHECK constraint failed/i.test(msg) ||
    /FOREIGN KEY constraint failed/i.test(msg) ||
    /NOT NULL constraint failed/i.test(msg) ||
    /SQLITE_CONSTRAINT/i.test(msg)
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withDbRetry<T>(
  fn: () => Promise<T>,
  logger?: AppLogger,
): Promise<T> {
  const backoffDelays = [0, 100, 400];
  let lastErr: unknown;

  for (let attempt = 0; attempt < backoffDelays.length; attempt++) {
    const delay = backoffDelays[attempt];
    if (delay > 0) {
      await sleep(delay);
    }
    try {
      const result = await fn();
      consecutiveDbFailures = 0;
      return result;
    } catch (err) {
      if (isConstraintError(err)) {
        throw err;
      }
      lastErr = err;
      logger?.warn(
        { attempt: attempt + 1, err: err instanceof Error ? err.message : String(err) },
        'Database operation failed; retrying if attempts remain',
      );
    }
  }

  consecutiveDbFailures += 1;
  throw lastErr;
}

export function isDbClient(exec: SqlExecutor): exec is Client {
  return (
    exec !== null &&
    typeof exec === 'object' &&
    'transaction' in exec &&
    typeof (exec as Partial<Client>).transaction === 'function'
  );
}

export async function withExecRetry<T>(
  exec: SqlExecutor,
  fn: () => Promise<T>,
  logger?: AppLogger,
): Promise<T> {
  if (isDbClient(exec)) {
    return withDbRetry(fn, logger);
  }
  return fn();
}

export async function pingDb(client: Client): Promise<boolean> {
  try {
    await client.execute('SELECT 1');
    consecutiveDbFailures = 0;
    return true;
  } catch {
    consecutiveDbFailures += 1;
    return false;
  }
}
