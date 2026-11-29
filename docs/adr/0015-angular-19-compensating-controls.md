# ADR-0015: Stay on Angular 19.2 with compensating controls

Status: Accepted (28-11-2026, Phase 0 review H3); amended 28-11-2026 (Phase 0 re-review N1).
Supersedes nothing; ADR-0001's TypeScript 5.8 pin stays because it follows from this decision.
Risk acceptance approved by Harsh Shukla (product owner); exception owner: frontend lead.

**Context.** Angular 19 is past its LTS window. The latest 19.x (core/common/compiler/router
19.2.25, CLI/devkit 19.2.27, Material 19.2.19, all already installed) carries advisories that
are fixed only in 20.x/21.x. Staying on 19 is a product decision (team skills and the hiring
profile the product is built for), so we accept the residual risk and reduce it as far as
possible.

Production advisories (`npm audit --omit=dev`, 28-11-2026):

| Advisory                                                      | Severity             | Affected feature                                         | Applies to Resolve?                                                                              | Control                                                                                                          |
| ------------------------------------------------------------- | -------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| GHSA-48r7-hpm6-gfxm                                           | high                 | `formatDate` / DatePipe OOM with crafted formats         | Only with untrusted format strings                                                               | ESLint bans `formatDate`; DatePipe formats must be constants (review)                                            |
| GHSA-39pv-4j6c-2g6v, GHSA-jhpw-976m-542j, GHSA-p297-fm68-3q8c | high, high, moderate | HttpTransferCache (SSR)                                  | No: CSR only                                                                                     | ESLint bans hydration/transfer-cache APIs and SSR packages                                                       |
| GHSA-rgjc-h3x7-9mwg                                           | high                 | Client hydration                                         | No: CSR only                                                                                     | Same lint bans                                                                                                   |
| GHSA-ff3f-86qr-9cv3                                           | high                 | Router under SSR                                         | No: CSR only                                                                                     | Same lint bans                                                                                                   |
| GHSA-62vg-58rm-qff7                                           | high                 | Router DoS with unmatched empty-path named-outlet routes | Only if such routes are declared                                                                 | Route-config review rule; wildcard route redirects. Impact: the visitor's own tab                                |
| GHSA-jj27-h5hq-8x99                                           | high                 | i18n event-handler attribute XSS                         | No i18n in use                                                                                   | CSP without inline scripts + Trusted Types                                                                       |
| GHSA-58w9-8g37-x9v5, GHSA-hh8m-fm6v-7cvg                      | moderate             | Sanitisation bypass (two-way binding, host bindings)     | Possible in app code                                                                             | CSP + Trusted Types block script execution from injected markup; lint bans sanitiser bypasses and raw HTML sinks |
| GHSA-jfgx-762w-99vr                                           | moderate             | Angular XSRF interceptor token leak                      | No `XSRF-TOKEN` cookie exists; our CSRF cookie is `__Host-rs_csrf` sent manually on refresh only | ESLint bans `withXsrfConfiguration` / `HttpClientXsrfModule`                                                     |

**Decision.**

1. Angular stays on the latest 19.2.x; `^19.2.x` ranges keep patch releases flowing.
2. Browser enforcement from ONE source, `deploy/nginx/security-headers.conf`, served on every
   topology (ADR-0016): in production Cloudflare Pages serves `apps/web/public/_headers`,
   generated from the snippet by `scripts/gen-pages-headers.mjs`; self-hosted, nginx includes
   the snippet in every static location. `scripts/check-headers.mjs` (in `npm run lint`) fails
   when `_headers` drifts from the snippet or an nginx static location lacks it. Policy: strict CSP with no inline scripts
   or eval (`script-src 'self'` only; critical-CSS inlining, which emits an inline `onload`
   handler, is disabled in `angular.json`), `object-src 'none'`, `frame-ancestors 'none'`, and **Trusted Types**
   (`require-trusted-types-for 'script'; trusted-types angular angular#bundler`). Verified
   against the production build in headless Chromium. The only report is zod's
   `new Function("")` feature probe, which zod catches before falling back to its non-eval
   path. The web app can silence it with `z.config({ jitless: true })` (Phase 1 follow-up).
3. Lint (`eslint.config.mjs`, apps/web): ban `formatDate`, Angular XSRF configuration,
   hydration/transfer-cache APIs, `@angular/ssr`, `@angular/platform-server`,
   `bypassSecurityTrust*`, `innerHTML`/`outerHTML` assignment, `insertAdjacentHTML` and
   `document.write`. Tests: `apps/api/test/unit/lint-guards.test.ts`.
4. Supply chain: `.npmrc` no longer disables audit. CI runs `scripts/audit-gate.mjs`
   (`npm audit --omit=dev --audit-level=high`, **blocking**). Exceptions live in
   `audit-exceptions.json`, each with a reason, control, owner and an expiry date
   (28-02-2027); expired or unknown advisories fail the build. A non-blocking full-tree audit
   report runs alongside it. Dev tooling with critical advisories was upgraded: vitest
   3.2 to 5.1 (which drops tinypool), plus root `overrides` for piscina 4.9.4, pacote 21.5
   (tar 7), webpack-dev-middleware 7.4.6, http-proxy-middleware 3.0.11, postcss 8.5.34,
   vite 6.4.6 and serialize-javascript 7.1. The full tree now has 0 critical advisories; its
   only high advisories are the four Angular packages above.

**Consequences.** These controls only hold where the headers are actually served, which is why
the `_headers` sync check is part of lint and the header/CSP E2E runs against the Pages
preview at the first staging deploy. Residual risk: an XSS sanitiser bypass in Angular 19 can still inject
markup. It cannot execute script under the enforced CSP and Trusted Types, but CSS and
markup injection (for example phishing UI) remain possible. SSR, hydration and i18n stay off
the table while on 19. Revisit before each exception expires: re-run the gate, re-check the
advisories, and decide whether to move to a supported major (the Phase 9 gate requires this
review).
