import { Location } from '@angular/common';
import { ChangeDetectionStrategy, Component, type OnInit, inject, signal } from '@angular/core';
import { ActivatedRoute } from '@angular/router';
import { type CsatSurvey, csatSurveySchema } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { ApiClient } from '../../core/api/api-client';
import { toAppError } from '../../core/api/app-error';
import { endpoint } from '../../core/identity/endpoints';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';

type State = 'loading' | 'ready' | 'sending' | 'thanks' | 'already' | 'invalid' | 'error';

const TOKEN = /^v1\.[A-Za-z0-9_-]{20,300}\.[A-Za-z0-9_-]{43}$/;
const RATINGS = [
  { value: 1, label: 'Very poor' },
  { value: 2, label: 'Poor' },
  { value: 3, label: 'Okay' },
  { value: 4, label: 'Good' },
  { value: 5, label: 'Excellent' },
] as const;

/**
 * Public CSAT survey (no login). The email links to `/csat#token=…&rating=N`: the fragment never
 * reaches a server and is removed from the address bar at once. A rating in the link only
 * preselects a choice: nothing is recorded until the customer clicks "Send rating" (mail
 * scanners and link previews open links without anyone deciding anything).
 */
@Component({
  selector: 'rs-csat-page',
  imports: [ButtonDirective, CalloutComponent, IconComponent],
  template: `
    @switch (state()) {
      @case ('loading') {
        <div class="done" aria-busy="true">
          <h1 class="title">Loading your survey…</h1>
        </div>
      }
      @case ('thanks') {
        <div class="done" data-testid="csat-thanks">
          <span class="done-icon ok" aria-hidden="true"
            ><rs-icon name="circle-check" [size]="22"
          /></span>
          <h1 class="title" tabindex="-1">Thank you</h1>
          <p class="sub">Your feedback was sent to {{ survey()?.workspaceName }}.</p>
        </div>
      }
      @case ('already') {
        <div class="done" data-testid="csat-already">
          <span class="done-icon ok" aria-hidden="true"
            ><rs-icon name="circle-check" [size]="22"
          /></span>
          <h1 class="title" tabindex="-1">Feedback already received</h1>
          <p class="sub">A rating was already recorded for this conversation. Thank you.</p>
        </div>
      }
      @case ('invalid') {
        <div class="done" data-testid="csat-invalid">
          <span class="done-icon warn" aria-hidden="true"><rs-icon name="link" [size]="22" /></span>
          <h1 class="title" tabindex="-1">This survey link no longer works</h1>
          <p class="sub">It may be incomplete or expired. You can reply to the email instead.</p>
        </div>
      }
      @case ('error') {
        <div class="done" data-testid="csat-error">
          <h1 class="title" tabindex="-1">The survey could not be loaded</h1>
          <p class="sub">{{ error() }}</p>
          <button type="button" rsButton variant="secondary" (click)="load()">Try again</button>
        </div>
      }
      @default {
        @if (survey(); as s) {
          <form class="csat" (submit)="submit($event)" data-testid="csat-form">
            <div class="head">
              <p class="eyebrow">{{ s.workspaceName }}</p>
              <h1 class="title">How did we do?</h1>
              <p class="sub">Ticket #{{ s.ticketNumber }}: {{ s.subject }}</p>
            </div>
            <fieldset class="ratings">
              <legend class="rs-visually-hidden">Your rating</legend>
              @for (r of ratings; track r.value) {
                <label class="rating" [class.selected]="rating() === r.value">
                  <input
                    type="radio"
                    name="rating"
                    [value]="r.value"
                    [checked]="rating() === r.value"
                    (change)="rating.set(r.value)"
                    [attr.data-testid]="'csat-rating-' + r.value"
                  />
                  <span class="num" aria-hidden="true">{{ r.value }}</span>
                  <span class="lbl">{{ r.label }}</span>
                </label>
              }
            </fieldset>
            <label class="comment">
              <span>Anything else? (optional)</span>
              <textarea
                class="rs-input"
                rows="3"
                maxlength="1000"
                [value]="comment()"
                (input)="comment.set($any($event.target).value)"
                data-testid="csat-comment"
              ></textarea>
            </label>
            @if (error(); as e) {
              <rs-callout tone="danger" [live]="true">{{ e }}</rs-callout>
            }
            <button
              type="submit"
              rsButton
              variant="primary"
              size="lg"
              [block]="true"
              [disabled]="rating() === null"
              [loading]="state() === 'sending'"
              data-testid="csat-submit"
            >
              Send rating
            </button>
          </form>
        }
      }
    }
  `,
  styleUrls: ['../auth/auth.shared.scss', './csat.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CsatPageComponent implements OnInit {
  private readonly api = inject(ApiClient);
  protected readonly ratings = RATINGS;
  protected readonly state = signal<State>('loading');
  protected readonly survey = signal<CsatSurvey | null>(null);
  protected readonly rating = signal<number | null>(null);
  protected readonly comment = signal('');
  protected readonly error = signal<string | null>(null);
  private readonly token: string | null;

  constructor() {
    const route = inject(ActivatedRoute);
    const location = inject(Location);
    const params = new URLSearchParams(route.snapshot.fragment ?? '');
    // The token must not linger in the address bar or history.
    if (route.snapshot.fragment) location.replaceState('/csat');
    const token = params.get('token');
    this.token = token && TOKEN.test(token) ? token : null;
    const rating = Number(params.get('rating'));
    if (Number.isInteger(rating) && rating >= 1 && rating <= 5) this.rating.set(rating);
  }

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    if (!this.token) {
      this.state.set('invalid');
      return;
    }
    this.state.set('loading');
    this.error.set(null);
    try {
      const survey = await firstValueFrom(
        this.api.get(endpoint('getCsatSurvey', { token: this.token }), csatSurveySchema),
      );
      this.survey.set(survey);
      this.state.set(survey.submitted ? 'already' : 'ready');
    } catch (err: unknown) {
      const e = toAppError(err);
      if (e.status === 404 || e.status === 400) this.state.set('invalid');
      else {
        this.error.set(e.message);
        this.state.set('error');
      }
    }
  }

  /** Records the rating: only ever from this explicit submit. */
  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const rating = this.rating();
    if (!this.token || rating === null || this.state() === 'sending') return;
    this.state.set('sending');
    this.error.set(null);
    const comment = this.comment().trim();
    try {
      await firstValueFrom(
        this.api.send('post', endpoint('submitCsat', { token: this.token }), {
          rating,
          ...(comment ? { comment } : {}),
        }),
      );
      this.state.set('thanks');
    } catch (err: unknown) {
      const e = toAppError(err);
      if (e.status === 409) this.state.set('already');
      else if (e.status === 404) this.state.set('invalid');
      else {
        this.error.set(`Your rating was not sent. ${e.message}`);
        this.state.set('ready');
      }
    }
  }
}
