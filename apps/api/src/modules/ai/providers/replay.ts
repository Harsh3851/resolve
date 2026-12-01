import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DRAFT_PROMPT_VERSION, draftOutputSchema } from '../prompts/draft.js';
import { TRIAGE_PROMPT_VERSION, triageOutputSchema } from '../prompts/triage.js';
import { ProviderError, type LlmProvider, type LlmRequest, type LlmResult } from './types.js';

/*
 * Test-only replay provider (`AI_REPLAY_CASSETTES=<dir>`, refused at boot unless NODE_ENV=test).
 * It lets end-to-end tests run the real AI code paths (gateway, chain, validation, ground check,
 * policies, jobs, events) with recorded model output and no network or keys:
 *
 * - `<dir>/cassettes.json`: `{ "<key>": { "text": "...", "tokensIn": n, "tokensOut": n } }`, the
 *   format the eval recorder writes; the key is `cassetteKey(model, request)`.
 * - `<dir>/triage.json` and `<dir>/draft.json` (optional): the raw model output (a JSON object)
 *   used for any triage or draft prompt without an exact cassette.
 *
 * - `<dir>/meta.json` (optional): `{ "triage": "triage-v3", "draft": "draft-v3" }`, the prompt
 *   versions `cassettes.json` was recorded with. A mismatch fails at boot (stale cassettes).
 *
 * The default files are validated against the current output schemas at boot, so a fixture in an
 * old format fails loudly instead of silently degrading every draft. A request with no match
 * fails like a provider refusal, so the product's degraded path runs.
 */

/** Same key as the eval recorder (evals/ai/run.ts). */
export function cassetteKey(model: string, req: LlmRequest): string {
  return createHash('sha256')
    .update(JSON.stringify([model, req.system, req.messages, req.maxTokens, req.temperature]))
    .digest('hex');
}

type Recorded = { text: string; tokensIn?: number; tokensOut?: number } | { error: string };

function readJson(path: string): unknown {
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as unknown) : undefined;
}

export class ReplayProvider implements LlmProvider {
  readonly id = 'groq' as const;
  readonly model = 'replay';
  private readonly cassettes: Readonly<Record<string, Recorded>>;
  private readonly defaults: { triage?: string; draft?: string };

  constructor(dir: string) {
    this.cassettes = (readJson(join(dir, 'cassettes.json')) ?? {}) as Record<string, Recorded>;
    const meta = readJson(join(dir, 'meta.json')) as
      { triage?: string; draft?: string } | undefined;
    if (
      meta &&
      ((meta.triage !== undefined && meta.triage !== TRIAGE_PROMPT_VERSION) ||
        (meta.draft !== undefined && meta.draft !== DRAFT_PROMPT_VERSION))
    ) {
      throw new Error(
        `AI_REPLAY_CASSETTES were recorded for ${JSON.stringify(meta)}; current prompts are ${TRIAGE_PROMPT_VERSION}/${DRAFT_PROMPT_VERSION}: re-record them`,
      );
    }
    const triage = readJson(join(dir, 'triage.json'));
    const draft = readJson(join(dir, 'draft.json'));
    if (triage !== undefined && !triageOutputSchema().safeParse(triage).success) {
      throw new Error('AI_REPLAY_CASSETTES/triage.json does not match the triage output schema');
    }
    if (draft !== undefined && !draftOutputSchema.safeParse(draft).success) {
      throw new Error('AI_REPLAY_CASSETTES/draft.json does not match the draft output schema');
    }
    this.defaults = {
      ...(triage !== undefined ? { triage: JSON.stringify(triage) } : {}),
      ...(draft !== undefined ? { draft: JSON.stringify(draft) } : {}),
    };
  }

  complete(req: LlmRequest): Promise<LlmResult> {
    const model = req.model ?? this.model;
    const hit = this.cassettes[cassetteKey(model, req)];
    if (hit && 'text' in hit) {
      return Promise.resolve({
        text: hit.text,
        model,
        tokensIn: hit.tokensIn ?? 0,
        tokensOut: hit.tokensOut ?? 0,
      });
    }
    const purpose = req.system.includes('triage classifier')
      ? 'triage'
      : req.system.includes('You draft replies')
        ? 'draft'
        : null;
    const fallback = purpose ? this.defaults[purpose] : undefined;
    if (fallback) return Promise.resolve({ text: fallback, model, tokensIn: 0, tokensOut: 0 });
    // The entailment judge without a recording returns no verdicts (lexical checks stand).
    if (req.system.includes('strict fact checker')) {
      return Promise.resolve({ text: '{"verdicts":[]}', model, tokensIn: 0, tokensOut: 0 });
    }
    return Promise.reject(new ProviderError('bad_request', 'groq', 'no recorded response'));
  }
}
