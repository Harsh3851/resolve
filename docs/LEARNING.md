# Learning notes

What each phase built and why, written to be read before touching the code or before an
interview about it. Newest phase last.

## Phase 2: What & why (web auth, sessions and workspaces)

### The login and refresh flow, end to end

1. **Sign in** (`apps/web/src/app/features/auth/login.page.ts`). The form posts to
   `POST /api/v1/auth/login` through `AuthApi.login` (`core/identity/auth-api.ts`). The API
   answers with `{ accessToken, expiresIn, user }` and sets two cookies:
   - `__Secure-rs_rt`: the opaque refresh token. httpOnly, Secure, SameSite=Strict,
     `Path=/api/v1/auth`, so JavaScript can never read it and the browser only sends it to the
     auth routes.
   - `__Host-rs_csrf`: a readable CSRF value bound to the refresh family (ADR-0006).
2. **Access token in memory only** (`core/auth/session-tokens.ts`). `AuthService.startSession`
   stores the JWT in `SessionTokens`, a plain field, not localStorage or sessionStorage. An XSS
   payload cannot steal it from disk, and it dies with the tab. `AuthService.loadMe` then calls
   `GET /auth/me` for the user, their workspaces and `lastWorkspaceId`.
3. **Every API call** goes through `core/auth/auth.interceptor.ts`:
   - public routes (login, signup, verify, forgot/reset, invite preview/accept-new) are sent
     as-is, and their 401 means "wrong password", not "expired session";
   - `/auth/refresh` and `/auth/logout` get `X-CSRF-Token` copied from the readable cookie
     (double submit) and never a bearer token;
   - everything else waits for any refresh in flight, then gets `Authorization: Bearer <token>`.
4. **Silent refresh on 401**. When a bearer request fails with 401 the interceptor calls
   `SessionTokens.refresh()`. That method is **single-flight**: the first caller starts
   `POST /auth/refresh` and every concurrent caller awaits the same promise, so five parallel
   401s rotate the refresh token once, not five times (five rotations would look like token
   reuse to the server and revoke the whole family). Each failed request is retried once with
   the new token. A request that sent an older token while another request already refreshed
   just retries with the current token, without a second refresh.
5. **Proactive refresh**. `AuthService.applyToken` schedules a refresh one minute before the
   15-minute access token expires (only while the tab is visible), so most requests never see
   a 401 at all.
6. **Reload restores the session** (`AuthService.ensureRestored`, called by the route guards).
   With no CSRF cookie there is no refresh family in this browser, so the app goes straight
   to "signed out" without a network call. Otherwise it refreshes, then loads `/auth/me`.
7. **When the refresh fails** (revoked, reused, expired, CSRF mismatch) `SessionTokens` calls
   the registered `onLost` handler: `AuthService.sessionLost` clears all state and routes to
   `/auth/login?reason=expired&returnUrl=...`.
8. **Sign out** posts `/auth/logout` (cookie route, CSRF header), clears memory and tells other
   tabs over a `BroadcastChannel('rs-auth')` so they sign out too. "Sign out everywhere" calls
   the bearer route `/auth/logout-all` first.

Guards (`core/identity/guards.ts`) sit on the routes: `authGuard` on the shell (and sends people
without any workspace to `/workspaces/new`), `guestGuard` on sign-in/sign-up, `permissionGuard`
reading `data.permission` against `ROLE_PERMISSIONS` from `packages/shared`, and
`verifiedEmailGuard` on invitations. `core/auth/lazy-guard.ts` loads them on first use, so the
route table in the initial bundle stays free of zod and HTTP code.

### Email-link tokens

Verification, reset and invite links carry the token in the URL **fragment**
(`/auth/verify-email#token=...`). Browsers never send fragments to servers or in `Referer`
headers, so tokens cannot leak into access logs. `features/auth/fragment-token.ts` reads the
token and immediately replaces the URL without it, so it is not left in history. While an
invitee signs in, `PendingInvite` keeps the token in memory, never in a query string or storage.

### Key decisions

- **Contracts drive the client.** `core/identity/endpoints.ts` builds every URL from
  `CONTRACTS` in `packages/shared`, and every response is parsed with the shared zod schema in
  `ApiClient`. A backend path or shape change breaks the build or a parse, not production.
- **Errors carry a reason.** `core/api/app-error.ts` maps `code` and the optional `reason`
  (`INVALID_CREDENTIALS`, `LAST_OWNER`, `SLUG_TAKEN`, ...) to precise copy, reads `Retry-After`
  for rate limits, and `ui/forms/server-errors.ts` puts validation `details` on the right form
  fields. The map is `Partial` on purpose: reasons added by later phases fall back to the code
  message instead of breaking the build.
- **The UI mirrors RBAC, the API enforces it.** Members, invitations and the settings nav use
  `canChangeRole`, `canRemoveMember` and `canAssignRole` from `packages/shared` to show only
  allowed controls. Server errors are still handled, because the UI can be stale.
- **Optimistic UI only where it is safe.** Role changes, removals and revocations update the
  list only after the API confirms; on failure the list reloads. Nothing security-relevant
  pretends to succeed.
- **Bundle budget.** Auth state, guards and zod live in lazy chunks. The initial bundle keeps
  only the interceptor and the token holder (370 kB raw, warning at 400 kB).
- **E2E against the real stack.** Playwright starts its own API (port 3210, migrations first,
  MySQL `resolve_test_web`, a private Mongo on 27218) and web dev server (4210), with an outbox
  file for mail. Each test sends its own
  `X-Forwarded-For` (`TRUST_PROXY=true` in the e2e API only), so per-IP auth limits do not
  couple unrelated tests.

### Interview questions

1. **Why keep the access token in memory instead of localStorage?** localStorage is readable by
   any script on the origin, so one XSS bug leaks a token that works until it expires. In memory
   the token disappears with the tab and lives at most 15 minutes. The long-lived credential is
   the refresh token, and it sits in an httpOnly cookie JavaScript cannot read.
2. **The refresh cookie is SameSite=Strict. Why also a CSRF token?** Defence in depth.
   SameSite depends on the browser getting the site boundary right (and same-site subdomains
   are still "same site"). The server also checks the `Origin` allowlist and requires
   `X-CSRF-Token` to equal the readable cookie, and that value is an HMAC of the refresh family,
   so an attacker who cannot read our cookies cannot forge it.
3. **What goes wrong without a single-flight refresh?** Each concurrent 401 would rotate the
   refresh token. The second rotation presents a token that was just replaced, which the server
   treats as reuse (a stolen token) and revokes the whole family, signing the user out. Sharing
   one promise turns N failures into one rotation and N retries.
4. **How do you stop a retry loop?** The interceptor retries each request at most once, and the
   retry is outside the `catchError` that triggered it. If the refresh itself fails, the token
   holder reports the session as lost and the original 401 propagates. Public routes never
   trigger a refresh, so a wrong password cannot start one.
5. **Why put email-link tokens in the fragment?** The fragment is never sent to the server or in
   `Referer`, so proxies, CDNs and access logs never see it. The page reads it, strips it from
   the address bar, and posts it once in a request body.
