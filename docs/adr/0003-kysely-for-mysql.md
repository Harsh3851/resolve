# ADR-0003: Kysely for MySQL access and migrations

**Context.** Candidates: Kysely, Knex, Drizzle. Needs: strict TypeScript inference, SQL-level
control (locking reads for refresh-token rotation, `ON DUPLICATE KEY UPDATE` for quota
counters), a repository layer that can enforce tenant scoping, reliable migrations.

**Decision.** Kysely (`MysqlDialect` over `mysql2` pool) with the built-in `Migrator`. The
schema type `Database` in `infra/mysql/db.ts` is maintained by hand next to each migration.
Migrations are TypeScript modules registered in an explicit ordered registry
(`infra/mysql/migrations/index.ts`, keys `YYYYMMDDHHmm_name`), each with `up` and `down`.
Run with `npm run db:migrate -- latest|down|status`.

- Knex: mature but weakly typed results; types are bolted on.
- Drizzle: good types, but its migration flow is codegen/diff-driven (drizzle-kit), and
  its MySQL feature coverage and query semantics change more often; we prefer reviewed,
  hand-written migrations.
- Kysely: query builder that is SQL with types, no codegen required, transactions and
  `forUpdate()` first-class, small runtime, migrator built in.

**Consequences.** No ORM features (relations, identity map): repositories write explicit
queries, which is what tenant scoping needs anyway. The `Database` interface must be kept in
sync with migrations; integration tests run all migrations against `resolve_test` and catch
drift. The explicit registry works identically under tsx and compiled `dist/`.
