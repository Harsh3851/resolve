import { type Routes } from '@angular/router';
import { DEV_ROUTES } from './dev-routes';

/**
 * Every feature is lazy-loaded. Auth pages use their own layout; everything else renders
 * inside the app shell, whose wildcard child is the 404 page.
 */
export const routes: Routes = [
  // Must come first: an empty URL would otherwise match the auth layout with no child.
  { path: '', pathMatch: 'full', redirectTo: 'inbox' },
  {
    path: '',
    loadComponent: () =>
      import('./features/auth/auth-layout.component').then((m) => m.AuthLayoutComponent),
    children: [
      {
        path: 'login',
        title: 'Sign in',
        loadComponent: () => import('./features/auth/login.page').then((m) => m.LoginPageComponent),
      },
      {
        path: 'signup',
        title: 'Create your account',
        loadComponent: () =>
          import('./features/auth/signup.page').then((m) => m.SignupPageComponent),
      },
      {
        path: 'forgot-password',
        title: 'Reset your password',
        loadComponent: () =>
          import('./features/auth/forgot-password.page').then((m) => m.ForgotPasswordPageComponent),
      },
    ],
  },
  {
    path: '',
    loadComponent: () => import('./shell/shell.component').then((m) => m.ShellComponent),
    children: [
      {
        path: 'inbox',
        title: 'Inbox',
        loadComponent: () =>
          import('./features/inbox/inbox.page').then((m) => m.InboxPageComponent),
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
        path: 'analytics',
        title: 'Analytics',
        loadComponent: () =>
          import('./features/analytics/analytics.page').then((m) => m.AnalyticsPageComponent),
      },
      {
        path: 'settings',
        title: 'Settings',
        loadComponent: () =>
          import('./features/settings/settings.page').then((m) => m.SettingsPageComponent),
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
