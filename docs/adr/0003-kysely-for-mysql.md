# ADR-0003: Kysely for MySQL access and migrations

Status: Accepted; amended 28-11-2026 (Phase 0 review L6, H4).

**Context.** Candidates: Kysely, Knex, Drizzle. Needs: strict TypeScript inference, SQL-level
control (locking reads for refresh-token rotation, `ON DUPLICATE KEY UPDATE` for quota
counters), a repository layer that can enforce tenant scoping, reliable migrations.

**Decision.** Kysely (`MysqlDialect` over `mysql2` pool) with the built-in `Migrator`. The
schema type `Database` in `infra/mysql/db.ts` is maintained by hand next to each migration.
Migrations are TypeScript modules registered in an explicit ordered registry
(`infra/mysql/migrations/index.ts`, keys `YYYYMMDDHHmm_name`), each with `up` and `down`.
Run with `npm run db:migrate -- latest|down|status` (source) or
`node dist/scripts/migrate.js latest` (images). Migrations run under a system tenancy scope.

- Knex: mature but weakly typed results; types are bolted on.
- Drizzle: good types, but its migration flow is codegen/diff-driven (drizzle-kit), and
  its MySQL feature coverage and query semantics change more often; we prefer reviewed,
  hand-written migrations.
- Kysely: query builder that is SQL with types, no codegen required, transactions and
  `forUpdate()` first-class, small runtime, migrator built in, and a plugin API
  (`transformQuery`) used for the runtime tenant guard (ADR-0007).

Migration rules: MySQL DDL is not transactional, so each migration contains **one DDL
statement**, or only idempotent DDL (`IF [NOT] EXISTS`), so a failed migration can be re-run
safely. Column conventions are in ARCHITECTURE 3.1.

**Consequences.** No ORM features (relations, identity map): repositories write explicit
queries, which is what tenant scoping needs anyway. Running migrations does **not** prove the
hand-written `Database` interface matches the schema; Phase 2 adds a CI check that compares
`kysely-codegen` output for `resolve_test` with `Database`. The explicit registry works
identically under tsx and compiled `dist/`.
