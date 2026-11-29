import { DialogRef } from '@angular/cdk/dialog';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { IconComponent } from '../../ui/icon/icon.component';
import { KbdComponent } from '../../ui/kbd/kbd.component';
import { CommandPaletteService } from './command-palette.service';
import { type Command, GROUP_ORDER, rankCommands } from './commands';

interface Section {
  readonly label: string;
  readonly items: readonly { readonly command: Command; readonly index: number }[];
}

/**
 * ⌘K command palette: a combobox (input) controlling a listbox via aria-activedescendant,
 * so focus never leaves the input. ↑/↓/Home/End move, Enter runs, Esc closes.
 */
@Component({
  selector: 'rs-command-palette',
  imports: [IconComponent, KbdComponent],
  templateUrl: './command-palette.component.html',
  styleUrl: './command-palette.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CommandPaletteComponent {
  private readonly palette = inject(CommandPaletteService);
  private readonly ref = inject(DialogRef);
  private readonly list = viewChild.required<ElementRef<HTMLElement>>('list');

  protected readonly query = signal('');
  protected readonly activeIndex = signal(0);

  protected readonly results = computed(() => rankCommands(this.palette.commands(), this.query()));

  protected readonly searching = computed(() => this.query().trim().length > 0);

  /**
   * Grouped for display; every option keeps its flat index in `results` for keyboard moves.
   * Commands are registered in group order, so display order equals result order.
   */
  protected readonly sections = computed<Section[]>(() => {
    const flat = this.results().map((command, index) => ({ command, index }));
    if (this.searching()) return flat.length ? [{ label: 'Results', items: flat }] : [];
    return GROUP_ORDER.map((group) => ({
      label: group,
      items: flat.filter((r) => r.command.group === group),
    })).filter((s) => s.items.length > 0);
  });

  protected readonly activeId = computed(() => {
    const cmd = this.results()[this.activeIndex()];
    return cmd ? this.optionId(cmd) : null;
  });

  constructor() {
    // Keep the active option visible while moving with the keyboard.
    effect(() => {
      const id = this.activeId();
      if (!id) return;
      const el = this.list().nativeElement.querySelector<HTMLElement>(`#${CSS.escape(id)}`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }

  protected optionId(cmd: Command): string {
    return `rs-cmd-${cmd.id}`;
  }

  protected onInput(event: Event): void {
    this.query.set((event.target as HTMLInputElement).value);
    this.activeIndex.set(0);
  }

  protected onKeydown(event: KeyboardEvent): void {
    const count = this.results().length;
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        if (count) this.activeIndex.update((i) => (i + 1) % count);
        break;
      case 'ArrowUp':
        event.preventDefault();
        if (count) this.activeIndex.update((i) => (i - 1 + count) % count);
        break;
      case 'Home':
        if (count && !this.query()) {
          event.preventDefault();
          this.activeIndex.set(0);
        }
        break;
      case 'End':
        if (count && !this.query()) {
          event.preventDefault();
          this.activeIndex.set(count - 1);
        }
        break;
      case 'Tab':
        // The input is the only stop: focus never leaves the combobox.
        event.preventDefault();
        break;
      case 'Enter': {
        event.preventDefault();
        const cmd = this.results()[this.activeIndex()];
        if (cmd) this.run(cmd);
        break;
      }
      default:
        break;
    }
  }

  protected run(cmd: Command): void {
    this.ref.close();
    cmd.run();
  }
}
