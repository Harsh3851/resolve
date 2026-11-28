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
    const { srv, port } = await listen((_req, res) => {
      release = () => res.end('done');
    });
    const inflight = fetch(`http://127.0.0.1:${port}/slow`).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 50));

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
    const { srv, port } = await listen(() => undefined); // never responds
    const stuck = fetch(`http://127.0.0.1:${port}/hang`).catch(() => 'cut');
    await new Promise((r) => setTimeout(r, 50));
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
