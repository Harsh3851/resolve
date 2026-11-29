import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { RouterLink } from '@angular/router';
import { PERMISSIONS, type Permission, ROLES, ROLE_PERMISSIONS } from '@resolve/shared';
import { AuthService } from '../../core/identity/auth.service';
import { ROLE_LABELS } from '../../core/identity/roles';
import { ButtonDirective } from '../../ui/button/button.directive';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';

const isPermission = (v: string | undefined): v is Permission =>
  !!v && (PERMISSIONS as readonly string[]).includes(v);

/** Where the permission and verified-email guards send people, explaining what is missing. */
@Component({
  selector: 'rs-no-access-page',
  imports: [RouterLink, ButtonDirective, EmptyStateComponent],
  template: `
    <div class="wrap" data-testid="no-access">
      <rs-empty-state
        [headingLevel]="1"
        [icon]="needsVerification() ? 'mail' : 'key-round'"
        [heading]="heading()"
        [description]="description()"
      >
        @if (needsVerification()) {
          <a rsButton variant="primary" routerLink="/settings/account">Confirm your email</a>
        } @else {
          <a rsButton variant="secondary" routerLink="/settings/members">See who can help</a>
        }
      </rs-empty-state>
    </div>
  `,
  styles: `
    .wrap {
      padding-top: var(--rs-space-10);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NoAccessPageComponent {
  /** `?need=` from the guard: a permission name or `verified-email`. */
  readonly need = input<string>();
  private readonly auth = inject(AuthService);

  protected readonly needsVerification = computed(() => this.need() === 'verified-email');

  protected readonly heading = computed(() =>
    this.needsVerification() ? 'Confirm your email first' : 'You do not have access to this page',
  );

  protected readonly description = computed(() => {
    if (this.needsVerification()) {
      return 'Inviting teammates needs a confirmed email address. Check your inbox, or send a new link from your account page.';
    }
    const need = this.need();
    const role = this.auth.role();
    const yours = role
      ? `Your role in ${this.auth.activeWorkspace()?.name ?? 'this workspace'} is ${ROLE_LABELS[role]}.`
      : '';
    if (!isPermission(need)) return `${yours} Ask an owner or admin if you need access.`;
    const allowed = ROLES.filter((r) => ROLE_PERMISSIONS[r].has(need)).map((r) => ROLE_LABELS[r]);
    return `${yours} This page is for ${allowed.join(' and ')} roles. Ask an owner or admin if you need access.`;
  });
}
