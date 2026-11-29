import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
} from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';

export type CalloutTone = 'info' | 'success' | 'warning' | 'danger' | 'neutral';

const ICON_FOR: Record<CalloutTone, IconName> = {
  info: 'info',
  success: 'circle-check',
  warning: 'triangle-alert',
  danger: 'circle-alert',
  neutral: 'info',
};

/**
 * Inline message tied to the surrounding content (form results, page notices, banners).
 * With `live`, the message is announced through the CDK LiveAnnouncer, whose live region
 * exists before the message and is filled after it (regions inserted already filled are
 * announced unreliably). Danger callouts are assertive; the rest are polite.
 */
@Component({
  selector: 'rs-callout',
  imports: [IconComponent],
  template: `
    <rs-icon class="icon" [name]="iconName()" />
    <div class="text">
      @if (heading()) {
        <p class="title">{{ heading() }}</p>
      }
      <div class="body"><ng-content /></div>
    </div>
    <div class="actions"><ng-content select="[rsCalloutActions]" /></div>
  `,
  styles: `
    :host {
      --_fg: var(--rs-info-fg);
      --_bg: var(--rs-info-bg);
      --_border: var(--rs-info-border);

      display: flex;
      align-items: flex-start;
      gap: var(--rs-space-2-5);
      padding: var(--rs-space-3) var(--rs-space-4);
      border: 1px solid var(--_border);
      border-radius: var(--rs-radius-md);
      background: var(--_bg);
      color: var(--rs-text);
    }
    :host(.tone-success) {
      --_fg: var(--rs-success-fg);
      --_bg: var(--rs-success-bg);
      --_border: var(--rs-success-border);
    }
    :host(.tone-warning) {
      --_fg: var(--rs-warning-fg);
      --_bg: var(--rs-warning-bg);
      --_border: var(--rs-warning-border);
    }
    :host(.tone-danger) {
      --_fg: var(--rs-danger-fg);
      --_bg: var(--rs-danger-bg);
      --_border: var(--rs-danger-border);
    }
    :host(.tone-neutral) {
      --_fg: var(--rs-text-muted);
      --_bg: var(--rs-surface-sunken);
      --_border: var(--rs-border);
    }
    .icon {
      margin-top: 0.125rem;
      color: var(--_fg);
    }
    .text {
      flex: 1;
      min-width: 0;
      font: var(--rs-text-body);
    }
    .title {
      font: var(--rs-text-body-strong);
    }
    .title + .body {
      margin-top: 0.125rem;
      color: var(--rs-text-muted);
    }
    .actions {
      display: flex;
      gap: var(--rs-space-2);
      margin-block: -0.25rem;
    }
    .actions:empty {
      display: none;
    }
  `,
  host: {
    '[class]': '"tone-" + tone()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CalloutComponent {
  readonly tone = input<CalloutTone>('info');
  readonly heading = input<string>();
  readonly icon = input<IconName>();
  readonly live = input(false);

  protected readonly iconName = computed(() => this.icon() ?? ICON_FOR[this.tone()]);
  private readonly announcer = inject(LiveAnnouncer);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  constructor() {
    afterNextRender(() => {
      if (!this.live()) return;
      const body = this.host.nativeElement.querySelector('.body')?.textContent ?? '';
      const text = [this.heading() ?? '', body].join(' ').replace(/\s+/g, ' ').trim();
      if (text)
        void this.announcer.announce(text, this.tone() === 'danger' ? 'assertive' : 'polite');
    });
  }
}
