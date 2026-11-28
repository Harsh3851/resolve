import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { type IconName } from '../../ui/icon/icons';

let nextPreviewId = 0;

export interface Capability {
  readonly icon: IconName;
  readonly title: string;
  readonly text: string;
}

/**
 * Honest placeholder for a feature area that is not connected yet: what will live here,
 * what it will do, and a schematic of its layout (projected via `[rsBlueprint]`).
 */
@Component({
  selector: 'rs-feature-preview',
  imports: [BadgeComponent, IconComponent],
  template: `
    <section class="intro" [attr.aria-labelledby]="headingId">
      <rs-badge [dot]="true">Not connected yet</rs-badge>
      <h2 class="heading" [id]="headingId">{{ heading() }}</h2>
      <p class="text">{{ description() }}</p>
      <ul class="caps" role="list">
        @for (cap of capabilities(); track cap.title) {
          <li class="cap">
            <span class="cap-icon" aria-hidden="true"><rs-icon [name]="cap.icon" /></span>
            <span class="cap-text">
              <span class="cap-title">{{ cap.title }}</span>
              <span class="cap-desc">{{ cap.text }}</span>
            </span>
          </li>
        }
      </ul>
      <ng-content select="[rsPreviewActions]" />
    </section>
    <figure class="preview">
      <div class="preview-frame" aria-hidden="true">
        <ng-content select="[rsBlueprint]" />
      </div>
      <figcaption class="caption">
        <rs-icon name="layers" [size]="14" />
        Layout preview. No data is shown until the feature is connected.
      </figcaption>
    </figure>
  `,
  styleUrl: './feature-preview.component.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FeaturePreviewComponent {
  readonly heading = input.required<string>();
  readonly description = input.required<string>();
  readonly capabilities = input.required<readonly Capability[]>();
  protected readonly headingId = `rs-preview-${++nextPreviewId}`;
}
