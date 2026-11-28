import { NgTemplateOutlet } from '@angular/common';
import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { IconComponent } from '../icon/icon.component';
import { type IconName } from '../icon/icons';
import { type Toast, type ToastTone, ToastService } from './toast.service';

const ICONS: Record<ToastTone, IconName> = {
  neutral: 'info',
  info: 'info',
  success: 'circle-check',
  warning: 'triangle-alert',
  danger: 'circle-alert',
};

/**
 * Renders toasts in two live regions: polite for routine updates, assertive for errors, so
 * screen readers announce them without moving focus. Mounted once in the app root.
 */
@Component({
  selector: 'rs-toast-outlet',
  imports: [NgTemplateOutlet, IconComponent],
  template: `
    <section class="region" aria-label="Notifications">
      <div class="stack" role="status" aria-live="polite" aria-relevant="additions">
        @for (toast of polite(); track toast.id) {
          <ng-container *ngTemplateOutlet="tpl; context: { $implicit: toast }" />
        }
      </div>
      <div class="stack" role="alert" aria-live="assertive" aria-relevant="additions">
        @for (toast of urgent(); track toast.id) {
          <ng-container *ngTemplateOutlet="tpl; context: { $implicit: toast }" />
        }
      </div>
    </section>

    <ng-template #tpl let-toast>
      <div
        class="toast tone-{{ toast.tone }}"
        data-testid="toast"
        (mouseenter)="service.pause(toast.id)"
        (mouseleave)="service.resume(toast.id)"
        (focusin)="service.pause(toast.id)"
        (focusout)="service.resume(toast.id)"
      >
        <rs-icon class="icon" [name]="iconFor(toast)" />
        <div class="text">
          <p class="title">{{ toast.title }}</p>
          @if (toast.description) {
            <p class="desc">{{ toast.description }}</p>
          }
        </div>
        @if (toast.action; as action) {
          <button type="button" class="action" (click)="runAction(toast)">
            {{ action.label }}
          </button>
        }
        <!-- Plain classes, not rsIconButton: keeps Material tooltip out of the initial bundle. -->
        <button
          type="button"
          class="rs-btn rs-btn--ghost rs-btn--sm rs-btn--icon"
          aria-label="Dismiss notification"
          (click)="service.dismiss(toast.id)"
        >
          <rs-icon name="x" [size]="14" />
        </button>
      </div>
    </ng-template>
  `,
  styleUrl: './toast-outlet.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ToastOutletComponent {
  protected readonly service = inject(ToastService);
  protected readonly polite = computed(() =>
    this.service.toasts().filter((t) => t.tone !== 'danger'),
  );
  protected readonly urgent = computed(() =>
    this.service.toasts().filter((t) => t.tone === 'danger'),
  );

  protected iconFor(toast: Toast): IconName {
    return ICONS[toast.tone];
  }

  protected runAction(toast: Toast): void {
    toast.action?.run();
    this.service.dismiss(toast.id);
  }
}
