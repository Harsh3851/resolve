import type { DependencyCheck } from '@resolve/shared';

export interface ReadinessCheck {
  readonly name: string;
  /** Resolves when the dependency is usable; must honour the abort signal. */
  check(signal: AbortSignal): Promise<void>;
}

function withTimeout(check: ReadinessCheck, timeoutMs: number): Promise<void> {
  const controller = new AbortController();
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${check.name} readiness check timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    check.check(controller.signal).then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

export interface ReadinessReport {
  ready: boolean;
  checks: Record<string, DependencyCheck>;
  failures: { name: string; error: Error }[];
}

/** Runs every check in parallel, each bounded by `timeoutMs`. */
export async function runReadiness(
  checks: readonly ReadinessCheck[],
  timeoutMs: number,
): Promise<ReadinessReport> {
  const report: ReadinessReport = { ready: true, checks: {}, failures: [] };
  await Promise.all(
    checks.map(async (c) => {
      const started = performance.now();
      try {
        await withTimeout(c, timeoutMs);
        report.checks[c.name] = {
          status: 'up',
          latencyMs: Math.round(performance.now() - started),
        };
      } catch (err) {
        report.ready = false;
        report.checks[c.name] = {
          status: 'down',
          latencyMs: Math.round(performance.now() - started),
        };
        report.failures.push({ name: c.name, error: err as Error });
      }
    }),
  );
  return report;
}
