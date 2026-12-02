import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { ipKeyGenerator } from 'express-rate-limit';
import type {
  CreateWidgetSessionRequest,
  UpdateWidgetSettingsRequest,
  WidgetArticleSuggestion,
  WidgetConversationResponse,
  WidgetMessage,
  WidgetPublicConfig,
  WidgetSessionResponse,
  WidgetSettings,
} from '@resolve/shared';
import { WIDGET_KEY_PREFIX } from '@resolve/shared';
import mongoose, { type Connection } from 'mongoose';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import { inertName } from '../../infra/mail/templates.js';
import type { Mailer } from '../../infra/mail/mailer.js';
import { ulid } from '../../infra/ids.js';
import type { QuotaStore } from '../../infra/quota/quota-store.js';
import type { SecretBox } from '../../infra/security/encryption.js';
import { toWorkspaceId, type WorkspaceId } from '../../infra/tenancy/context.js';
import { actorOf, type AuditService } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import type { KbService } from '../kb/service.js';
import type { KbSearchService } from '../kb/retrieval/search.js';
import type {
  TicketsService,
  WidgetConversationState,
  WidgetThreadMessage,
} from '../tickets/service.js';
import type { OfferedFile } from '../tickets/attachments.js';
import type { WorkspacesService } from '../workspaces/service.js';
import {
  widgetRepository,
  type WidgetConfigDoc,
  type WidgetConfigPatch,
  type WidgetRepository,
  type WidgetVisitorDoc,
} from './repository.js';
import { verifyIdentitySignature, type VisitorClaims, type VisitorTokens } from './tokens.js';

/** Longest validity of a visitor identity signature (`expires` at most this far ahead). */
export const IDENTITY_MAX_TTL_S = 86_400;

/*
 * The chat widget's use cases (Phase 7): dashboard settings and the public visitor API.
 *
 * Trust model. The publishable key is public (it is in the customer's page source); it names the
 * workspace and only works while the widget is enabled, from an allowed origin. Origin checks are
 * a browser-side control (any non-browser client can send any Origin), so the real limits are the
 * per-visitor, per-IP and per-workspace quotas below, all atomic reservations in the durable
 * quota store. A visitor token only reads and writes the ONE conversation its session opened;
 * identity is either anonymous (a synthetic `.invalid` customer address that can never receive
 * mail) or an email the company's backend signed with its identity-verification secret.
 */

export interface WidgetLimits {
  /** Per client prefix: IPv6 /64 (one subscriber), IPv4 /32. */
  sessionsPerIpHour: number;
  /** Per network: IPv6 /48, IPv4 /24 (rotation inside a provider block, review H2). */
  sessionsPerNetworkHour: number;
  sessionsPerWorkspaceHour: number;
  messagesPerVisitorMinute: number;
  messagesPerVisitorDay: number;
  messagesPerIpTenMinutes: number;
  messagesPerNetworkTenMinutes: number;
  /** Daily sub-cap per client prefix, so one actor cannot use a workspace's whole day. */
  messagesPerPrefixDay: number;
  /** Files a visitor may send per 10 minutes, and a workspace per day (ADR-0022). */
  attachmentsPerVisitorTenMinutes: number;
  attachmentsPerWorkspaceDay: number;
  /**
   * Files one client prefix (IPv4 address, IPv6 /64) may send per 10 minutes and per day, and
   * how many KiB per day, across every site (H1): new visitor tokens do not reset them.
   */
  attachmentsPerIpTenMinutes: number;
  attachmentsPerIpDay: number;
  attachmentKibPerIpDay: number;
  messagesPerWorkspaceDay: number;
  conversationsPerIpHour: number;
  conversationsPerNetworkHour: number;
  conversationsPerPrefixDay: number;
  conversationsPerWorkspaceDay: number;
  /**
   * Share of each daily workspace cap that anonymous, unanswered traffic may use; the rest is
   * kept for verified visitors and conversations an agent has answered (review H2).
   */
  anonymousShare: number;
  /** Anonymous sessions per workspace in 10 minutes beyond which slow mode starts. */
  slowModeAfterSessions: number;
  /**
   * In slow mode, new anonymous sessions are split fairly by network (IPv6 /48, IPv4 /24) per
   * minute and by client prefix per hour (final check FC7-M2), so attacker networks cannot take
   * the slots of everyone else; returning visitors are exempt.
   */
  slowModeSessionsPerNetworkMinute: number;
  slowModeSessionsPerIpHour: number;
  suggestionsPerVisitorMinute: number;
  suggestionsPerWorkspaceHour: number;
  /** Query embeddings (suggestion cache misses) per workspace per day (review M3). */
  suggestionEmbeddingsPerWorkspaceDay: number;
  /** Anonymous visitors' daily query embeddings per client prefix (final check FC7-L1). */
  suggestionEmbeddingsPerPrefixDay: number;
  /** AI triage for verified widget conversations per workspace per day (review H1). */
  verifiedTriagePerWorkspaceDay: number;
  /** Minimum gap between two typing signals of one author on one conversation. */
  typingIntervalMs: number;
}

export const DEFAULT_WIDGET_LIMITS: WidgetLimits = {
  sessionsPerIpHour: 30,
  sessionsPerNetworkHour: 120,
  sessionsPerWorkspaceHour: 5_000,
  messagesPerVisitorMinute: 20,
  messagesPerVisitorDay: 300,
  messagesPerIpTenMinutes: 120,
  messagesPerNetworkTenMinutes: 400,
  messagesPerPrefixDay: 500,
  attachmentsPerVisitorTenMinutes: 5,
  attachmentsPerWorkspaceDay: 200,
  attachmentsPerIpTenMinutes: 5,
  attachmentsPerIpDay: 20,
  attachmentKibPerIpDay: 8 * 1024,
  messagesPerWorkspaceDay: 5_000,
  conversationsPerIpHour: 10,
  conversationsPerNetworkHour: 40,
  conversationsPerPrefixDay: 30,
  conversationsPerWorkspaceDay: 1_000,
  anonymousShare: 0.6,
  slowModeAfterSessions: 300,
  slowModeSessionsPerNetworkMinute: 2,
  slowModeSessionsPerIpHour: 3,
  suggestionsPerVisitorMinute: 30,
  suggestionsPerWorkspaceHour: 3_000,
  suggestionEmbeddingsPerWorkspaceDay: 2_000,
  suggestionEmbeddingsPerPrefixDay: 100,
  verifiedTriagePerWorkspaceDay: 50,
  typingIntervalMs: 3_000,
};

/** Settings are cached per instance this long (key rotation and origin changes apply within it). */
export const CONFIG_CACHE_MS = 10_000;
const SESSION_LIFETIME_MS = 7 * 24 * 3_600_000;
/** An expired visitor token may still be refreshed this long (the version must still match). */
const REFRESH_GRACE_SECONDS = 24 * 3_600;
const THREAD_LIMIT = 200;
const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const DEFAULTS = {
  enabled: false,
  publicKey: null,
  keyVersion: 0,
  allowedOrigins: [] as string[],
  title: 'Support',
  greeting: 'Hi! How can we help?',
  accentColor: '#4f46e5',
  position: 'right' as const,
  locale: 'en',
  kbSuggestions: true,
  identityMode: 'off' as const,
  identitySecretEnc: null,
  identitySecretRotatedAt: null,
};

/**
 * File allowances taken for one widget upload before its body is read (review M1). `refund`
 * gives the file counts back when the upload is refused for a reason that is not the sender's
 * (no free slot, a refusal further on); the bytes charged against the client stay counted.
 */
export interface UploadAdmission {
  refund: () => Promise<void>;
}

/** The authenticated widget caller of a visitor route. */
export interface VisitorContext {
  workspaceId: WorkspaceId;
  visitor: WidgetVisitorDoc;
  config: WidgetConfigDoc;
  claims: VisitorClaims;
  origin: string;
  ip: string;
}

export interface WidgetServiceDeps {
  connection: Connection;
  tickets: TicketsService;
  kb: { service: KbService; search: KbSearchService };
  workspaces: Pick<WorkspacesService, 'workspaceIsLive' | 'ownerContacts'>;
  /** Slow-mode notices to workspace owners (final check FC7-M2). */
  mailer?: Pick<Mailer, 'send'>;
  quotas: QuotaStore;
  secrets: SecretBox;
  audit: AuditService;
  tokens: VisitorTokens;
  clock: Clock;
  logger: Logger;
  limits?: Partial<WidgetLimits>;
}

const disabled = () =>
  AppError.withReason(404, 'NOT_FOUND', 'WIDGET_DISABLED', 'This chat widget is not available');
const originRefused = () =>
  AppError.forbidden('This site may not use the chat widget', 'ORIGIN_NOT_ALLOWED');
const sessionInvalid = () =>
  AppError.unauthenticated('The chat session is no longer valid', 'SESSION_REVOKED');
const rateLimited = () => new AppError(429, 'RATE_LIMITED', 'Too many requests, retry later');

/** Quota keys never hold raw addresses (quota_counters rule): IPs are hashed. */
const hashKey = (v: string) => createHash('sha256').update(v).digest('base64url').slice(0, 16);

/**
 * Quota buckets for a client address (review H2): the client prefix (IPv6 /64, one subscriber;
 * IPv4 /32) and its network (IPv6 /48, IPv4 /24). Rotating addresses inside a /64 stays in one
 * bucket. Keys hold hashes, never addresses (quota_counters rule).
 */
export function ipBuckets(ip: string): { prefix: string; network: string } {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  const v4 = mapped ?? (isIPv4(ip) ? ip : null);
  if (v4) {
    return {
      prefix: hashKey(`4:${v4}`),
      network: hashKey(`4:${v4.split('.').slice(0, 3).join('.')}`),
    };
  }
  if (isIPv6(ip)) {
    return {
      prefix: hashKey(`6:${ipKeyGenerator(ip, 64)}`),
      network: hashKey(`6:${ipKeyGenerator(ip, 48)}`),
    };
  }
  return { prefix: hashKey(`?:${ip}`), network: hashKey(`?:${ip}`) };
}

/** Suggestion queries are cached by this normal form (case, punctuation and spacing folded). */
export function normaliseQuery(q: string): string {
  return q
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const SUGGESTION_CACHE_MS = 5 * 60_000;
const SUGGESTION_CACHE_MAX = 2_000;

function sameString(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Workspace id embedded in a publishable key (`rs_pk_<ULID>_<random>`), or null. */
export function workspaceOfKey(key: string): WorkspaceId | null {
  const m = /^rs_pk_([0-9A-HJKMNP-TV-Z]{26})_[A-Za-z0-9_-]{22}$/.exec(key);
  return m?.[1] ? toWorkspaceId(m[1]) : null;
}

function toMessage(m: WidgetThreadMessage): WidgetMessage {
  return {
    id: m.id,
    author: m.direction === 'out' ? 'agent' : 'visitor',
    text: m.text,
    attachments: m.attachments.map((a) => ({ name: a.name, size: a.size })),
    createdAt: m.createdAt.toISOString(),
  };
}

function toConversation(c: WidgetConversationState) {
  return {
    id: c.id,
    // A merged conversation is read-only for the visitor.
    status: c.merged ? ('closed' as const) : c.status,
    createdAt: c.createdAt.toISOString(),
  };
}

export class WidgetService {
  private readonly limits: WidgetLimits;
  /** LRU of suggestion answers by (workspace, normalised query), review M3. */
  private readonly suggestionCache = new Map<
    string,
    { value: WidgetArticleSuggestion[]; expires: number }
  >();
  private readonly accounts = new Map<string, { value: string; expires: number }>();
  private readonly cache = new Map<
    string,
    { value: { config: WidgetConfigDoc | null; live: boolean }; expires: number }
  >();

  constructor(private readonly deps: WidgetServiceDeps) {
    this.limits = { ...DEFAULT_WIDGET_LIMITS, ...deps.limits };
  }

  private repo(workspaceId: string): WidgetRepository {
    return widgetRepository(this.deps.connection, workspaceId);
  }

  private now(): Date {
    return this.deps.clock.now();
  }

  // ---------------------------------------------------------------- settings (dashboard)

  private toSettings(c: WidgetConfigDoc | null): WidgetSettings {
    const v = c ?? { ...DEFAULTS, updatedAt: null };
    return {
      enabled: v.enabled,
      publicKey: v.publicKey,
      allowedOrigins: [...v.allowedOrigins],
      title: v.title,
      greeting: v.greeting,
      accentColor: v.accentColor,
      position: v.position,
      locale: v.locale,
      kbSuggestions: v.kbSuggestions,
      identity: {
        mode: v.identityMode,
        secretSet: v.identitySecretEnc !== null,
        secretRotatedAt: v.identitySecretRotatedAt?.toISOString() ?? null,
      },
      updatedAt: v.updatedAt?.toISOString() ?? null,
    };
  }

  private newKey(workspaceId: string): string {
    return `${WIDGET_KEY_PREFIX}${workspaceId}_${randomBytes(16).toString('base64url')}`;
  }

  async settings(ctx: TenantContext): Promise<WidgetSettings> {
    return this.toSettings(await this.repo(ctx.workspaceId).getConfig());
  }

  async updateSettings(
    ctx: TenantContext,
    input: UpdateWidgetSettingsRequest,
  ): Promise<WidgetSettings> {
    const repo = this.repo(ctx.workspaceId);
    const current = await repo.getConfig();
    const set: WidgetConfigPatch = {};
    if (input.enabled !== undefined) set.enabled = input.enabled;
    if (input.allowedOrigins !== undefined) set.allowedOrigins = input.allowedOrigins;
    if (input.title !== undefined) set.title = input.title;
    if (input.greeting !== undefined) set.greeting = input.greeting;
    if (input.accentColor !== undefined) set.accentColor = input.accentColor;
    if (input.position !== undefined) set.position = input.position;
    if (input.locale !== undefined) set.locale = input.locale;
    if (input.kbSuggestions !== undefined) set.kbSuggestions = input.kbSuggestions;
    if (input.identityMode !== undefined) {
      if (input.identityMode !== 'off' && !current?.identitySecretEnc) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'IDENTITY_SECRET_MISSING',
          'Create an identity-verification secret before turning identity verification on',
        );
      }
      set.identityMode = input.identityMode;
    }
    // The first enable creates the publishable key.
    if (input.enabled && !current?.publicKey) {
      set.publicKey = this.newKey(ctx.workspaceId);
      set.keyVersion = (current?.keyVersion ?? 0) + 1;
    }
    const saved = await repo.upsertConfig(set, DEFAULTS, this.now());
    this.cache.delete(ctx.workspaceId);
    await this.deps.audit.record({
      action: 'widget.settings_updated',
      workspaceId: ctx.workspaceId,
      actor: actorOf(ctx.principal),
      target: { type: 'widget', id: ctx.workspaceId },
      meta: { fields: Object.keys(input), ...(set.publicKey ? { keyCreated: true } : {}) },
      request: ctx.meta,
    });
    return this.toSettings(saved);
  }

  async rotateKey(ctx: TenantContext): Promise<WidgetSettings> {
    const repo = this.repo(ctx.workspaceId);
    const current = await repo.getConfig();
    const saved = await repo.upsertConfig(
      {
        publicKey: this.newKey(ctx.workspaceId),
        keyVersion: (current?.keyVersion ?? 0) + 1,
      },
      DEFAULTS,
      this.now(),
    );
    this.cache.delete(ctx.workspaceId);
    await this.deps.audit.record({
      action: 'widget.key_rotated',
      workspaceId: ctx.workspaceId,
      actor: actorOf(ctx.principal),
      target: { type: 'widget', id: ctx.workspaceId },
      meta: { keyVersion: saved.keyVersion },
      request: ctx.meta,
    });
    return this.toSettings(saved);
  }

  async rotateIdentitySecret(
    ctx: TenantContext,
  ): Promise<{ secret: string; settings: WidgetSettings }> {
    if (!this.deps.secrets.available) {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Secret storage is not configured on this server (ENCRYPTION_KEYS)',
      );
    }
    const secret = `rs_wis_${randomBytes(32).toString('base64url')}`;
    const now = this.now();
    const saved = await this.repo(ctx.workspaceId).upsertConfig(
      {
        identitySecretEnc: this.deps.secrets.encrypt(secret, this.aad(ctx.workspaceId)),
        identitySecretRotatedAt: now,
      },
      DEFAULTS,
      now,
    );
    this.cache.delete(ctx.workspaceId);
    await this.deps.audit.record({
      action: 'widget.identity_secret_rotated',
      workspaceId: ctx.workspaceId,
      actor: actorOf(ctx.principal),
      target: { type: 'widget', id: ctx.workspaceId },
      request: ctx.meta,
    });
    return { secret, settings: this.toSettings(saved) };
  }

  async deleteIdentitySecret(ctx: TenantContext): Promise<WidgetSettings> {
    const saved = await this.repo(ctx.workspaceId).upsertConfig(
      { identitySecretEnc: null, identitySecretRotatedAt: null, identityMode: 'off' },
      DEFAULTS,
      this.now(),
    );
    this.cache.delete(ctx.workspaceId);
    await this.deps.audit.record({
      action: 'widget.identity_secret_deleted',
      workspaceId: ctx.workspaceId,
      actor: actorOf(ctx.principal),
      target: { type: 'widget', id: ctx.workspaceId },
      request: ctx.meta,
    });
    return this.toSettings(saved);
  }

  private aad(workspaceId: string): string {
    return `widget-identity:${workspaceId}`;
  }

  /** Agent "is typing" on a widget ticket (throttled; other tickets are ignored silently). */
  async agentTyping(ctx: TenantContext, ticketId: string): Promise<void> {
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const key = `wtyping:${ctx.workspaceId}:${ticketId}:${userId ?? 'key'}`;
    if (!(await this.deps.quotas.reserve(key, this.limits.typingIntervalMs, 1))) return;
    await this.deps.tickets.widgetTyping(ctx.workspaceId, ticketId, 'agent', userId);
  }

  // ---------------------------------------------------------------- public: key + origin

  /**
   * The workspace's config while the widget may serve it (enabled, keyed, workspace live),
   * cached per instance for CONFIG_CACHE_MS. Must run in the workspace's tenant scope.
   */
  async activeConfig(workspaceId: WorkspaceId): Promise<WidgetConfigDoc | null> {
    const now = Date.now();
    const hit = this.cache.get(workspaceId);
    let value = hit && hit.expires > now ? hit.value : undefined;
    if (!value) {
      const [config, live] = await Promise.all([
        this.repo(workspaceId).getConfig(),
        this.deps.workspaces.workspaceIsLive(workspaceId),
      ]);
      value = { config, live };
      if (this.cache.size > 10_000) this.cache.clear();
      this.cache.set(workspaceId, { value, expires: now + CONFIG_CACHE_MS });
    }
    const c = value.config;
    return value.live && c?.enabled && c.publicKey ? c : null;
  }

  private checkOrigin(config: WidgetConfigDoc, origin: string | undefined): string {
    if (!origin || !config.allowedOrigins.includes(origin)) throw originRefused();
    return origin;
  }

  /** Resolves a publishable key to its active config and checks the Origin. */
  async byKey(
    workspaceId: WorkspaceId,
    key: string,
    origin: string | undefined,
  ): Promise<{ config: WidgetConfigDoc; origin: string }> {
    const config = await this.activeConfig(workspaceId);
    if (!config?.publicKey || !sameString(config.publicKey, key)) throw disabled();
    return { config, origin: this.checkOrigin(config, origin) };
  }

  publicConfig(config: WidgetConfigDoc): WidgetPublicConfig {
    return {
      title: config.title,
      greeting: config.greeting,
      accentColor: config.accentColor,
      position: config.position,
      locale: config.locale,
      kbSuggestions: config.kbSuggestions,
      identityMode: config.identityMode,
    };
  }

  /** Every unit is reserved or none: a refusal gives back the units already taken. */
  private async reserveAll(
    entries: readonly { key: string; windowMs: number; limit: number }[],
  ): Promise<() => Promise<void>> {
    const taken: { key: string; windowMs: number }[] = [];
    const refund = async () => {
      for (const t of taken) await this.deps.quotas.refund(t.key, t.windowMs);
    };
    for (const e of entries) {
      if (!(await this.deps.quotas.reserve(e.key, e.windowMs, e.limit))) {
        await refund();
        throw rateLimited();
      }
      taken.push(e);
    }
    return refund;
  }

  private session(visitor: WidgetVisitorDoc, workspaceId: string): WidgetSessionResponse {
    const { token, expiresAt } = this.deps.tokens.sign(
      {
        ws: workspaceId,
        vid: visitor._id,
        kv: visitor.keyVersion,
        tv: visitor.tokenVersion,
        o: visitor.origin,
      },
      this.now().getTime(),
    );
    return {
      token,
      expiresAt: expiresAt.toISOString(),
      visitorId: visitor._id,
      identity: { email: visitor.email, verified: visitor.email !== null },
    };
  }

  async createSession(
    workspaceId: WorkspaceId,
    config: WidgetConfigDoc,
    origin: string,
    ip: string,
    input: CreateWidgetSessionRequest,
  ): Promise<WidgetSessionResponse> {
    let email: string | null = null;
    let name = input.name ?? null;
    if (config.identityMode !== 'off' && input.identity) {
      const id = input.identity;
      const secret = config.identitySecretEnc
        ? this.deps.secrets.decrypt(config.identitySecretEnc, this.aad(workspaceId))
        : null;
      // Every signature expires (security P2, review L1): a signature copied from a page stops
      // working within IDENTITY_MAX_TTL_S. Without `expires` the request is refused with its own
      // reason, so an integration that still signs the bare email learns what to change.
      if (id.expires === undefined) {
        throw AppError.unauthenticated(
          'The identity signature must carry `expires` (Unix seconds, at most 24 hours ahead) and sign `email|expires`',
          'IDENTITY_EXPIRY_REQUIRED',
        );
      }
      const nowSec = Math.floor(this.now().getTime() / 1000);
      const expiryOk = id.expires > nowSec && id.expires <= nowSec + IDENTITY_MAX_TTL_S;
      if (
        !secret ||
        !expiryOk ||
        !verifyIdentitySignature(secret, id.email, id.signature, id.expires)
      ) {
        throw AppError.unauthenticated('The identity signature is not valid', 'IDENTITY_INVALID');
      }
      email = id.email;
      name = id.name ?? name;
    }
    if (config.identityMode === 'required' && !email) {
      throw AppError.unauthenticated('Sign in on the site to chat with us', 'IDENTITY_REQUIRED');
    }
    const ws = workspaceId;
    const net = ipBuckets(ip);
    const L = this.limits;
    const entries = [{ key: `wsess:ws:${ws}`, windowMs: HOUR, limit: L.sessionsPerWorkspaceHour }];
    // A returning visitor (a token this workspace issued in the last 7 days, for a session that
    // still exists) gets priority over first-time traffic during a burst (FC7-M2).
    const returning =
      email === null && input.previousToken !== undefined
        ? await this.isReturning(ws, input.previousToken)
        : false;
    if (email === null && !returning) {
      // Anonymous sessions: per client prefix and network, plus slow mode during a burst.
      // Verified visitors are vouched for by the company's signature and skip these.
      entries.push(
        { key: `wsess:ip:${ws}:${net.prefix}`, windowMs: HOUR, limit: L.sessionsPerIpHour },
        { key: `wsess:net:${ws}:${net.network}`, windowMs: HOUR, limit: L.sessionsPerNetworkHour },
      );
      if (
        (await this.deps.quotas.peek(`wsess:anon:${ws}`, 10 * MINUTE)) >= L.slowModeAfterSessions
      ) {
        this.noticeSlowMode(ws);
        entries.push(
          {
            key: `wsess:slownet:${ws}:${net.network}`,
            windowMs: MINUTE,
            limit: L.slowModeSessionsPerNetworkMinute,
          },
          {
            key: `wsess:slowip:${ws}:${net.prefix}`,
            windowMs: HOUR,
            limit: L.slowModeSessionsPerIpHour,
          },
        );
      }
    }
    await this.reserveAll(entries);
    if (email === null && !returning) await this.deps.quotas.hit(`wsess:anon:${ws}`, 10 * MINUTE);
    const now = this.now();
    const visitor = await this.repo(workspaceId).insertVisitor({
      _id: ulid(now.getTime()),
      keyVersion: config.keyVersion,
      tokenVersion: 1,
      ticketId: null,
      email,
      name,
      origin,
      createdAt: now,
      lastSeenAt: now,
      expiresAt: new Date(now.getTime() + SESSION_LIFETIME_MS),
    });
    return this.session(visitor, workspaceId);
  }

  /** Whether `token` was issued by this workspace for a visitor session that still exists. */
  private async isReturning(workspaceId: WorkspaceId, token: string): Promise<boolean> {
    const claims = this.deps.tokens.verify(token, this.now().getTime(), 7 * 24 * 3_600);
    if (claims?.ws !== workspaceId) return false;
    return (await this.repo(workspaceId).findVisitor(claims.vid)) !== null;
  }

  /**
   * Tells the workspace's owners that slow mode started, at most once per 6 hours (FC7-M2).
   * Fire and forget: a failed notice never fails a visitor's request.
   */
  private noticeSlowMode(workspaceId: WorkspaceId): void {
    const mailer = this.deps.mailer;
    if (!mailer) return;
    void (async () => {
      if (!(await this.deps.quotas.reserve(`wslow:notice:${workspaceId}`, 6 * HOUR, 1))) return;
      const contacts = await this.deps.workspaces.ownerContacts(workspaceId);
      const name = inertName(contacts?.name ?? 'your workspace');
      for (const to of contacts?.emails ?? []) {
        const text = [
          `The chat widget of "${name}" received an unusual burst of new anonymous visitors and switched to slow mode.`,
          'New anonymous chats are limited per network for a while; signed-in (verified) visitors, returning visitors and open conversations are not affected.',
          'If this keeps happening, consider identity verification or requiring signed-in visitors in the widget settings.',
        ];
        await mailer.send({
          tag: 'security_notice',
          to,
          subject: 'Your Resolve chat widget is in slow mode',
          text: text.join('\n\n'),
          html: text
            .map((p) => `<p>${p.replace(/[&<>"']/g, (c) => `&#${String(c.charCodeAt(0))};`)}</p>`)
            .join('\n'),
        });
      }
    })().catch((err: unknown) => {
      this.deps.logger.warn({ err, workspaceId }, 'widget slow-mode notice not sent');
    });
  }

  /**
   * Owner account of a workspace (its owners' emails), the unit of the stream fair share across
   * workspaces (FC7-M3). Cached for 10 minutes.
   */
  async accountOf(workspaceId: WorkspaceId): Promise<string> {
    const hit = this.accounts.get(workspaceId);
    if (hit && hit.expires > Date.now()) return hit.value;
    const contacts = await this.deps.workspaces.ownerContacts(workspaceId);
    const value = hashKey(`account:${[...(contacts?.emails ?? [workspaceId])].sort().join(',')}`);
    if (this.accounts.size > 10_000) this.accounts.clear();
    this.accounts.set(workspaceId, { value, expires: Date.now() + 10 * MINUTE });
    return value;
  }

  // ---------------------------------------------------------------- public: visitor routes

  /** Claims of a presented visitor token (signature and expiry only), or a 401. */
  claimsOf(token: string | undefined, refresh = false): VisitorClaims {
    const claims = token
      ? this.deps.tokens.verify(token, this.now().getTime(), refresh ? REFRESH_GRACE_SECONDS : 0)
      : null;
    if (!claims) throw sessionInvalid();
    return claims;
  }

  /**
   * Full visitor authentication (in the workspace's tenant scope): the widget is still active
   * with the same key version, the request comes from the session's origin and that origin is
   * still allowed, and the token carries the visitor's current token version.
   */
  async authenticate(
    claims: VisitorClaims,
    origin: string | undefined,
    ip: string,
  ): Promise<VisitorContext> {
    const workspaceId = toWorkspaceId(claims.ws);
    const config = await this.activeConfig(workspaceId);
    if (config?.keyVersion !== claims.kv) throw sessionInvalid();
    if (origin !== claims.o) throw originRefused();
    this.checkOrigin(config, origin);
    const visitor = await this.repo(workspaceId).findVisitor(claims.vid);
    if (
      visitor?.tokenVersion !== claims.tv ||
      visitor.keyVersion !== claims.kv ||
      visitor.expiresAt.getTime() <= this.now().getTime()
    ) {
      throw sessionInvalid();
    }
    return { workspaceId, visitor, config, claims, origin, ip };
  }

  async refresh(v: VisitorContext): Promise<WidgetSessionResponse> {
    const rotated = await this.repo(v.workspaceId).rotateToken(
      v.visitor._id,
      v.visitor.tokenVersion,
      this.now(),
    );
    if (!rotated) throw sessionInvalid();
    return this.session(rotated, v.workspaceId);
  }

  /** Whether a (re)checked visitor session is still valid (streams re-check on heartbeats). */
  async stillValid(claims: VisitorClaims): Promise<boolean> {
    try {
      const config = await this.activeConfig(toWorkspaceId(claims.ws));
      return (
        config !== null &&
        config.keyVersion === claims.kv &&
        config.allowedOrigins.includes(claims.o)
      );
    } catch {
      return false;
    }
  }

  async conversation(v: VisitorContext): Promise<WidgetConversationResponse> {
    const ticketId = v.visitor.ticketId;
    const state = ticketId
      ? await this.deps.tickets.widgetConversation(v.workspaceId, ticketId)
      : null;
    if (!state || !ticketId) return { conversation: null, messages: [] };
    const thread = await this.deps.tickets.widgetThread(v.workspaceId, ticketId, {
      limit: THREAD_LIMIT,
    });
    return { conversation: toConversation(state), messages: thread.map(toMessage) };
  }

  async messagesAfter(v: VisitorContext, afterId: string | undefined): Promise<WidgetMessage[]> {
    const ticketId = v.visitor.ticketId;
    if (!ticketId) return [];
    const thread = await this.deps.tickets.widgetThread(v.workspaceId, ticketId, {
      ...(afterId ? { afterId } : {}),
      limit: THREAD_LIMIT,
    });
    return thread.map(toMessage);
  }

  /**
   * Takes the file allowances of an upload BEFORE its body is parsed (review M1): per visitor,
   * per workspace and per client prefix (counts), and the client's daily bytes, charged with the
   * declared length (`maxBytes` when none is declared). Throws 429 when any is used up.
   */
  async admitUpload(
    v: VisitorContext,
    declaredBytes: number,
    maxBytes: number,
  ): Promise<UploadAdmission> {
    const ws = v.workspaceId;
    const vid = v.visitor._id;
    const client = ipBuckets(v.ip).prefix;
    const L = this.limits;
    const bytes = Number.isFinite(declaredBytes) && declaredBytes > 0 ? declaredBytes : maxBytes;
    const kib = Math.ceil(Math.min(bytes, maxBytes) / 1024);
    const bytesKey = `wfile:ipb:${client}`;
    if ((await this.deps.quotas.peek(bytesKey, DAY)) + kib > L.attachmentKibPerIpDay) {
      throw rateLimited();
    }
    const refund = await this.reserveAll([
      {
        key: `wfile:v:${ws}:${vid}`,
        windowMs: 10 * MINUTE,
        limit: L.attachmentsPerVisitorTenMinutes,
      },
      { key: `wfile:ws:${ws}`, windowMs: DAY, limit: L.attachmentsPerWorkspaceDay },
      { key: `wfile:ip:${client}`, windowMs: 10 * MINUTE, limit: L.attachmentsPerIpTenMinutes },
      { key: `wfile:ipd:${client}`, windowMs: DAY, limit: L.attachmentsPerIpDay },
    ]);
    await this.deps.quotas.add(bytesKey, DAY, kib);
    return { refund };
  }

  async send(
    v: VisitorContext,
    text: string,
    /**
     * One file the visitor attached (sendWidgetAttachment), stored strictly (ADR-0022), with the
     * allowances admitUpload took for it.
     */
    upload?: { file: OfferedFile; admission: UploadAdmission },
  ): Promise<{
    conversation: ReturnType<typeof toConversation>;
    message: WidgetMessage;
  }> {
    const ws = v.workspaceId;
    const vid = v.visitor._id;
    const net = ipBuckets(v.ip);
    const L = this.limits;
    const verified = v.visitor.email !== null;
    const opening = v.visitor.ticketId === null;
    const state = v.visitor.ticketId
      ? await this.deps.tickets.widgetConversation(ws, v.visitor.ticketId)
      : null;
    // Verified visitors and conversations an agent has answered are real conversations: they
    // never draw from the anonymous share or the per-prefix sub-caps (review H2).
    const priority = verified || state?.answered === true;
    const anonShare = (n: number) => Math.max(1, Math.floor(n * L.anonymousShare));
    const entries: { key: string; windowMs: number; limit: number }[] = [
      { key: `wmsg:v:${ws}:${vid}`, windowMs: MINUTE, limit: L.messagesPerVisitorMinute },
      { key: `wmsg:vd:${ws}:${vid}`, windowMs: DAY, limit: L.messagesPerVisitorDay },
      { key: `wmsg:ws:${ws}`, windowMs: DAY, limit: L.messagesPerWorkspaceDay },
    ];
    if (!priority) {
      entries.push(
        {
          key: `wmsg:ip:${ws}:${net.prefix}`,
          windowMs: 10 * MINUTE,
          limit: L.messagesPerIpTenMinutes,
        },
        {
          key: `wmsg:net:${ws}:${net.network}`,
          windowMs: 10 * MINUTE,
          limit: L.messagesPerNetworkTenMinutes,
        },
        { key: `wmsg:pd:${ws}:${net.prefix}`, windowMs: DAY, limit: L.messagesPerPrefixDay },
        { key: `wmsg:anon:${ws}`, windowMs: DAY, limit: anonShare(L.messagesPerWorkspaceDay) },
      );
    }
    if (opening) {
      entries.push({
        key: `wconv:ws:${ws}`,
        windowMs: DAY,
        limit: L.conversationsPerWorkspaceDay,
      });
      if (!verified) {
        entries.push(
          { key: `wconv:ip:${ws}:${net.prefix}`, windowMs: HOUR, limit: L.conversationsPerIpHour },
          {
            key: `wconv:net:${ws}:${net.network}`,
            windowMs: HOUR,
            limit: L.conversationsPerNetworkHour,
          },
          {
            key: `wconv:pd:${ws}:${net.prefix}`,
            windowMs: DAY,
            limit: L.conversationsPerPrefixDay,
          },
          {
            key: `wconv:anon:${ws}`,
            windowMs: DAY,
            limit: anonShare(L.conversationsPerWorkspaceDay),
          },
        );
      }
    }
    // File allowances were taken before the body was read (admitUpload); refused message limits
    // give them back.
    let refundQuotas: () => Promise<void>;
    try {
      refundQuotas = await this.reserveAll(entries);
    } catch (err) {
      await upload?.admission.refund();
      throw err;
    }
    // AI triage once per conversation (review H1): verified visitors on their first message,
    // inside a small daily widget slice; anonymous conversations wait until an agent opens them.
    let triage: 'now' | 'defer' | 'none' = 'none';
    const aiKey = `wai:ws:${ws}`;
    if (opening) {
      triage =
        verified && (await this.deps.quotas.reserve(aiKey, DAY, L.verifiedTriagePerWorkspaceDay))
          ? 'now'
          : 'defer';
    }
    const refund = async () => {
      await refundQuotas();
      await upload?.admission.refund();
      if (triage === 'now') await this.deps.quotas.refund(aiKey, DAY);
    };
    const customer = {
      email: v.visitor.email ?? `visitor-${vid.toLowerCase()}@widget.invalid`,
      name: v.visitor.name ?? (v.visitor.email ? null : 'Website visitor'),
    };
    const repo = this.repo(ws);
    let claimed: string | null = null;
    let ticketId = v.visitor.ticketId;
    try {
      if (!ticketId) {
        const fresh = String(new mongoose.Types.ObjectId());
        if (await repo.claimTicket(vid, fresh)) {
          claimed = fresh;
        } else {
          // Another request of this visitor opened the conversation first.
          ticketId = (await repo.findVisitor(vid))?.ticketId ?? null;
          if (!ticketId) throw sessionInvalid();
        }
      }
      const result = await this.deps.tickets.widgetCustomerMessage(ws, {
        ticketId: claimed ? null : ticketId,
        ...(claimed ? { newTicketId: claimed } : {}),
        customer,
        text,
        visitorId: vid,
        triage,
        ...(upload ? { files: [upload.file] } : {}),
      });
      return {
        conversation: toConversation(result.conversation),
        message: toMessage(result.message),
      };
    } catch (err) {
      await refund();
      if (claimed) await repo.releaseTicket(vid, claimed);
      throw err;
    }
  }

  async visitorTyping(v: VisitorContext): Promise<void> {
    const ticketId = v.visitor.ticketId;
    if (!ticketId) return;
    const key = `wtyping:${v.workspaceId}:${ticketId}:visitor`;
    if (!(await this.deps.quotas.reserve(key, this.limits.typingIntervalMs, 1))) return;
    await this.deps.tickets.widgetTyping(v.workspaceId, ticketId, 'visitor', null);
  }

  async suggest(v: VisitorContext, q: string): Promise<WidgetArticleSuggestion[]> {
    if (!v.config.kbSuggestions) return [];
    await this.reserveAll([
      {
        key: `wkb:v:${v.workspaceId}:${v.visitor._id}`,
        windowMs: MINUTE,
        limit: this.limits.suggestionsPerVisitorMinute,
      },
      {
        key: `wkb:ws:${v.workspaceId}`,
        windowMs: HOUR,
        limit: this.limits.suggestionsPerWorkspaceHour,
      },
    ]);
    const norm = normaliseQuery(q);
    if (norm.length < 3) return [];
    // Review M3: identical (normalised) questions within 5 minutes reuse the answer, and only
    // cache misses spend the workspace's daily query-embedding budget (refused: no suggestions).
    const cacheKey = `${v.workspaceId}\u0000${norm}`;
    const now = Date.now();
    const hit = this.suggestionCache.get(cacheKey);
    if (hit && hit.expires > now) {
      this.suggestionCache.delete(cacheKey);
      this.suggestionCache.set(cacheKey, hit);
      return hit.value;
    }
    // FC7-L1: anonymous first-time visitors may use only their share of the daily budget, and a
    // per-prefix slice of it; verified and returning visitors (a conversation exists) use the rest.
    const L = this.limits;
    const priority = v.visitor.email !== null || v.visitor.ticketId !== null;
    const budget = [
      {
        key: `wkb:emb:${v.workspaceId}`,
        windowMs: DAY,
        limit: L.suggestionEmbeddingsPerWorkspaceDay,
      },
      ...(priority
        ? []
        : [
            {
              key: `wkb:emb:anon:${v.workspaceId}`,
              windowMs: DAY,
              limit: Math.max(
                1,
                Math.floor(L.suggestionEmbeddingsPerWorkspaceDay * L.anonymousShare),
              ),
            },
            {
              key: `wkb:emb:pd:${v.workspaceId}:${ipBuckets(v.ip).prefix}`,
              windowMs: DAY,
              limit: L.suggestionEmbeddingsPerPrefixDay,
            },
          ]),
    ];
    try {
      await this.reserveAll(budget);
    } catch (err) {
      if (err instanceof AppError && err.status === 429) return [];
      throw err;
    }
    // Published AND public documents only (audience `customer`), PII-minimised query.
    const found = await this.deps.kb.search.retrieveForTicket(
      v.workspaceId,
      { text: norm },
      { audience: 'customer', k: 6, maxPerDocument: 1 },
    );
    const seen = new Set<string>();
    const out: WidgetArticleSuggestion[] = [];
    for (const c of found.citations) {
      if (c.visibility !== 'public' || seen.has(c.documentId)) continue;
      seen.add(c.documentId);
      out.push({ documentId: c.documentId, title: c.title, snippet: c.snippet, anchor: c.anchor });
      if (out.length === 3) break;
    }
    if (!found.degraded) {
      if (this.suggestionCache.size >= SUGGESTION_CACHE_MAX) {
        const oldest = this.suggestionCache.keys().next().value;
        if (oldest !== undefined) this.suggestionCache.delete(oldest);
      }
      this.suggestionCache.set(cacheKey, { value: out, expires: now + SUGGESTION_CACHE_MS });
    }
    return out;
  }

  async article(
    v: VisitorContext,
    documentId: string,
  ): Promise<{ documentId: string; title: string; body: string; updatedAt: string }> {
    const doc = v.config.kbSuggestions
      ? await this.deps.kb.service.publicArticle(v.workspaceId, documentId)
      : null;
    if (!doc) throw AppError.notFound('Article not found');
    return {
      documentId: doc.id,
      title: doc.title,
      body: doc.body,
      updatedAt: doc.updatedAt.toISOString(),
    };
  }
}
