import type { Logger } from 'pino';

/**
 * Fire-and-forget work that must not delay a response (e.g. mail for enumeration-safe
 * endpoints, where response time must not depend on whether the account exists). Failures
 * are logged at error level; `drain()` lets shutdown and tests wait for pending work.
 * Phase 3's Mongo job queue replaces this with durable, retried `mail.send` jobs.
 */
export class BackgroundTasks {
  private readonly pending = new Set<Promise<void>>();

  constructor(private readonly logger: Logger) {}

  run(name: string, fn: () => Promise<void>): void {
    const task = fn().catch((err: unknown) => {
      this.logger.error({ err, task: name }, 'background task failed');
    });
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
  }

  async drain(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }
}
