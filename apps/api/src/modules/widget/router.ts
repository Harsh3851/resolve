import { CONTRACTS, WIDGET_ATTACHMENT_CAPTION_MAX_CHARS, type ApiContract } from '@resolve/shared';
import express, {
  Router,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';
import type { Bind } from '../../http/contract-route.js';
import { AppError } from '../../http/errors.js';
import { sendStoredFile } from '../../http/file-response.js';
import { tenantContext } from '../../http/middleware/auth.js';
import { createRateLimiter } from '../../http/middleware/rate-limit.js';
import { route, type RouteInput } from '../../http/middleware/validate.js';
import { runInTenant } from '../../infra/tenancy/context.js';
import type { UploadedFile } from '../kb/ingest/extract.js';
import { kbUpload } from '../kb/upload.js';
import type { UploadAdmission, VisitorContext, WidgetService } from './service.js';
import { ipBuckets, workspaceOfKey } from './service.js';
import { clientGone } from '../../http/client-gone.js';
import { UploadSlots } from './upload-slots.js';
import type { WidgetStreams } from './stream.js';

/** Visitor file uploads: one file part, at most the attachment limit (ADR-0022). */
const UPLOAD = CONTRACTS.sendWidgetAttachment.upload;
/** UTF-8 bytes of the caption field: up to 4 per character (Hindi, emoji). */
const CAPTION_FIELD_BYTES = 4 * WIDGET_ATTACHMENT_CAPTION_MAX_CHARS + 16;
/** A visitor's upload must keep arriving (10 s idle) and finish within a minute. */
const UPLOAD_IDLE_MS = 10_000;
const UPLOAD_DEADLINE_MS = 60_000;

/** Dashboard routes (members with `channels.manage`; typing needs `messages.reply`). */
export function registerWidgetAdminRoutes(bind: Bind, widget: WidgetService): void {
  bind(CONTRACTS.getWidgetSettings, [], async (_input, _req, res) => {
    res.json(await widget.settings(tenantContext(res)));
  });
  bind(CONTRACTS.updateWidgetSettings, [], async ({ body }, _req, res) => {
    res.json(await widget.updateSettings(tenantContext(res), body));
  });
  bind(CONTRACTS.rotateWidgetKey, [], async (_input, _req, res) => {
    res.json(await widget.rotateKey(tenantContext(res)));
  });
  bind(CONTRACTS.rotateWidgetIdentitySecret, [], async (_input, _req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json(await widget.rotateIdentitySecret(tenantContext(res)));
  });
  bind(CONTRACTS.deleteWidgetIdentitySecret, [], async (_input, _req, res) => {
    res.json(await widget.deleteIdentitySecret(tenantContext(res)));
  });
  bind(CONTRACTS.sendTicketTyping, [], async ({ params }, _req, res) => {
    await widget.agentTyping(tenantContext(res), params.ticketId);
    res.status(202).json({ status: 'accepted' });
  });
}

const PREFIX = '/api/v1/widget';
const RETRY_MS = 3_000;
/** The widget only sends small JSON bodies. */
const BODY_LIMIT = '16kb';

const originOf = (req: Request): string | undefined => {
  const o = req.headers.origin;
  return typeof o === 'string' && o !== 'null' ? o : undefined;
};

const bearer = (req: Request): string | undefined =>
  /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '')?.[1];

export interface WidgetRouterDeps {
  widget: WidgetService;
  streams: WidgetStreams;
  /** Operation ids mounted (tests assert every contract is bound). */
  bound: Set<string>;
  /** Requests per IP per minute across the public widget API (coarse, in-process). */
  perIpPerMinute?: number;
  /** The pool of in-flight visitor uploads (default: a new pool with the default limits). */
  uploadSlots?: UploadSlots;
}

type Handler<C extends ApiContract> = (
  input: RouteInput<{
    body: C extends { body: infer B } ? B : undefined;
    query: C extends { query: infer Q } ? Q : undefined;
    params: C extends { params: infer P } ? P : undefined;
    headers: undefined;
  }>,
  req: Request,
  res: Response,
) => Promise<void>;

/**
 * The public widget API (cross-origin; the dashboard's CORS allowlist skips these paths). The
 * workspace, and so its allowed origins, is only known from the key or token of a request, so
 * CORS headers are sent for any origin (never with credentials: the widget uses no cookies) and
 * the ORIGIN CHECK IS IN EVERY HANDLER: no success response is produced unless the request's
 * Origin is on the workspace's list (and, for visitor routes, is the session's origin). A site
 * that is not allowed can therefore only ever read an error envelope.
 */
export function widgetPublicRouter(deps: WidgetRouterDeps): Router {
  const { widget, streams } = deps;
  const router = Router();
  router.use((req, res, next) => {
    res.vary('Origin');
    const origin = originOf(req);
    if (origin) {
      res.set({
        'Access-Control-Allow-Origin': origin,
        'Access-Control-Expose-Headers': 'Retry-After, X-Request-Id, RateLimit, RateLimit-Policy',
      });
    }
    if (req.method === 'OPTIONS') {
      if (origin) {
        res.set({
          'Access-Control-Allow-Methods': 'GET, POST',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
          'Access-Control-Max-Age': '600',
        });
      }
      res.status(204).end();
      return;
    }
    next();
  });
  router.use(
    createRateLimiter({
      name: 'widget-ip',
      windowMs: 60_000,
      limit: deps.perIpPerMinute ?? 300,
    }),
  );
  router.use(express.json({ limit: BODY_LIMIT }));

  const mount = <C extends ApiContract>(c: C, chain: RequestHandler[], handler: Handler<C>) => {
    if (!c.path.startsWith(`${PREFIX}/`)) throw new Error(`${c.operationId}: not a widget path`);
    if (deps.bound.has(c.operationId)) throw new Error(`${c.operationId}: bound twice`);
    deps.bound.add(c.operationId);
    const schemas = {
      ...(c.body ? { body: c.body } : {}),
      ...(c.query ? { query: c.query } : {}),
      ...(c.params ? { params: c.params } : {}),
    };
    router[c.method](
      c.path.slice(PREFIX.length),
      ...chain,
      route(schemas, handler as unknown as Parameters<typeof route>[1]),
    );
  };

  /** Visitor routes: verified token, then everything runs in the workspace's tenant scope. */
  const visitor =
    (opts: { refresh?: boolean } = {}): RequestHandler =>
    (req: Request, res: Response, next: NextFunction) => {
      const claims = widget.claimsOf(bearer(req), opts.refresh === true);
      const origin = originOf(req);
      runInTenant({ workspaceId: claims.ws as VisitorContext['workspaceId'] }, async () => {
        res.locals['visitor'] = await widget.authenticate(claims, origin, req.ip ?? 'unknown');
        next();
      }).catch(next);
    };
  const visitorOf = (res: Response): VisitorContext => res.locals['visitor'] as VisitorContext;
  const slots = deps.uploadSlots ?? new UploadSlots();
  /**
   * Before a visitor's file body is read (review M1): the file allowances (visitor, workspace,
   * client prefix, the client's daily bytes; 429), then an upload slot of this site and client
   * from the widget's own pool (503 with Retry-After), held until the response ends.
   */
  const uploadGate: RequestHandler = (req, res, next) => {
    const v = visitorOf(res);
    // The slot goes back when the response ends or the client hangs up, whichever comes first,
    // including a hang-up while the allowances are being taken (listeners first, then awaits).
    let release: (() => void) | null = null;
    let gone = false;
    const done = () => {
      gone = true;
      release?.();
      release = null;
    };
    res.once('close', done);
    req.once('close', () => {
      if (!req.complete) done();
    });
    runInTenant({ workspaceId: v.workspaceId }, async () => {
      const admission = await widget.admitUpload(
        v,
        Number(req.headers['content-length'] ?? NaN),
        UPLOAD.maxBytes,
      );
      if (gone || clientGone(req, res)) {
        // Nobody is waiting for an answer (an aborted request): nothing is held or charged.
        await admission.refund();
        return;
      }
      const slot = slots.acquire(v.workspaceId, ipBuckets(v.ip).prefix);
      if (!slot) {
        await admission.refund();
        res.set('Retry-After', '5');
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Too many uploads in progress for this site; retry shortly',
        );
      }
      release = slot;
      res.locals['uploadAdmission'] = admission;
      next();
    }).catch(next);
  };
  /** Runs the handler in the visitor's workspace scope (set by `visitor()`). */
  const scoped =
    <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
    (...args: A) => {
      const res = args[2] as Response;
      return runInTenant({ workspaceId: visitorOf(res).workspaceId }, () => fn(...args));
    };

  mount(CONTRACTS.widgetConfig, [], async ({ query }, req, res) => {
    const ws = workspaceOfKey(query.key);
    if (!ws) throw AppError.notFound('This chat widget is not available');
    const origin = originOf(req);
    await runInTenant({ workspaceId: ws }, async () => {
      const { config } = await widget.byKey(ws, query.key, origin);
      res.set('Cache-Control', 'no-store').json(await widget.publicConfig(ws, config));
    });
  });

  mount(CONTRACTS.createWidgetSession, [], async ({ body }, req, res) => {
    const ws = workspaceOfKey(body.key);
    if (!ws) throw AppError.notFound('This chat widget is not available');
    const origin = originOf(req);
    await runInTenant({ workspaceId: ws }, async () => {
      const checked = await widget.byKey(ws, body.key, origin);
      const session = await widget.createSession(
        ws,
        checked.config,
        checked.origin,
        req.ip ?? 'unknown',
        body,
      );
      res.status(201).set('Cache-Control', 'no-store').json(session);
    });
  });

  mount(
    CONTRACTS.refreshWidgetSession,
    [visitor({ refresh: true })],
    scoped(async (_input, _req, res) => {
      res.set('Cache-Control', 'no-store').json(await widget.refresh(visitorOf(res)));
    }),
  );

  mount(
    CONTRACTS.getWidgetConversation,
    [visitor()],
    scoped(async (_input, _req, res) => {
      res.set('Cache-Control', 'no-store').json(await widget.conversation(visitorOf(res)));
    }),
  );

  mount(
    CONTRACTS.listWidgetMessages,
    [visitor()],
    scoped(async ({ query }, _req, res) => {
      const messages = await widget.messagesAfter(visitorOf(res), query.after);
      res.set('Cache-Control', 'no-store').json({ messages });
    }),
  );

  mount(
    CONTRACTS.sendWidgetMessage,
    [visitor()],
    scoped(async ({ body }, _req, res) => {
      const v = visitorOf(res);
      res.status(201).json(await widget.send(v, body.text));
    }),
  );

  mount(
    CONTRACTS.sendWidgetAttachment,
    // Token and origin first, then the allowances and a slot: nobody gets a body parsed before.
    [
      visitor(),
      uploadGate,
      kbUpload(UPLOAD.field, UPLOAD.maxBytes, {
        sharedSlots: false,
        fieldBytes: CAPTION_FIELD_BYTES,
        idleMs: UPLOAD_IDLE_MS,
        deadlineMs: UPLOAD_DEADLINE_MS,
      }),
    ],
    scoped(async ({ body }, _req, res) => {
      const v = visitorOf(res);
      const upload = res.locals['kbUpload'] as UploadedFile;
      // The caption is optional: a file alone is a message (ADR-0023), shown as the file.
      res.status(201).json(
        await widget.send(v, body.text ?? '', {
          file: {
            name: upload.filename,
            size: upload.bytes.length,
            contentType: upload.mimeType,
            sha256: null,
            content: upload.bytes,
          },
          admission: res.locals['uploadAdmission'] as UploadAdmission,
        }),
      );
    }),
  );

  mount(
    CONTRACTS.getWidgetAttachment,
    [visitor()],
    scoped(async ({ params, query }, _req, res) => {
      // A file of the visitor's own conversation only (ADR-0023); the same sandboxed headers as
      // the dashboard download. The widget fetches it with the token and uses a blob: URL.
      const hit = await widget.attachment(visitorOf(res), params.messageId, params.attachmentId);
      await sendStoredFile(res, hit, query.disposition);
    }),
  );

  mount(
    CONTRACTS.sendWidgetTyping,
    [visitor()],
    scoped(async (_input, _req, res) => {
      await widget.visitorTyping(visitorOf(res));
      res.status(202).json({ status: 'accepted' });
    }),
  );

  mount(
    CONTRACTS.suggestWidgetArticles,
    [visitor()],
    scoped(async ({ query }, _req, res) => {
      res.json({ suggestions: await widget.suggest(visitorOf(res), query.q) });
    }),
  );

  // AI-first chat (ADR-0019): the conversation comes from the visitor token, never the request.
  mount(
    CONTRACTS.widgetFeedback,
    [visitor()],
    scoped(async ({ body }, _req, res) => {
      const conversation = await widget.feedback(visitorOf(res), body.messageId, body.helpful);
      res.set('Cache-Control', 'no-store').json({ conversation });
    }),
  );

  mount(
    CONTRACTS.widgetHandover,
    [visitor()],
    scoped(async (_input, _req, res) => {
      const conversation = await widget.requestHuman(visitorOf(res));
      res.set('Cache-Control', 'no-store').json({ conversation });
    }),
  );

  mount(
    CONTRACTS.widgetFollowUpEmail,
    [visitor()],
    scoped(async ({ body }, _req, res) => {
      const conversation = await widget.followUpEmail(visitorOf(res), body.email);
      res.set('Cache-Control', 'no-store').json({ conversation });
    }),
  );

  mount(
    CONTRACTS.getWidgetArticle,
    [visitor()],
    scoped(async ({ params }, _req, res) => {
      res.json(await widget.article(visitorOf(res), params.documentId));
    }),
  );

  mount(CONTRACTS.widgetStream, [visitor()], async (_input, req, res) => {
    const v = visitorOf(res);
    const ticketId = v.visitor.ticketId;
    if (!ticketId) {
      // Live updates start with the conversation (review M2); before that there is nothing to
      // stream, and an idle stream would only hold a slot.
      throw new AppError(409, 'CONFLICT', 'Start the conversation before opening live updates');
    }
    const prefix = ipBuckets(v.ip).prefix;
    const account = await runInTenant({ workspaceId: v.workspaceId }, () =>
      widget.accountOf(v.workspaceId),
    );
    const refusal = streams.canOpen(v.workspaceId, v.visitor._id, prefix, account);
    if (refusal) {
      res.set('Retry-After', refusal === 'draining' ? '1' : '10');
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Live updates are busy; retry shortly');
    }
    res.status(200);
    res.set({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    req.socket.setNoDelay(true);
    const claims = v.claims;
    const stream = streams.register({
      workspaceId: v.workspaceId,
      visitorId: v.visitor._id,
      prefix,
      account,
      ticketId,
      res,
      expiresAt: claims.exp * 1000,
      stillValid: () =>
        runInTenant({ workspaceId: v.workspaceId }, () => widget.stillValid(claims)),
    });
    req.on('close', () => {
      stream.close('client');
    });
    stream.write(`retry: ${String(RETRY_MS)}\n\n`);
    stream.send('ready', { conversation: true });
    return Promise.resolve();
  });

  return router;
}
