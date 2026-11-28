import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * Loading placeholder that mirrors the shape of the content it stands in for. Purely visual:
 * the loading region itself must carry `aria-busy="true"` and a status message.
 */
@Component({
  selector: 'rs-skeleton',
  template: `
    @for (line of lineArray(); track $index; let last = $last) {
      <span class="bar" [style.width]="last && lines() > 1 ? '62%' : width()"></span>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: 0.5rem;
      min-width: 0;
    }
    .bar {
      display: block;
      height: var(--_h, 0.75rem);
      border-radius: var(--rs-radius-xs);
      background:
        linear-gradient(90deg, transparent 0%, var(--rs-skeleton-shine) 50%, transparent 100%) 0 0 /
          200% 100% no-repeat,
        var(--rs-skeleton);
      animation: shimmer 1.6s var(--rs-ease-standard) infinite;
    }
    :host(.circle) .bar {
      border-radius: 50%;
    }
    :host(.rect) .bar {
      border-radius: var(--rs-radius-md);
    }
    @keyframes shimmer {
      from {
        background-position:
          150% 0,
          0 0;
      }
      to {
        background-position:
          -50% 0,
          0 0;
      }
    }
    @media (prefers-reduced-motion: reduce) {
      .bar {
        animation: none;
      }
    }
  `,
  host: {
    'aria-hidden': 'true',
    '[class]': 'shape()',
    '[style.--_h]': 'height()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class SkeletonComponent {
  readonly shape = input<'text' | 'circle' | 'rect'>('text');
  readonly width = input('100%');
  readonly height = input('0.75rem');
  readonly lines = input(1);
  protected readonly lineArray = computed(() => Array.from({ length: Math.max(1, this.lines()) }));
}
