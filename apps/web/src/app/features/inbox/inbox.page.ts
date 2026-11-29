import { ChangeDetectionStrategy, Component } from '@angular/core';
import { RouterLink } from '@angular/router';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';

interface SetupStep {
  readonly title: string;
  readonly text: string;
  readonly icon: IconName;
  readonly link: string;
  readonly query?: Record<string, string>;
  readonly action: string;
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

  protected readonly steps: readonly SetupStep[] = [
    {
      title: 'Create your workspace',
      text: 'Accounts and workspaces arrive in the next release.',
      icon: 'users',
      link: '/signup',
      action: 'Create account',
    },
    {
      title: 'Connect a support address or the chat widget',
      text: 'Inbound email and chat become tickets here, in real time.',
      icon: 'mail',
      link: '/settings',
      query: { section: 'workspace' },
      action: 'View channels',
    },
    {
      title: 'Add knowledge for grounded drafts',
      text: 'AI replies cite your articles; without sources they ask a person.',
      icon: 'book-open',
      link: '/knowledge',
      action: 'Open knowledge',
    },
  ];

  protected readonly capabilities: readonly { icon: IconName; label: string }[] = [
    { icon: 'zap', label: 'Live updates' },
    { icon: 'sparkles', label: 'AI triage' },
    { icon: 'timer', label: 'SLA timers' },
    { icon: 'shield-check', label: 'Human approval' },
  ];
}
