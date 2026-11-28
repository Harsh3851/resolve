import type { Server } from 'node:http';
import type { Logger } from 'pino';

export interface ShutdownDeps {
  server: Server;
  logger: Logger;
  /** Time allowed for in-flight requests (and later SSE streams) before sockets are cut. */
  graceMs: number;
  /** Flips readiness to "draining" so the load balancer stops routing new traffic. */
  markDraining: () => void;
  /** Wait between markDraining and closing the listener, so the LB observes `draining`. */
  drainDelayMs?: number;
  /** Resources closed after the HTTP server stops (DB pools, connections). */
  resources: readonly { name: string; close: () => Promise<void> }[];
  exit: (code: number) => void;
}

/**
 * Returns an idempotent shutdown function: drain -> stop accepting -> wait for in-flight
 * requests up to the grace period -> force-close sockets -> close resources -> exit.
 */
export function createShutdown(
  deps: ShutdownDeps,
): (reason: string, exitCode: number) => Promise<void> {
  let running: Promise<void> | undefined;

  return (reason, exitCode) => {
    running ??= (async () => {
      const { server, logger } = deps;
      logger.info({ reason }, 'shutdown started');
      deps.markDraining();
      const drainDelay = deps.drainDelayMs ?? 0;

      const hardStop = setTimeout(
        () => {
          logger.error('shutdown exceeded hard deadline, exiting');
          deps.exit(1);
        },
        drainDelay + deps.graceMs + 5_000,
      );
      hardStop.unref();

      if (drainDelay > 0) {
        await new Promise((resolve) => setTimeout(resolve, drainDelay));
      }

      const closed = new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
      // Keep-alive sockets become idle as in-flight requests finish; close them promptly
      // instead of waiting for keepAliveTimeout.
      server.closeIdleConnections();
      const reapIdle = setInterval(() => {
        server.closeIdleConnections();
      }, 200);
      reapIdle.unref();
      const force = setTimeout(() => {
        logger.warn('grace period elapsed, closing remaining connections');
        server.closeAllConnections();
      }, deps.graceMs);
      force.unref();
      await closed;
      clearTimeout(force);
      clearInterval(reapIdle);

      const results = await Promise.allSettled(deps.resources.map((r) => r.close()));
      let code = exitCode;
      results.forEach((r, i) => {
        if (r.status === 'rejected') {
          code = code || 1;
          logger.error(
            { err: r.reason as unknown, resource: deps.resources[i]?.name },
            'close failed',
          );
        }
      });
      clearTimeout(hardStop);
      logger.info({ exitCode: code }, 'shutdown complete');
      deps.exit(code);
    })();
    return running;
  };
}
