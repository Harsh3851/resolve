import { buildOpenApiDocument } from '@resolve/shared';
import { Router } from 'express';
import type { Connection } from 'mongoose';
import type { Logger } from 'pino';
import type { Config } from './config/config.js';
import type { RawRoute } from './http/app.js';
import { API_PREFIX, createBinder } from './http/contract-route.js';
import {
  createAuthLimiters,
  DEFAULT_AUTH_LIMITS,
  type AuthLimits,
} from './http/middleware/auth-limits.js';
import { createAuthGuards, requireAllowedOrigin } from './http/middleware/auth.js';
import { BackgroundTasks } from './infra/background.js';
import { createMailer, type Mailer } from './infra/mail/mailer.js';
import { createSystemEventBus, type SystemEventBus } from './infra/mongo/system-events.js';
import type { MysqlDb } from './infra/mysql/db.js';
import { PasswordHasher } from './infra/security/passwords.js';
import { registerApiKeyRoutes } from './modules/api-keys/router.js';
import { ApiKeysService } from './modules/api-keys/service.js';
import { registerAuditRoutes } from './modules/audit/router.js';
import { AuditService } from './modules/audit/service.js';
import { AccessTokens } from './modules/auth/access-tokens.js';
import { CredentialsService } from './modules/auth/credentials.js';
import { IdentityCache } from './modules/auth/identity-cache.js';
import { registerAuthRoutes } from './modules/auth/router.js';
import { AuthService } from './modules/auth/service.js';
import { InvitesService } from './modules/workspaces/invites.service.js';
import { registerWorkspaceRoutes } from './modules/workspaces/router.js';
import { WorkspacesService } from './modules/workspaces/service.js';

export interface ComposeOptions {
  config: Pick<Config, 'env' | 'corsOrigins' | 'appBaseUrl' | 'auth' | 'mail'>;
  logger: Logger;
  version: string;
  mysql: MysqlDb;
  mongo: Connection;
  /** Defaults to the configured transport. */
  mailer?: Mailer;
  passwords?: PasswordHasher;
  authLimits?: Partial<AuthLimits>;
  cacheTtlMs?: number;
}

export interface ComposedApi {
  rawRoutes: RawRoute[];
  routes: RawRoute[];
  /** operationIds of every mounted contract (tests assert it equals CONTRACTS). */
  boundOperations: ReadonlySet<string>;
  services: {
    auth: AuthService;
    workspaces: WorkspacesService;
    invites: InvitesService;
    apiKeys: ApiKeysService;
    audit: AuditService;
  };
  cache: IdentityCache;
  events: SystemEventBus;
  background: BackgroundTasks;
  /** Starts the system-event stream (call once Mongo is connecting). */
  start(): void;
  /** Stops the stream and waits for background work. */
  stop(): Promise<void>;
}

/** Composition root: builds services, guards and routers from infrastructure handles. */
export function composeApi(opts: ComposeOptions): ComposedApi {
  const { config, logger, mysql: db } = opts;
  const mailer = opts.mailer ?? createMailer(config.mail, logger);
  const passwords = opts.passwords ?? new PasswordHasher();
  const background = new BackgroundTasks(logger);
  const cache = new IdentityCache(opts.cacheTtlMs);
  const events = createSystemEventBus(opts.mongo, logger);
  events.subscribe((e) => {
    cache.apply(e);
  });

  const tokens = new AccessTokens(
    config.auth.accessTokenSecret,
    config.auth.accessTokenPreviousSecret,
  );
  const audit = new AuditService(db);
  const credentials = new CredentialsService(db, passwords);
  const apiKeys = new ApiKeysService(db, audit, cache, events, logger);
  const workspaces = new WorkspacesService(db, credentials, audit, cache, events, apiKeys);
  const auth = new AuthService({
    db,
    credentials,
    tokens,
    csrfSecret: config.auth.csrfSecret,
    mailer,
    background,
    audit,
    cache,
    events,
    appBaseUrl: config.appBaseUrl,
    logger,
    provisionWorkspace: (trx, ownerId, name, meta) =>
      workspaces.provision(trx, ownerId, name, meta),
    listWorkspaces: (userId) => workspaces.summariesForUser(userId),
  });
  const invites = new InvitesService(db, auth, audit, events, mailer, config.appBaseUrl, logger);

  const limiters = createAuthLimiters({ ...DEFAULT_AUTH_LIMITS, ...opts.authLimits });
  const guards = createAuthGuards({ tokens, auth, apiKeys, workspaces });
  const router = Router();
  const bound = new Set<string>();
  const bind = createBinder(
    router,
    {
      guards,
      principalLimiter: limiters.principal,
      workspaceLimiter: limiters.workspace,
      originCheck: requireAllowedOrigin(config.corsOrigins),
    },
    bound,
  );
  registerAuthRoutes(bind, auth, limiters);
  registerWorkspaceRoutes(bind, workspaces, invites, auth, limiters);
  registerApiKeyRoutes(bind, apiKeys);
  registerAuditRoutes(bind, audit);

  const rawRoutes: RawRoute[] = [];
  if (config.env !== 'production') {
    // Development aid only: the committed apps/api/openapi.json is the published contract.
    const docs = Router();
    const document = buildOpenApiDocument(opts.version);
    docs.get(['/', '/openapi.json'], (_req, res) => {
      res.set('Cache-Control', 'no-store').json(document);
    });
    rawRoutes.push({ path: '/api/docs', router: docs });
  }

  return {
    rawRoutes,
    routes: [{ path: '/', router }],
    boundOperations: bound,
    services: { auth, workspaces, invites, apiKeys, audit },
    cache,
    events,
    background,
    start: () => {
      events.start();
    },
    stop: async () => {
      await events.stop();
      await background.drain();
    },
  };
}

export { API_PREFIX };
