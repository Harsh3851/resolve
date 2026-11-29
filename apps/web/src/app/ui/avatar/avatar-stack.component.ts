import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { AvatarComponent, type AvatarSize } from './avatar.component';

export interface AvatarPerson {
  readonly name: string;
  readonly src?: string;
}

/** Overlapping avatars with a "+N" overflow chip; announced as one labelled group. */
@Component({
  selector: 'rs-avatar-stack',
  imports: [AvatarComponent],
  template: `
    @for (person of visible(); track $index) {
      <rs-avatar [name]="person.name" [src]="person.src" [size]="size()" aria-hidden="true" />
    }
    @if (overflow() > 0) {
      <span class="more" aria-hidden="true">+{{ overflow() }}</span>
    }
  `,
  styles: `
    :host {
      display: inline-flex;
      align-items: center;
    }
    rs-avatar,
    .more {
      box-shadow: 0 0 0 2px var(--rs-surface-raised);
    }
    rs-avatar + rs-avatar,
    rs-avatar + .more {
      margin-inline-start: calc(var(--_size) * -0.28);
    }
    .more {
      display: inline-grid;
      place-items: center;
      min-width: var(--_size);
      height: var(--_size);
      padding: 0 0.25rem;
      border-radius: var(--rs-radius-full);
      background: var(--rs-neutral-bg);
      color: var(--rs-neutral-fg);
      outline: 1px solid var(--rs-border-control);
      outline-offset: -1px;
      font: 600 max(10px, calc(var(--_size) * 0.4)) / 1 var(--rs-font-sans);
    }
  `,
  host: {
    role: 'group',
    '[attr.aria-label]': 'label()',
    '[style.--_size.px]': 'size()',
  },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AvatarStackComponent {
  readonly people = input.required<readonly AvatarPerson[]>();
  readonly max = input(3);
  readonly size = input<AvatarSize>(24);

  protected readonly visible = computed(() => this.people().slice(0, this.max()));
  protected readonly overflow = computed(() => Math.max(0, this.people().length - this.max()));
  protected readonly label = computed(() => {
    const names = this.people().map((p) => p.name);
    return `${names.length} ${names.length === 1 ? 'person' : 'people'}: ${names.join(', ')}`;
  });
}
