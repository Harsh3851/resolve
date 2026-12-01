import {
  AI_CONSENT_VERSION,
  DEFAULT_AI_CATEGORIES,
  type AiProvider,
  type AiSettings,
  type AiVerifiedDocument,
  type OrderStatusTool,
  type UpdateAiSettingsRequest,
  type UpsertOrderStatusToolRequest,
} from '@resolve/shared';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { Clock } from '../../infra/clock.js';
import {
  newSigningSecret,
  SafeHttpError,
  type SafeHttpClient,
} from '../../infra/http/safe-http-client.js';
import { ulid } from '../../infra/ids.js';
import { EncryptionUnavailableError, type SecretBox } from '../../infra/security/encryption.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import type { AuditService } from '../audit/service.js';
import { actorOf } from '../audit/service.js';
import type { TenantContext } from '../context.js';
import type { KbPort } from './drafts.js';
import type { AiRepository, AiVerifiedDocumentDoc } from './repository.js';
import {
  AI_OPS_METRIC,
  AI_TOKENS_IN_METRIC,
  AI_TOKENS_OUT_METRIC,
  AI_WIDGET_OPS_METRIC,
  utcDay,
  widgetQuota,
  type AiSettingsRepository,
  type AiSettingsRow,
  type ToolConfigRow,
} from './settings-repository.js';

/*
 * Workspace AI settings and consent (ADR-0010). AI is OFF until an owner or admin enables it,
 * which records who, when and the consent text version. Groq is the only provider by default;
 * Gemini (whose free tier may use prompts for product improvement) and Workers AI generation
 * need an explicit opt-in, and a provider without its opt-in is dropped from the allowed list.
 */

export interface EffectiveAiSettings {
  enabled: boolean;
  consent: { by: string | null; at: Date; version: string } | null;
  /** Allowed providers after opt-ins, in fallback order. */
  providers: AiProvider[];
  geminiOptIn: boolean;
  workersAiOptIn: boolean;
  /** Who opted into each extra provider, when, and under which consent text (current opt-ins). */
  providerConsents: ProviderConsent[];
  autoTriage: boolean;
  draftsEnabled: boolean;
  toolsEnabled: boolean;
  piiRedaction: boolean;
  logRetentionDays: number;
  categories: string[];
  /** Admin-written priority guidance for triage (null: none). */
  priorityRubric: string | null;
  /** Domains drafts may link to (admin list; workspace domains are added at check time). */
  linkDomains: string[];
  updatedAt: Date | null;
}

export interface ProviderConsent {
  provider: 'gemini' | 'workers-ai';
  by: string | null;
  at: string;
  version: string;
}

const ORDER: readonly AiProvider[] = ['groq', 'gemini', 'workers-ai'];

export const DEFAULT_SETTINGS: EffectiveAiSettings = {
  enabled: false,
  consent: null,
  providers: ['groq'],
  geminiOptIn: false,
  workersAiOptIn: false,
  providerConsents: [],
  autoTriage: true,
  draftsEnabled: true,
  toolsEnabled: false,
  piiRedaction: true,
  logRetentionDays: 30,
  categories: [...DEFAULT_AI_CATEGORIES],
  priorityRubric: null,
  linkDomains: [],
  updatedAt: null,
};

function effectiveProviders(
  allowed: readonly string[],
  geminiOptIn: boolean,
  workersAiOptIn: boolean,
): AiProvider[] {
  return ORDER.filter(
    (p) =>
      allowed.includes(p) &&
      (p !== 'gemini' || geminiOptIn) &&
      (p !== 'workers-ai' || workersAiOptIn),
  );
}

const asList = (v: unknown): string[] => {
  const parsed: unknown = typeof v === 'string' ? JSON.parse(v) : v;
  return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
};

function asConsents(v: unknown): ProviderConsent[] {
  const parsed: unknown = typeof v === 'string' ? JSON.parse(v) : v;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (c): c is ProviderConsent =>
      typeof c === 'object' &&
      c !== null &&
      ((c as ProviderConsent).provider === 'gemini' ||
        (c as ProviderConsent).provider === 'workers-ai') &&
      typeof (c as ProviderConsent).at === 'string' &&
      typeof (c as ProviderConsent).version === 'string',
  );
}

function fromRow(row: AiSettingsRow | undefined): EffectiveAiSettings {
  if (!row) {
    return {
      ...DEFAULT_SETTINGS,
      categories: [...DEFAULT_SETTINGS.categories],
      providerConsents: [],
      linkDomains: [],
    };
  }
  const gemini = row.gemini_opt_in === 1;
  const workers = row.workers_ai_opt_in === 1;
  const categories = asList(row.categories);
  return {
    // A consent text change (new AI_CONSENT_VERSION) switches AI off until it is accepted (L4).
    // Recorded consent is required: who/when/version must be stored, at the current version
    // (RS-M6). A row switched on any other way (e.g. a direct write) stays off.
    enabled:
      row.ai_enabled === 1 && row.consent_version === AI_CONSENT_VERSION && row.consent_at !== null,
    consent:
      row.consent_at && row.consent_version
        ? { by: row.consent_by, at: row.consent_at, version: row.consent_version }
        : null,
    providers: effectiveProviders(asList(row.allowed_providers), gemini, workers),
    geminiOptIn: gemini,
    workersAiOptIn: workers,
    // Only current opt-ins carry a record; a withdrawn opt-in drops it.
    providerConsents: asConsents(row.provider_consents).filter((c) =>
      c.provider === 'gemini' ? gemini : workers,
    ),
    autoTriage: row.auto_triage === 1,
    draftsEnabled: row.drafts_enabled === 1,
    toolsEnabled: row.tools_enabled === 1,
    piiRedaction: row.pii_redaction === 1,
    logRetentionDays: row.log_retention_days,
    categories: categories.length >= 2 ? categories : [...DEFAULT_AI_CATEGORIES],
    priorityRubric: row.priority_rubric ?? null,
    linkDomains: asList(row.link_domains),
    updatedAt: row.updated_at,
  };
}

const flag = (v: boolean): number => (v ? 1 : 0);

export interface OrderToolConfig {
  endpointUrl: string;
  allowedHost: string;
  signingSecret: string;
  timeoutMs: number;
}

export class AiSettingsService {
  constructor(
    private readonly deps: {
      repo: AiSettingsRepository;
      calls: AiRepository;
      audit: AuditService;
      secrets: SecretBox;
      http: SafeHttpClient;
      clock: Clock;
      logger: Logger;
      /** Providers the server has credentials for. */
      configuredProviders: () => AiProvider[];
      /** Production refuses http tool endpoints. */
      production: boolean;
      /** Gemini may be offered (configured, and on a paid project in production). */
      geminiPermitted?: () => boolean;
      /** The workspace's own domains from its settings (the widget's allowed origins). */
      workspaceDomains?: (ws: WorkspaceId) => Promise<string[]>;
      /** KB article lookup for the verified-policy marks. */
      kb?: Pick<KbPort, 'document'>;
      /**
       * Operator switch (AI_TENANT_ENABLE_ALLOWED, RS-M6): may this workspace use AI on this
       * deployment? Absent: allowed (programmatic test setups).
       */
      operatorAllows?: (ws: WorkspaceId) => Promise<boolean>;
    },
  ) {}

  /** Whether the deployment lets this workspace use AI (the operator switch, RS-M6). */
  async operatorAllows(ws: WorkspaceId): Promise<boolean> {
    return (await this.deps.operatorAllows?.(ws)) ?? true;
  }

  /** Domains the workspace derives from its settings (lower-case hosts; none on failure). */
  async workspaceDomains(ws: WorkspaceId): Promise<string[]> {
    try {
      return [...new Set((await this.deps.workspaceDomains?.(ws)) ?? [])].sort();
    } catch (err) {
      this.deps.logger.warn({ err, workspaceId: ws }, 'workspace domains unavailable');
      return [];
    }
  }

  /** Every domain drafts may link to: the admin list plus the workspace's own domains. */
  async allowedLinkDomains(ws: WorkspaceId, s?: EffectiveAiSettings): Promise<string[]> {
    const settings = s ?? (await this.effective(ws));
    return [...new Set([...settings.linkDomains, ...(await this.workspaceDomains(ws))])];
  }

  // ---------------------------------------------------------------- verified policy articles

  private verifiedView(
    d: AiVerifiedDocumentDoc,
    currentVersion: number | null,
  ): AiVerifiedDocument {
    return {
      documentId: d.documentId,
      title: d.title,
      docVersion: d.docVersion,
      current: currentVersion === d.docVersion,
      uploaded: d.uploaded,
      verifiedBy: d.verifiedBy,
      verifiedAt: d.verifiedAt.toISOString(),
    };
  }

  async listVerified(ctx: TenantContext): Promise<{ documents: AiVerifiedDocument[] }> {
    const rows = await this.deps.calls.listVerified(ctx.workspaceId);
    const documents = await Promise.all(
      rows.map(async (r) => {
        const doc = await this.deps.kb?.document(ctx.workspaceId, r.documentId);
        return this.verifiedView(r, doc?.version ?? null);
      }),
    );
    return { documents };
  }

  /** Marks a KB article as verified policy at its current version (audited). */
  async verifyDocument(ctx: TenantContext, documentId: string): Promise<AiVerifiedDocument> {
    const ws = ctx.workspaceId;
    const doc = await this.deps.kb?.document(ws, documentId);
    if (!doc) throw AppError.notFound('Article not found');
    const saved = await this.deps.calls.upsertVerified(ws, {
      documentId,
      docVersion: doc.version,
      title: doc.title,
      uploaded: doc.uploaded,
      verifiedBy: ctx.principal.kind === 'user' ? ctx.principal.userId : null,
      verifiedAt: this.deps.clock.now(),
    });
    await this.deps.audit.record({
      action: 'ai.document_verified',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'kb_document', id: documentId },
      meta: { docVersion: doc.version, uploaded: doc.uploaded },
      request: ctx.meta,
    });
    return this.verifiedView(saved, doc.version);
  }

  async unverifyDocument(ctx: TenantContext, documentId: string): Promise<void> {
    const ws = ctx.workspaceId;
    if (!(await this.deps.calls.deleteVerified(ws, documentId))) {
      throw AppError.notFound('Article is not marked as verified');
    }
    await this.deps.audit.record({
      action: 'ai.document_unverified',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'kb_document', id: documentId },
      meta: {},
      request: ctx.meta,
    });
  }

  /**
   * The workspace's settings (defaults when never saved), as every AI entry point must see them:
   * `enabled` is false while the operator switch refuses tenant AI, whatever the workspace stored
   * (its consent record is kept, so AI resumes when the operator allows it). Tenant scope required.
   */
  async effective(ws: WorkspaceId): Promise<EffectiveAiSettings> {
    const [row, allowed] = await Promise.all([
      this.deps.repo.findSettings(ws),
      this.operatorAllows(ws),
    ]);
    const s = fromRow(row);
    return allowed ? s : { ...s, enabled: false };
  }

  /**
   * What AI-first widget chat needs from the workspace's AI settings (ADR-0019): the operator
   * switch, enablement with the current consent (and whether only the consent is outdated),
   * masking and the allowed providers.
   */
  async chatPreconditions(ws: WorkspaceId): Promise<{
    operator: boolean;
    enabled: boolean;
    consentOutdated: boolean;
    piiRedaction: boolean;
    settings: EffectiveAiSettings;
  }> {
    const [row, operator] = await Promise.all([
      this.deps.repo.findSettings(ws),
      this.operatorAllows(ws),
    ]);
    const s = fromRow(row);
    return {
      operator,
      enabled: operator && s.enabled,
      consentOutdated: row?.ai_enabled === 1 && row.consent_version !== AI_CONSENT_VERSION,
      piiRedaction: s.piiRedaction,
      settings: operator ? s : { ...s, enabled: false },
    };
  }

  /** The workspace's daily widget AI slice (operations), e.g. 40 at the default quota of 200. */
  async widgetDailyQuota(ws: WorkspaceId): Promise<number> {
    return widgetQuota(await this.deps.repo.dailyQuota(ws));
  }

  async view(ctx: TenantContext): Promise<AiSettings> {
    const day = utcDay(this.deps.clock.now());
    const [s, operatorAllowed, quota, usage] = await Promise.all([
      this.effective(ctx.workspaceId),
      this.operatorAllows(ctx.workspaceId),
      this.deps.repo.dailyQuota(ctx.workspaceId),
      this.deps.repo.usage(ctx.workspaceId, day),
    ]);
    return {
      enabled: s.enabled,
      operatorAllowed,
      consent: s.consent
        ? { by: s.consent.by, at: s.consent.at.toISOString(), version: s.consent.version }
        : null,
      currentConsentVersion: AI_CONSENT_VERSION,
      providers: s.providers,
      geminiOptIn: s.geminiOptIn,
      workersAiOptIn: s.workersAiOptIn,
      providerConsents: s.providerConsents.map((c) => ({ ...c })),
      autoTriage: s.autoTriage,
      draftsEnabled: s.draftsEnabled,
      toolsEnabled: s.toolsEnabled,
      piiRedaction: s.piiRedaction,
      logRetentionDays: s.logRetentionDays,
      categories: s.categories,
      priorityRubric: s.priorityRubric,
      linkDomains: [...s.linkDomains],
      workspaceDomains: await this.workspaceDomains(ctx.workspaceId),
      usage: {
        day,
        used: usage[AI_OPS_METRIC] ?? 0,
        dailyQuota: quota,
        tokensIn: usage[AI_TOKENS_IN_METRIC] ?? 0,
        tokensOut: usage[AI_TOKENS_OUT_METRIC] ?? 0,
        widgetUsed: usage[AI_WIDGET_OPS_METRIC] ?? 0,
        widgetDailyQuota: widgetQuota(quota),
      },
      configuredProviders: this.deps.configuredProviders(),
      updatedAt: s.updatedAt?.toISOString() ?? null,
    };
  }

  async update(ctx: TenantContext, input: UpdateAiSettingsRequest): Promise<AiSettings> {
    const ws = ctx.workspaceId;
    const row = await this.deps.repo.findSettings(ws);
    const current = fromRow(row);
    const now = this.deps.clock.now();
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;

    const geminiOptIn = input.geminiOptIn ?? current.geminiOptIn;
    const workersAiOptIn = input.workersAiOptIn ?? current.workersAiOptIn;
    const requested = input.providers ?? (row ? asList(row.allowed_providers) : ['groq']);
    // Gemini's free tier may use prompts: a workspace can opt in only where it is permitted
    // (configured, and a paid project in production; RS-M6, ADR-0010).
    if (geminiOptIn && !current.geminiOptIn && this.deps.geminiPermitted?.() === false) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'AI_PROVIDER_NOT_PERMITTED',
        'Gemini is not available on this deployment (production needs a paid Gemini project)',
      );
    }
    if (input.providers?.includes('gemini') && !geminiOptIn) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        {
          path: 'body.providers',
          message: 'gemini needs geminiOptIn (its free tier may use prompts)',
        },
      ]);
    }
    if (input.providers?.includes('workers-ai') && !workersAiOptIn) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'body.providers', message: 'workers-ai needs workersAiOptIn' },
      ]);
    }
    // Withdrawing an opt-in removes the provider at once.
    const allowed = requested.filter(
      (p) => (p !== 'gemini' || geminiOptIn) && (p !== 'workers-ai' || workersAiOptIn),
    );
    if (allowed.length === 0) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'body.providers', message: 'at least one provider must stay allowed' },
      ]);
    }

    // Record who opted into each provider, when, and the consent text they accepted (L4).
    const optIns = { gemini: geminiOptIn, 'workers-ai': workersAiOptIn } as const;
    const was = { gemini: current.geminiOptIn, 'workers-ai': current.workersAiOptIn } as const;
    const providerConsents: ProviderConsent[] = (['gemini', 'workers-ai'] as const).flatMap(
      (provider) => {
        if (!optIns[provider]) return [];
        const kept = was[provider]
          ? current.providerConsents.find((c) => c.provider === provider)
          : undefined;
        return [
          kept ?? { provider, by: userId, at: now.toISOString(), version: AI_CONSENT_VERSION },
        ];
      },
    );

    // RS-M6: until the operator allows tenant AI, no workspace may switch it on (switching it
    // off and every other setting stay available).
    if (input.enabled === true && !(await this.operatorAllows(ws))) {
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'AI_DISABLED_BY_OPERATOR',
        'AI is not available on this deployment',
      );
    }
    const enabling = input.enabled === true && !current.enabled;
    const disablingTools =
      (current.enabled && input.enabled === false) ||
      (current.toolsEnabled && input.toolsEnabled === false);
    if (enabling && input.consentVersion !== AI_CONSENT_VERSION) {
      throw AppError.withReason(
        409,
        'CONFLICT',
        'AI_CONSENT_REQUIRED',
        `Enabling AI requires accepting consent version ${AI_CONSENT_VERSION}`,
      );
    }

    const next = {
      ai_enabled: flag(input.enabled ?? current.enabled),
      allowed_providers: allowed,
      gemini_opt_in: flag(geminiOptIn),
      workers_ai_opt_in: flag(workersAiOptIn),
      provider_consents: JSON.stringify(providerConsents),
      link_domains: JSON.stringify(input.linkDomains ?? current.linkDomains),
      auto_triage: flag(input.autoTriage ?? current.autoTriage),
      drafts_enabled: flag(input.draftsEnabled ?? current.draftsEnabled),
      tools_enabled: flag(input.toolsEnabled ?? current.toolsEnabled),
      pii_redaction: flag(input.piiRedaction ?? current.piiRedaction),
      log_retention_days: input.logRetentionDays ?? current.logRetentionDays,
      categories: input.categories ?? current.categories,
      priority_rubric:
        input.priorityRubric === undefined
          ? current.priorityRubric
          : input.priorityRubric === ''
            ? null
            : input.priorityRubric,
      updated_by: userId,
      updated_at: now,
      ...(enabling
        ? { consent_by: userId, consent_at: now, consent_version: AI_CONSENT_VERSION }
        : {}),
    };
    if (row) {
      await this.deps.repo.updateSettings(ws, next);
    } else {
      await this.deps.repo.insertSettings({
        workspace_id: ws,
        consent_by: null,
        consent_at: null,
        consent_version: null,
        created_at: now,
        ...next,
      });
    }
    // Turning AI or tools off cancels every pending proposal at once (review M3).
    if (disablingTools) await this.deps.calls.cancelPendingActions(ws, now);
    if (input.logRetentionDays !== undefined && input.logRetentionDays < current.logRetentionDays) {
      await this.deps.calls.pruneCalls(
        ws,
        new Date(now.getTime() - input.logRetentionDays * 86_400_000),
      );
    }

    const changed = Object.keys(input).filter((k) => k !== 'consentVersion');
    const request = ctx.meta;
    if (enabling) {
      await this.deps.audit.record({
        action: 'ai.consent_recorded',
        workspaceId: ws,
        actor: actorOf(ctx.principal),
        target: { type: 'workspace', id: ws },
        meta: { consentVersion: AI_CONSENT_VERSION, providers: allowed },
        request,
      });
    }
    // Opting into a provider with weaker data terms is a consent event of its own (L4).
    for (const [provider, before, after] of [
      ['gemini', current.geminiOptIn, geminiOptIn],
      ['workers-ai', current.workersAiOptIn, workersAiOptIn],
    ] as const) {
      if (!before && after) {
        await this.deps.audit.record({
          action: 'ai.consent_recorded',
          workspaceId: ws,
          actor: actorOf(ctx.principal),
          target: { type: 'workspace', id: ws },
          meta: {
            consentVersion: AI_CONSENT_VERSION,
            providerOptIn: provider,
            at: now.toISOString(),
          },
          request,
        });
      }
    }
    await this.deps.audit.record({
      action: 'ai.settings_updated',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'workspace', id: ws },
      meta: {
        changed,
        enabled: next.ai_enabled === 1,
        providers: allowed,
        piiRedaction: next.pii_redaction === 1,
      },
      request,
    });
    return this.view(ctx);
  }

  // ---------------------------------------------------------------- tools

  private toolView(row: ToolConfigRow | undefined): OrderStatusTool {
    return {
      tool: 'getOrderStatus',
      enabled: row?.enabled === 1,
      endpointUrl: row?.endpoint_url ?? null,
      allowedHost: row?.allowed_host ?? null,
      timeoutMs: row?.timeout_ms ?? 5_000,
      hasSigningSecret: Boolean(row?.signing_secret_enc),
      updatedAt: row?.updated_at.toISOString() ?? null,
    };
  }

  async listTools(ctx: TenantContext): Promise<{ tools: OrderStatusTool[] }> {
    return {
      tools: [this.toolView(await this.deps.repo.findTool(ctx.workspaceId, 'get_order_status'))],
    };
  }

  async upsertOrderTool(
    ctx: TenantContext,
    input: UpsertOrderStatusToolRequest,
  ): Promise<{ tool: OrderStatusTool; signingSecret: string | null }> {
    const ws = ctx.workspaceId;
    if (this.deps.production && !input.endpointUrl.startsWith('https://')) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
        { path: 'body.endpointUrl', message: 'must use https' },
      ]);
    }
    let url: URL;
    try {
      // Refuse private, loopback and metadata hosts up front (checked again on every call).
      url = await this.deps.http.assertPublic(input.endpointUrl);
    } catch (err) {
      if (err instanceof SafeHttpError) {
        throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', [
          { path: 'body.endpointUrl', message: err.message },
        ]);
      }
      throw err;
    }
    if (!this.deps.secrets.available) {
      throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Encryption keys are not configured');
    }
    const existing = await this.deps.repo.findTool(ws, 'get_order_status');
    const now = this.deps.clock.now();
    const userId = ctx.principal.kind === 'user' ? ctx.principal.userId : null;
    const rotate = input.rotateSecret || !existing;
    const secret = rotate ? newSigningSecret() : null;
    const id = existing?.id ?? ulid(now.getTime());
    let encrypted: string | undefined;
    try {
      encrypted = secret
        ? this.deps.secrets.encrypt(secret, `tool_configs:${id}:secret`)
        : undefined;
    } catch (err) {
      if (err instanceof EncryptionUnavailableError) {
        throw new AppError(503, 'SERVICE_UNAVAILABLE', 'Encryption keys are not configured');
      }
      throw err;
    }
    const fields = {
      endpoint_url: url.toString(),
      allowed_host: url.hostname.toLowerCase(),
      timeout_ms: input.timeoutMs,
      enabled: flag(input.enabled),
      updated_by: userId,
      updated_at: now,
      ...(encrypted ? { signing_secret_enc: encrypted } : {}),
    };
    if (existing) {
      await this.deps.repo.updateTool(ws, 'get_order_status', fields);
    } else {
      await this.deps.repo.insertTool({
        id,
        workspace_id: ws,
        tool: 'get_order_status',
        signing_secret_enc: encrypted ?? '',
        created_at: now,
        ...fields,
      });
    }
    await this.deps.audit.record({
      action: 'ai.tool_updated',
      workspaceId: ws,
      actor: actorOf(ctx.principal),
      target: { type: 'tool', id: 'getOrderStatus' },
      meta: { host: fields.allowed_host, enabled: input.enabled, secretRotated: rotate },
      request: ctx.meta,
    });
    const saved = await this.deps.repo.findTool(ws, 'get_order_status');
    return { tool: this.toolView(saved), signingSecret: secret };
  }

  /** Decrypted endpoint for execution, or null when not configured / disabled. */
  async orderTool(ws: WorkspaceId): Promise<OrderToolConfig | null> {
    const row = await this.deps.repo.findTool(ws, 'get_order_status');
    if (row?.enabled !== 1) return null;
    return {
      endpointUrl: row.endpoint_url,
      allowedHost: row.allowed_host,
      signingSecret: this.deps.secrets.decrypt(
        row.signing_secret_enc,
        `tool_configs:${row.id}:secret`,
      ),
      timeoutMs: row.timeout_ms,
    };
  }

  /** True when the order tool is configured and enabled (prompt shows the tool only then). */
  async orderToolReady(ws: WorkspaceId): Promise<boolean> {
    const row = await this.deps.repo.findTool(ws, 'get_order_status');
    return row?.enabled === 1;
  }
}
