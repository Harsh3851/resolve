# ADR-0001: Monorepo with npm workspaces

**Context.** API, web app, widget and E2E tests share request/response contracts. Separate
repos would duplicate schemas and drift. The team uses npm already; Nx/Turborepo add
tooling weight that a 4-package repo does not need yet.

**Decision.** One repository, npm workspaces: `packages/shared`, `apps/api`, `apps/web`,
`apps/widget` (Phase 7), `e2e`. `@resolve/shared` holds zod schemas and derived types,
compiled to ESM (`dist/`) and consumed by every app. Root scripts orchestrate
(`dev, lint, typecheck, test, build, e2e`); TypeScript 5.8 strict everywhere (the version
Angular 19 supports), ESLint flat config + Prettier at the root.

**Consequences.** One lockfile, atomic cross-package changes, one CI pipeline. Shared must be
built before dependants (root scripts do it). If build times grow, add Turborepo caching
without restructuring.
