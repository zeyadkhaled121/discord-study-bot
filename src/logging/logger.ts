import pino, { type Logger as PinoLogger } from 'pino';

export interface AppLogger {
  fatal(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  debug(obj: unknown, msg?: string): void;
  trace(obj: unknown, msg?: string): void;
  flush(): Promise<void>;
  stop(): Promise<void>;
}

export interface CreateLoggerOptions {
  level?: string;
  axiomToken?: string;
  axiomDataset?: string;
  fetchImpl?: typeof fetch;
}

const MAX_QUEUE = 200;
const BATCH_SIZE = 25;
const FLUSH_INTERVAL_MS = 5_000;

interface AxiomEvent {
  _time: string;
  level: string;
  message?: string;
  [key: string]: unknown;
}

export function createLogger(options: CreateLoggerOptions = {}): AppLogger {
  const level = options.level ?? 'info';
  const axiomToken = options.axiomToken?.trim() || undefined;
  const axiomDataset = options.axiomDataset?.trim() || 'study-bot-logs';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  const baseLogger: PinoLogger = pino({
    level,
    redact: {
      paths: [
        'token',
        'authorization',
        'authToken',
        '*.token',
        '*.authToken',
        'headers.authorization',
        'req.headers.authorization',
      ],
      censor: '[REDACTED]',
    },
  });

  const queue: AxiomEvent[] = [];
  let flushInFlight: Promise<void> | null = null;
  let stopped = false;

  const enqueue = (
    lvl: string,
    lvlNum: number,
    obj: unknown,
    msg?: string,
  ) => {
    if (!axiomToken || stopped) {
      return;
    }

    const isRecord = obj !== null && typeof obj === 'object' && !Array.isArray(obj);
    const hasEvent = isRecord && 'event' in obj && (obj as Record<string, unknown>).event !== undefined;
    if (lvlNum < 40 && !hasEvent) {
      return;
    }

    const entry: AxiomEvent = {
      _time: new Date().toISOString(),
      level: lvl,
      ...(isRecord
        ? sanitizeForAxiom(obj as Record<string, unknown>)
        : { data: sanitizeValue(obj, new WeakSet(), 0) }),
      ...(msg !== undefined ? { message: msg } : {}),
    };

    if (queue.length >= MAX_QUEUE) {
      queue.shift();
    }
    queue.push(entry);
  };

  const doFlush = async (): Promise<void> => {
    if (!axiomToken || queue.length === 0) {
      return;
    }
    while (queue.length > 0) {
      const batch = queue.splice(0, BATCH_SIZE);
      try {
        const res = await fetchImpl(
          `https://api.axiom.co/v1/datasets/${encodeURIComponent(axiomDataset)}/ingest`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${axiomToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(batch),
            signal: AbortSignal.timeout(5_000),
          },
        );
        if (!res.ok) {
          baseLogger.debug({ status: res.status }, 'Axiom ingest returned non-OK');
        }
      } catch {
        // Never throw unhandled rejections from log shipping
      }
    }
  };

  const flush = async (): Promise<void> => {
    if (flushInFlight) {
      return flushInFlight;
    }
    flushInFlight = doFlush().finally(() => {
      flushInFlight = null;
    });
    return flushInFlight;
  };

  let timer: ReturnType<typeof setInterval> | null = null;
  if (axiomToken) {
    timer = setInterval(() => {
      void flush();
    }, FLUSH_INTERVAL_MS);
    timer.unref();
  }

  const logWith =
    (
      method: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace',
      lvlNum: number,
    ) =>
    (obj: unknown, msg?: string) => {
      if (typeof obj === 'string' && msg === undefined) {
        baseLogger[method](obj);
        enqueue(method, lvlNum, {}, obj);
      } else {
        baseLogger[method](obj as object, msg);
        enqueue(method, lvlNum, obj, msg);
      }
    };

  return {
    fatal: logWith('fatal', 60),
    error: logWith('error', 50),
    warn: logWith('warn', 40),
    info: logWith('info', 30),
    debug: logWith('debug', 20),
    trace: logWith('trace', 10),
    flush,
    async stop(): Promise<void> {
      stopped = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      await flush();
    },
  };
}

const REDACTED_KEYS = new Set(['token', 'authorization', 'authtoken']);
const MAX_SANITIZE_DEPTH = 10;

function isPlainObject(value: object): value is Record<string, unknown> {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }

  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack };
  }

  if (seen.has(value)) {
    return '[Circular]';
  }

  if (depth >= MAX_SANITIZE_DEPTH) {
    return '[MaxDepth]';
  }

  if (Array.isArray(value)) {
    seen.add(value);
    try {
      return value.map((item) => sanitizeValue(item, seen, depth + 1));
    } finally {
      seen.delete(value);
    }
  }

  if (!isPlainObject(value)) {
    return value;
  }

  seen.add(value);
  try {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (REDACTED_KEYS.has(k.toLowerCase())) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v, seen, depth + 1);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeForAxiom(obj: Record<string, unknown>): Record<string, unknown> {
  return sanitizeValue(obj, new WeakSet(), 0) as Record<string, unknown>;
}
