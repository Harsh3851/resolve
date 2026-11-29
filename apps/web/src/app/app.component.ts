import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter, map } from 'rxjs';
import { ReconnectingComponent } from './core/auth/reconnecting.component';
import { SessionTokens } from './core/auth/session-tokens';
import { ThemeService } from './core/theme/theme.service';
import { ToastOutletComponent } from './ui/toast/toast-outlet.component';

@Component({
  selector: 'rs-root',
  imports: [RouterOutlet, ToastOutletComponent, ReconnectingComponent],
  template: `
    <router-outlet />
    @if (restoringOffline()) {
      <rs-reconnecting />
    }
    <rs-toast-outlet />
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppComponent {
  private readonly tokens = inject(SessionTokens);
  private readonly navigated = toSignal(
    inject(Router).events.pipe(
      filter((e) => e instanceof NavigationEnd),
      map(() => true),
    ),
    { initialValue: false },
  );

  /**
   * Before the first page renders (session restore on reload) a transient refresh failure shows
   * the reconnect screen. Once the app is running, the shell shows a banner instead.
   */
  protected readonly restoringOffline = computed(
    () => !this.navigated() && this.tokens.connection() === 'reconnecting',
  );

  constructor() {
    // Instantiate early so the theme follows OS changes on every route, including auth.
    inject(ThemeService);
  }
}
