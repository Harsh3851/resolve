import type { AiProvider } from '@resolve/shared';
import { ProviderError, type FetchLike } from './types.js';

/** Largest provider response body read (responses are small JSON documents). */
const MAX_RESPONSE_CHARS = 1_000_000;
/** Longest Retry-After honoured; beyond it the provider is treated as down for this call. */
const MAX_RETRY_AFTER_MS = 10 * 60_000;

/** Reads a body with a byte cap, stopping (and cancelling the stream) past it (review L1). */
async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Parses Retry-After (delta seconds or HTTP date) into milliseconds. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) {
    return Math.min(MAX_RETRY_AFTER_MS, Math.round(Number(trimmed) * 1000));
  }
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, at - now));
}

/** Gemini puts the delay in the error body (`RetryInfo.retryDelay: "17s"`). */
function retryDelayFromBody(body: string): number | undefined {
  const m = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  return m ? Math.min(MAX_RETRY_AFTER_MS, Math.round(Number(m[1]) * 1000)) : undefined;
}

/**
 * POSTs JSON to a provider and returns the parsed response body. Every failure becomes a
 * ProviderError with a kind the chain understands; the request body and the API key are never
 * part of an error message.
 */
export async function postJson(
  provider: AiProvider,
  fetchImpl: FetchLike,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
      redirect: 'error',
    });
  } catch (err) {
    if (signal.aborted) throw new ProviderError('timeout', provider, 'provider call timed out');
    throw new ProviderError('network_error', provider, 'provider unreachable', null, undefined, {
      cause: err,
    });
  }
  let text: string | null;
  try {
    text = await readCapped(res, MAX_RESPONSE_CHARS);
  } catch (err) {
    if (err instanceof ProviderError) throw err;
    if (signal.aborted) throw new ProviderError('timeout', provider, 'provider call timed out');
    throw new ProviderError('network_error', provider, 'provider response interrupted', null);
  }
  if (text === null) {
    throw new ProviderError('bad_response', provider, 'provider response too large', res.status);
  }
  if (!res.ok) {
    const retryAfter = parseRetryAfter(res.headers.get('retry-after')) ?? retryDelayFromBody(text);
    const status = res.status;
    if (status === 429) {
      throw new ProviderError('rate_limited', provider, 'provider rate limit', status, retryAfter);
    }
    // Gemini answers a bad or revoked key with 400 and reason API_KEY_INVALID, not 401.
    if (status === 401 || status === 403 || (status === 400 && /\bAPI_KEY_INVALID\b/.test(text))) {
      throw new ProviderError('auth_error', provider, 'provider rejected the credentials', status);
    }
    if (status === 408 || status >= 500) {
      throw new ProviderError('server_error', provider, 'provider error', status, retryAfter);
    }
    throw new ProviderError('bad_request', provider, 'provider refused the request', status);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ProviderError('bad_response', provider, 'provider response is not JSON', res.status);
  }
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
