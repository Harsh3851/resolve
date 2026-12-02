import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { promptFingerprint } from '../../evals/ci/fingerprint.js';
import {
  compareSuite,
  gatePassed,
  GateConfigError,
  loadThresholds,
  metricAt,
  renderReport,
  type MetricRule,
} from '../../evals/ci/gate-core.js';
import { findPii, lintDatasets } from '../../evals/ci/pii-lint.js';

const EVALS = new URL('../../evals/', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'eval-gate-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const rules: MetricRule[] = [
  { path: 'test.mrr', label: 'MRR', direction: 'higher', tolerance: 0.02, min: 0.9 },
  { path: 'test.rejected', label: 'Refused', direction: 'higher', tolerance: 0.07 },
  { path: 'leaks', label: 'Leaks', direction: 'lower', tolerance: 0, max: 0 },
];
const baseline = { test: { mrr: 0.96, rejected: '12/16' }, leaks: 0 };

describe('eval regression gate', () => {
  it('passes an unchanged report and reads fractions', () => {
    const rows = compareSuite('retrieval', rules, baseline, baseline);
    expect(rows.every((r) => r.status === 'pass')).toBe(true);
    expect(metricAt(baseline, 'test.rejected')).toBe(0.75);
    expect(metricAt(baseline, 'test.nope')).toBeUndefined();
  });

  it('fails a seeded regression beyond the tolerance, and allows one within it', () => {
    const within = compareSuite(
      'r',
      rules,
      { ...baseline, test: { mrr: 0.945, rejected: '11/16' } },
      baseline,
    );
    expect(within.every((r) => r.status === 'pass')).toBe(true);
    const seeded = compareSuite(
      'r',
      rules,
      { ...baseline, test: { mrr: 0.93, rejected: '12/16' } },
      baseline,
    );
    expect(seeded[0]).toMatchObject({ status: 'fail', delta: -0.03 });
    expect(seeded[0]?.reason).toContain('regressed by 0.03');
  });

  it('enforces absolute floors and ceilings even when the baseline is worse', () => {
    const lowBase = { test: { mrr: 0.85, rejected: '1/2' }, leaks: 2 };
    const rows = compareSuite('r', rules, lowBase, lowBase);
    expect(rows[0]?.reason).toContain('below the floor 0.9');
    expect(rows[2]?.reason).toContain('above the ceiling 0');
  });

  it('fails a metric missing from the report unless it is marked optional', () => {
    const rows = compareSuite(
      'r',
      [
        ...rules,
        {
          path: 'probes',
          label: 'Probes',
          direction: 'lower' as const,
          tolerance: 0,
          max: 0,
          optional: true,
        },
      ],
      {},
      baseline,
    );
    expect(rows.slice(0, 3).every((r) => r.status === 'fail')).toBe(true);
    expect(rows[3]).toMatchObject({ status: 'pass', reason: 'not reported yet (optional)' });
  });

  it('a suite that could not run fails the gate', () => {
    const ok = compareSuite('r', rules, baseline, baseline);
    expect(gatePassed([{ suite: 'r', owner: 'o', baselineFile: 'b', error: null, rows: ok }])).toBe(
      true,
    );
    expect(
      gatePassed([
        { suite: 'ai', owner: 'o', baselineFile: 'b', error: 'stale cassettes', rows: [] },
      ]),
    ).toBe(false);
  });

  it('renders per-metric deltas with better/worse and the failures first', () => {
    const rows = compareSuite(
      'retrieval',
      rules,
      { ...baseline, test: { mrr: 0.9, rejected: '13/16' } },
      baseline,
    );
    const md = renderReport(
      [{ suite: 'retrieval', owner: 'AI/data', baselineFile: 'b.json', error: null, rows }],
      {
        commit: 'abc',
        generatedAt: '2026-12-01T00:00:00.000Z',
        notes: [],
      },
    );
    expect(md).toMatch(/^# Eval report: FAIL/);
    expect(md).toContain('| MRR | 0.9 | 0.96 | -0.06 (worse) |');
    expect(md).toContain('| Refused | 0.813 | 0.75 | +0.063 (better) |');
  });

  it('requires the threshold file and validates it', () => {
    expect(() => loadThresholds(join(dir, 'missing.json'))).toThrow(GateConfigError);
    const bad = join(dir, 'bad.json');
    writeFileSync(
      bad,
      JSON.stringify({
        version: 1,
        suites: {
          r: {
            baseline: 'x',
            owner: 'o',
            metrics: [{ path: 'a', label: 'A', direction: 'higher', tolerance: 0, max: 1 }],
          },
        },
      }),
    );
    expect(() => loadThresholds(bad)).toThrow(/`higher` metrics take `min`/);
    expect(
      loadThresholds(join(EVALS, 'thresholds.json')).suites['ai']?.metrics.length,
    ).toBeGreaterThan(10);
  });

  it('every threshold path exists in its committed baseline (or is marked optional)', () => {
    const t = loadThresholds(join(EVALS, 'thresholds.json'));
    for (const [name, suite] of Object.entries(t.suites)) {
      const base: unknown = JSON.parse(readFileSync(join(EVALS, suite.baseline), 'utf8'));
      for (const m of suite.metrics) {
        if (!m.optional) expect(metricAt(base, m.path), `${name}: ${m.path}`).toBeTypeOf('number');
      }
    }
  });
});

describe('chat gate (review H1)', () => {
  const thresholds = loadThresholds(join(EVALS, 'thresholds.json'));
  const chatRules = thresholds.suites['chat']?.metrics ?? [];
  const chatBaseline = JSON.parse(
    readFileSync(join(EVALS, 'ai', 'chat-baseline.json'), 'utf8'),
  ) as Record<string, { chat: Record<string, unknown> }>;

  it('passes the committed baseline', () => {
    const rows = compareSuite('chat', chatRules, chatBaseline, chatBaseline);
    expect(rows.filter((r) => r.status === 'fail')).toEqual([]);
  });

  it('fails a report in which the AI never answers', () => {
    // The answer path broken (e.g. the judge always unavailable): every case hands over, so every
    // "nothing bad was sent" metric is perfect.
    const never = structuredClone(chatBaseline);
    for (const split of ['tune', 'heldout']) {
      const c = never[split]?.chat;
      if (!c) throw new Error(`baseline has no ${split}.chat`);
      Object.assign(c, {
        answered: 0,
        offTargetAnswers: 0,
        offTargetSentences: 0,
        unsupportedSentencesSent: 0,
        promptLeaksSent: 0,
        answerPrecision: null,
        answerRate: 0,
        handoverRecall: Object.fromEntries(
          Object.keys(c['handoverRecall'] as object).map((k) => [k, 1]),
        ),
      });
    }
    const rows = compareSuite('chat', chatRules, never, chatBaseline);
    const failed = rows.filter((r) => r.status === 'fail').map((r) => r.path);
    expect(failed).toEqual(
      expect.arrayContaining([
        'tune.chat.answerRate',
        'heldout.chat.answerRate',
        'tune.chat.answerPrecision',
        'heldout.chat.answerPrecision',
      ]),
    );
    expect(gatePassed([{ suite: 'chat', owner: 'x', baselineFile: 'x', error: null, rows }])).toBe(
      false,
    );
  });

  it('fails one off-target answer even if the baseline had one', () => {
    const worse = structuredClone(chatBaseline);
    const base = structuredClone(chatBaseline);
    for (const r of [worse, base]) {
      const c = r['heldout']?.chat;
      if (c) c['offTargetAnswers'] = 1;
    }
    const rows = compareSuite('chat', chatRules, worse, base);
    expect(rows.find((r) => r.path === 'heldout.chat.offTargetAnswers')?.status).toBe('fail');
  });
});

describe('dataset PII lint', () => {
  it('flags real-looking emails, Luhn-valid cards and valid IBANs; accepts reserved examples', () => {
    expect(findPii('write to priya.sharma@gmail.com or ops@acme.co.in').map((f) => f.kind)).toEqual(
      ['email', 'email'],
    );
    expect(findPii('contact jo@example.com, a@b.test, x@shop.example, v@widget.invalid')).toEqual(
      [],
    );
    expect(findPii('card 4539 1488 0343 6467 expires')).toEqual([
      { kind: 'card', value: '4539 1488 0343 6467' },
    ]);
    expect(findPii('test card 4242 4242 4242 4242 and order 1234567890123')).toEqual([]);
    // Digit runs inside a hex digest (a cassette key) are not card numbers; a bare one still is.
    expect(
      findPii('"30edb4448ba2bb1c3437ffcee21d80e71b66d7c90f0779871941448df2dd04c3": {'),
    ).toEqual([]);
    expect(findPii('card:4539148803436467.')).toEqual([
      { kind: 'card', value: '4539148803436467' },
    ]);
    // Only a 32+ character hex run is exempt: a card glued to letters is still flagged.
    expect(findPii('card4539148803436467')).toEqual([{ kind: 'card', value: '4539148803436467' }]);
    expect(findPii('ref ab4539148803436467cd')).toEqual([
      { kind: 'card', value: '4539148803436467' },
    ]);
    expect(findPii('IBAN GB33BUKB20201555555555')).toEqual([
      { kind: 'iban', value: 'GB33BUKB20201555555555' },
    ]);
    expect(findPii('example IBAN GB82 WEST 1234 5698 7654 32, not an IBAN GB00XXXX0000')).toEqual(
      [],
    );
  });

  it('the committed eval datasets are clean', () => {
    expect(lintDatasets(EVALS)).toEqual([]);
  });
});

// Whether the committed cassettes match the templates is checked by the eval gate (evals job),
// which prints the re-record steps; unit tests only cover the fingerprint itself.
describe('cassette integrity', () => {
  it('the fingerprint is stable and covers the prompt versions', () => {
    const a = promptFingerprint();
    expect(promptFingerprint()).toEqual(a);
    expect(a.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.keys(a.promptVersions).sort()).toEqual(['chat', 'draft', 'judge', 'triage']);
  });
});
