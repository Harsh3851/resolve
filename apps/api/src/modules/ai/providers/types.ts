import type { AiProvider } from '@resolve/shared';

/*
 * Provider-neutral LLM interface (ARCHITECTURE 9, ADR-0010). Adapters are thin HTTP clients
 * (no vendor SDKs) that map one request to one provider call and classify every failure, so the
 * chain can decide between retrying, falling back and giving up.
 */

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmRequest {
  system: string;
  messages: readonly LlmMessage[];
  /** Ask for a JSON object (provider JSON mode); the chain validates it with zod. */
  json: boolean;
  maxTokens: number;
  temperature: number;
  /** Model override for this call (the provider's default model when absent). */
  model?: string;
}

export interface LlmResult {
  text: string;
  model: string;
  tokensIn: number;
  tokensOut: number;
}

export interface LlmProvider {
  readonly id: AiProvider;
  readonly model: string;
  complete(req: LlmRequest, signal: AbortSignal): Promise<LlmResult>;
}

export type ProviderErrorKind =
  | 'timeout'
  | 'rate_limited'
  | 'server_error'
  | 'network_error'
  | 'auth_error'
  | 'bad_request'
  | 'bad_response';

/** A classified provider failure; `retryAfterMs` comes from Retry-After / rate-limit headers. */
export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly provider: AiProvider,
    message: string,
    readonly status: number | null = null,
    readonly retryAfterMs?: number,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ProviderError';
  }

  /** 429, 5xx, timeouts and network errors are worth another try (here or on the next provider). */
  get transient(): boolean {
    return (
      this.kind === 'rate_limited' ||
      this.kind === 'server_error' ||
      this.kind === 'timeout' ||
      this.kind === 'network_error'
    );
  }
}

/** fetch as used by the adapters (tests inject a fake to capture outbound payloads). */
export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
