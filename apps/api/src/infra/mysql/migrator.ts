import { Migrator, type Kysely, type Migration, type MigrationResult } from 'kysely';
import { runAsSystem } from '../tenancy/context.js';

export interface MigratorOptions {
  migrationTableName?: string;
  migrationLockTableName?: string;
}

export function createMigrator<DB>(
  db: Kysely<DB>,
  migrations: Readonly<Record<string, Migration>>,
  opts: MigratorOptions = {},
): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: () => Promise.resolve({ ...migrations }) },
    ...opts,
  });
}

export class MigrationFailedError extends Error {
  constructor(
    readonly results: readonly MigrationResult[],
    cause: unknown,
  ) {
    super('Migration failed', { cause });
    this.name = 'MigrationFailedError';
  }
}

function unwrap(outcome: { error?: unknown; results?: MigrationResult[] }): MigrationResult[] {
  const results = outcome.results ?? [];
  if (outcome.error !== undefined) throw new MigrationFailedError(results, outcome.error);
  return results;
}

// Migrations are DDL across every tenant, so they run in an explicit system scope.
export async function migrateToLatest(migrator: Migrator): Promise<MigrationResult[]> {
  return unwrap(await runAsSystem('migrations', () => migrator.migrateToLatest()));
}

export async function migrateDown(migrator: Migrator): Promise<MigrationResult[]> {
  return unwrap(await runAsSystem('migrations', () => migrator.migrateDown()));
}

export function listMigrations(migrator: Migrator): ReturnType<Migrator['getMigrations']> {
  return runAsSystem('migrations', () => migrator.getMigrations());
}
