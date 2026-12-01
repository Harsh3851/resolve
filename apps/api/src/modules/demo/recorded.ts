import type { AiProvider } from '@resolve/shared';
import type { LlmRequest, LlmResult } from '../ai/providers/types.js';
import { ProviderError } from '../ai/providers/types.js';

/*
 * Recorded responses for demo workspaces whose live AI budget is used up. They go through the
 * normal AI pipeline (schema validation, ground check, policies, approval), so the demo keeps
 * working end to end, and they are clearly labelled in what the visitor sees:
 * - triage: the summary says it is a recorded response, and every confidence is below the
 *   floors (0.6 / 0.5), so nothing is written to the ticket;
 * - drafts: a short holding reply ending in "(Recorded demo response.)", flagged `needsHuman`,
 *   with no factual claims (nothing to cite);
 * - the entailment judge: no verdicts (the lexical checks decide, as in the replay provider);
 * - AI-first widget chat (ADR-0019): `needsHuman` with no sentences, so a demo chat past its
 *   budget always hands over to a person (never a canned answer to a visitor).
 * Purposes are recognised by their system prompts, like the test replay provider.
 */

export const RECORDED_LABEL = 'Recorded demo response';
export const RECORDED_MODEL = 'demo-recorded';

const TRIAGE = {
  category: 'other',
  priority: 'normal',
  sentiment: 'neutral',
  language: 'en',
  summary: `${RECORDED_LABEL}: the live AI budget of this demo is used up, so this is a canned triage and nothing was changed on the ticket.`,
  confidence: { category: 0.2, priority: 0.2, sentiment: 0.2, language: 0.2 },
  injection: false,
};

const DRAFT = {
  sentences: [
    { text: 'Hi,', sources: [] },
    { text: 'Thanks for your message.', sources: [] },
    { text: 'A teammate will follow up shortly.', sources: [] },
    // Under five words, so the ground check treats it as non-factual and keeps it in the body.
    { text: `(${RECORDED_LABEL}.)`, sources: [] },
  ],
  needsHuman: true,
  confidence: 0,
  toolCalls: [],
};

const CHAT = {
  sentences: [],
  needsHuman: true,
  humanRequested: false,
  needsAccountData: false,
  topic: null,
  sentiment: 0,
  confidence: 0,
  intent: RECORDED_LABEL,
};

export type RecordedPurpose = 'triage' | 'draft' | 'verify' | 'chat';

export function purposeOf(req: LlmRequest): RecordedPurpose | null {
  if (req.system.includes('triage classifier')) return 'triage';
  if (req.system.includes('You draft replies')) return 'draft';
  if (req.system.includes('strict fact checker')) return 'verify';
  if (req.system.includes("company's support chat using ONLY its help articles")) return 'chat';
  return null;
}

/** The recorded answer for a request (or a refusal for an unknown purpose: degraded path). */
export function recordedResponse(req: LlmRequest, provider: AiProvider): LlmResult {
  const purpose = purposeOf(req);
  const body =
    purpose === 'triage'
      ? TRIAGE
      : purpose === 'draft'
        ? DRAFT
        : purpose === 'chat'
          ? CHAT
          : purpose === 'verify'
            ? null
            : 0;
  if (body === 0) throw new ProviderError('bad_request', provider, 'no recorded demo response');
  const text = body === null ? '{"verdicts":[]}' : JSON.stringify(body);
  return { text, model: RECORDED_MODEL, tokensIn: 0, tokensOut: 0 };
}
