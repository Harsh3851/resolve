import { existsSync, readFileSync } from 'node:fs';
import * as z from 'zod';

/*
 * Regression gate for the evals (Phase 8, ADR-0014). Pure functions, unit-tested
 * (test/unit/eval-gate.test.ts): threshold file parsing, metric lookup, comparison against the
 * committed baseline and the markdown report. The CLI (run-ci.ts) runs the suites and calls these.
 *
 * Rule per metric (direction `higher` is better, `lower` is better):
 * - absolute floor: `min` (higher) / `max` (lower) must hold whatever the baseline says;
 * - regression: the value may not move the wrong way by more than `tolerance` from the baseline.
 * A metric missing from the current report fails (renamed metrics must be renamed here too); a
 * metric missing from the baseline is checked against its absolute bound only.
 */

const metricSchema = z
  .object({
    /** Dot path into the report, e.g. `test.hybrid.recall.@8` (fractions like "12/16" allowed). */
    path: z.string().min(1),
    label: z.string().min(1),
    direction: z.enum(['higher', 'lower']),
    tolerance: z.number().min(0).max(1_000),
    min: z.number().optional(),
    max: z.number().optional(),
    /** Not yet produced by the suite (owner adding it): absent is a note, not a failure. */
    optional: z.boolean().optional(),
  })
  .refine((m) => (m.direction === 'higher' ? m.max === undefined : m.min === undefined), {
    error: '`higher` metrics take `min`, `lower` metrics take `max`',
  });

const suiteSchema = z.object({
  /** Baseline file, relative to the evals directory. */
  baseline: z.string().min(1),
  /** Who owns the suite's eval logic and baseline (coordination note in the report). */
  owner: z.string().min(1),
  metrics: z.array(metricSchema).min(1),
});

export const thresholdsSchema = z.object({
  version: z.literal(1),
  suites: z.record(z.string(), suiteSchema),
});
export type Thresholds = z.infer<typeof thresholdsSchema>;
export type MetricRule = z.infer<typeof metricSchema>;

export class GateConfigError extends Error {}

/** The threshold file is required (PLAN Phase 8): a missing or invalid file fails the gate. */
export function loadThresholds(path: string): Thresholds {
  if (!existsSync(path)) {
    throw new GateConfigError(`threshold file missing: ${path} (required, see ADR-0014)`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    throw new GateConfigError(`threshold file is not valid JSON: ${(err as Error).message}`);
  }
  const parsed = thresholdsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new GateConfigError(
      `threshold file is invalid: ${parsed.error.issues
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

/** Reads a numeric metric; "a/b" strings become a/b. Undefined when absent or not numeric. */
export function metricAt(report: unknown, path: string): number | undefined {
  let node: unknown = report;
  for (const key of path.split('.')) {
    if (typeof node !== 'object' || node === null || !(key in node)) return undefined;
    node = (node as Record<string, unknown>)[key];
  }
  if (typeof node === 'number' && Number.isFinite(node)) return node;
  if (typeof node === 'string') {
    const m = /^(\d+)\/(\d+)$/.exec(node);
    if (m && Number(m[2]) > 0) return Number(m[1]) / Number(m[2]);
  }
  return undefined;
}

export type RowStatus = 'pass' | 'fail';

export interface GateRow {
  suite: string;
  path: string;
  label: string;
  direction: MetricRule['direction'];
  current: number | null;
  baseline: number | null;
  delta: number | null;
  bound: string;
  status: RowStatus;
  reason: string | null;
}

const EPS = 1e-9;
const round = (x: number) => Math.round(x * 1000) / 1000;

export function compareSuite(
  suite: string,
  rules: readonly MetricRule[],
  current: unknown,
  baseline: unknown,
): GateRow[] {
  return rules.map((r) => {
    const cur = metricAt(current, r.path);
    const base = metricAt(baseline, r.path);
    const bound = [
      r.min !== undefined ? `min ${String(r.min)}` : null,
      r.max !== undefined ? `max ${String(r.max)}` : null,
      `tolerance ${String(r.tolerance)}`,
    ]
      .filter(Boolean)
      .join(', ');
    const row: GateRow = {
      suite,
      path: r.path,
      label: r.label,
      direction: r.direction,
      current: cur ?? null,
      baseline: base ?? null,
      delta: cur !== undefined && base !== undefined ? round(cur - base) : null,
      bound,
      status: 'pass',
      reason: null,
    };
    const fail = (reason: string): GateRow => ({ ...row, status: 'fail', reason });
    if (cur === undefined) {
      return r.optional
        ? { ...row, reason: 'not reported yet (optional)' }
        : fail('missing from the current report');
    }
    if (r.min !== undefined && cur < r.min - EPS) return fail(`below the floor ${String(r.min)}`);
    if (r.max !== undefined && cur > r.max + EPS) return fail(`above the ceiling ${String(r.max)}`);
    if (base !== undefined) {
      const worse = r.direction === 'higher' ? base - cur : cur - base;
      if (worse > r.tolerance + EPS) {
        return fail(`regressed by ${String(round(worse))} (tolerance ${String(r.tolerance)})`);
      }
    }
    return row;
  });
}

export interface SuiteOutcome {
  suite: string;
  owner: string;
  baselineFile: string;
  /** Set when the suite could not run (stale cassettes, crash): the gate fails. */
  error: string | null;
  rows: GateRow[];
}

export function gatePassed(outcomes: readonly SuiteOutcome[]): boolean {
  return outcomes.every((o) => o.error === null && o.rows.every((r) => r.status === 'pass'));
}

const fmt = (x: number | null) => (x === null ? 'n/a' : String(round(x)));
const fmtDelta = (r: GateRow) => {
  if (r.delta === null) return 'n/a';
  if (Math.abs(r.delta) < EPS) return '0';
  const better = r.direction === 'higher' ? r.delta > 0 : r.delta < 0;
  return `${r.delta > 0 ? '+' : ''}${String(r.delta)} ${better ? '(better)' : '(worse)'}`;
};

/** Markdown report: summary first, then one table per suite with per-metric deltas. */
export function renderReport(
  outcomes: readonly SuiteOutcome[],
  meta: { commit: string; generatedAt: string; notes: readonly string[] },
): string {
  const passed = gatePassed(outcomes);
  const failures = outcomes.flatMap((o) => o.rows.filter((r) => r.status === 'fail'));
  const lines = [
    `# Eval report: ${passed ? 'PASS' : 'FAIL'}`,
    '',
    `Commit \`${meta.commit}\`, generated ${meta.generatedAt}. Recorded provider responses only (no network to AI providers).`,
    '',
  ];
  for (const o of outcomes) {
    if (o.error) lines.push(`- **${o.suite}: could not run.** ${o.error}`);
  }
  if (failures.length > 0) {
    lines.push(`**${String(failures.length)} metric(s) failed:**`, '');
    for (const f of failures) {
      lines.push(`- ${f.suite} / ${f.label} (\`${f.path}\`): ${fmt(f.current)}, ${f.reason ?? ''}`);
    }
    lines.push('');
  }
  for (const o of outcomes) {
    lines.push(
      `## ${o.suite}`,
      '',
      `Baseline \`${o.baselineFile}\` (owner: ${o.owner}).`,
      '',
      '| Metric | Current | Baseline | Delta | Bound | Result |',
      '| --- | --- | --- | --- | --- | --- |',
    );
    for (const r of o.rows) {
      lines.push(
        `| ${r.label} | ${fmt(r.current)} | ${fmt(r.baseline)} | ${fmtDelta(r)} | ${r.bound} | ${
          r.status === 'pass' ? (r.reason ?? 'pass') : `**FAIL**: ${r.reason ?? ''}`
        } |`,
      );
    }
    lines.push('');
  }
  if (meta.notes.length > 0) lines.push('## Notes', '', ...meta.notes.map((n) => `- ${n}`), '');
  return lines.join('\n');
}
