import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AvatarComponent } from '../../ui/avatar/avatar.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { MenuComponent, type MenuItem } from '../../ui/menu/menu.component';

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly plan?: string;
}

/**
 * Sidebar slot for the active workspace. Phase 2 feeds `current` and `workspaces` from the
 * session; until then (or when signed out) it shows a sign-in prompt instead.
 */
@Component({
  selector: 'rs-workspace-switcher',
  imports: [RouterLink, AvatarComponent, IconComponent, MenuComponent],
  template: `
    @if (current(); as ws) {
      <rs-menu
        variant="ghost"
        triggerClass="ws-trigger"
        header="Workspaces"
        [ariaLabel]="'Workspace: ' + ws.name + '. Switch workspace'"
        [items]="items()"
        (selected)="switchTo.emit($event)"
      >
        <rs-avatar [name]="ws.name" shape="square" [size]="24" />
        @if (!collapsed()) {
          <span class="ws-text">
            <span class="ws-name">{{ ws.name }}</span>
            @if (ws.plan) {
              <span class="ws-plan">{{ ws.plan }}</span>
            }
          </span>
          <rs-icon class="ws-chevron" name="chevrons-up-down" [size]="14" />
        }
      </rs-menu>
    } @else {
      <a
        class="ws-empty"
        routerLink="/login"
        [attr.aria-label]="collapsed() ? 'No workspace. Sign in' : null"
      >
        <span class="ws-empty-tile" aria-hidden="true"><rs-icon name="plus" [size]="14" /></span>
        @if (!collapsed()) {
          <span class="ws-text">
            <span class="ws-name">No workspace</span>
            <span class="ws-plan">Sign in to connect</span>
          </span>
        }
      </a>
    }
  `,
  styleUrl: './workspace-switcher.component.scss',
  host: { '[class.collapsed]': 'collapsed()' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceSwitcherComponent {
  readonly current = input<WorkspaceSummary | null>(null);
  readonly workspaces = input<readonly WorkspaceSummary[]>([]);
  readonly collapsed = input(false);
  readonly switchTo = output<string>();

  protected readonly items = computed<MenuItem[]>(() =>
    this.workspaces().map((w) => ({
      id: w.id,
      label: w.name,
      checked: w.id === this.current()?.id,
    })),
  );
}
