import { type Routes } from '@angular/router';

/**
 * Development-only routes. Production builds swap this file for `dev-routes.prod.ts`
 * (angular.json fileReplacements), so the design-system gallery is not in the prod bundle.
 */
export const DEV_TOOLS_ENABLED = true;

export const DEV_ROUTES: Routes = [
  {
    path: 'design-system',
    title: 'Design system',
    loadComponent: () =>
      import('./features/design-system/design-system.page').then(
        (m) => m.DesignSystemPageComponent,
      ),
  },
];
