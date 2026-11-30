import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createShutdown } from '../../src/lifecycle/shutdown.js';
import { silentLogger } from '../helpers/test-app.js';

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  server?.close();
});

function listen(
  handler: Parameters<typeof createServer>[1],
): Promise<{ srv: Server; port: number }> {
  const srv = createServer(handler);
  server = srv;
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, port: (srv.address() as AddressInfo).port });
    });
  });
}

describe('createShutdown', () => {
  it('drains, lets in-flight requests finish, closes resources, exits 0', async () => {
    let release: () => void = () => undefined;
    let arrived: () => void = () => undefined;
    const reached = new Promise<void>((r) => (arrived = r));
    const { srv, port } = await listen((_req, res) => {
      release = () => res.end('done');
      arrived();
    });
    const inflight = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.text());
    // Wait until the request is really in flight (a fixed sleep is flaky under load, FC-L1).
    await reached;

    const order: string[] = [];
    const exit = vi.fn();
    const shutdown = createShutdown({
      server: srv,
      logger: silentLogger,
      graceMs: 5_000,
      markDraining: () => order.push('drain'),
      resources: [{ name: 'db', close: () => Promise.resolve(void order.push('db')) }],
      exit,
    });
    const done = shutdown('SIGTERM', 0);
    void shutdown('SIGINT', 0); // idempotent
    expect(order).toEqual(['drain']);
    release();
    await expect(inflight).resolves.toBe('done');
    await done;
    expect(order).toEqual(['drain', 'db']);
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('force-closes stuck connections after the grace period and reports resource failures', async () => {
    let arrived: () => void = () => undefined;
    const reached = new Promise<void>((r) => (arrived = r));
    const { srv, port } = await listen(() => {
      arrived();
    }); // never responds
    const stuck = fetch(`http://127.0.0.1:${port}/hang`).catch(() => 'cut');
    await reached;
    const exit = vi.fn();
    await createShutdown({
      server: srv,
      logger: silentLogger,
      graceMs: 100,
      markDraining: () => undefined,
      resources: [{ name: 'db', close: () => Promise.reject(new Error('close failed')) }],
      exit,
    })('SIGTERM', 0);
    await expect(stuck).resolves.toBe('cut');
    expect(exit).toHaveBeenCalledWith(1);
  });
});

describe('drain delay (L4)', () => {
  it('reports draining for DRAIN_DELAY_MS before the listener stops accepting', async () => {
    const { srv, port } = await listen((_req, res) => res.end('ok'));
    // A generous window keeps the "still accepting" request stable on a loaded machine (FC-L1).
    let draining = false;
    const exit = vi.fn();
    const done = createShutdown({
      server: srv,
      logger: silentLogger,
      graceMs: 1_000,
      drainDelayMs: 3_000,
      markDraining: () => {
        draining = true;
      },
      resources: [],
      exit,
    })('SIGTERM', 0);
    expect(draining).toBe(true);
    // Still accepting during the drain window (the LB is expected to stop routing).
    await expect(fetch(`http://127.0.0.1:${port}/`).then((r) => r.text())).resolves.toBe('ok');
    await done;
    expect(exit).toHaveBeenCalledWith(0);
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  });
});
