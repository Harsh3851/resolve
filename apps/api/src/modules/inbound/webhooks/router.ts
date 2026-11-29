import { createHmac } from 'node:crypto';
import { CONTRACTS, WEBHOOK_PROVIDERS, type WebhookProvider } from '@resolve/shared';
import express, { type Request, type RequestHandler, type Response } from 'express';
import type { Logger } from 'pino';
import type { Bind } from '../../../http/contract-route.js';
import { AppError } from '../../../http/errors.js';
import { createRateLimiter } from '../../../http/middleware/rate-limit.js';
import type { Clock } from '../../../infra/clock.js';
import { safeEqual } from '../../../infra/security/tokens.js';
import type { ChannelsService, InboundChannel } from '../../channels/service.js';
import type { TicketsService } from '../../tickets/service.js';
import type { InboundEmail } from '../email.js';
import type { InboundPipeline } from '../pipeline.js';
import { MalformedPayloadError, parseMailgun, parsePostmark, parseSendgrid } from './parsers.js';

/*
 * POST /api/v1/inbound/email/:provider/:routeKey (ADR-0013), mounted before the JSON parser.
 * Order: per-IP limit -> route key (SHA-256 lookup, constant-time) and basic auth -> size check
 * -> read the raw body (10 MB cap) -> parse -> Mailgun signature / timestamp / replay check ->
 * pipeline. The untrusted body is never read for an unauthenticated request.
 */

export const INBOUND_BODY_LIMIT = 10 * 1024 * 1024;
const MAILGUN_MAX_SKEW_S = 300;
const ROUTE_KEY = /^[A-Za-z0-9_-]{43}$/;

const unauthorized = () => AppError.unauthenticated('Webhook authentication failed');

const rawBody = express.raw({ type: () => true, limit: INBOUND_BODY_LIMIT });

function readBody(req: Request, res: Response): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-class-instance-assignment -- Express's Request extends IncomingMessage; body-parser expects exactly that
    rawBody(req, res, (err?: unknown) => {
      if (err) {
        reject(err instanceof Error ? err : new Error('body read failed'));
        return;
      }
      resolve(Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0));
    });
  });
}

export interface InboundWebhookDeps {
  channels: ChannelsService;
  tickets: TicketsService;
  pipeline: InboundPipeline;
  clock: Clock;
  logger: Logger;
  /** Unauthenticated surface: strict per-IP limit (ADR-0012). */
  perIpPerMinute?: number;
}

/** Rejects unknown providers (404) and malformed route keys (401) before any lookup. */
const shapeCheck: RequestHandler = (req, _res, next) => {
  const provider = String(req.params['provider'] ?? '');
  if (!(WEBHOOK_PROVIDERS as readonly string[]).includes(provider)) {
    throw AppError.notFound();
  }
  if (!ROUTE_KEY.test(String(req.params['routeKey'] ?? ''))) throw unauthorized();
  next();
};

export function registerInboundWebhookRoutes(bind: Bind, deps: InboundWebhookDeps): void {
  const limiter = createRateLimiter({
    name: 'inbound-ip',
    windowMs: 60_000,
    limit: deps.perIpPerMinute ?? 600,
  });

  async function verifyMailgun(
    channel: InboundChannel,
    payload: { timestamp: string; token: string; signature: string },
  ): Promise<void> {
    const key = deps.channels.signingKey(channel);
    if (!key) throw unauthorized();
    const expected = createHmac('sha256', key)
      .update(payload.timestamp + payload.token)
      .digest('hex');
    if (!safeEqual(expected, payload.signature.toLowerCase())) throw unauthorized();
    const ts = Number(payload.timestamp);
    const now = deps.clock.now().getTime() / 1000;
    if (!Number.isFinite(ts) || Math.abs(now - ts) > MAILGUN_MAX_SKEW_S) throw unauthorized();
    // Replay cache: a captured (timestamp, token, signature) triple works once.
    if (!(await deps.tickets.rememberWebhookToken(channel.workspaceId, 'mailgun', payload.token))) {
      throw unauthorized();
    }
  }

  bind(CONTRACTS.receiveInboundEmail, [limiter, shapeCheck], async ({ params }, req, res) => {
    const provider: WebhookProvider = params.provider;
    const requestId = typeof req.id === 'string' ? req.id : undefined;
    const outcome = await deps.channels.withRouteKey(
      params.routeKey,
      async (channel) => {
        if (channel.webhookProvider !== provider) throw unauthorized();
        if (!deps.channels.verifyBasicAuth(channel, req.headers.authorization)) {
          throw unauthorized();
        }
        const declared = Number(req.headers['content-length'] ?? 0);
        if (declared > INBOUND_BODY_LIMIT) {
          throw new AppError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
        }
        const body = await readBody(req, res);
        const contentType = req.headers['content-type'] ?? '';
        let email: InboundEmail;
        try {
          if (provider === 'postmark') {
            email = parsePostmark(body);
          } else if (provider === 'sendgrid') {
            email = await parseSendgrid(body, contentType);
          } else {
            const mailgun = await parseMailgun(body, contentType);
            await verifyMailgun(channel, mailgun);
            email = mailgun.email;
          }
        } catch (err) {
          if (err instanceof MalformedPayloadError) {
            throw new AppError(400, 'BAD_REQUEST', `Malformed ${provider} payload`);
          }
          throw err;
        }
        return deps.pipeline.deliver(channel, email);
      },
      requestId,
    );
    if (!outcome) throw unauthorized();
    res.json({ status: outcome.status });
  });
}
