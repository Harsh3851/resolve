import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCassettes, RERECORD_HINT } from './fingerprint.js';
import {
  compareSuite,
  gatePassed,
  GateConfigError,
  loadThresholds,
  renderReport,
  type SuiteOutcome,
  type Thresholds,
} from './gate-core.js';
import { lintDatasets } from './pii-lint.js';

/*
 * CI eval gate (Phase 8, ADR-0014):
 *   npm run eval:ci -w @resolve/api [-- --out-dir <dir>] [--only retrieval|ai|chat]
 *
 * 1. The threshold file is required (evals/thresholds.json).
 * 2. The datasets must pass the PII lint.
 * 3. Retrieval: the real ingestion + hybrid search over the labelled KB with the local model;
 *    held-out split metrics.
 * 4. AI: cassette integrity (prompt fingerprint), then the Phase 5 eval in replay mode with
 *    network blocked (no AI provider can be reached), metrics from its JSON report.
 * 5. Chat (ADR-0019): the AI-first chat answer-vs-handover eval in replay mode, network blocked.
 * 6. Every metric is compared with the committed baseline under the thresholds; the markdown
 *    report (per-metric deltas) goes to <out-dir>/eval-report.md and the GitHub job summary.
 * Exit code 1 when any suite failed or regressed.
 */

const EVALS = fileURLToPath(new URL('..', import.meta.url));
const API = join(EVALS, '..');
const argv = process.argv.slice(2);
const opt = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const outDir = opt('--out-dir') ?? join(tmpdir(), 'resolve-eval-report');
const only = opt('--only');

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

function run(args: string[], env: NodeJS.ProcessEnv): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: API,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
      process.stderr.write(d);
    });
    child.on('close', (code) => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

const tail = (s: string) => s.trim().split('\n').slice(-6).join(' | ');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));

function outcome(
  thresholds: Thresholds,
  suite: string,
  current: unknown,
  error: string | null,
): SuiteOutcome {
  const cfg = thresholds.suites[suite];
  if (!cfg) throw new GateConfigError(`thresholds.json has no suite "${suite}"`);
  return {
    suite,
    owner: cfg.owner,
    baselineFile: `evals/${cfg.baseline}`,
    error,
    rows: error
      ? []
      : compareSuite(suite, cfg.metrics, current, readJson(join(EVALS, cfg.baseline))),
  };
}

async function retrieval(thresholds: Thresholds): Promise<SuiteOutcome> {
  const out = join(outDir, 'retrieval.json');
  const r = await run(['--import', 'tsx', 'evals/retrieval/run.ts', '--json', out], process.env);
  if (r.code !== 0)
    return outcome(thresholds, 'retrieval', null, `eval crashed: ${tail(r.stderr)}`);
  process.stdout.write(r.stdout);
  return outcome(thresholds, 'retrieval', readJson(out), null);
}

async function ai(thresholds: Thresholds): Promise<SuiteOutcome> {
  const stale = checkCassettes();
  if (stale) return outcome(thresholds, 'ai', null, `stale cassettes: ${stale}\n${RERECORD_HINT}`);
  // Replay only: no provider keys and no network (a stray live call throws).
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/_API_KEY$|^CLOUDFLARE_/.test(k)),
  );
  const r = await run(
    ['--import', './evals/ci/no-network.mjs', '--import', 'tsx', 'evals/ai/run.ts'],
    env,
  );
  if (r.code !== 0) {
    const miss = /cassette miss/i.test(r.stderr + r.stdout);
    return outcome(
      thresholds,
      'ai',
      null,
      miss
        ? `cassette miss: a prompt is not in the recorded cassettes.\n${RERECORD_HINT}`
        : `eval crashed: ${tail(r.stderr)}`,
    );
  }
  writeFileSync(join(outDir, 'ai.json'), r.stdout);
  return outcome(thresholds, 'ai', JSON.parse(r.stdout), null);
}

async function chat(thresholds: Thresholds): Promise<SuiteOutcome> {
  const stale = checkCassettes();
  if (stale) {
    return outcome(thresholds, 'chat', null, `stale cassettes: ${stale}\n${RERECORD_HINT}`);
  }
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/_API_KEY$|^CLOUDFLARE_/.test(k)),
  );
  const r = await run(
    ['--import', './evals/ci/no-network.mjs', '--import', 'tsx', 'evals/ai/chat-run.ts'],
    env,
  );
  if (r.code !== 0) {
    const miss = /cassette miss/i.test(r.stderr + r.stdout);
    return outcome(
      thresholds,
      'chat',
      null,
      miss
        ? `cassette miss: a chat prompt is not in the recorded cassettes.\n${RERECORD_HINT}`
        : `eval crashed: ${tail(r.stderr)}`,
    );
  }
  writeFileSync(join(outDir, 'chat.json'), r.stdout);
  return outcome(thresholds, 'chat', JSON.parse(r.stdout), null);
}

function commit(): string {
  if (process.env['GITHUB_SHA']) return process.env['GITHUB_SHA'].slice(0, 12);
  const r = spawnSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: API, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : 'unknown';
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const thresholds = loadThresholds(join(EVALS, 'thresholds.json'));
  const notes: string[] = [];
  const pii = lintDatasets(EVALS);
  if (pii.length > 0) {
    process.stderr.write(
      `Dataset PII lint failed:\n${pii.map((p) => `  ${p.file}: ${p.finding.kind} ${p.finding.value}`).join('\n')}\n`,
    );
    process.exit(1);
  }
  notes.push('Dataset PII lint: no real-looking emails, card numbers or IBANs.');
  const outcomes: SuiteOutcome[] = [];
  if (!only || only === 'retrieval') outcomes.push(await retrieval(thresholds));
  if (!only || only === 'ai') outcomes.push(await ai(thresholds));
  if (!only || only === 'chat') outcomes.push(await chat(thresholds));
  const report = renderReport(outcomes, {
    commit: commit(),
    generatedAt: new Date().toISOString(),
    notes,
  });
  writeFileSync(join(outDir, 'eval-report.md'), report);
  writeFileSync(join(outDir, 'eval-gate.json'), `${JSON.stringify(outcomes, null, 2)}\n`);
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  if (summary) appendFileSync(summary, `${report}\n`);
  process.stdout.write(`\n${report}\nReport: ${join(outDir, 'eval-report.md')}\n`);
  if (!gatePassed(outcomes)) process.exit(1);
}

main().catch((err: unknown) => {
  process.stderr.write(
    `${err instanceof GateConfigError ? err.message : err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`,
  );
  process.exit(err instanceof GateConfigError ? 2 : 1);
});
