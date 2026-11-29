import { LiveAnnouncer } from '@angular/cdk/a11y';
import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  inject,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { NavigationEnd, Router, RouterLink, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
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
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  constructor() {
    // Moving between auth pages (sign in -> create account) focuses the new heading, as the shell does.
    let previous: string | null = null;
    inject(Router)
      .events.pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((e) => {
        const path = e.urlAfterRedirects.split(/[?#]/)[0] ?? '';
        const changed = previous !== null && path !== previous;
        previous = path;
        if (!changed) return;
        afterNextRender(
          () => {
            const h1 = this.host.nativeElement.querySelector<HTMLElement>('main h1');
            if (!h1) return;
            if (!h1.hasAttribute('tabindex')) h1.setAttribute('tabindex', '-1');
            h1.focus({ preventScroll: true });
          },
          { injector: this.injector },
        );
      });
  }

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
