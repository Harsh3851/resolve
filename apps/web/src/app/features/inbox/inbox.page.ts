import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';

interface SetupStep {
  readonly title: string;
  readonly text: string;
  readonly done: boolean;
  readonly link: string | null;
  readonly action: string | null;
}

/**
 * The inbox before ticketing is connected: the real list-and-detail layout, with an honest
 * setup checklist in the detail pane and a schematic list (no invented conversations).
 */
@Component({
  selector: 'rs-inbox-page',
  imports: [RouterLink, BadgeComponent, ButtonDirective, IconComponent],
  templateUrl: './inbox.page.html',
  styleUrl: './inbox.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InboxPageComponent {
  protected readonly views = ['All open', 'Assigned to me', 'Unassigned'];
  /** Widths (%) for the schematic rows; layout only, not data. */
  protected readonly rows = [
    [62, 78, 54],
    [48, 66, 70],
    [70, 58, 62],
    [55, 72, 48],
    [64, 50, 66],
    [52, 68, 58],
    [60, 62, 52],
  ];

  private readonly auth = inject(AuthService);

  /** Next steps for this workspace, reflecting what is already done. */
  protected readonly steps = computed<readonly SetupStep[]>(() => {
    this.auth.role();
    const verified = this.auth.emailVerified();
    const canInvite = this.auth.can('members.invite');
    return [
      {
        title: 'Confirm your email address',
        text: verified
          ? 'Done. Your address is confirmed.'
          : 'Needed before you can invite teammates.',
        done: verified,
        link: verified ? null : '/settings/account',
        action: verified ? null : 'Resend link',
      },
      {
        title: 'Invite your team',
        text: canInvite
          ? 'Add agents and admins; each role sees only what it needs.'
          : 'Ask an owner or admin to invite your teammates.',
        done: false,
        link: canInvite ? '/settings/invites' : '/settings/members',
        action: canInvite ? 'Invite people' : 'View members',
      },
      {
        title: 'Connect a support address or the chat widget',
        text: 'Inbound email and chat become tickets here once ticketing is connected.',
        done: false,
        link: null,
        action: null,
      },
      {
        title: 'Add knowledge for grounded drafts',
        text: 'AI replies cite your articles; without sources they ask a person.',
        done: false,
        link: '/knowledge',
        action: 'Open knowledge',
      },
    ];
  });

  protected readonly capabilities: readonly { icon: IconName; label: string }[] = [
    { icon: 'zap', label: 'Live updates' },
    { icon: 'sparkles', label: 'AI triage' },
    { icon: 'timer', label: 'SLA timers' },
    { icon: 'shield-check', label: 'Human approval' },
  ];
}
