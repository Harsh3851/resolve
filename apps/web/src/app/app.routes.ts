import { type Routes, type UrlMatchResult, type UrlSegment } from '@angular/router';
import { lazyGuard, lazySignedOutMatch } from './core/auth/lazy-guard';
import { DEV_ROUTES } from './dev-routes';

const auth = lazyGuard('auth');
const guest = lazyGuard('guest');
const permission = lazyGuard('permission');
const verified = lazyGuard('verified');
const signedOutMatch = lazySignedOutMatch();

/**
 * First path segments of the pages inside the app shell. A signed-out visitor on one of these is
 * sent to sign in (and back afterwards); on anything else they get the public 404 instead.
 */
export const SHELL_PREFIXES: ReadonlySet<string> = new Set([
  'inbox',
  'tickets',
  'knowledge',
  'analytics',
  'workspaces',
  'settings',
  'design-system',
]);

/** Matches a path that is not an app page (used for the signed-out 404). */
export function unknownPublicPath(segments: UrlSegment[]): UrlMatchResult | null {
  const first = segments[0]?.path;
  if (first === undefined || SHELL_PREFIXES.has(first)) return null;
  return { consumed: segments };
}

/**
 * Every feature is lazy-loaded. Auth pages (paths match the links in emails: /auth/...,
 * /invite) use their own layout; everything else needs a session and renders in the shell,
 * whose wildcard child is the 404 page.
 */
export const routes: Routes = [
  // Signed-out visitors get the landing page; everyone else falls through to the inbox.
  {
    path: '',
    pathMatch: 'full',
    canMatch: [signedOutMatch],
    title: 'The AI support desk that shows its work',
    loadComponent: () =>
      import('./features/landing/landing.page').then((m) => m.LandingPageComponent),
  },
  { path: '', pathMatch: 'full', redirectTo: 'inbox' },
  // Phase 1 paths.
  { path: 'login', redirectTo: 'auth/login' },
  { path: 'signup', redirectTo: 'auth/signup' },
  { path: 'forgot-password', redirectTo: 'auth/forgot-password' },
  {
    path: 'auth',
    loadComponent: () =>
      import('./features/auth/auth-layout.component').then((m) => m.AuthLayoutComponent),
    children: [
      { path: '', pathMatch: 'full', redirectTo: 'login' },
      {
        path: 'login',
        title: 'Sign in',
        canActivate: [guest],
        loadComponent: () => import('./features/auth/login.page').then((m) => m.LoginPageComponent),
      },
      {
        path: 'signup',
        title: 'Create your account',
        canActivate: [guest],
        loadComponent: () =>
          import('./features/auth/signup.page').then((m) => m.SignupPageComponent),
      },
      {
        path: 'forgot-password',
        title: 'Reset your password',
        loadComponent: () =>
          import('./features/auth/forgot-password.page').then((m) => m.ForgotPasswordPageComponent),
      },
      {
        path: 'reset-password',
        title: 'Choose a new password',
        loadComponent: () =>
          import('./features/auth/reset-password.page').then((m) => m.ResetPasswordPageComponent),
      },
      {
        path: 'verify-email',
        title: 'Confirm your email',
        loadComponent: () =>
          import('./features/auth/verify-email.page').then((m) => m.VerifyEmailPageComponent),
      },
    ],
  },
  {
    // Live demo: opens a temporary seeded workspace (behind a flag until the backend exists).
    path: 'demo',
    loadComponent: () =>
      import('./features/auth/auth-layout.component').then((m) => m.AuthLayoutComponent),
    children: [
      {
        path: '',
        title: 'Live demo',
        loadComponent: () =>
          import('./features/demo/demo-start.page').then((m) => m.DemoStartPageComponent),
      },
    ],
  },
  {
    // CSAT survey from the resolution email (public, no login; the token is in the fragment).
    path: 'csat',
    loadComponent: () =>
      import('./features/auth/auth-layout.component').then((m) => m.AuthLayoutComponent),
    children: [
      {
        path: '',
        title: 'Rate your support',
        loadComponent: () => import('./features/csat/csat.page').then((m) => m.CsatPageComponent),
      },
    ],
  },
  {
    path: 'invite',
    loadComponent: () =>
      import('./features/auth/auth-layout.component').then((m) => m.AuthLayoutComponent),
    children: [
      {
        path: '',
        title: 'Accept invitation',
        loadComponent: () =>
          import('./features/invite/accept-invite.page').then((m) => m.AcceptInvitePageComponent),
      },
    ],
  },
  // Legal pages: public, for everyone (outside the auth guard).
  {
    path: 'privacy',
    title: 'Privacy notice',
    loadComponent: () =>
      import('./features/legal/privacy.page').then((m) => m.PrivacyPageComponent),
  },
  {
    path: 'terms',
    title: 'Terms of service',
    loadComponent: () => import('./features/legal/terms.page').then((m) => m.TermsPageComponent),
  },
  {
    // Signed out on a path that is no app page: a public 404 rather than the sign-in page.
    matcher: unknownPublicPath,
    canMatch: [signedOutMatch],
    title: 'Page not found',
    loadComponent: () =>
      import('./features/legal/public-not-found.page').then((m) => m.PublicNotFoundPageComponent),
  },
  {
    path: '',
    canActivate: [auth],
    // Also between pages of the shell: canActivate on the parent does not run again when only
    // the child changes, so someone with no workspace left could walk from their account page
    // to pages that need one. The check reads state already in memory (no request).
    canActivateChild: [auth],
    loadComponent: () => import('./shell/shell.component').then((m) => m.ShellComponent),
    children: [
      {
        path: 'inbox',
        title: 'Inbox',
        loadComponent: () =>
          import('./features/inbox/inbox.page').then((m) => m.InboxPageComponent),
      },
      {
        path: 'inbox/deleted',
        title: 'Deleted tickets',
        data: { permission: 'tickets.delete' },
        canActivate: [permission],
        loadComponent: () =>
          import('./features/inbox/trash.page').then((m) => m.TrashPageComponent),
      },
      {
        path: 'tickets/new',
        title: 'New ticket',
        data: { permission: 'tickets.update' },
        canActivate: [permission],
        loadComponent: () =>
          import('./features/tickets/new-ticket.page').then((m) => m.NewTicketPageComponent),
      },
      {
        path: 'tickets/:id',
        title: 'Ticket',
        loadComponent: () =>
          import('./features/tickets/ticket-detail.page').then((m) => m.TicketDetailPageComponent),
      },
      {
        path: 'knowledge',
        title: 'Knowledge',
        loadComponent: () =>
          import('./features/knowledge/knowledge.page').then((m) => m.KnowledgePageComponent),
      },
      {
        path: 'knowledge/debug',
        title: 'Search debugger',
        data: { permission: 'kb.write' },
        canActivate: [permission],
        loadComponent: () =>
          import('./features/knowledge/kb-debug.page').then((m) => m.KbDebugPageComponent),
      },
      {
        path: 'knowledge/new',
        title: 'New article',
        // Route data is bound to inputs too: the page creates when id is 'new'.
        data: { permission: 'kb.write', id: 'new' },
        canActivate: [permission],
        loadComponent: () =>
          import('./features/knowledge/kb-article.page').then((m) => m.KbArticlePageComponent),
      },
      {
        path: 'knowledge/:id',
        title: 'Knowledge document',
        loadComponent: () =>
          import('./features/knowledge/kb-article.page').then((m) => m.KbArticlePageComponent),
      },
      {
        path: 'analytics',
        title: 'Analytics',
        data: { permission: 'analytics.read' },
        canActivate: [permission],
        loadComponent: () =>
          import('./features/analytics/analytics.page').then((m) => m.AnalyticsPageComponent),
      },
      {
        path: 'workspaces/new',
        title: 'Create a workspace',
        loadComponent: () =>
          import('./features/workspaces/create-workspace.page').then(
            (m) => m.CreateWorkspacePageComponent,
          ),
      },
      {
        path: 'settings',
        title: 'Settings',
        loadComponent: () =>
          import('./features/settings/settings-layout.component').then(
            (m) => m.SettingsLayoutComponent,
          ),
        children: [
          { path: '', pathMatch: 'full', redirectTo: 'workspace' },
          {
            path: 'account',
            title: 'Account',
            loadComponent: () =>
              import('./features/settings/account.page').then((m) => m.AccountPageComponent),
          },
          {
            path: 'preferences',
            title: 'Preferences',
            loadComponent: () =>
              import('./features/settings/settings.page').then((m) => m.SettingsPageComponent),
          },
          {
            path: 'workspace',
            title: 'Workspace',
            data: { permission: 'workspace.read' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/workspace-general.page').then(
                (m) => m.WorkspaceGeneralPageComponent,
              ),
          },
          {
            path: 'members',
            title: 'Members',
            data: { permission: 'members.read' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/members.page').then((m) => m.MembersPageComponent),
          },
          {
            path: 'invites',
            title: 'Invitations',
            data: { permission: 'members.invite' },
            canActivate: [permission, verified],
            loadComponent: () =>
              import('./features/settings/invites.page').then((m) => m.InvitesPageComponent),
          },
          {
            path: 'channels',
            title: 'Email channels',
            data: { permission: 'channels.manage' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/channels.page').then((m) => m.ChannelsPageComponent),
          },
          {
            path: 'widget',
            title: 'Chat widget',
            data: { permission: 'channels.manage' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/widget.page').then((m) => m.WidgetPageComponent),
          },
          {
            path: 'quarantine',
            title: 'Held inbound mail',
            data: { permission: 'channels.manage' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/quarantine.page').then((m) => m.QuarantinePageComponent),
          },
          {
            path: 'sla',
            title: 'SLA policies',
            data: { permission: 'workspace.read' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/sla-policies.page').then(
                (m) => m.SlaPoliciesPageComponent,
              ),
          },
          {
            path: 'ai',
            title: 'AI',
            data: { permission: 'ai.configure' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/ai-settings.page').then((m) => m.AiSettingsPageComponent),
          },
          {
            path: 'ai-calls',
            title: 'AI call log',
            data: { permission: 'audit.read' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/ai-calls.page').then((m) => m.AiCallsPageComponent),
          },
          {
            path: 'api-keys',
            title: 'API keys',
            data: { permission: 'apiKeys.manage' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/api-keys.page').then((m) => m.ApiKeysPageComponent),
          },
          {
            path: 'webhooks',
            title: 'Webhooks',
            data: { permission: 'webhooks.manage' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/webhooks/webhooks.page').then(
                (m) => m.WebhooksPageComponent,
              ),
          },
          {
            path: 'audit',
            title: 'Audit log',
            data: { permission: 'audit.read' },
            canActivate: [permission],
            loadComponent: () =>
              import('./features/settings/audit-log.page').then((m) => m.AuditLogPageComponent),
          },
          {
            path: 'danger',
            title: 'Leave or delete',
            loadComponent: () =>
              import('./features/settings/danger-zone.page').then((m) => m.DangerZonePageComponent),
          },
          {
            path: 'no-access',
            title: 'Permission required',
            loadComponent: () =>
              import('./features/settings/no-access.page').then((m) => m.NoAccessPageComponent),
          },
        ],
      },
      ...DEV_ROUTES,
      {
        path: '**',
        title: 'Page not found',
        loadComponent: () =>
          import('./features/not-found/not-found.page').then((m) => m.NotFoundPageComponent),
      },
    ],
  },
];
