import { writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { cassetteKey } from '../../src/modules/ai/providers/replay.js';
import {
  ProviderError,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
} from '../../src/modules/ai/providers/types.js';

/*
 * Cassette replay for the AI evals (run.ts, chat-run.ts): responses keyed by (model, prompt). A
 * miss fails loudly in replay mode; record mode calls the live provider and persists the answer.
 */

/** A recorded answer, or the provider error it failed with (replayed as the same error). */
export type Cassette = Record<
  string,
  { text: string; tokensIn: number; tokensOut: number } | { error: ProviderError['kind'] }
>;
/** Replays recorded responses; on a miss it either fails (replay) or calls the live provider. */
export class CassetteProvider implements LlmProvider {
  readonly id = 'groq' as const;
  misses = 0;
  liveCalls = 0;
  /** Keys used by this run (record mode writes only these, so stale prompts drop out). */
  readonly used = new Set<string>();
  private lastLive = 0;

  constructor(
    readonly model: string,
    private readonly cassette: Cassette,
    private readonly live: LlmProvider | null,
    /** Where record mode persists the cassette after every paid answer. */
    private readonly path: string,
    /** Pause between live calls (Groq free tier: tokens per minute). */
    private readonly gapMs: number,
  ) {}

  async complete(req: LlmRequest, signal: AbortSignal): Promise<LlmResult> {
    const model = req.model ?? this.model;
    const key = cassetteKey(model, req);
    this.used.add(key);
    const hit = this.cassette[key];
    if (hit && 'error' in hit) throw new ProviderError(hit.error, 'groq', 'recorded failure');
    if (hit) return { ...hit, model };
    if (!this.live) {
      this.misses++;
      throw new ProviderError('bad_request', 'groq', `cassette miss ${key.slice(0, 12)}`);
    }
    for (let attempt = 1; ; attempt++) {
      const wait = this.lastLive + this.gapMs - Date.now();
      if (wait > 0) await sleep(wait);
      this.lastLive = Date.now();
      this.liveCalls++;
      try {
        const r = await this.live.complete(req, signal);
        this.cassette[key] = { text: r.text, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
        // Persist at once: an interrupted recording keeps every answer it paid for.
        writeFileSync(this.path, `${JSON.stringify(this.cassette, null, 1)}\n`);
        return r;
      } catch (err) {
        if (err instanceof ProviderError && err.transient && attempt < 6) {
          await sleep(Math.max(err.retryAfterMs ?? 0, 15_000));
          continue;
        }
        // Only deterministic refusals are recorded; transient failures are retried, never cached.
        if (err instanceof ProviderError && !err.transient) {
          this.cassette[key] = { error: err.kind };
          writeFileSync(this.path, `${JSON.stringify(this.cassette, null, 1)}\n`);
        }
        throw err;
      }
    }
  }
}
