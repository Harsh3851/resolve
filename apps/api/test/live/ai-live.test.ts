import { DEFAULT_AI_CATEGORIES } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import { assessDraftOutput } from '../../src/modules/ai/drafts.js';
import { Redactor } from '../../src/modules/ai/privacy/redact.js';
import {
  draftOutputSchema,
  draftSystemPrompt,
  draftUserPrompt,
} from '../../src/modules/ai/prompts/draft.js';
import {
  normaliseCategory,
  triageOutputSchema,
  triageSystemPrompt,
  triageUserPrompt,
} from '../../src/modules/ai/prompts/triage.js';
import { GeminiProvider, GroqProvider } from '../../src/modules/ai/providers/adapters.js';
import { ProviderChain } from '../../src/modules/ai/providers/chain.js';
import type { LlmProvider } from '../../src/modules/ai/providers/types.js';

/**
 * Live smoke against the real free-tier APIs: three calls in total (Groq triage, Groq cited
 * draft, Gemini triage). Each goes through the production prompt builders, redaction, chain and
 * validation. Skipped when the keys are absent.
 */
const groqKey = process.env['GROQ_API_KEY'];
const geminiKey = process.env['GEMINI_API_KEY'];
const categories = [...DEFAULT_AI_CATEGORIES];

function chainOf(p: LlmProvider) {
  return new ProviderChain({
    providers: [p],
    budget: { reserve: () => Promise.resolve(true) },
    providerTimeoutMs: 30_000,
  });
}

function triageRequest() {
  const r = new Redactor(true, { name: 'Jordan Lee', email: 'jordan.lee@example.com' });
  const subject = r.redact('Charged twice for my subscription', 500);
  const text = r.redact(
    'Hi, my card 4242 4242 4242 4242 was charged twice this month for the same plan. Please refund one charge. Thanks, Jordan Lee',
    4_000,
  );
  return {
    redactor: r,
    req: {
      system: triageSystemPrompt(categories),
      messages: [
        {
          role: 'user' as const,
          content: triageUserPrompt({ categories, subject, messages: [text] }),
        },
      ],
      json: true,
      maxTokens: 400,
      temperature: 0,
    },
  };
}

describe.skipIf(!groqKey)('Groq (live)', () => {
  it('triages a redacted ticket into the taxonomy', async () => {
    const { req } = triageRequest();
    expect(JSON.stringify(req)).not.toContain('4242 4242');
    const provider = new GroqProvider(
      groqKey ?? '',
      process.env['GROQ_MODEL'] ?? 'openai/gpt-oss-20b',
    );
    const res = await chainOf(provider).run(['groq'], req, triageOutputSchema(), {
      budgetMs: 30_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(normaliseCategory(res.data.category, categories)).toBe('billing');
    expect(res.tokensIn).toBeGreaterThan(0);
  });

  it('writes a draft whose citations all point at the given sources', async () => {
    const redactor = new Redactor(true);
    const sources = [
      {
        n: 1,
        heading: 'Refunds and cancellations > Refund window',
        text: 'Annual plans can be refunded in full within 14 days of the first payment. After 14 days, annual plans are not refundable, but you keep access until the end of the paid term.',
      },
      {
        n: 2,
        heading: 'Refunds and cancellations > How to request a refund',
        text: 'Open Settings > Billing > Invoices, choose the invoice and click Request refund. Card refunds take 5 to 10 business days to appear on your statement.',
      },
    ];
    const question =
      'I bought the annual plan 5 days ago. Can I get a refund, and how do I ask for it?';
    const provider = new GroqProvider(
      groqKey ?? '',
      process.env['GROQ_MODEL'] ?? 'openai/gpt-oss-20b',
    );
    const res = await chainOf(provider).run(
      ['groq'],
      {
        system: draftSystemPrompt({ toolsEnabled: false, orderLookup: false }),
        messages: [
          {
            role: 'user',
            content: draftUserPrompt({
              conversation: [`[customer] ${redactor.redact(question, 4_000)}`],
              subject: 'Refund',
              customer: null,
              sources,
              toolsEnabled: false,
              orderLookup: false,
            }),
          },
        ],
        json: true,
        maxTokens: 900,
        temperature: 0.2,
      },
      draftOutputSchema,
      { budgetMs: 30_000 },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const a = assessDraftOutput({
      out: res.data,
      sources,
      weak: false,
      customerText: question,
      injectionSuspected: false,
      toolsEnabled: false,
      orderLookup: false,
      redactor,
    });
    expect(a.noConfidentAnswer).toBe(false);
    // Every marker points at an offered source; a reply without markers is flagged, never passed.
    expect(a.grounding.validMarkers).toBe(a.grounding.citationMarkers);
    if (a.grounding.citedSentences < a.grounding.factualSentences) {
      expect(a.flags).toContain('uncited_claims');
    }
  });
});

describe.skipIf(!geminiKey)('Gemini (live, opt-in provider)', () => {
  it('triages through the Gemini adapter', async () => {
    const { req } = triageRequest();
    const provider = new GeminiProvider(
      geminiKey ?? '',
      process.env['GEMINI_MODEL'] ?? 'gemini-3.1-flash-lite',
    );
    const res = await chainOf(provider).run(['gemini'], req, triageOutputSchema(), {
      budgetMs: 30_000,
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(normaliseCategory(res.data.category, categories)).toBe('billing');
  });
});
