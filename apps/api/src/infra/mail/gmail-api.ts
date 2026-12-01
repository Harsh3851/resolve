import nodemailer, { type Transporter } from 'nodemailer';
import type { Logger } from 'pino';
import { backoffDelayMs } from '../resilience/backoff.js';
import {
  MailTransportError,
  nodemailerMessage,
  type Mailer,
  type MailFailureKind,
  type MailMessage,
} from './mailer.js';

/*
 * Gmail API transport (ADR-0020). Render's free plan blocks outbound SMTP (ports 25, 465 and
 * 587), so production sends over HTTPS instead:
 *
 * - The RFC 822 message is built by nodemailer (stream transport: MailComposer plus the same
 *   Mailer pipeline the SMTP transport uses), so Message-ID, Date, In-Reply-To/References,
 *   From/Reply-To plus-addressing and the loop marker are byte-for-byte what SMTP would send.
 * - It is posted base64url-encoded to `users/me/messages/send` with an OAuth 2.0 access token.
 *   The token comes from the refresh-token grant (client id + secret + refresh token, scope
 *   gmail.send only), is cached until shortly before it expires, refreshed once on a 401, and
 *   concurrent sends share one refresh.
 * - Every request has a timeout. Connection errors, 5xx and rate limits are retried here a few
 *   times with equal-jitter backoff (a provider Retry-After is honoured when it is short); a
 *   longer wait, or the last failure, is thrown so the job queue's own backoff takes over
 *   (ADR-0009). A timeout is not retried here: the outcome is unknown, and the queue's later
 *   retry resends the same Message-ID, which receiving mailboxes collapse.
 * - Failures are classified (MailTransportError.kind): a message Gmail refuses (400, 413) is
 *   permanent and dead-lettered at once; auth/scope problems are logged at error and retried.
 * - Secrets (client secret, refresh token, access token) never reach logs or error messages;
 *   only Gmail's status and machine-readable reason do.
 */

export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API_BASE = 'https://gmail.googleapis.com';
/** Refresh this long before the token's stated expiry (clock skew, request time). */
const EXPIRY_SKEW_MS = 60_000;
/** Gmail rate-limit reasons on 403/429 responses (retryable). */
const RATE_REASONS = new Set([
  'ratelimitexceeded',
  'userratelimitexceeded',
  'dailylimitexceeded',
  'quotaexceeded',
  'rate_limit_exceeded',
  'resource_exhausted',
]);

export interface GmailApiOptions {
  /** MAIL_FROM: must be the authorised Gmail account or one of its verified send-as aliases. */
  from: string;
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  /** Overridable for tests (a local stub server); production uses Google's endpoints. */
  tokenUrl?: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  /** Per-request timeout (token and send), default 15 s. */
  requestTimeoutMs?: number;
  /** Send attempts inside one send() call (default 3); the job queue retries beyond that. */
  maxAttempts?: number;
  /** Longest provider Retry-After waited for in-process (default 10 s). */
  maxInlineWaitMs?: number;
  /** Backoff base/cap for in-process retries (default 500 ms / 5 s). */
  retryBaseMs?: number;
  retryCapMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface GoogleErrorBody {
  error?:
    | string
    | {
        code?: number;
        status?: string;
        message?: string;
        errors?: { reason?: string }[];
        details?: { reason?: string }[];
      };
  error_description?: string;
}

/** Retry-After: delta seconds or an HTTP date. */
export function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1_000;
  const at = Date.parse(trimmed);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Gmail's quota message carries the reset time: "User-rate limit exceeded. Retry after <ISO>". */
function retryAfterFromMessage(message: string | undefined, now: number): number | undefined {
  const iso = /retry after (\d{4}-\d{2}-\d{2}T[\d:.]+Z)/i.exec(message ?? '')?.[1];
  if (!iso) return undefined;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Machine-readable reason of a Google API error (never its free text). */
function reasonOf(body: GoogleErrorBody | undefined): string | undefined {
  const e = body?.error;
  if (typeof e === 'string') return e;
  const raw = e?.errors?.[0]?.reason ?? e?.details?.find((d) => d.reason)?.reason ?? e?.status;
  return raw && /^[A-Za-z0-9_.-]{1,64}$/.test(raw) ? raw : undefined;
}

async function readErrorBody(res: Response): Promise<GoogleErrorBody | undefined> {
  try {
    const text = await res.text();
    return text ? (JSON.parse(text.slice(0, 16_384)) as GoogleErrorBody) : undefined;
  } catch {
    return undefined;
  }
}

export class GmailApiMailer implements Mailer {
  private readonly composer: Transporter;
  private readonly tokenUrl: string;
  private readonly sendUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly maxInlineWaitMs: number;
  private readonly retryBaseMs: number;
  private readonly retryCapMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private token: { value: string; expiresAt: number } | undefined;
  private refreshing: Promise<string> | undefined;
  /** Send responses that were 401 (the access token, not the refresh token, was refused). */
  private readonly unauthorizedSends = new WeakSet<Error>();
  /** Requests that timed out (outcome unknown: not retried in-process). */
  private readonly timedOut = new WeakSet<Error>();

  constructor(
    private readonly opts: GmailApiOptions,
    private readonly logger: Logger,
  ) {
    if (!opts.clientId || !opts.clientSecret || !opts.refreshToken) {
      throw new Error(
        'Gmail API transport needs GMAIL_CLIENT_ID, GMAIL_CLIENT_SECRET and GMAIL_REFRESH_TOKEN',
      );
    }
    // Builds the raw message only (no network): the same pipeline as the SMTP transport.
    this.composer = nodemailer.createTransport({
      streamTransport: true,
      buffer: true,
      newline: 'windows',
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    this.tokenUrl = opts.tokenUrl ?? TOKEN_URL;
    this.sendUrl = `${(opts.apiBaseUrl ?? API_BASE).replace(/\/+$/, '')}/gmail/v1/users/me/messages/send`;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.requestTimeoutMs ?? 15_000;
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 3);
    this.maxInlineWaitMs = opts.maxInlineWaitMs ?? 10_000;
    this.retryBaseMs = opts.retryBaseMs ?? 500;
    this.retryCapMs = opts.retryCapMs ?? 5_000;
    this.now = opts.now ?? Date.now;
    this.sleep =
      opts.sleep ??
      ((ms) =>
        new Promise((resolve) => {
          setTimeout(resolve, ms).unref();
        }));
    this.random = opts.random ?? Math.random;
  }

  /** The RFC 822 message exactly as it is posted to Gmail (also used by tests). */
  async compose(message: MailMessage): Promise<Buffer> {
    const info = (await this.composer.sendMail(nodemailerMessage(this.opts.from, message))) as {
      message: Buffer;
    };
    return info.message;
  }

  async send(message: MailMessage): Promise<void> {
    let raw: string;
    try {
      // Composed once: every retry posts the same bytes, so the Message-ID never changes.
      raw = (await this.compose(message)).toString('base64url');
    } catch (err) {
      throw new MailTransportError(
        'permanent',
        'mail delivery failed: message could not be built',
        {
          cause: err,
        },
      );
    }
    const body = JSON.stringify({ raw });
    let refreshedAfter401 = false;
    for (let attempt = 1; ; attempt++) {
      try {
        const id = await this.post(body, refreshedAfter401);
        this.logger.info({ mailTag: message.tag, gmailId: id, attempt }, 'mail sent');
        return;
      } catch (err) {
        if (!(err instanceof MailTransportError)) throw err;
        if (this.unauthorizedSends.has(err) && !refreshedAfter401) {
          // An access token can be revoked before its expiry: refresh once and resend.
          refreshedAfter401 = true;
          this.token = undefined;
          attempt--;
          continue;
        }
        const retryable =
          (err.kind === 'transient' || err.kind === 'quota') && !this.timedOut.has(err);
        const wait =
          err.retryAfterMs ??
          backoffDelayMs(attempt, {
            baseMs: this.retryBaseMs,
            capMs: this.retryCapMs,
            random: this.random,
          });
        const level = err.kind === 'auth' ? 'error' : 'warn';
        this.logger[level](
          {
            mailTag: message.tag,
            attempt,
            failure: err.kind,
            status: err.status,
            reason: err.message,
          },
          'gmail api send failed',
        );
        if (!retryable || attempt >= this.maxAttempts || wait > this.maxInlineWaitMs) throw err;
        await this.sleep(wait);
      }
    }
  }

  /** One send request; resolves with Gmail's message id. */
  private async post(body: string, forceRefresh: boolean): Promise<string> {
    const token = await this.accessToken(forceRefresh);
    const res = await this.request(this.sendUrl, 'send', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body,
    });
    if (res.ok) {
      const parsed = (await res.json().catch(() => undefined)) as { id?: unknown } | undefined;
      return typeof parsed?.id === 'string' ? parsed.id.slice(0, 64) : 'unknown';
    }
    const error = this.classify(res, await readErrorBody(res), 'send');
    if (res.status === 401) this.unauthorizedSends.add(error);
    throw error;
  }

  private async accessToken(forceRefresh: boolean): Promise<string> {
    const cached = this.token;
    if (!forceRefresh && cached && this.now() < cached.expiresAt - EXPIRY_SKEW_MS) {
      return cached.value;
    }
    // One refresh at a time; concurrent sends wait for the same token.
    this.refreshing ??= this.refresh().finally(() => {
      this.refreshing = undefined;
    });
    return this.refreshing;
  }

  private async refresh(): Promise<string> {
    const res = await this.request(this.tokenUrl, 'token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: this.opts.clientId,
        client_secret: this.opts.clientSecret,
        refresh_token: this.opts.refreshToken,
      }).toString(),
    });
    if (!res.ok) {
      const error = await readErrorBody(res);
      throw this.classify(res, error, 'token');
    }
    const parsed = (await res.json().catch(() => undefined)) as
      { access_token?: unknown; expires_in?: unknown; scope?: unknown } | undefined;
    const value = parsed?.access_token;
    if (typeof value !== 'string' || value.length === 0) {
      throw new MailTransportError(
        'transient',
        'mail delivery failed: Gmail token endpoint returned no access token',
        { status: res.status },
      );
    }
    const scope = typeof parsed?.scope === 'string' ? parsed.scope.split(' ') : undefined;
    if (scope && !scope.includes(GMAIL_SEND_SCOPE)) {
      throw new MailTransportError(
        'auth',
        'mail delivery failed: the Gmail refresh token lacks the gmail.send scope',
        { status: res.status },
      );
    }
    const expiresIn =
      typeof parsed?.expires_in === 'number' && parsed.expires_in > 0 ? parsed.expires_in : 3_600;
    this.token = { value, expiresAt: this.now() + expiresIn * 1_000 };
    return value;
  }

  /** fetch with a timeout; network failures become transient MailTransportErrors. */
  private async request(url: string, what: 'token' | 'send', init: RequestInit) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, redirect: 'error', signal: timeout });
    } catch (err) {
      const label = what === 'token' ? 'Gmail token request' : 'Gmail API request';
      const failure = new MailTransportError(
        'transient',
        timeout.aborted
          ? `mail delivery failed: ${label} timed out after ${String(this.timeoutMs)} ms`
          : `mail delivery failed: ${label} failed (network)`,
        // The cause is the network error only (never the request, which carries credentials).
        { cause: err instanceof Error ? new Error(err.message) : undefined },
      );
      // A token request that timed out sent no mail, so only send timeouts are ambiguous.
      if (timeout.aborted && what === 'send') this.timedOut.add(failure);
      throw failure;
    }
  }

  private classify(
    res: Response,
    error: GoogleErrorBody | undefined,
    what: 'token' | 'send',
  ): MailTransportError {
    const status = res.status;
    const reason = reasonOf(error);
    const now = this.now();
    const retryAfterMs =
      parseRetryAfter(res.headers.get('retry-after'), now) ??
      retryAfterFromMessage(
        typeof error?.error === 'object' ? error.error.message : undefined,
        now,
      );
    const label = what === 'token' ? 'Gmail token endpoint' : 'Gmail API';
    const describe = `${label} ${String(status)}${reason ? ` ${reason}` : ''}`;
    let kind: MailFailureKind;
    if (status === 429 || (status === 403 && reason && RATE_REASONS.has(reason.toLowerCase()))) {
      kind = 'quota';
    } else if (what === 'token') {
      // invalid_grant (revoked or expired refresh token), invalid_client, unauthorized_client.
      kind = status >= 500 || status === 408 ? 'transient' : 'auth';
    } else if (status === 401 || status === 403) {
      kind = 'auth';
    } else if (status >= 500 || status === 408) {
      kind = 'transient';
    } else {
      // 400 (malformed message or recipient), 413 (too large), other 4xx: this message only.
      kind = 'permanent';
    }
    const hint =
      kind === 'auth'
        ? ' (check GMAIL_CLIENT_ID/GMAIL_CLIENT_SECRET/GMAIL_REFRESH_TOKEN; docs/DEPLOY-SETUP.md section 5)'
        : '';
    return new MailTransportError(kind, `mail delivery failed: ${describe}${hint}`, {
      status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    });
  }
}
