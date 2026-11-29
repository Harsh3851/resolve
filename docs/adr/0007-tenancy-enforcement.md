# ADR-0007: Tenancy enforcement in depth

Status: Accepted; amended 28-11-2026 (Phase 0 review H2, H4, M12; Phase 0 re-review N2, N3, N4, N5, N9).

**Context.** Cross-tenant leakage is the highest-impact failure for a multi-tenant SaaS.
Middleware alone fails when a developer writes a query without the tenant filter, and a
"`workspaceId` is present" check is not enough: `{ workspaceId: { $in: [A, B] } }`, a typo'd
key that Mongoose silently strips, an aggregation `$lookup`, or a raw driver/SQL call all
escape it.

**Decision.** Layers, the runtime guards implemented in Phase 0:

1. Middleware: `authenticate -> resolveTenant(:workspaceId) -> authorize(permission)`;
   non-members and soft-deleted workspaces get 404; disabled users get 401.
   `resolveTenant` enters the scope.
2. Scope context (`infra/tenancy/context.ts`): `AsyncLocalStorage` with
   `{ kind: 'tenant', workspaceId, userId?, requestId? }` or `{ kind: 'system', reason }`;
   `runInTenant` (request pipeline, job runner) and `runAsSystem(reason, fn, { requestId? })`.
   `runAsSystem` may only be imported in `apps/api/src/infra/**` and files named
   `system-repository.ts` (ESLint). Every call goes through a configurable auditor (pino at
   info: reason, caller file:line, requestId, outer workspace) registered at boot by `main.ts`
   and the migrate script. Lookups needed before a workspace is known use
   `resolveThenEnterTenant(reason, lookup, fn)` (`infra/tenancy/system-lookup.ts`): a minimal
   system-scope lookup (for example the workspace of an API-key hash), then `fn` runs in that
   tenant's scope, so system scope never spreads into request handlers.
3. Repositories are constructed from a `TenantContext` (`repos.forTenant(ctx)`); all methods
   inject the scope; no method accepts raw filters.
4. Mongoose runtime guard (global plugin): `strictQuery`/`strict: 'throw'`. Every schema with a
   `workspaceId` path requires top-level strict equality `filter.workspaceId === scope.workspaceId`
   (string, never an operator) on every query op, `insertMany`, `bulkWrite` (each op), `save`
   and `aggregate`. Tenant schemas get `shardKey: { workspaceId: 1 }`, so document `save()`,
   `doc.updateOne()` and `doc.deleteOne()` include the loaded `workspaceId` in their filter: a
   hydrated document with a foreign `_id` matches nothing (`DocumentNotFoundError`) and own
   documents work. Aggregate must start with that `$match`, or with an Atlas `$vectorSearch`
   whose `filter.workspaceId` strictly equals the scope, or a `$search` whose `compound.filter`
   contains `{ equals: { path: 'workspaceId', value: <scope> } }`; `$lookup`/`$unionWith`/
   `$graphLookup` need a sub-pipeline (or `restrictSearchWithMatch`) carrying the equality;
   `$facet` and nested pipelines are walked; `$out`/`$merge` are rejected. Updates may not
   change `workspaceId`. `estimatedDocumentCount` and `watch` are banned. Schemas without
   `workspaceId` must be registered as system schemas or model compilation throws.
5. Kysely runtime guard (`TenantGuardPlugin`, `transformQuery`): every table classified
   (`tenant` + scope column, or `global`), unknown tables throw. In tenant scope every
   select/update/delete/insert node, including subqueries and joins, needs a top-level AND-ed
   `<table>.workspace_id = <scope>` per tenant table; OR, IN lists and missing predicates
   throw; inserts carry the scope in every row; updates cannot change `workspace_id`; raw SQL
   throws; CTE names equal to a registered table name are rejected (a shadowing CTE would
   otherwise disable the check). Without a scope, tenant tables and raw SQL throw. System scope bypasses.
6. Lint: `mongodb` imports and `.collection` / `.db` access (dot, computed `m['collection']`
   and destructuring `const { collection } = m`) are banned in `apps/api/src` outside
   `src/infra/**`; `runAsSystem` imports are allow-listed as above; models and table access only in `repository.ts` files.
7. Cross-instance revocation: `membership.changed`, `user.disabled`, `workspace.deleted`
   system events on the events change stream evict caches and close SSE streams on every
   instance (effective within ~1 s; 30 s cache TTL worst case).

All tenant-collection indexes lead with `workspaceId` (`jobs`, `counters` are system
collections). RAG retrieval, caches and SSE channels are keyed by workspace first.

**Consequences.** Some verbosity (populate must carry the scope explicitly, or it fails
closed; projections that drop `workspaceId` make document writes fail closed). Phase 0 ships one negative test per bypass vector
(operator filters, typo'd keys, foreign scope, no scope, insertMany, bulkWrite, distinct,
aggregate with `$lookup`/`$unionWith`/`$graphLookup`/`$facet`/`$out`, Kysely OR/IN/missing
join predicate/subquery/raw SQL/foreign insert/unknown table/shadowing CTE, hydrated foreign
`_id` save, own-document `deleteOne`, `runAsSystem` import outside the allow-list); every module adds its own
foreign-tenant tests.
