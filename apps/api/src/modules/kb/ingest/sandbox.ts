import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { Semaphore } from '../../../infra/security/semaphore.js';

/**
 * Sandboxed child processes for the KB's heavy jobs (PDF extraction, markdown sanitising).
 *
 * Memory budget (ADR-0016, 512 MB container, review R2): the API process stays around
 * 220-260 MiB; heavy jobs run OUTSIDE it, one at a time per instance (`heavyJobs`), each in a
 * child with a small V8 heap, a minimal environment (no secrets), an RSS watchdog (SIGKILL above
 * its limit, polled every 10 ms) and a wall-clock deadline. Worst case: API + one child at its
 * RSS limit (at most 192 MiB) stays under ~450 MiB.
 */
export const heavyJobs = new Semaphore(1);

export interface SandboxOptions {
  /** CommonJS source run with `node -e`; reads stdin, writes one JSON document to stdout. */
  source: string;
  env: Record<string, string>;
  input: Buffer | string;
  heapMb: number;
  maxRssBytes: number;
  timeoutMs: number;
  maxOutputBytes?: number;
}

export interface SandboxResult {
  /** Parsed stdout JSON when the child exited normally. */
  output: unknown;
  /** Why the parent killed the child, if it did. */
  killedFor: 'memory' | 'timeout' | 'output' | null;
  exitCode: number | null;
}

function rssOf(pid: number): number {
  try {
    const m = /VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${String(pid)}/status`, 'utf8'));
    return m?.[1] ? Number(m[1]) * 1024 : 0;
  } catch {
    return 0;
  }
}

/** Runs one sandboxed child (callers serialise through `heavyJobs`). */
export async function runSandboxed(opts: SandboxOptions): Promise<SandboxResult> {
  const child = spawn(
    process.execPath,
    [`--max-old-space-size=${String(opts.heapMb)}`, '--max-semi-space-size=4', '-e', opts.source],
    { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: process.env['PATH'] ?? '', ...opts.env } },
  );
  const state: { killedFor: SandboxResult['killedFor'] } = { killedFor: null };
  const kill = (reason: NonNullable<SandboxResult['killedFor']>) => {
    state.killedFor ??= reason;
    child.kill('SIGKILL');
  };
  const watchdog = setInterval(() => {
    if (child.pid !== undefined && rssOf(child.pid) > opts.maxRssBytes) kill('memory');
  }, 10);
  const deadline = setTimeout(() => {
    kill('timeout');
  }, opts.timeoutMs);
  const chunks: Buffer[] = [];
  let size = 0;
  child.stdout.on('data', (c: Buffer) => {
    size += c.length;
    if (size > (opts.maxOutputBytes ?? 32 * 1024 * 1024)) kill('output');
    else chunks.push(c);
  });
  child.stdin.on('error', () => undefined);
  child.stdin.end(opts.input);
  const exitCode = await new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      resolve(code);
    });
    child.once('error', () => {
      resolve(null);
    });
  });
  clearInterval(watchdog);
  clearTimeout(deadline);
  let output: unknown = null;
  if (!state.killedFor && exitCode === 0) {
    try {
      output = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      output = null;
    }
  }
  return { output, killedFor: state.killedFor, exitCode };
}
