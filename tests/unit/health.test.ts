import { afterEach, describe, expect, it, vi } from 'vitest';
import { HealthcheckHeartbeat } from '../../src/health/heartbeat.js';
import { createHealthServer, type HealthServer } from '../../src/health/server.js';

describe('HealthServer & HealthcheckHeartbeat', () => {
  let activeServer: HealthServer | null = null;

  afterEach(async () => {
    if (activeServer) {
      await activeServer.stop();
      activeServer = null;
    }
  });

  it('GET /health returns 200 when ready and executes zero DB queries', async () => {
    const pingDb = vi.fn().mockResolvedValue(true);
    activeServer = createHealthServer({
      port: 0,
      healthSecret: 'super-secret',
      isGatewayReady: () => true,
      getGatewayDisconnectedMs: () => 0,
      getConsecutiveDbFailures: () => 0,
      getActiveTimersCount: () => 2,
      pingDb,
    });
    await activeServer.start();

    const res = await fetch(`http://127.0.0.1:${activeServer.getPort()}/health`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.status).toBe('ok');
    expect(body.gateway).toBe('ready');
    expect(body.activeTimersCount).toBe(2);
    expect(pingDb).not.toHaveBeenCalled();
  });

  it('GET /health returns 503 when gateway disconnected > 60s or DB failures >= 3', async () => {
    let gatewayReady = false;
    let disconnectedMs = 61_000;
    let dbFailures = 0;
    const pingDb = vi.fn().mockResolvedValue(true);

    activeServer = createHealthServer({
      port: 0,
      healthSecret: 'super-secret',
      isGatewayReady: () => gatewayReady,
      getGatewayDisconnectedMs: () => disconnectedMs,
      getConsecutiveDbFailures: () => dbFailures,
      getActiveTimersCount: () => 0,
      pingDb,
    });
    await activeServer.start();
    const url = `http://127.0.0.1:${activeServer.getPort()}/health`;

    const res1 = await fetch(url);
    expect(res1.status).toBe(503);

    // Within 60s grace period -> healthy
    disconnectedMs = 30_000;
    const res2 = await fetch(url);
    expect(res2.status).toBe(200);

    // DB failures >= 3 -> degraded even if gateway ready
    gatewayReady = true;
    disconnectedMs = 0;
    dbFailures = 3;
    const res3 = await fetch(url);
    expect(res3.status).toBe(503);
    expect(pingDb).not.toHaveBeenCalled();
  });

  it('GET /health/deep enforces bearer auth and runs pingDb', async () => {
    const pingDb = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    activeServer = createHealthServer({
      port: 0,
      healthSecret: 'my-secret-token',
      isGatewayReady: () => true,
      getGatewayDisconnectedMs: () => 0,
      getConsecutiveDbFailures: () => 0,
      getActiveTimersCount: () => 0,
      pingDb,
    });
    await activeServer.start();
    const base = `http://127.0.0.1:${activeServer.getPort()}`;

    const noAuth = await fetch(`${base}/health/deep`);
    expect(noAuth.status).toBe(401);
    expect(pingDb).not.toHaveBeenCalled();

    const wrongAuth = await fetch(`${base}/health/deep`, {
      headers: { Authorization: 'Bearer wrong' },
    });
    expect(wrongAuth.status).toBe(401);
    expect(pingDb).not.toHaveBeenCalled();

    const okAuth = await fetch(`${base}/health/deep`, {
      headers: { Authorization: 'Bearer my-secret-token' },
    });
    expect(okAuth.status).toBe(200);
    expect(pingDb).toHaveBeenCalledTimes(1);

    const dbDown = await fetch(`${base}/health/deep`, {
      headers: { Authorization: 'Bearer my-secret-token' },
    });
    expect(dbDown.status).toBe(503);
    expect(pingDb).toHaveBeenCalledTimes(2);

    const notFound = await fetch(`${base}/other`);
    expect(notFound.status).toBe(404);
  });

  it('GET /health/deep returns 503 when HEALTH_SECRET is unconfigured', async () => {
    const pingDb = vi.fn().mockResolvedValue(true);
    activeServer = createHealthServer({
      port: 0,
      isGatewayReady: () => true,
      getGatewayDisconnectedMs: () => 0,
      getConsecutiveDbFailures: () => 0,
      getActiveTimersCount: () => 0,
      pingDb,
    });
    await activeServer.start();

    const res = await fetch(`http://127.0.0.1:${activeServer.getPort()}/health/deep`, {
      headers: { Authorization: 'Bearer anything' },
    });
    expect(res.status).toBe(503);
    expect(pingDb).not.toHaveBeenCalled();
  });

  it('HealthcheckHeartbeat pings only when healthy and configured', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response('OK', { status: 200 }));
    let healthy = false;

    const hb = new HealthcheckHeartbeat({
      pingUrl: 'https://hc-ping.com/example',
      isHealthy: () => healthy,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(await hb.pingOnce()).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();

    healthy = true;
    expect(await hb.pingOnce()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    hb.stop();
  });
});
