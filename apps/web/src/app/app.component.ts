import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterOutlet } from '@angular/router';
import { ThemeService } from './core/theme/theme.service';
import { ToastOutletComponent } from './ui/toast/toast-outlet.component';

@Component({
  selector: 'rs-root',
  imports: [RouterOutlet, ToastOutletComponent],
  template: '<router-outlet /><rs-toast-outlet />',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AppComponent {
  constructor() {
    // Instantiate early so the theme follows OS changes on every route, including auth.
    inject(ThemeService);
  }
}
