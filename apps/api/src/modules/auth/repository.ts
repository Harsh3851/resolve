import type { Insertable, Kysely, Selectable, Updateable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type {
  EmailTokenPurpose,
  EmailTokensTable,
  RefreshTokensTable,
  RevokeReason,
  UsersTable,
} from '../../infra/mysql/schema.js';

export type UserRow = Selectable<UsersTable>;
export type RefreshTokenRow = Selectable<RefreshTokensTable>;
export type EmailTokenRow = Selectable<EmailTokensTable>;

/**
 * Global (non-tenant) identity tables: users, refresh_tokens, email_tokens. Every method takes
 * the executor so callers can run it inside a transaction.
 */
export const authRepository = {
  findUserByEmail(db: Kysely<Database>, email: string): Promise<UserRow | undefined> {
    return db.selectFrom('users').selectAll().where('email', '=', email).executeTakeFirst();
  },

  findUserById(db: Kysely<Database>, id: string): Promise<UserRow | undefined> {
    return db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
  },

  findUserByIdForUpdate(db: Kysely<Database>, id: string): Promise<UserRow | undefined> {
    return db.selectFrom('users').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
  },

  async insertUser(db: Kysely<Database>, row: Insertable<UsersTable>): Promise<void> {
    await db.insertInto('users').values(row).execute();
  },

  async updateUser(db: Kysely<Database>, id: string, patch: Updateable<UsersTable>): Promise<void> {
    await db.updateTable('users').set(patch).where('id', '=', id).execute();
  },

  async insertRefreshToken(
    db: Kysely<Database>,
    row: Insertable<RefreshTokensTable>,
  ): Promise<void> {
    await db.insertInto('refresh_tokens').values(row).execute();
  },

  /** Locks the token row for the rotation transaction (SELECT ... FOR UPDATE). */
  findRefreshTokenForUpdate(
    db: Kysely<Database>,
    tokenHash: Buffer,
  ): Promise<RefreshTokenRow | undefined> {
    return db
      .selectFrom('refresh_tokens')
      .selectAll()
      .where('token_hash', '=', tokenHash)
      .forUpdate()
      .executeTakeFirst();
  },

  findRefreshToken(db: Kysely<Database>, tokenHash: Buffer): Promise<RefreshTokenRow | undefined> {
    return db
      .selectFrom('refresh_tokens')
      .selectAll()
      .where('token_hash', '=', tokenHash)
      .executeTakeFirst();
  },

  async revokeToken(
    db: Kysely<Database>,
    id: string,
    reason: RevokeReason,
    now: Date,
  ): Promise<void> {
    await db
      .updateTable('refresh_tokens')
      .set({ revoked_at: now, revoke_reason: reason })
      .where('id', '=', id)
      .where('revoked_at', 'is', null)
      .execute();
  },

  /** Revokes every live token of a family; returns how many were revoked. */
  async revokeFamily(
    db: Kysely<Database>,
    familyId: string,
    reason: RevokeReason,
    now: Date,
  ): Promise<number> {
    const r = await db
      .updateTable('refresh_tokens')
      .set({ revoked_at: now, revoke_reason: reason })
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return Number(r.numUpdatedRows);
  },

  /** Revokes every live token of a user (optionally keeping one family); returns the families hit. */
  async revokeUserFamilies(
    db: Kysely<Database>,
    userId: string,
    reason: RevokeReason,
    now: Date,
    exceptFamilyId?: string,
  ): Promise<string[]> {
    let select = db
      .selectFrom('refresh_tokens')
      .select('family_id')
      .distinct()
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null);
    if (exceptFamilyId) select = select.where('family_id', '!=', exceptFamilyId);
    const families = (await select.execute()).map((r) => r.family_id);
    if (families.length === 0) return [];
    let update = db
      .updateTable('refresh_tokens')
      .set({ revoked_at: now, revoke_reason: reason })
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null);
    if (exceptFamilyId) update = update.where('family_id', '!=', exceptFamilyId);
    await update.execute();
    return families;
  },

  /** Live tokens of a user (at most a couple per family), newest first. */
  async listLiveTokens(
    db: Kysely<Database>,
    userId: string,
    now: Date,
  ): Promise<RefreshTokenRow[]> {
    return db
      .selectFrom('refresh_tokens')
      .selectAll()
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .orderBy('id', 'desc')
      .execute();
  },

  /** A family is active while it has a live, unexpired token. */
  async familyLiveToken(
    db: Kysely<Database>,
    familyId: string,
    now: Date,
  ): Promise<{ user_id: string } | undefined> {
    return db
      .selectFrom('refresh_tokens')
      .select('user_id')
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .where('expires_at', '>', now)
      .limit(1)
      .executeTakeFirst();
  },

  async insertEmailToken(db: Kysely<Database>, row: Insertable<EmailTokensTable>): Promise<void> {
    await db.insertInto('email_tokens').values(row).execute();
  },

  findEmailToken(
    db: Kysely<Database>,
    tokenHash: Buffer,
    purpose: EmailTokenPurpose,
  ): Promise<EmailTokenRow | undefined> {
    return db
      .selectFrom('email_tokens')
      .selectAll()
      .where('token_hash', '=', tokenHash)
      .where('purpose', '=', purpose)
      .executeTakeFirst();
  },

  async countLiveEmailTokens(
    db: Kysely<Database>,
    userId: string,
    purpose: EmailTokenPurpose,
    now: Date,
  ): Promise<number> {
    const r = await db
      .selectFrom('email_tokens')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('user_id', '=', userId)
      .where('purpose', '=', purpose)
      .where('used_at', 'is', null)
      .where('expires_at', '>', now)
      .executeTakeFirst();
    return Number(r?.n ?? 0);
  },

  async deleteEmailToken(db: Kysely<Database>, id: string): Promise<void> {
    await db.deleteFrom('email_tokens').where('id', '=', id).execute();
  },

  findEmailTokenForUpdate(
    db: Kysely<Database>,
    tokenHash: Buffer,
    purpose: EmailTokenPurpose,
  ): Promise<EmailTokenRow | undefined> {
    return db
      .selectFrom('email_tokens')
      .selectAll()
      .where('token_hash', '=', tokenHash)
      .where('purpose', '=', purpose)
      .forUpdate()
      .executeTakeFirst();
  },

  /** Marks every unused token of that purpose as used (a new link supersedes older ones). */
  async consumeEmailTokens(
    db: Kysely<Database>,
    userId: string,
    purpose: EmailTokenPurpose,
    now: Date,
  ): Promise<void> {
    await db
      .updateTable('email_tokens')
      .set({ used_at: now })
      .where('user_id', '=', userId)
      .where('purpose', '=', purpose)
      .where('used_at', 'is', null)
      .execute();
  },
};
