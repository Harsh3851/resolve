import { Clipboard } from '@angular/cdk/clipboard';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { type AppError } from '../../core/api/app-error';
import { ButtonDirective, IconButtonDirective } from '../button/button.directive';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';

const PRESENTATION: Record<AppError['kind'], { icon: IconName; heading: string }> = {
  offline: { icon: 'wifi-off', heading: 'You are offline' },
  unreachable: { icon: 'cloud-off', heading: 'Cannot reach Resolve' },
  server: { icon: 'server-crash', heading: 'Something went wrong' },
  client: { icon: 'circle-alert', heading: 'That did not work' },
  'invalid-response': { icon: 'triangle-alert', heading: 'Unexpected response' },
};

/**
 * Full-region error state for a failed load. Shows a user-safe message, the request id
 * (copyable, for support) and an optional retry. Never shows raw server output.
 */
@Component({
  selector: 'rs-error-state',
  imports: [ButtonDirective, IconButtonDirective, IconComponent],
  template: `
    <div class="glyph" aria-hidden="true"><rs-icon [name]="view().icon" [size]="20" /></div>
    <h2 class="title">{{ heading() ?? view().heading }}</h2>
    <p class="desc">{{ error().message }}</p>
    @if (error().details.length) {
      <ul class="details">
        @for (d of error().details; track d.path) {
          <li>
            <code>{{ d.path }}</code> {{ d.message }}
          </li>
        }
      </ul>
    }
    @if (error().requestId; as rid) {
      <p class="rid">
        <span>Request ID</span>
        <code data-testid="request-id">{{ rid }}</code>
        <button
          type="button"
          rsIconButton
          size="sm"
          [label]="copied() ? 'Copied' : 'Copy request ID'"
          (click)="copy(rid)"
        >
          <rs-icon [name]="copied() ? 'check' : 'copy'" [size]="14" />
        </button>
      </p>
    }
    @if (retryable()) {
      <button type="button" rsButton variant="secondary" (click)="retry.emit()">
        <rs-icon name="refresh-cw" />
        Try again
      </button>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: var(--rs-space-2);
      max-width: 28rem;
      margin-inline: auto;
      padding: var(--rs-space-8) var(--rs-space-4);
      text-align: center;
    }
    .glyph {
      display: grid;
      place-items: center;
      width: 2.75rem;
      height: 2.75rem;
      margin-bottom: var(--rs-space-2);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-danger-bg);
      color: var(--rs-danger-fg);
    }
    :host(.kind-offline) .glyph,
    :host(.kind-unreachable) .glyph {
      background: var(--rs-warning-bg);
      color: var(--rs-warning-fg);
    }
    .title {
      font: var(--rs-text-title);
    }
    .desc {
      color: var(--rs-text-muted);
      text-wrap: pretty;
    }
    .details {
      margin: 0;
      padding: 0;
      list-style: none;
      color: var(--rs-text-muted);
      font: var(--rs-text-body-sm);
    }
    .rid {
      display: inline-flex;
      align-items: center;
      gap: var(--rs-space-2);
      margin-block: var(--rs-space-1);
      padding: 0 0 0 var(--rs-space-2-5);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-sunken);
      color: var(--rs-text-subtle);
      font: var(--rs-text-caption);
    }
    .rid code {
      color: var(--rs-text);
      user-select: all;
    }
  `,
  host: { '[class]': '"kind-" + error().kind', role: 'alert' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ErrorStateComponent {
  readonly error = input.required<AppError>();
  readonly heading = input<string>();
  readonly retryable = input(true);
  readonly retry = output();

  private readonly clipboard = inject(Clipboard);
  protected readonly copied = signal(false);
  protected readonly view = computed(() => PRESENTATION[this.error().kind]);

  protected copy(text: string): void {
    this.copied.set(this.clipboard.copy(text));
    setTimeout(() => {
      this.copied.set(false);
    }, 2000);
  }
}
