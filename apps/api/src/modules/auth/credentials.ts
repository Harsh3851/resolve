import type { Kysely } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { PasswordHasher } from '../../infra/security/passwords.js';
import { authRepository } from './repository.js';

/**
 * Password checks for other modules (re-authentication before destructive workspace
 * actions). Kept apart from AuthService so the workspaces module can depend on it without a
 * dependency cycle.
 */
export class CredentialsService {
  constructor(
    private readonly db: Kysely<Database>,
    readonly passwords: PasswordHasher,
  ) {}

  /** True when `password` is the user's current password (constant work for unknown users). */
  async verifyPassword(userId: string, password: string): Promise<boolean> {
    const user = await authRepository.findUserById(this.db, userId);
    if (!user || user.disabled_at) {
      await this.passwords.verifyDummy(password);
      return false;
    }
    return (await this.passwords.verify(user.password_hash, password)).ok;
  }
}
