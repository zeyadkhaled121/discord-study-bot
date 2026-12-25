import { timingSafeEqual } from 'node:crypto';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { HEALTH_CONSTANTS } from '../config/constants.js';
import type { AppLogger } from '../logging/logger.js';

export interface HealthServerDeps {
  port: number;
  healthSecret?: string;
  isGatewayReady: () => boolean;
  getGatewayDisconnectedMs: () => number;
  getConsecutiveDbFailures: () => number;
  getActiveTimersCount: () => number;
  pingDb: () => Promise<boolean>;
  logger?: AppLogger;
}

export interface HealthServer {
  start(): Promise<void>;
  stop(): Promise<void>;
  getPort(): number;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: Record<string, unknown>,
): void {
  const payload = JSON.stringify(body);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(payload);
}

function constantTimeBearerMatch(
  authHeader: string | undefined,
  secret: string,
): boolean {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice('Bearer '.length);
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(secret, 'utf8');
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export function createHealthServer(deps: HealthServerDeps): HealthServer {
  const startTimeMs = Date.now();
  let server: Server | null = null;

  const handleRequest = async (
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> => {
    const method = req.method ?? 'GET';
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;

    if (method === 'GET' && pathname === '/health') {
      const gatewayReady = deps.isGatewayReady();
      const gatewayDisconnectedMs = deps.getGatewayDisconnectedMs();
      const consecutiveDbFailures = deps.getConsecutiveDbFailures();
      const activeTimersCount = deps.getActiveTimersCount();

      const healthy =
        (gatewayReady ||
          gatewayDisconnectedMs <=
            HEALTH_CONSTANTS.GATEWAY_DISCONNECT_DEGRADED_MS) &&
        consecutiveDbFailures < HEALTH_CONSTANTS.MAX_CONSECUTIVE_DB_FAILURES;

      sendJson(res, healthy ? 200 : 503, {
        status: healthy ? 'ok' : 'degraded',
        gateway: gatewayReady ? 'ready' : 'disconnected',
        gatewayDisconnectedMs,
        uptimeSeconds: Math.floor((Date.now() - startTimeMs) / 1000),
        activeTimersCount,
        consecutiveDbFailures,
      });
      return;
    }

    if (method === 'GET' && pathname === '/health/deep') {
      const secret = deps.healthSecret?.trim();
      if (!secret) {
        sendJson(res, 503, {
          status: 'unconfigured',
          error: 'HEALTH_SECRET is not configured',
        });
        return;
      }

      const authHeader =
        typeof req.headers.authorization === 'string'
          ? req.headers.authorization
          : undefined;
      if (!constantTimeBearerMatch(authHeader, secret)) {
        sendJson(res, 401, {
          status: 'unauthorized',
          error: 'Invalid or missing bearer token',
        });
        return;
      }

      const dbOk = await deps.pingDb();
      sendJson(res, dbOk ? 200 : 503, {
        status: dbOk ? 'ok' : 'degraded',
        db: dbOk ? 'ok' : 'error',
        consecutiveDbFailures: deps.getConsecutiveDbFailures(),
      });
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  };

  return {
    start(): Promise<void> {
      return new Promise((resolve, reject) => {
        if (server) {
          resolve();
          return;
        }
        const srv = createServer((req, res) => {
          void handleRequest(req, res).catch((err) => {
            deps.logger?.error(
              { err: err instanceof Error ? err.message : String(err) },
              'Unhandled error in health server',
            );
            if (!res.headersSent) {
              sendJson(res, 500, { error: 'Internal server error' });
            } else {
              res.end();
            }
          });
        });

        srv.once('error', reject);
        srv.listen(deps.port, '0.0.0.0', () => {
          srv.removeListener('error', reject);
          server = srv;
          resolve();
        });
      });
    },

    stop(): Promise<void> {
      return new Promise((resolve, reject) => {
        if (!server) {
          resolve();
          return;
        }
        const srv = server;
        server = null;
        srv.close((err) => {
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
    },

    getPort(): number {
      if (!server) {
        return deps.port;
      }
      const addr = server.address() as AddressInfo | null;
      return addr?.port ?? deps.port;
    },
  };
}
