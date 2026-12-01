import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { demoEnabled } from './demo-flag';
import { DemoApi } from './demo-session';
import { saveDemoSession } from './demo-storage';

type State = 'ready' | 'starting' | 'unavailable';

/**
 * `/demo`: opens a temporary, seeded workspace. Only on an explicit click (link previews and
 * prefetchers must not create workspaces). Until the backend endpoint exists (feature flag off,
 * or 404) the page says the demo is not open yet and offers sign-up instead.
 */
@Component({
  selector: 'rs-demo-start-page',
  imports: [RouterLink, ButtonDirective, CalloutComponent, IconComponent],
  template: `
    @if (state() === 'unavailable') {
      <div class="done" data-testid="demo-unavailable">
        <span class="done-icon" aria-hidden="true"><rs-icon name="clock" [size]="22" /></span>
        <h1 class="title" tabindex="-1">The live demo is not open yet</h1>
        <p class="sub">
          It is being set up. Meanwhile you can create your own workspace in a minute; it starts
          empty and stays yours.
        </p>
        <a rsButton variant="primary" size="lg" [block]="true" routerLink="/auth/signup">Sign up</a>
        <a class="back" routerLink="/">Back to the home page</a>
      </div>
    } @else {
      <div class="head">
        <p class="eyebrow">Live demo</p>
        <h1 class="title">Try Resolve on a sample desk</h1>
        <p class="sub">
          You get a temporary workspace of your own with sample tickets, a knowledge base, AI triage
          and cited drafts, and the chat widget. A short tour shows you around.
        </p>
      </div>
      <ul class="points" role="list">
        <li><rs-icon name="timer" [size]="16" /> It resets automatically after a while.</li>
        <li>
          <rs-icon name="shield-check" [size]="16" /> Sample data only: do not enter real customer
          details.
        </li>
        <li><rs-icon name="mail" [size]="16" /> Replies are never emailed to anyone.</li>
      </ul>
      @if (error(); as message) {
        <rs-callout tone="danger" [live]="true" data-testid="demo-error">{{ message }}</rs-callout>
      }
      <button
        type="button"
        rsButton
        variant="primary"
        size="lg"
        [block]="true"
        [loading]="state() === 'starting'"
        (click)="start()"
        data-testid="demo-start"
      >
        Start the demo
      </button>
      <a class="back" routerLink="/">Back to the home page</a>
    }
  `,
  styleUrl: '../auth/auth.shared.scss',
  styles: `
    .points {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0 0 var(--rs-space-5);
      padding: 0;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
      li {
        display: flex;
        gap: var(--rs-space-2);
        align-items: center;
      }
    }
    rs-callout {
      display: block;
      margin-bottom: var(--rs-space-4);
    }
    .back {
      display: block;
      margin-top: var(--rs-space-4);
      text-align: center;
      font: var(--rs-text-body-sm);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DemoStartPageComponent {
  private readonly api = inject(DemoApi);
  private readonly auth = inject(AuthService);
  private readonly router = inject(Router);
  protected readonly state = signal<State>(demoEnabled() ? 'ready' : 'unavailable');
  protected readonly error = signal<string | null>(null);

  protected async start(): Promise<void> {
    if (this.state() !== 'ready') return;
    this.state.set('starting');
    this.error.set(null);
    try {
      const res = await firstValueFrom(this.api.start());
      saveDemoSession(res.demo);
      await this.auth.startSession(res.session);
      if (this.auth.activeWorkspace()?.id !== res.demo.workspaceId) {
        await this.auth.switchWorkspace(res.demo.workspaceId);
      }
      await this.router.navigateByUrl('/inbox');
    } catch (err: unknown) {
      const e = toAppError(err);
      if (e.status === 404) {
        this.state.set('unavailable');
        return;
      }
      const wait = e.retryAfterSeconds;
      const retry =
        wait === null
          ? 'Try again in a few minutes.'
          : wait < 90
            ? `Try again in ${String(Math.max(1, Math.ceil(wait)))} seconds.`
            : `Try again in ${String(Math.ceil(wait / 60))} minutes.`;
      this.error.set(
        e.status === 429
          ? `Too many demos were started from your network today. ${retry}`
          : e.status === 503
            ? `All demo workspaces are in use right now. ${retry}`
            : `The demo could not start. ${e.message}`,
      );
      this.state.set('ready');
    }
  }
}
