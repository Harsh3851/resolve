import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Renderer2,
  effect,
  inject,
  input,
} from '@angular/core';
import { ICONS, type IconName } from './icons';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Inline SVG icon from the bundled Lucide set. Decorative by default (hidden from assistive
 * tech); pass `label` when the icon carries meaning on its own.
 */
@Component({
  selector: 'rs-icon',
  template: '',
  styles: `
    :host {
      display: inline-flex;
      flex-shrink: 0;
      line-height: 0;
    }
  `,
  host: {
    '[attr.role]': 'label() ? "img" : null',
    '[attr.aria-label]': 'label() ?? null',
    '[attr.aria-hidden]': 'label() ? null : "true"',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class IconComponent {
  readonly name = input.required<IconName>();
  /** Rendered size in px; Resolve uses 14, 16 (default), 18, 20 and 24. */
  readonly size = input<number>(16);
  readonly strokeWidth = input<number>(1.75);
  readonly label = input<string>();

  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly renderer = inject(Renderer2);

  constructor() {
    effect(() => {
      this.render(this.name(), this.size(), this.strokeWidth());
    });
  }

  private render(name: IconName, size: number, strokeWidth: number): void {
    const r = this.renderer;
    const el = this.host.nativeElement;
    for (const child of Array.from(el.childNodes)) r.removeChild(el, child);

    const svg = r.createElement('svg', SVG_NS) as SVGElement;
    const attrs: Record<string, string> = {
      xmlns: SVG_NS,
      width: String(size),
      height: String(size),
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': String(strokeWidth),
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      focusable: 'false',
    };
    for (const [k, v] of Object.entries(attrs)) r.setAttribute(svg, k, v);

    for (const [tag, nodeAttrs] of ICONS[name]) {
      const child = r.createElement(tag, SVG_NS) as SVGElement;
      for (const [k, v] of Object.entries(nodeAttrs)) {
        if (v !== undefined) r.setAttribute(child, k, String(v));
      }
      r.appendChild(svg, child);
    }
    r.appendChild(el, svg);
  }
}
