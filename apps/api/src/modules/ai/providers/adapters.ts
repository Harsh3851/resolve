import type { AiProvider } from '@resolve/shared';
import { isRecord, num, postJson } from './http.js';
import {
  ProviderError,
  type FetchLike,
  type LlmProvider,
  type LlmRequest,
  type LlmResult,
} from './types.js';

/*
 * Thin adapters for the three generation providers (ADR-0010). Each maps the neutral request to
 * the provider's REST API and its response back; JSON mode is requested where the API offers it.
 * Keys travel only in headers, never in URLs or logs.
 */

function emptyContent(provider: AiProvider): ProviderError {
  return new ProviderError('bad_response', provider, 'provider returned no content');
}

/** Groq: OpenAI-compatible chat completions (gpt-oss models are reasoning models: low effort). */
export class GroqProvider implements LlmProvider {
  readonly id = 'groq' as const;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl = 'https://api.groq.com/openai/v1',
  ) {}

  async complete(req: LlmRequest, signal: AbortSignal): Promise<LlmResult> {
    const model = req.model ?? this.model;
    const reasoning = model.startsWith('openai/gpt-oss');
    const body = await postJson(
      this.id,
      this.fetchImpl,
      `${this.baseUrl}/chat/completions`,
      { authorization: `Bearer ${this.apiKey}` },
      {
        model,
        messages: [{ role: 'system', content: req.system }, ...req.messages],
        temperature: req.temperature,
        max_completion_tokens: req.maxTokens,
        ...(req.json ? { response_format: { type: 'json_object' } } : {}),
        ...(reasoning ? { reasoning_effort: 'low', include_reasoning: false } : {}),
      },
      signal,
    );
    const choice =
      isRecord(body) && Array.isArray(body['choices']) ? (body['choices'] as unknown[])[0] : null;
    const message = isRecord(choice) ? choice['message'] : null;
    const content = isRecord(message) ? message['content'] : null;
    if (typeof content !== 'string' || content.trim() === '') throw emptyContent(this.id);
    const usage = isRecord(body) && isRecord(body['usage']) ? body['usage'] : {};
    return {
      text: content,
      model: isRecord(body) && typeof body['model'] === 'string' ? body['model'] : model,
      tokensIn: num(usage['prompt_tokens']),
      tokensOut: num(usage['completion_tokens']),
    };
  }
}

/**
 * Thinking setting for a Gemini model (generationConfig.thinkingConfig). Every purpose here
 * (triage, drafts, the entailment judge) is a short structured task under a tight time budget
 * (triage 8 s), and a model that thinks by default can spend most of it before answering (the
 * functional audit measured 5.5 s against 1.9 s with minimal thinking on gemini-3.1-flash-lite).
 * Gemini 3 models take `thinkingLevel` (`minimal` on Flash/Flash-Lite; Pro models accept only
 * `low` and up); Gemini 2.5 Flash/Flash-Lite take `thinkingBudget: 0` (off). Unknown models get
 * no setting: `thinkingLevel` is an error on pre-3 models and thinking settings are an error on
 * models without thinking.
 */
export function geminiThinkingConfig(
  model: string,
): { thinkingLevel: 'minimal' | 'low' } | { thinkingBudget: 0 } | undefined {
  const m = model.toLowerCase().replace(/^models\//, '');
  if (/^gemini-3(\.\d+)?-/.test(m))
    return { thinkingLevel: m.includes('-pro') ? 'low' : 'minimal' };
  if (/^gemini-2\.5-flash(-lite)?(-|$)/.test(m)) return { thinkingBudget: 0 };
  return undefined;
}

/** Gemini (Generative Language API, `x-goog-api-key` header). Opt-in per workspace only. */
export class GeminiProvider implements LlmProvider {
  readonly id = 'gemini' as const;

  constructor(
    private readonly apiKey: string,
    readonly model: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl = 'https://generativelanguage.googleapis.com/v1beta',
  ) {}

  async complete(req: LlmRequest, signal: AbortSignal): Promise<LlmResult> {
    const model = req.model ?? this.model;
    const thinkingConfig = geminiThinkingConfig(model);
    const body = await postJson(
      this.id,
      this.fetchImpl,
      `${this.baseUrl}/models/${encodeURIComponent(model)}:generateContent`,
      { 'x-goog-api-key': this.apiKey },
      {
        systemInstruction: { parts: [{ text: req.system }] },
        contents: req.messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        generationConfig: {
          temperature: req.temperature,
          maxOutputTokens: req.maxTokens,
          ...(req.json ? { responseMimeType: 'application/json' } : {}),
          ...(thinkingConfig ? { thinkingConfig } : {}),
        },
      },
      signal,
    );
    const candidate =
      isRecord(body) && Array.isArray(body['candidates'])
        ? (body['candidates'] as unknown[])[0]
        : null;
    const content = isRecord(candidate) ? candidate['content'] : null;
    const parts = isRecord(content) && Array.isArray(content['parts']) ? content['parts'] : [];
    const text = parts
      .map((p) => (isRecord(p) && typeof p['text'] === 'string' ? p['text'] : ''))
      .join('');
    if (text.trim() === '') {
      const reason = isRecord(candidate) ? candidate['finishReason'] : undefined;
      if (reason === 'SAFETY' || reason === 'BLOCKLIST' || reason === 'PROHIBITED_CONTENT') {
        throw new ProviderError('bad_request', this.id, 'provider blocked the content');
      }
      throw emptyContent(this.id);
    }
    const usage = isRecord(body) && isRecord(body['usageMetadata']) ? body['usageMetadata'] : {};
    return {
      text,
      model:
        isRecord(body) && typeof body['modelVersion'] === 'string' ? body['modelVersion'] : model,
      tokensIn: num(usage['promptTokenCount']),
      tokensOut: num(usage['candidatesTokenCount']),
    };
  }
}

/** Cloudflare Workers AI text generation (REST `ai/run`). Opt-in per workspace only. */
export class WorkersAiProvider implements LlmProvider {
  readonly id = 'workers-ai' as const;

  constructor(
    private readonly accountId: string,
    private readonly apiToken: string,
    readonly model: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly baseUrl = 'https://api.cloudflare.com/client/v4',
  ) {}

  async complete(req: LlmRequest, signal: AbortSignal): Promise<LlmResult> {
    const body = await postJson(
      this.id,
      this.fetchImpl,
      `${this.baseUrl}/accounts/${encodeURIComponent(this.accountId)}/ai/run/${req.model ?? this.model}`,
      { authorization: `Bearer ${this.apiToken}` },
      {
        messages: [{ role: 'system', content: req.system }, ...req.messages],
        max_tokens: req.maxTokens,
        temperature: req.temperature,
        ...(req.json ? { response_format: { type: 'json_object' } } : {}),
      },
      signal,
    );
    const result = isRecord(body) && isRecord(body['result']) ? body['result'] : null;
    const raw = result ? result['response'] : null;
    // With JSON mode some models return the parsed object instead of a string.
    const text = typeof raw === 'string' ? raw : isRecord(raw) ? JSON.stringify(raw) : '';
    if (text.trim() === '') throw emptyContent(this.id);
    const usage = result && isRecord(result['usage']) ? result['usage'] : {};
    return {
      text,
      model: req.model ?? this.model,
      tokensIn: num(usage['prompt_tokens']),
      tokensOut: num(usage['completion_tokens']),
    };
  }
}
