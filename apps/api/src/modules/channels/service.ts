import { randomBytes } from 'node:crypto';
import type {
  Channel,
  ChannelListResponse,
  ChannelWithSecretsResponse,
  CreateChannelRequest,
  WebhookProvider,
} from '@resolve/shared';
import type { Kysely } from 'kysely';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import { ulid } from '../../infra/ids.js';
import type { Database } from '../../infra/mysql/db.js';
import { isDuplicateKey, withTransaction } from '../../infra/mysql/transactions.js';
import { EncryptionUnavailableError, type SecretBox } from '../../infra/security/encryption.js';
import { randomToken, safeEqualBytes, sha256 } from '../../infra/security/tokens.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';
import { actorOf, type AuditService } from '../audit/service.js';
import { actorUserId, type TenantContext } from '../context.js';
import { plusAddress } from '../inbound/filters.js';
import { sseActorOf, type RealtimePublisher } from '../realtime/publisher.js';
import { channelsRepository as repo, type ChannelRow } from './repository.js';
import { channelsSystemRepository } from './system-repository.js';

/** Lower-case base32 without look-alikes: fits the address-key (slug) rules and survives case-folding. */
const KEY_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

export function randomKey(length: number): string {
  const bytes = randomBytes(length);
  let out = '';
  for (const b of bytes) out += KEY_ALPHABET[b % KEY_ALPHABET.length] ?? 'a';
  return out;
}

/** What inbound processing needs to know about a channel (never secrets in plaintext). */
export interface InboundChannel {
  id: string;
  name: string;
  workspaceId: WorkspaceId;
  addressKey: string;
  webhookProvider: WebhookProvider | null;
  providerAddress: string | null;
  basicAuthUser: string | null;
  basicAuthHash: Buffer | null;
  signingSecretEnc: string | null;
}

const toInbound = (workspaceId: WorkspaceId, r: ChannelRow): InboundChannel => ({
  id: r.id,
  name: r.name,
  workspaceId,
  addressKey: r.address_key,
  webhookProvider: r.webhook_provider,
  providerAddress: r.provider_address,
  basicAuthUser: r.basic_auth_user,
  basicAuthHash: r.basic_auth_hash,
  signingSecretEnc: r.signing_secret_enc,
});

const signingAad = (channelId: string) => `channels:${channelId}:signing_secret`;

/** Mailbox names nobody may claim as a vanity address key (RFC 2142 and common roles). */
export const RESERVED_ADDRESS_KEYS: ReadonlySet<string> = new Set([
  'abuse',
  'admin',
  'administrator',
  'billing',
  'compliance',
  'contact',
  'help',
  'helpdesk',
  'hostmaster',
  'info',
  'legal',
  'mailer-daemon',
  'marketing',
  'no-reply',
  'noc',
  'noreply',
  'payments',
  'postmaster',
  'privacy',
  'resolve',
  'root',
  'sales',
  'security',
  'support',
  'sysadmin',
  'team',
  'webmaster',
  'www',
]);

/** Channel names become the From display name on platform mail; these impersonate (L5). */
/** Look-alike characters mapped to the Latin letter they imitate (Cyrillic, Greek, digits). */
const CONFUSABLES: Readonly<Record<string, string>> = {
  а: 'a',
  в: 'b',
  е: 'e',
  ё: 'e',
  к: 'k',
  м: 'm',
  н: 'h',
  о: 'o',
  р: 'p',
  с: 'c',
  т: 't',
  у: 'y',
  х: 'x',
  і: 'i',
  ї: 'i',
  ј: 'j',
  ѕ: 's',
  ԁ: 'd',
  ԛ: 'q',
  ԝ: 'w',
  ɡ: 'g',
  ɑ: 'a',
  α: 'a',
  β: 'b',
  ε: 'e',
  η: 'n',
  ι: 'i',
  κ: 'k',
  ν: 'v',
  ο: 'o',
  ρ: 'p',
  τ: 't',
  υ: 'u',
  χ: 'x',
  ω: 'w',
  '0': 'o',
  '1': 'l',
  '3': 'e',
  '4': 'a',
  '5': 's',
  '7': 't',
  '@': 'a',
  $: 's',
  '|': 'l',
  '!': 'i',
};

/**
 * Skeleton of a name for the brand filter (re-review RL1): NFKC, lower case, accents removed,
 * look-alikes mapped (Cyrillic "а" -> "a", "0" -> "o") and "rn" read as "m". Returns the words and
 * the words joined, so "PаyPal", "P.a.y.P.a.l" and "rnicrosoft" all match.
 */
export function brandSkeleton(name: string): { words: string[]; compact: string } {
  const base = name
    .normalize('NFKC')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}+/gu, '');
  let mapped = '';
  for (const ch of base) mapped += CONFUSABLES[ch] ?? ch;
  const words = mapped
    .split(/[^a-z]+/)
    .filter(Boolean)
    .map((w) => w.replace(/rn/g, 'm'));
  return { words, compact: words.join('').replace(/rn/g, 'm') };
}

/**
 * True when `name` imitates a brand or a security sender. Long terms match anywhere in the
 * compact skeleton (defeats separators); short ones (ups, irs, dhl, ...) only as whole words, so
 * "Startup Support" stays allowed.
 */
export function impersonatesBrand(name: string): boolean {
  const n = brandSkeleton(name);
  return BRAND_SKELETONS.some((t) => (t.length >= 5 ? n.compact.includes(t) : n.words.includes(t)));
}

const BRAND_TERMS = [
  'paypal',
  'google',
  'gmail',
  'apple',
  'icloud',
  'microsoft',
  'outlook',
  'office365',
  'amazon',
  'facebook',
  'meta',
  'instagram',
  'whatsapp',
  'netflix',
  'bank',
  'irs',
  'hmrc',
  'fedex',
  'dhl',
  'ups',
  'resolve',
  'security team',
  'account security',
  'it helpdesk',
  'administrator',
];
const BRAND_SKELETONS = BRAND_TERMS.map((t) => brandSkeleton(t).compact);

export interface ChannelsServiceDeps {
  db: Kysely<Database>;
  audit: AuditService;
  realtime: RealtimePublisher;
  secrets: SecretBox;
  appBaseUrl: string;
  /** Shared IMAP inbox base address; null when IMAP is not configured. */
  inboundAddress: string | null;
  /** Slug of the request's workspace (vanity address keys must derive from it). */
  workspaceSlug: (ctx: TenantContext) => Promise<string>;
  logger: Logger;
}

export class ChannelsService {
  constructor(private readonly deps: ChannelsServiceDeps) {}

  private get db() {
    return this.deps.db;
  }

  toChannel(r: ChannelRow): Channel {
    const inbox = this.deps.inboundAddress;
    return {
      id: r.id,
      name: r.name,
      type: 'email',
      addressKey: r.address_key,
      address: inbox ? plusAddress(inbox, r.address_key) : null,
      webhookProvider: r.webhook_provider,
      providerAddress: r.provider_address,
      basicAuthUser: r.basic_auth_user,
      hasSigningKey: r.signing_secret_enc !== null,
      enabled: r.enabled === 1,
      createdAt: r.created_at.toISOString(),
    };
  }

  async list(ctx: TenantContext): Promise<ChannelListResponse> {
    const rows = await repo.list(this.db, ctx.workspaceId);
    return { channels: rows.map((r) => this.toChannel(r)) };
  }

  private webhookUrl(provider: WebhookProvider, routeKey: string): string {
    return `${this.deps.appBaseUrl}/api/v1/inbound/email/${provider}/${routeKey}`;
  }

  private issueWebhookSecrets(
    provider: WebhookProvider | null,
    basicAuth: boolean,
    user?: string | null,
  ) {
    if (!provider) return null;
    const routeKey = randomToken();
    const wantsBasic = provider === 'postmark' || (provider === 'sendgrid' && basicAuth);
    const username = wantsBasic ? (user ?? `rs_${randomKey(12)}`) : null;
    const password = wantsBasic ? randomToken() : null;
    return { routeKey, username, password };
  }

  async create(
    ctx: TenantContext,
    input: CreateChannelRequest,
  ): Promise<ChannelWithSecretsResponse> {
    if (ctx.principal.kind !== 'user' || !ctx.principal.emailVerified) {
      throw AppError.forbidden(
        'Verify your email address before connecting a channel',
        'EMAIL_NOT_VERIFIED',
      );
    }
    await this.checkNameAndKey(ctx, input);
    const id = ulid();
    const now = new Date();
    const provider = input.webhookProvider;
    const issued = this.issueWebhookSecrets(provider, input.basicAuth);
    let signing: string | null = null;
    if (provider === 'mailgun' && input.mailgunSigningKey) {
      try {
        signing = this.deps.secrets.encrypt(input.mailgunSigningKey, signingAad(id));
      } catch (err) {
        if (err instanceof EncryptionUnavailableError) {
          throw new AppError(
            503,
            'SERVICE_UNAVAILABLE',
            'Secret storage is not configured on this server',
          );
        }
        throw err;
      }
    }
    const row = {
      id,
      workspace_id: ctx.workspaceId,
      type: 'email' as const,
      name: input.name,
      address_key: input.addressKey ?? randomKey(20),
      route_key_hash: issued ? sha256(issued.routeKey) : null,
      webhook_provider: provider,
      provider_address: input.providerAddress ?? null,
      basic_auth_user: issued?.username ?? null,
      basic_auth_hash: issued?.password ? sha256(issued.password) : null,
      signing_secret_enc: signing,
      enabled: 1,
      created_by: actorUserId(ctx),
      created_at: now,
      updated_at: now,
    };
    try {
      await withTransaction(this.db, async (trx) => {
        await repo.insert(trx, row);
        await this.deps.audit.record(
          {
            action: 'channel.created',
            workspaceId: ctx.workspaceId,
            actor: actorOf(ctx.principal),
            target: { type: 'channel', id },
            meta: { name: input.name, addressKey: row.address_key, webhookProvider: provider },
            request: ctx.meta,
          },
          trx,
        );
      });
    } catch (err) {
      if (isDuplicateKey(err, 'uq_channels_address_key')) {
        throw AppError.withReason(
          409,
          'CONFLICT',
          'ADDRESS_KEY_TAKEN',
          'That address is already in use',
        );
      }
      throw err;
    }
    await this.announce(ctx, id, 'created');
    const stored = await repo.find(this.db, ctx.workspaceId, id);
    if (!stored) throw new Error('channel vanished after insert');
    return {
      channel: this.toChannel(stored),
      secrets: {
        webhookUrl: issued && provider ? this.webhookUrl(provider, issued.routeKey) : null,
        basicAuth:
          issued?.username && issued.password
            ? { username: issued.username, password: issued.password }
            : null,
      },
    };
  }

  /**
   * Vanity address keys must be the workspace's own slug or start with `<slug>--`, and never a
   * reserved mailbox name (review H1); channel names cannot impersonate well-known brands or
   * security senders, since they become the display name on platform mail (L5).
   */
  private async checkNameAndKey(ctx: TenantContext, input: CreateChannelRequest): Promise<void> {
    const issues: { path: string; message: string }[] = [];
    if (input.addressKey !== undefined) {
      const slug = await this.deps.workspaceSlug(ctx);
      // `<slug>--suffix`: slugs never contain `--`, so this cannot collide with another slug.
      const ownSlug = input.addressKey === slug || input.addressKey.startsWith(`${slug}--`);
      if (!ownSlug) {
        issues.push({
          path: 'body.addressKey',
          message: `must be the workspace slug "${slug}" or start with "${slug}--"`,
        });
      } else if (RESERVED_ADDRESS_KEYS.has(input.addressKey)) {
        issues.push({ path: 'body.addressKey', message: 'is a reserved address' });
      } else {
        // A slug another workspace published addresses under (before renaming) stays theirs:
        // no look-alike `<oldslug>--billing` siblings (re-review RL1).
        if (
          await channelsSystemRepository.addressFamilyOwnedElsewhere(this.db, slug, ctx.workspaceId)
        ) {
          throw AppError.withReason(
            409,
            'CONFLICT',
            'ADDRESS_KEY_TAKEN',
            'Addresses under this name belong to another workspace',
          );
        }
      }
    }
    if (impersonatesBrand(input.name)) {
      issues.push({
        path: 'body.name',
        message: 'must not impersonate a brand or a security sender',
      });
    }
    if (issues.length > 0) {
      throw new AppError(400, 'VALIDATION_FAILED', 'Request validation failed', issues);
    }
  }

  async rotate(ctx: TenantContext, channelId: string): Promise<ChannelWithSecretsResponse> {
    const existing = await repo.find(this.db, ctx.workspaceId, channelId);
    if (!existing) throw AppError.notFound('Channel not found');
    const provider = existing.webhook_provider;
    if (!provider)
      throw new AppError(409, 'CONFLICT', 'This channel has no webhook secrets to rotate');
    const issued = this.issueWebhookSecrets(
      provider,
      existing.basic_auth_user !== null,
      existing.basic_auth_user,
    );
    if (!issued) throw new Error('unreachable: provider without secrets');
    await withTransaction(this.db, async (trx) => {
      await repo.update(trx, ctx.workspaceId, channelId, {
        route_key_hash: sha256(issued.routeKey),
        basic_auth_hash: issued.password ? sha256(issued.password) : null,
        updated_at: new Date(),
      });
      await this.deps.audit.record(
        {
          action: 'channel.rotated',
          workspaceId: ctx.workspaceId,
          actor: actorOf(ctx.principal),
          target: { type: 'channel', id: channelId },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.announce(ctx, channelId, 'rotated');
    const stored = await repo.find(this.db, ctx.workspaceId, channelId);
    if (!stored) throw AppError.notFound('Channel not found');
    return {
      channel: this.toChannel(stored),
      secrets: {
        webhookUrl: this.webhookUrl(provider, issued.routeKey),
        basicAuth:
          issued.username && issued.password
            ? { username: issued.username, password: issued.password }
            : null,
      },
    };
  }

  async delete(ctx: TenantContext, channelId: string): Promise<void> {
    const deleted = await withTransaction(this.db, async (trx) => {
      const done = await repo.tombstone(trx, ctx.workspaceId, channelId, new Date());
      if (done) {
        await this.deps.audit.record(
          {
            action: 'channel.deleted',
            workspaceId: ctx.workspaceId,
            actor: actorOf(ctx.principal),
            target: { type: 'channel', id: channelId },
            request: ctx.meta,
          },
          trx,
        );
      }
      return done;
    });
    if (!deleted) throw AppError.notFound('Channel not found');
    await this.announce(ctx, channelId, 'deleted');
  }

  private async announce(
    ctx: TenantContext,
    channelId: string,
    action: 'created' | 'rotated' | 'deleted',
  ): Promise<void> {
    try {
      await this.deps.realtime.publish(
        'channel.changed',
        { channelId, action },
        sseActorOf(ctx.principal),
      );
    } catch (err) {
      this.deps.logger.error(
        { err, channelId },
        'channel change committed but its event was not published',
      );
    }
  }

  // ---------------------------------------------------------------- inbound lookups

  /**
   * Runs `fn` in the tenant scope of the enabled channel owning this webhook route key.
   * Undefined when no channel matches (the caller answers 401 without reading the body).
   */
  async withRouteKey<T>(
    routeKey: string,
    fn: (channel: InboundChannel) => Promise<T>,
    requestId?: string,
  ): Promise<T | undefined> {
    const hash = sha256(routeKey);
    const result = await channelsSystemRepository.withRouteKeyHash(
      this.db,
      hash,
      async (workspaceId) => {
        const row = await repo.findByRouteKeyHash(this.db, workspaceId, hash);
        if (!row?.route_key_hash || !safeEqualBytes(row.route_key_hash, hash))
          return { found: false as const };
        return { found: true as const, value: await fn(toInbound(workspaceId, row)) };
      },
      requestId,
    );
    return result?.found ? result.value : undefined;
  }

  /** Runs `fn` in the tenant scope of the enabled channel with this plus-address key. */
  async withAddressKey<T>(
    addressKey: string,
    fn: (channel: InboundChannel) => Promise<T>,
  ): Promise<T | undefined> {
    const result = await channelsSystemRepository.withAddressKey(
      this.db,
      addressKey,
      async (workspaceId) => {
        const row = await repo.findByAddressKey(this.db, workspaceId, addressKey);
        if (!row) return { found: false as const };
        return { found: true as const, value: await fn(toInbound(workspaceId, row)) };
      },
    );
    return result?.found ? result.value : undefined;
  }

  /** Constant-time basic-auth check against the stored SHA-256 of the password. */
  verifyBasicAuth(channel: InboundChannel, header: string | undefined): boolean {
    if (!channel.basicAuthUser || !channel.basicAuthHash) return true;
    const match = header ? /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header.trim()) : null;
    const decoded = match?.[1] ? Buffer.from(match[1], 'base64').toString('utf8') : '';
    const sep = decoded.indexOf(':');
    const user = sep >= 0 ? decoded.slice(0, sep) : '';
    const password = sep >= 0 ? decoded.slice(sep + 1) : '';
    const userOk = safeEqualBytes(sha256(user), sha256(channel.basicAuthUser));
    const passOk = safeEqualBytes(sha256(password), channel.basicAuthHash);
    return userOk && passOk;
  }

  /** Decrypted Mailgun signing key (inside the channel's tenant scope). */
  signingKey(channel: InboundChannel): string | null {
    if (!channel.signingSecretEnc) return null;
    return this.deps.secrets.decrypt(channel.signingSecretEnc, signingAad(channel.id));
  }

  /** Channel used for Reply-To on outbound mail: the ticket's, else the first enabled one. */
  async replyChannel(
    workspaceId: WorkspaceId,
    channelId: string | null,
  ): Promise<InboundChannel | null> {
    const row =
      (channelId ? await repo.find(this.db, workspaceId, channelId) : undefined) ??
      (await repo.firstEnabled(this.db, workspaceId));
    return row?.enabled === 1 ? toInbound(workspaceId, row) : null;
  }
}
