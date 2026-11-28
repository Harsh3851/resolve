import { Migrator, type Kysely, type Migration, type MigrationResult } from 'kysely';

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

export async function migrateToLatest(migrator: Migrator): Promise<MigrationResult[]> {
  return unwrap(await migrator.migrateToLatest());
}

export async function migrateDown(migrator: Migrator): Promise<MigrationResult[]> {
  return unwrap(await migrator.migrateDown());
}
