import { LiveAnnouncer } from '@angular/cdk/a11y';
import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  afterNextRender,
  computed,
  inject,
  input,
  signal,
} from '@angular/core';
import { NavigationEnd, Router, RouterLink } from '@angular/router';
import { type DemoStatusResponse } from '@resolve/shared';
import { filter, firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { formatRelative } from '../../core/format/date';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { AiApi } from '../ai/data/ai-api';
import { TicketApi } from '../tickets/data/ticket-api';
import { DemoApi } from './demo-session';
import { type DemoSession, TOUR_KEY, clearDemoSession } from './demo-storage';
import { tourTicketLookup } from './tour-ticket';

interface TourStep {
  readonly title: string;
  readonly text: string;
  /** Page the step belongs to (navigated to on Next/Back), or null to stay. */
  readonly route: string | null;
  /** What to outline on that page. */
  readonly target: string;
  /** The page the step is about (the tour pauses when the visitor goes elsewhere). */
  readonly page: RegExp;
}

const STEPS: readonly TourStep[] = [
  {
    title: 'The live inbox',
    text: 'New email and chat land here as they happen, no refresh needed. Use j and k to move, x to select.',
    route: '/inbox',
    target: '[data-testid="ticket-list"]',
    page: /^\/inbox$/,
  },
  {
    title: 'Open a ticket',
    text: 'Open a ticket the AI has already worked on. The conversation, its details and the AI assistant sit side by side.',
    route: '/inbox',
    // The row of the ticket the tour opens is outlined instead once it is known (targetsOf).
    target: '[data-testid="ticket-list"]',
    page: /^\/(inbox|tickets\/[a-f0-9]{24})$/,
  },
  {
    title: 'Triage and a cited draft',
    text: 'The AI has classified the ticket and drafted a reply. Each sentence carries a numbered source from the knowledge base; open one to see the passage.',
    route: null,
    target: '[data-testid="ai-panel"]',
    page: /^\/tickets\/[a-f0-9]{24}$/,
  },
  {
    title: 'Approve, with review',
    text: 'Sentences without a source are held back. Tick each one (or edit the reply), then approve. The demo never emails anyone: the reply appears under "Simulated emails" in the banner.',
    route: null,
    target: '[data-testid="ai-review"]',
    page: /^\/tickets\/[a-f0-9]{24}$/,
  },
  {
    title: 'The knowledge base',
    text: 'Drafts only cite these articles, and only public ones reach customers. Edit one and the change is indexed live.',
    route: '/knowledge',
    target: '[data-testid="kb-documents"]',
    page: /^\/knowledge$/,
  },
  {
    title: 'The chat widget',
    text: 'One script tag puts this widget on your site. The preview is live: try changing the colour or the greeting.',
    route: '/settings/widget',
    target: '[data-testid="widget-preview"]',
    page: /^\/settings\/widget$/,
  },
];

/** The step that offers to open a ticket (index into STEPS). */
const OPEN_TICKET_STEP = 1;
const MINUTE = 60_000;

/**
 * Demo workspace chrome: a persistent "resets in X min" banner and a guided tour (6 steps:
 * inbox, a ticket, triage + cited draft, approval, knowledge base, widget). Loaded on demand
 * by the shell only in a demo workspace. The tour card is non-modal: the page stays usable.
 */
@Component({
  selector: 'rs-demo-overlay',
  imports: [RouterLink, ButtonDirective, IconComponent],
  template: `
    @if (!gone()) {
      <div class="banner" [class.expired]="expired()" data-testid="demo-banner">
        <rs-icon [name]="expired() ? 'clock' : 'timer'" [size]="16" />
        <p>
          @if (expired()) {
            <strong>This demo workspace has reset.</strong> Start a new one to keep exploring.
          } @else {
            <strong>Demo workspace:</strong> resets in {{ remaining() }}. Sample data only.
            @if (status(); as st) {
              <span class="meta" data-testid="demo-budget">
                {{ st.writesLeft }} {{ st.writesLeft === 1 ? 'change' : 'changes' }} left ·
                @if (st.ai.liveCallsLeft > 0) {
                  {{ st.ai.liveCallsLeft }} live AI
                  {{ st.ai.liveCallsLeft === 1 ? 'call' : 'calls' }}
                  left
                } @else {
                  AI now answers with recorded responses
                }
              </span>
            }
          }
        </p>
        @if (!expired() && status(); as st) {
          <button
            type="button"
            rsButton
            size="sm"
            variant="ghost"
            [attr.aria-expanded]="emailsOpen()"
            aria-controls="demo-emails"
            (click)="toggleEmails()"
            data-testid="demo-emails-toggle"
          >
            <rs-icon name="mail" [size]="14" /> Simulated emails ({{ st.simulatedEmails.length }})
          </button>
        }
        @if (expired()) {
          <button type="button" rsButton size="sm" variant="primary" (click)="restartDemo()">
            Start a new demo
          </button>
        } @else if (step() === null) {
          @if (paused(); as at) {
            <button
              type="button"
              rsButton
              size="sm"
              variant="secondary"
              (click)="openTour(at)"
              data-testid="demo-tour-resume"
            >
              Resume the tour
            </button>
          } @else {
            <button type="button" rsButton size="sm" variant="secondary" (click)="openTour(0)">
              Take the tour
            </button>
          }
        }
      </div>
      @if (emailsOpen() && status(); as st) {
        <section
          id="demo-emails"
          class="emails"
          aria-label="Simulated emails"
          data-testid="demo-emails"
        >
          <p class="emails-note">
            A demo workspace never sends email. These are the replies and surveys it would have
            sent.
          </p>
          @for (m of st.simulatedEmails; track $index) {
            <div class="email" data-testid="demo-email">
              <strong>{{ m.subject }}</strong>
              <span class="meta"
                >to {{ m.to }} · {{ kindLabel[m.kind] }} · {{ formatRelative(m.at) }}
                @if (m.ticketId) {
                  · <a [routerLink]="['/tickets', m.ticketId]">open ticket</a>
                }
              </span>
            </div>
          } @empty {
            <p class="meta">Nothing yet. Approve an AI draft or send a reply to see one here.</p>
          }
        </section>
      }
    }

    @if (current(); as s) {
      <section
        class="tour"
        role="dialog"
        aria-modal="false"
        aria-labelledby="tour-title"
        aria-describedby="tour-text"
        data-testid="demo-tour"
      >
        <p class="count">Step {{ (step() ?? 0) + 1 }} of {{ steps.length }}</p>
        <h2 id="tour-title" class="tour-title" tabindex="-1">{{ s.title }}</h2>
        <p id="tour-text" class="tour-text">{{ s.text }}</p>
        @if (step() === openTicketStep && lookupFailed()) {
          <p class="hint" role="alert" data-testid="demo-tour-lookup-failed">
            The tickets could not be loaded. Check your connection and try again.
          </p>
        } @else if (step() === openTicketStep && tourTicket() === null) {
          <p class="hint" data-testid="demo-tour-no-draft">
            No ticket has an AI draft waiting right now. Open any ticket and choose "Draft a reply"
            in the AI panel to see one written.
          </p>
        }
        @if (missing()) {
          <p class="hint" data-testid="demo-tour-hint">
            {{
              s.route === null
                ? 'Open a ticket from the inbox to see this.'
                : 'This part of the page is still loading.'
            }}
          </p>
        }
        <div class="tour-actions">
          <button type="button" class="skip" (click)="closeTour()">Skip tour</button>
          @if ((step() ?? 0) > 0) {
            <button type="button" rsButton size="sm" variant="ghost" (click)="go(-1)">Back</button>
          }
          @if (step() === openTicketStep && (tourTicket() !== null || lookupFailed())) {
            <button
              type="button"
              rsButton
              size="sm"
              variant="secondary"
              [loading]="opening()"
              (click)="openTourTicket()"
              data-testid="demo-tour-open-ticket"
            >
              {{ lookupFailed() ? 'Try again' : 'Open a ticket with an AI draft' }}
            </button>
          }
          <button
            type="button"
            rsButton
            size="sm"
            variant="primary"
            (click)="go(1)"
            data-testid="demo-tour-next"
          >
            {{ (step() ?? 0) === steps.length - 1 ? 'Finish' : 'Next' }}
          </button>
        </div>
      </section>
    }
  `,
  styleUrl: './demo-overlay.component.scss',
  // Escape closes the tour wherever focus is (pages move focus to their heading on load),
  // unless a dialog or menu is open and takes the key.
  host: { '(document:keydown.escape)': 'onEscape($event)' },
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DemoOverlayComponent {
  readonly session = input.required<DemoSession>();

  private readonly demoApi = inject(DemoApi);
  private readonly ticketApi = inject(TicketApi);
  private readonly aiApi = inject(AiApi);
  protected readonly formatRelative = formatRelative;
  protected readonly openTicketStep = OPEN_TICKET_STEP;
  /**
   * The ticket the "Open a ticket" step opens: one whose AI panel shows a triage result and a
   * proposed draft, found in the workspace's data (tour-ticket.ts). Undefined until looked up,
   * null when no draft is waiting.
   */
  protected readonly tourTicket = signal<string | null | undefined>(undefined);
  /** The last lookup ended in a request error (not the same as "no draft is waiting"). */
  protected readonly lookupFailed = signal(false);
  protected readonly opening = signal(false);
  /** One lookup at a time: a click during the step's own lookup waits for it (tour-ticket.ts). */
  private readonly lookup = tourTicketLookup(
    async () =>
      (
        await firstValueFrom(
          this.ticketApi.list(this.session().workspaceId, { status: 'open', limit: '50' }),
        )
      ).tickets,
    (id) => firstValueFrom(this.aiApi.ticket(this.session().workspaceId, id)),
  );
  protected readonly kindLabel = {
    ticket_reply: 'reply',
    csat_request: 'CSAT survey',
    other: 'email',
  };
  /** From GET /demo/session (refreshed every 30 s); null until the first answer. */
  protected readonly status = signal<DemoStatusResponse | null>(null);
  /** Not a demo account any more (404): the stored hint was stale; show nothing. */
  protected readonly gone = signal(false);
  protected readonly emailsOpen = signal(false);

  private readonly router = inject(Router);
  private readonly auth = inject(AuthService);
  private readonly doc = inject(DOCUMENT);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly announcer = inject(LiveAnnouncer);
  protected readonly steps = STEPS;

  private readonly now = signal(Date.now());
  protected readonly step = signal<number | null>(readTourStep());
  /** The step the tour was on when the visitor went to a page it is not about (else null). */
  protected readonly paused = signal<number | null>(null);
  protected readonly missing = signal(false);
  protected readonly current = computed(() => {
    const i = this.step();
    return i === null ? null : (STEPS[i] ?? null);
  });
  /** The server's expiry wins over the one stored when the demo started. */
  private readonly left = computed(
    () => Date.parse(this.status()?.expiresAt ?? this.session().expiresAt) - this.now(),
  );
  protected readonly expired = computed(() => this.left() <= 0);
  protected readonly remaining = computed(() => {
    const min = Math.max(1, Math.ceil(this.left() / MINUTE));
    return min === 1 ? 'less than a minute' : `${min} min`;
  });

  private outlined: HTMLElement | null = null;
  private finder: ReturnType<typeof setInterval> | null = null;

  constructor() {
    const clock = setInterval(() => {
      this.now.set(Date.now());
    }, 15_000);
    // Inputs are set right after creation: the first status read waits for the first render.
    afterNextRender(() => void this.refreshStatus());
    const poll = setInterval(() => void this.refreshStatus(), 30_000);
    inject(DestroyRef).onDestroy(() => {
      clearInterval(clock);
      clearInterval(poll);
      this.stopFinder();
      this.unmark();
    });
    this.router.events
      .pipe(
        filter((e): e is NavigationEnd => e instanceof NavigationEnd),
        takeUntilDestroyed(),
      )
      .subscribe((e) => {
        this.followNavigation(e.urlAfterRedirects);
        this.highlight();
      });
    afterNextRender(() => {
      this.highlight();
      // A reload on the "Open a ticket" step (setStep did not run).
      if (this.step() === OPEN_TICKET_STEP) void this.findTicket();
    });
  }

  /** Looks the tour ticket up and outlines its row when the step is still on screen. */
  private async findTicket(): Promise<string | null> {
    const result = await this.lookup();
    const found = result.kind === 'found' ? result.ticketId : null;
    this.lookupFailed.set(result.kind === 'failed');
    this.tourTicket.set(found);
    if (this.step() === OPEN_TICKET_STEP) this.highlight();
    return found;
  }

  private async refreshStatus(): Promise<void> {
    if (this.gone() || this.expired()) return;
    try {
      this.status.set(await firstValueFrom(this.demoApi.status()));
    } catch (err: unknown) {
      const e = toAppError(err);
      if (e.status === 404) {
        // The account is not (or no longer) a demo account: forget the hint, drop the chrome.
        clearDemoSession();
        this.closeTour();
        this.gone.set(true);
      } else if (e.status === 401) {
        this.now.set(Number.POSITIVE_INFINITY);
      }
    }
  }

  protected toggleEmails(): void {
    const open = !this.emailsOpen();
    this.emailsOpen.set(open);
    if (open) void this.refreshStatus();
  }

  protected openTour(index: number): void {
    this.setStep(index);
    this.moveTo(STEPS[index]);
    setTimeout(() => {
      this.focusTitle();
    });
  }

  protected go(delta: number): void {
    const next = (this.step() ?? 0) + delta;
    if (next >= STEPS.length) {
      this.closeTour();
      void this.announcer.announce('Tour finished', 'polite');
      return;
    }
    if (next < 0) return;
    this.setStep(next);
    const s = STEPS[next];
    this.moveTo(s);
    if (s)
      void this.announcer.announce(`Step ${next + 1} of ${STEPS.length}: ${s.title}`, 'polite');
    setTimeout(() => {
      this.focusTitle();
    });
  }

  protected onEscape(event: Event): void {
    if (this.step() === null || event.defaultPrevented) return;
    if (
      this.doc.querySelector(
        '.cdk-overlay-container [role="dialog"], [role="alertdialog"], [role="menu"]',
      )
    ) {
      return;
    }
    this.closeTour();
  }

  protected closeTour(): void {
    this.setStep(null);
    this.stopFinder();
    this.unmark();
  }

  /** Opens the ticket found by data (never "the first row": that one may have no AI work). */
  protected async openTourTicket(): Promise<void> {
    if (this.opening()) return;
    this.opening.set(true);
    try {
      const id = this.tourTicket() ?? (await this.findTicket());
      if (!id) return; // the card now says that no draft is waiting
      this.setStep(OPEN_TICKET_STEP + 1);
      await this.router.navigate(['/tickets', id]);
    } finally {
      this.opening.set(false);
    }
  }

  protected async restartDemo(): Promise<void> {
    clearDemoSession();
    await this.auth.logout();
    // Sign-out lands on the sign-in page; a demo visitor wants a new demo instead.
    await this.router.navigateByUrl('/demo');
  }

  /**
   * The visitor left the page the current step is about (say, to create a ticket): put the
   * card away rather than describe a page they are not on; the banner offers to resume.
   */
  private followNavigation(url: string): void {
    const i = this.step();
    const s = i === null ? undefined : STEPS[i];
    if (i === null || !s) return;
    const path = url.split(/[?#]/)[0] ?? url;
    if (s.page.test(path)) return;
    this.step.set(null);
    this.paused.set(i);
  }

  private setStep(index: number | null): void {
    this.paused.set(null);
    this.step.set(index);
    try {
      if (index === null) sessionStorage.setItem(TOUR_KEY, 'done');
      else sessionStorage.setItem(TOUR_KEY, String(index));
    } catch {
      // The tour position just does not survive a reload.
    }
    this.highlight();
    if (index === OPEN_TICKET_STEP) {
      // Looked up each time the step opens: the visitor may have approved a draft meanwhile.
      this.tourTicket.set(undefined);
      this.lookupFailed.set(false);
      void this.findTicket();
    }
  }

  /** What to outline for a step, most specific first. */
  private targetsOf(step: TourStep): string[] {
    const id = this.tourTicket();
    return step === STEPS[OPEN_TICKET_STEP] && id
      ? [`[data-testid="ticket-row"][data-ticket-id="${id}"]`, step.target]
      : [step.target];
  }

  private moveTo(step: TourStep | undefined): void {
    if (!step?.route) return;
    const path = this.router.url.split(/[?#]/)[0];
    if (path !== step.route) void this.router.navigateByUrl(step.route);
  }

  private focusTitle(): void {
    this.host.nativeElement.querySelector<HTMLElement>('#tour-title')?.focus();
  }

  /** Outlines the step's target once it is on screen (pages load their data first). */
  private highlight(): void {
    this.stopFinder();
    this.unmark();
    const s = this.current();
    this.missing.set(false);
    if (!s) return;
    let tries = 0;
    const targets = this.targetsOf(s);
    const find = (): boolean => {
      const el = targets
        .map((t) => this.doc.querySelector<HTMLElement>(t))
        .find((found) => found !== null);
      if (!el) return false;
      this.outlined = el;
      el.setAttribute('data-tour-target', '');
      el.scrollIntoView({ block: 'nearest' });
      return true;
    };
    if (find()) return;
    this.finder = setInterval(() => {
      tries++;
      if (find() || tries > 20) {
        if (tries > 20) this.missing.set(true);
        this.stopFinder();
      }
    }, 250);
  }

  private stopFinder(): void {
    if (this.finder) clearInterval(this.finder);
    this.finder = null;
  }

  private unmark(): void {
    this.outlined?.removeAttribute('data-tour-target');
    this.outlined = null;
  }
}

/** The tour opens on a fresh demo ("0"), resumes after a reload, and stays closed once done. */
function readTourStep(): number | null {
  try {
    const raw = sessionStorage.getItem(TOUR_KEY);
    if (raw === null || raw === 'done') return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 && n < STEPS.length ? n : null;
  } catch {
    return null;
  }
}
