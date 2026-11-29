import { LiveAnnouncer } from '@angular/cdk/a11y';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink, RouterOutlet } from '@angular/router';
import { BrandMarkComponent } from '../../ui/brand/brand-mark.component';
import { IconComponent } from '../../ui/icon/icon.component';

/** Split layout for sign-in flows: form column plus a product panel on wide screens. */
@Component({
  selector: 'rs-auth-layout',
  imports: [RouterOutlet, RouterLink, BrandMarkComponent, IconComponent],
  templateUrl: './auth-layout.component.html',
  styleUrl: './auth-layout.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AuthLayoutComponent {
  /**
   * Creates the shared, initially empty live region as soon as this layout loads, so later
   * announcements (form results, banners) fill an existing region: reliable across readers.
   */
  private readonly liveRegion = inject(LiveAnnouncer);

  protected readonly points = [
    {
      icon: 'zap' as const,
      title: 'One live queue',
      text: 'Email and chat land together and update in real time.',
    },
    {
      icon: 'sparkles' as const,
      title: 'Drafts you can trust',
      text: 'Every AI reply cites your own knowledge base.',
    },
    {
      icon: 'shield-check' as const,
      title: 'People stay in charge',
      text: 'Nothing is sent or changed without an approval.',
    },
  ];
}
