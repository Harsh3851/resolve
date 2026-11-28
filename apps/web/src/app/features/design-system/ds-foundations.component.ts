import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  afterNextRender,
  effect,
  inject,
  signal,
} from '@angular/core';
import { ThemeService } from '../../core/theme/theme.service';
import { DsSectionComponent, DsSpecimenComponent } from './ds-section.component';

interface Swatch {
  readonly token: string;
  readonly role: string;
}

interface SwatchGroup {
  readonly name: string;
  readonly swatches: readonly Swatch[];
}

@Component({
  selector: 'rs-ds-foundations',
  imports: [DsSectionComponent, DsSpecimenComponent],
  templateUrl: './ds-foundations.component.html',
  styleUrl: './ds-foundations.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DsFoundationsComponent {
  private readonly doc = inject(DOCUMENT);
  private readonly theme = inject(ThemeService);
  /** Resolved values of each token in the current theme, read from the live CSS. */
  protected readonly values = signal<Record<string, string>>({});
  protected readonly reducedMotion = signal(false);

  protected readonly colorGroups: readonly SwatchGroup[] = [
    {
      name: 'Surfaces',
      swatches: [
        { token: '--rs-surface-sunken', role: 'Wells, table headers' },
        { token: '--rs-surface-base', role: 'App background' },
        { token: '--rs-surface-raised', role: 'Cards, inputs' },
        { token: '--rs-surface-overlay', role: 'Menus, dialogs' },
        { token: '--rs-surface-hover', role: 'Hover' },
        { token: '--rs-surface-selected', role: 'Selected row' },
      ],
    },
    {
      name: 'Text and borders',
      swatches: [
        { token: '--rs-text', role: 'Primary text' },
        { token: '--rs-text-muted', role: 'Secondary text' },
        { token: '--rs-text-subtle', role: 'Hints, placeholders' },
        { token: '--rs-border', role: 'Dividers' },
        { token: '--rs-border-strong', role: 'Emphasised dividers' },
        { token: '--rs-border-control', role: 'Input outlines (3:1)' },
      ],
    },
    {
      name: 'Accent',
      swatches: [
        { token: '--rs-accent', role: 'Primary actions' },
        { token: '--rs-accent-hover', role: 'Primary hover' },
        { token: '--rs-accent-soft', role: 'Soft fills' },
        { token: '--rs-accent-text', role: 'Accent text, links' },
        { token: '--rs-focus-ring', role: 'Focus outline' },
        { token: '--rs-selection', role: 'Text selection' },
      ],
    },
    {
      name: 'Status',
      swatches: [
        { token: '--rs-success-fg', role: 'Success, met, resolved' },
        { token: '--rs-warning-fg', role: 'Warning, at risk, pending' },
        { token: '--rs-danger-fg', role: 'Danger, breached, urgent' },
        { token: '--rs-info-fg', role: 'Info, open' },
        { token: '--rs-orange-fg', role: 'High priority' },
        { token: '--rs-neutral-fg', role: 'Neutral, closed' },
      ],
    },
  ];

  protected readonly typeScale = [
    {
      token: '--rs-text-display',
      name: 'Display',
      spec: '28 / 36 · 600',
      sample: 'Answer customers faster',
    },
    { token: '--rs-text-title-lg', name: 'Title large', spec: '22 / 28 · 600', sample: 'Inbox' },
    {
      token: '--rs-text-title',
      name: 'Title',
      spec: '16 / 24 · 600',
      sample: 'Conversations will stream in here',
    },
    {
      token: '--rs-text-title-sm',
      name: 'Title small',
      spec: '14 / 20 · 600',
      sample: 'Card and section headings',
    },
    {
      token: '--rs-text-body',
      name: 'Body',
      spec: '14 / 20 · 400',
      sample: 'Every AI reply cites the passages it relies on.',
    },
    {
      token: '--rs-text-body-sm',
      name: 'Body small',
      spec: '13 / 18 · 400',
      sample: 'Hints, descriptions and secondary detail.',
    },
    {
      token: '--rs-text-caption',
      name: 'Caption',
      spec: '12 / 16 · 500',
      sample: 'Badges, labels, metadata',
    },
    { token: '--rs-text-mono', name: 'Mono', spec: '12.5 / 18 · 500', sample: 'req_01HZX4K7Q2' },
  ];

  protected readonly spacing = ['1', '2', '3', '4', '5', '6', '8', '10', '12', '16'];
  protected readonly radii = ['xs', 'sm', 'md', 'lg', 'xl', 'full'];
  protected readonly shadows = ['1', '2', '3', '4'];
  protected readonly motion = [
    { token: '--rs-duration-instant', use: 'Press feedback' },
    { token: '--rs-duration-fast', use: 'Hover, colour changes' },
    { token: '--rs-duration-base', use: 'Tabs, menus, sidebar' },
    { token: '--rs-duration-slow', use: 'Drawers, toasts, dialogs' },
  ];

  constructor() {
    const read = (): void => {
      const style = getComputedStyle(this.doc.documentElement);
      const tokens = [
        ...this.colorGroups.flatMap((g) => g.swatches.map((s) => s.token)),
        ...this.motion.map((m) => m.token),
      ];
      const next: Record<string, string> = {};
      for (const t of tokens) next[t] = style.getPropertyValue(t).trim();
      this.values.set(next);
      this.reducedMotion.set(
        this.doc.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches ?? false,
      );
    };
    afterNextRender(read);
    // Re-read after a theme switch so the printed values match what is on screen.
    effect(() => {
      this.theme.resolved();
      setTimeout(read);
    });
  }
}
