# ADR-0007: Tenancy enforcement in depth

**Context.** Cross-tenant leakage is the highest-impact failure for a multi-tenant SaaS.
Middleware alone fails when a developer writes a query without the tenant filter.

**Decision.** Three layers:

1. Middleware: `authenticate -> resolveTenant(:workspaceId) -> authorize(permission)`;
   non-members get 404. Produces a `TenantContext` with a branded `WorkspaceId`.
2. Repositories are constructed from a `TenantContext` (`repos.forTenant(ctx)`); all methods
   inject the scope; no method accepts raw filters. Models/Kysely tables are importable only
   in `repository.ts` files (ESLint `no-restricted-imports`).
3. A Mongoose plugin rejects any query/aggregate/update/delete without `workspaceId`.
   Cross-tenant system jobs use a separate, audited `SystemRepository`.
   All indexes lead with `workspaceId`. RAG retrieval, caches and SSE channels are keyed by
   workspace first.

**Consequences.** Slight verbosity; every module ships negative tests (foreign-tenant id ->
404, body `workspaceId` ignored, plugin throws on unscoped query).
