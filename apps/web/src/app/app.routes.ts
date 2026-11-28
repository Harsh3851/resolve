import { type Routes } from '@angular/router';

/** Feature routes are lazy-loaded (`loadComponent` / `loadChildren`) from Phase 1 onwards. */
export const routes: Routes = [
  {
    path: '',
    pathMatch: 'full',
    loadComponent: () => import('./shell/home.component').then((m) => m.HomeComponent),
  },
  { path: '**', redirectTo: '' },
];
