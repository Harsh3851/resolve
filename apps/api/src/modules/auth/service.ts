import type {
  ChangePasswordRequest,
  LoginRequest,
  MeResponse,
  SessionListResponse,
  SessionResponse,
  SignupRequest,
  User,
} from '@resolve/shared';
import type { Kysely, Transaction } from 'kysely';
import type { Logger } from 'pino';
import { AppError } from '../../http/errors.js';
import type { BackgroundTasks } from '../../infra/background.js';
import { ulid } from '../../infra/ids.js';
import type { Mailer } from '../../infra/mail/mailer.js';
import { linkWithToken, mailTemplates } from '../../infra/mail/templates.js';
import type { SystemEventBus } from '../../infra/mongo/system-events.js';
import type { Database } from '../../infra/mysql/db.js';
import type { RevokeReason } from '../../infra/mysql/schema.js';
import { isDuplicateKey, withTransaction } from '../../infra/mysql/transactions.js';
import { networkPrefix } from '../../infra/security/ip-prefix.js';
import { hmacSha256, randomToken, safeEqual, sha256 } from '../../infra/security/tokens.js';
import type { AuditService } from '../audit/service.js';
import type { RequestMeta, UserContext } from '../context.js';
import { ACCESS_TOKEN_TTL_SECONDS, type AccessTokens } from './access-tokens.js';
import type { CredentialsService } from './credentials.js';
import type { CachedUser, IdentityCache } from './identity-cache.js';
import { authRepository, type UserRow } from './repository.js';

const DAY = 86_400_000;
/** Sliding refresh-token lifetime. */
export const REFRESH_TTL_MS = 30 * DAY;
/** Absolute cap of a session family from its creation. */
export const FAMILY_CAP_MS = 90 * DAY;
/** A just-rotated token presented again within this window from the same UA + network gets a sibling. */
export const REFRESH_GRACE_MS = 10_000;
export const VERIFY_EMAIL_TTL_MS = DAY;
export const RESET_PASSWORD_TTL_MS = 30 * 60_000;

/** A session plus the cookie material the router sets. */
export interface IssuedSession {
  response: SessionResponse;
  refreshToken: string;
  csrfToken: string;
  expiresAt: Date;
}

export interface RefreshInput {
  refreshToken: string | undefined;
  csrfCookie: string | undefined;
  csrfHeader: string | undefined;
}

/** Creates a workspace (and Owner membership) inside the caller's transaction; returns its id. */
export type WorkspaceProvisioner = (
  trx: Transaction<Database>,
  ownerId: string,
  name: string,
  meta: RequestMeta,
) => Promise<string>;

/** Lists the user's workspaces (owned by the workspaces module). */
export type WorkspaceLister = (userId: string) => Promise<MeResponse['workspaces']>;

export interface AuthServiceDeps {
  db: Kysely<Database>;
  credentials: CredentialsService;
  tokens: AccessTokens;
  csrfSecret: string;
  mailer: Mailer;
  background: BackgroundTasks;
  audit: AuditService;
  cache: IdentityCache;
  events: SystemEventBus;
  appBaseUrl: string;
  logger: Logger;
  provisionWorkspace: WorkspaceProvisioner;
  listWorkspaces: WorkspaceLister;
}

export function toUser(row: UserRow): User {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    emailVerified: row.email_verified_at !== null,
    createdAt: row.created_at.toISOString(),
  };
}

const invalidCredentials = () =>
  AppError.withReason(401, 'UNAUTHENTICATED', 'INVALID_CREDENTIALS', 'Invalid email or password');
const tokenInvalid = () =>
  AppError.withReason(400, 'BAD_REQUEST', 'TOKEN_INVALID', 'This link is invalid or has expired');
const sessionRevoked = () =>
  AppError.unauthenticated('Your session has ended; sign in again', 'SESSION_REVOKED');
const csrfFailed = () =>
  AppError.withReason(403, 'FORBIDDEN', 'CSRF_FAILED', 'CSRF validation failed');

type RefreshOutcome =
  | { kind: 'ok'; userId: string; familyId: string; refreshToken: string; expiresAt: Date }
  | { kind: 'invalid' }
  | { kind: 'csrf' }
  | { kind: 'reuse'; userId: string; familyId: string };

export class AuthService {
  private readonly db: Kysely<Database>;

  constructor(private readonly deps: AuthServiceDeps) {
    this.db = deps.db;
  }

  private get passwords() {
    return this.deps.credentials.passwords;
  }

  csrfTokenFor(familyId: string): string {
    return hmacSha256(this.deps.csrfSecret, `csrf:${familyId}`);
  }

  private csrfValid(familyId: string, cookie: string | undefined, header: string | undefined) {
    if (!cookie || !header) return false;
    // Evaluate both comparisons (no short-circuit on the first mismatch).
    const sameAsCookie = safeEqual(cookie, header);
    const boundToFamily = safeEqual(header, this.csrfTokenFor(familyId));
    return sameAsCookie && boundToFamily;
  }

  private link(path: string, token: string): string {
    return linkWithToken(this.deps.appBaseUrl, path, token);
  }

  // ---------------------------------------------------------------- sign-up

  /**
   * Creates user + first workspace (Owner) and emails a verification link. An already
   * registered email gets an "account exists" notice instead; the response is identical and
   * mail goes out in the background, so neither the body nor the timing discloses it.
   */
  async signup(input: SignupRequest, meta: RequestMeta): Promise<void> {
    const existing = await authRepository.findUserByEmail(this.db, input.email);
    // Hash in both branches so both cost one argon2 operation.
    const passwordHash = await this.passwords.hash(input.password);
    if (existing) {
      await this.onSignupForExistingEmail(existing, meta);
      return;
    }
    const now = new Date();
    const userId = ulid();
    const verifyToken = randomToken();
    try {
      await withTransaction(this.db, async (trx) => {
        await authRepository.insertUser(trx, {
          id: userId,
          email: input.email,
          password_hash: passwordHash,
          display_name: input.displayName,
          password_changed_at: now,
          created_at: now,
          updated_at: now,
        });
        await this.deps.provisionWorkspace(trx, userId, input.workspaceName, meta);
        await authRepository.insertEmailToken(trx, {
          id: ulid(),
          user_id: userId,
          purpose: 'verify_email',
          token_hash: sha256(verifyToken),
          expires_at: new Date(now.getTime() + VERIFY_EMAIL_TTL_MS),
          created_at: now,
        });
        await this.deps.audit.record(
          {
            action: 'auth.signup',
            actor: { type: 'user', id: userId },
            target: { type: 'user', id: userId },
            request: meta,
          },
          trx,
        );
      });
    } catch (err) {
      // Concurrent sign-up with the same email: the loser behaves like "already registered".
      if (isDuplicateKey(err, 'uq_users_email')) {
        const winner = await authRepository.findUserByEmail(this.db, input.email);
        if (winner) await this.onSignupForExistingEmail(winner, meta);
        return;
      }
      throw err;
    }
    this.deps.background.run('mail.verify_email', () =>
      this.deps.mailer.send(
        mailTemplates.verifyEmail(input.email, this.link('/auth/verify-email', verifyToken)),
      ),
    );
  }

  private async onSignupForExistingEmail(user: UserRow, meta: RequestMeta): Promise<void> {
    await this.deps.audit.record({
      action: 'auth.signup_existing_email',
      actor: { type: 'anonymous' },
      target: { type: 'user', id: user.id },
      request: meta,
    });
    if (user.disabled_at) return;
    this.deps.background.run('mail.account_exists', () =>
      this.deps.mailer.send(
        mailTemplates.accountExists(
          user.email,
          `${this.deps.appBaseUrl}/auth/login`,
          `${this.deps.appBaseUrl}/auth/forgot-password`,
        ),
      ),
    );
  }

  // ---------------------------------------------------------------- sessions

  /** Starts a new session family inside `trx`. */
  async startFamily(
    trx: Kysely<Database>,
    userId: string,
    meta: RequestMeta,
    now = new Date(),
  ): Promise<{ familyId: string; refreshToken: string; expiresAt: Date }> {
    const familyId = ulid();
    const refreshToken = randomToken();
    const expiresAt = new Date(now.getTime() + REFRESH_TTL_MS);
    await authRepository.insertRefreshToken(trx, {
      id: ulid(),
      user_id: userId,
      family_id: familyId,
      family_created_at: now,
      token_hash: sha256(refreshToken),
      parent_id: null,
      expires_at: expiresAt,
      created_at: now,
      user_agent: meta.userAgent?.slice(0, 255) ?? null,
      ip: meta.ip,
    });
    return { familyId, refreshToken, expiresAt };
  }

  /** Builds the session response (access token) for an issued family. */
  async issue(
    userId: string,
    family: { familyId: string; refreshToken: string; expiresAt: Date },
  ): Promise<IssuedSession> {
    const user = await authRepository.findUserById(this.db, userId);
    if (!user) throw sessionRevoked();
    const accessToken = await this.deps.tokens.sign({ userId, sessionId: family.familyId });
    return {
      response: {
        accessToken,
        tokenType: 'Bearer',
        expiresIn: ACCESS_TOKEN_TTL_SECONDS,
        user: toUser(user),
      },
      refreshToken: family.refreshToken,
      csrfToken: this.csrfTokenFor(family.familyId),
      expiresAt: family.expiresAt,
    };
  }

  /**
   * Password sign-in. Unknown email, wrong password and disabled account all cost one argon2
   * verification plus one audit write, and return the same INVALID_CREDENTIALS error.
   */
  async login(input: LoginRequest, meta: RequestMeta): Promise<IssuedSession> {
    const user = await authRepository.findUserByEmail(this.db, input.email);
    if (!user) {
      await this.passwords.verifyDummy(input.password);
      await this.deps.audit.record({
        action: 'auth.login_failed',
        actor: { type: 'anonymous' },
        meta: { unknownAccount: true },
        request: meta,
      });
      throw invalidCredentials();
    }
    const { ok, needsRehash } = await this.passwords.verify(user.password_hash, input.password);
    if (!ok || user.disabled_at) {
      await this.deps.audit.record({
        action: 'auth.login_failed',
        actor: { type: 'anonymous' },
        target: { type: 'user', id: user.id },
        request: meta,
      });
      throw invalidCredentials();
    }
    const rehash = needsRehash ? await this.passwords.hash(input.password) : undefined;
    const family = await withTransaction(this.db, async (trx) => {
      if (rehash) await authRepository.updateUser(trx, user.id, { password_hash: rehash });
      const f = await this.startFamily(trx, user.id, meta);
      await this.deps.audit.record(
        {
          action: 'auth.login',
          actor: { type: 'user', id: user.id },
          target: { type: 'session', id: f.familyId },
          request: meta,
        },
        trx,
      );
      return f;
    });
    return this.issue(user.id, family);
  }

  /**
   * Rotates the refresh token (ADR-0006). The presented row is locked FOR UPDATE, so two
   * concurrent refreshes of the same token serialise: the second sees it revoked and gets a
   * sibling (grace window, same UA + network) or triggers reuse detection.
   */
  async refresh(input: RefreshInput, meta: RequestMeta): Promise<IssuedSession> {
    if (!input.refreshToken) throw sessionRevoked();
    if (!input.csrfCookie || !input.csrfHeader) throw csrfFailed();
    const hash = sha256(input.refreshToken);
    const now = new Date();
    const outcome = await withTransaction(this.db, async (trx): Promise<RefreshOutcome> => {
      const row = await authRepository.findRefreshTokenForUpdate(trx, hash);
      if (!row) return { kind: 'invalid' };
      if (!this.csrfValid(row.family_id, input.csrfCookie, input.csrfHeader)) {
        return { kind: 'csrf' };
      }
      if (row.revoked_at) {
        if (row.revoke_reason !== 'replaced') return { kind: 'invalid' };
        const live = await authRepository.familyLiveToken(trx, row.family_id, now);
        const inGrace =
          live !== undefined &&
          now.getTime() - row.revoked_at.getTime() < REFRESH_GRACE_MS &&
          (meta.userAgent?.slice(0, 255) ?? null) === row.user_agent &&
          networkPrefix(meta.ip) === networkPrefix(row.ip);
        if (!inGrace) {
          await authRepository.revokeFamily(trx, row.family_id, 'reuse_detected', now);
          await this.deps.audit.record(
            {
              action: 'auth.refresh_reuse_detected',
              actor: { type: 'anonymous' },
              target: { type: 'session', id: row.family_id },
              meta: { userId: row.user_id },
              request: meta,
            },
            trx,
          );
          return { kind: 'reuse', userId: row.user_id, familyId: row.family_id };
        }
      } else if (row.expires_at.getTime() <= now.getTime()) {
        return { kind: 'invalid' };
      }
      if (row.family_created_at.getTime() + FAMILY_CAP_MS <= now.getTime()) {
        await authRepository.revokeFamily(trx, row.family_id, 'family_expired', now);
        return { kind: 'invalid' };
      }
      const user = await authRepository.findUserById(trx, row.user_id);
      if (!user || user.disabled_at) {
        await authRepository.revokeFamily(trx, row.family_id, 'user_disabled', now);
        return { kind: 'invalid' };
      }
      // Normal rotation revokes the presented token; a grace sibling leaves it `replaced`.
      if (!row.revoked_at) await authRepository.revokeToken(trx, row.id, 'replaced', now);
      const refreshToken = randomToken();
      const expiresAt = new Date(
        Math.min(now.getTime() + REFRESH_TTL_MS, row.family_created_at.getTime() + FAMILY_CAP_MS),
      );
      await authRepository.insertRefreshToken(trx, {
        id: ulid(),
        user_id: row.user_id,
        family_id: row.family_id,
        family_created_at: row.family_created_at,
        token_hash: sha256(refreshToken),
        parent_id: row.id,
        expires_at: expiresAt,
        created_at: now,
        user_agent: meta.userAgent?.slice(0, 255) ?? null,
        ip: meta.ip,
      });
      return { kind: 'ok', userId: row.user_id, familyId: row.family_id, refreshToken, expiresAt };
    });

    switch (outcome.kind) {
      case 'csrf':
        throw csrfFailed();
      case 'invalid':
        throw sessionRevoked();
      case 'reuse':
        this.deps.logger.warn({ familyId: outcome.familyId }, 'refresh token reuse detected');
        await this.deps.events.publish({
          type: 'sessions.revoked',
          userId: outcome.userId,
          familyIds: [outcome.familyId],
        });
        throw sessionRevoked();
      case 'ok':
        return this.issue(outcome.userId, outcome);
    }
  }

  /** Revokes the session of the presented refresh cookie. No cookie: nothing to do. */
  async logout(input: RefreshInput, meta: RequestMeta): Promise<void> {
    if (!input.refreshToken) return;
    const row = await authRepository.findRefreshToken(this.db, sha256(input.refreshToken));
    if (!row) return;
    if (!this.csrfValid(row.family_id, input.csrfCookie, input.csrfHeader)) throw csrfFailed();
    await this.revokeFamilies(row.user_id, [row.family_id], 'logout', meta, 'auth.logout');
  }

  async logoutAll(ctx: UserContext): Promise<void> {
    const now = new Date();
    await withTransaction(this.db, async (trx) => {
      await authRepository.revokeUserFamilies(trx, ctx.userId, 'logout_all', now);
      await this.deps.audit.record(
        {
          action: 'auth.logout_all',
          actor: { type: 'user', id: ctx.userId },
          target: { type: 'user', id: ctx.userId },
          request: ctx.meta,
        },
        trx,
      );
    });
    await this.deps.events.publish({
      type: 'sessions.revoked',
      userId: ctx.userId,
      familyIds: 'all',
    });
  }

  private async revokeFamilies(
    userId: string,
    familyIds: string[],
    reason: RevokeReason,
    meta: RequestMeta,
    action: 'auth.logout' | 'auth.session_revoked',
  ): Promise<void> {
    const now = new Date();
    await withTransaction(this.db, async (trx) => {
      for (const id of familyIds) await authRepository.revokeFamily(trx, id, reason, now);
      for (const id of familyIds) {
        await this.deps.audit.record(
          {
            action,
            actor: { type: 'user', id: userId },
            target: { type: 'session', id },
            request: meta,
          },
          trx,
        );
      }
    });
    await this.deps.events.publish({ type: 'sessions.revoked', userId, familyIds });
  }

  async listSessions(ctx: UserContext): Promise<SessionListResponse> {
    const rows = await authRepository.listLiveTokens(this.db, ctx.userId, new Date());
    const byFamily = new Map<string, (typeof rows)[number]>();
    for (const r of rows) if (!byFamily.has(r.family_id)) byFamily.set(r.family_id, r); // newest first
    return {
      sessions: [...byFamily.values()].map((r) => ({
        id: r.family_id,
        createdAt: r.family_created_at.toISOString(),
        lastUsedAt: r.created_at.toISOString(),
        expiresAt: r.expires_at.toISOString(),
        userAgent: r.user_agent,
        ip: r.ip,
        current: r.family_id === ctx.sessionId,
      })),
    };
  }

  async revokeSession(ctx: UserContext, sessionId: string): Promise<void> {
    const live = await authRepository.familyLiveToken(this.db, sessionId, new Date());
    if (live?.user_id !== ctx.userId) throw AppError.notFound('Session not found');
    await this.revokeFamilies(
      ctx.userId,
      [sessionId],
      'session_revoked',
      ctx.meta,
      'auth.session_revoked',
    );
  }

  // ---------------------------------------------------------------- profile

  async me(ctx: UserContext): Promise<MeResponse> {
    const user = await authRepository.findUserById(this.db, ctx.userId);
    if (!user) throw sessionRevoked();
    const workspaces = await this.deps.listWorkspaces(ctx.userId);
    const last = user.last_workspace_id;
    return {
      user: toUser(user),
      workspaces,
      lastWorkspaceId: last && workspaces.some((w) => w.id === last) ? last : null,
    };
  }

  async setLastWorkspace(userId: string, workspaceId: string): Promise<void> {
    await authRepository.updateUser(this.db, userId, {
      last_workspace_id: workspaceId,
      updated_at: new Date(),
    });
  }

  /** Email of a user (for invite matching); undefined when the user no longer exists. */
  async findUser(userId: string): Promise<User | undefined> {
    const row = await authRepository.findUserById(this.db, userId);
    return row ? toUser(row) : undefined;
  }

  async findUserByEmail(email: string): Promise<User | undefined> {
    const row = await authRepository.findUserByEmail(this.db, email);
    return row ? toUser(row) : undefined;
  }

  // ---------------------------------------------------------------- email verification

  async verifyEmail(token: string, meta: RequestMeta): Promise<void> {
    const now = new Date();
    const userId = await withTransaction(this.db, async (trx) => {
      const row = await authRepository.findEmailTokenForUpdate(trx, sha256(token), 'verify_email');
      if (!row || row.used_at || row.expires_at.getTime() <= now.getTime()) return undefined;
      await authRepository.consumeEmailTokens(trx, row.user_id, 'verify_email', now);
      const user = await authRepository.findUserByIdForUpdate(trx, row.user_id);
      if (!user || user.disabled_at) return undefined;
      if (!user.email_verified_at) {
        await authRepository.updateUser(trx, user.id, { email_verified_at: now, updated_at: now });
      }
      await this.deps.audit.record(
        {
          action: 'auth.email_verified',
          actor: { type: 'user', id: user.id },
          target: { type: 'user', id: user.id },
          request: meta,
        },
        trx,
      );
      return user.id;
    });
    if (!userId) throw tokenInvalid();
    await this.deps.events.publish({ type: 'user.changed', userId });
  }

  /** Sends a fresh verification link; delivery failures are reported (the caller is known). */
  async resendVerification(ctx: UserContext): Promise<void> {
    const user = await authRepository.findUserById(this.db, ctx.userId);
    if (!user) throw sessionRevoked();
    if (user.email_verified_at) return;
    const now = new Date();
    const token = randomToken();
    await withTransaction(this.db, async (trx) => {
      await authRepository.consumeEmailTokens(trx, user.id, 'verify_email', now);
      await authRepository.insertEmailToken(trx, {
        id: ulid(),
        user_id: user.id,
        purpose: 'verify_email',
        token_hash: sha256(token),
        expires_at: new Date(now.getTime() + VERIFY_EMAIL_TTL_MS),
        created_at: now,
      });
    });
    try {
      await this.deps.mailer.send(
        mailTemplates.verifyEmail(user.email, this.link('/auth/verify-email', token)),
      );
    } catch (err) {
      this.deps.logger.error({ err }, 'verification email delivery failed');
      throw AppError.withReason(
        503,
        'SERVICE_UNAVAILABLE',
        'EMAIL_DELIVERY_FAILED',
        'The email could not be sent; try again later',
      );
    }
  }

  // ---------------------------------------------------------------- password reset / change

  /**
   * Always returns immediately: lookup, token creation and delivery run in the background,
   * so neither the response nor its timing depends on whether the account exists.
   */
  forgotPassword(email: string, meta: RequestMeta): void {
    this.deps.background.run('auth.password_reset_request', async () => {
      const user = await authRepository.findUserByEmail(this.db, email);
      if (!user || user.disabled_at) return;
      const now = new Date();
      const token = randomToken();
      await withTransaction(this.db, async (trx) => {
        await authRepository.consumeEmailTokens(trx, user.id, 'reset_password', now);
        await authRepository.insertEmailToken(trx, {
          id: ulid(),
          user_id: user.id,
          purpose: 'reset_password',
          token_hash: sha256(token),
          expires_at: new Date(now.getTime() + RESET_PASSWORD_TTL_MS),
          created_at: now,
        });
        await this.deps.audit.record(
          {
            action: 'auth.password_reset_requested',
            actor: { type: 'anonymous' },
            target: { type: 'user', id: user.id },
            request: meta,
          },
          trx,
        );
      });
      await this.deps.mailer.send(
        mailTemplates.resetPassword(user.email, this.link('/auth/reset-password', token)),
      );
    });
  }

  async resetPassword(token: string, password: string, meta: RequestMeta): Promise<void> {
    const passwordHash = await this.passwords.hash(password);
    const now = new Date();
    const userId = await withTransaction(this.db, async (trx) => {
      const row = await authRepository.findEmailTokenForUpdate(
        trx,
        sha256(token),
        'reset_password',
      );
      if (!row || row.used_at || row.expires_at.getTime() <= now.getTime()) return undefined;
      const user = await authRepository.findUserByIdForUpdate(trx, row.user_id);
      if (!user || user.disabled_at) return undefined;
      await authRepository.consumeEmailTokens(trx, user.id, 'reset_password', now);
      await authRepository.updateUser(trx, user.id, {
        password_hash: passwordHash,
        password_changed_at: now,
        // The reset link proved control of the mailbox.
        email_verified_at: user.email_verified_at ?? now,
        updated_at: now,
      });
      await authRepository.revokeUserFamilies(trx, user.id, 'password_reset', now);
      await this.deps.audit.record(
        {
          action: 'auth.password_reset',
          actor: { type: 'user', id: user.id },
          target: { type: 'user', id: user.id },
          request: meta,
        },
        trx,
      );
      return user.id;
    });
    if (!userId) throw tokenInvalid();
    await this.deps.events.publish({ type: 'sessions.revoked', userId, familyIds: 'all' });
  }

  /** Changes the password and revokes every other session (the current one stays signed in). */
  async changePassword(ctx: UserContext, input: ChangePasswordRequest): Promise<void> {
    const ok = await this.deps.credentials.verifyPassword(ctx.userId, input.currentPassword);
    if (!ok) {
      await this.deps.audit.record({
        action: 'auth.login_failed',
        actor: { type: 'user', id: ctx.userId },
        target: { type: 'user', id: ctx.userId },
        meta: { during: 'password_change' },
        request: ctx.meta,
      });
      throw AppError.withReason(
        403,
        'FORBIDDEN',
        'INVALID_CREDENTIALS',
        'Current password is incorrect',
      );
    }
    const passwordHash = await this.passwords.hash(input.newPassword);
    const now = new Date();
    const revoked = await withTransaction(this.db, async (trx) => {
      await authRepository.updateUser(trx, ctx.userId, {
        password_hash: passwordHash,
        password_changed_at: now,
        updated_at: now,
      });
      const families = await authRepository.revokeUserFamilies(
        trx,
        ctx.userId,
        'password_changed',
        now,
        ctx.sessionId,
      );
      await this.deps.audit.record(
        {
          action: 'auth.password_changed',
          actor: { type: 'user', id: ctx.userId },
          target: { type: 'user', id: ctx.userId },
          meta: { revokedSessions: families.length },
          request: ctx.meta,
        },
        trx,
      );
      return families;
    });
    if (revoked.length > 0) {
      await this.deps.events.publish({
        type: 'sessions.revoked',
        userId: ctx.userId,
        familyIds: revoked,
      });
    }
  }

  // ---------------------------------------------------------------- account state

  /** Disables an account: sign-in is refused, every session is revoked, caches evicted everywhere. */
  async disableUser(userId: string, meta: RequestMeta): Promise<void> {
    const now = new Date();
    await withTransaction(this.db, async (trx) => {
      await authRepository.updateUser(trx, userId, { disabled_at: now, updated_at: now });
      await authRepository.revokeUserFamilies(trx, userId, 'user_disabled', now);
      await this.deps.audit.record(
        {
          action: 'user.disabled',
          actor: { type: 'system' },
          target: { type: 'user', id: userId },
          request: meta,
        },
        trx,
      );
    });
    await this.deps.events.publish({ type: 'user.disabled', userId });
  }

  /** Cached (30 s) account state used by `authenticate`. Missing users count as disabled. */
  async userStatus(userId: string): Promise<CachedUser> {
    const cached = this.deps.cache.users.get(userId);
    if (cached) return cached;
    const user = await authRepository.findUserById(this.db, userId);
    const status: CachedUser = {
      disabled: user ? user.disabled_at !== null : true,
      emailVerified: Boolean(user?.email_verified_at),
    };
    this.deps.cache.users.set(userId, status);
    return status;
  }

  /** Cached (30 s) "is this session family still live for this user". */
  async sessionActive(userId: string, sessionId: string): Promise<boolean> {
    const cached = this.deps.cache.sessions.get(sessionId);
    if (cached) return cached.active && cached.userId === userId;
    const live = await authRepository.familyLiveToken(this.db, sessionId, new Date());
    const active = live?.user_id === userId;
    // Only live sessions are cached; a revoked family stays revoked, so re-checking is cheap.
    if (active) this.deps.cache.sessions.set(sessionId, { userId, active });
    return active;
  }

  // ---------------------------------------------------------------- invites (new accounts)

  hashPassword(password: string): Promise<string> {
    return this.passwords.hash(password);
  }

  /** Inserts a user whose email is already proven (invite acceptance). */
  async insertVerifiedUser(
    trx: Kysely<Database>,
    input: { email: string; displayName: string; passwordHash: string },
    now = new Date(),
  ): Promise<string> {
    const id = ulid();
    await authRepository.insertUser(trx, {
      id,
      email: input.email,
      password_hash: input.passwordHash,
      display_name: input.displayName,
      email_verified_at: now,
      password_changed_at: now,
      created_at: now,
      updated_at: now,
    });
    return id;
  }

  /** Marks a user's email verified (they accepted an invite sent to it). */
  async markEmailVerified(trx: Kysely<Database>, userId: string, now = new Date()): Promise<void> {
    const user = await authRepository.findUserById(trx, userId);
    if (user && !user.email_verified_at) {
      await authRepository.updateUser(trx, userId, { email_verified_at: now, updated_at: now });
    }
  }

  async publishUserChanged(userId: string): Promise<void> {
    await this.deps.events.publish({ type: 'user.changed', userId });
  }
}
