import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  Injector,
  SecurityContext,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { DomSanitizer } from '@angular/platform-browser';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import {
  type AiVerifiedDocument,
  KB_LIMITS,
  type KbChunk,
  type KbDocument,
  type KbDocumentVersion,
  type KbCollection,
} from '@resolve/shared';
import { EMPTY, filter, firstValueFrom, map, switchMap } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDateTime } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { AiApi } from '../ai/data/ai-api';
import { hardenLinks } from '../tickets/data/message-html';
import { MembersDirectory } from '../tickets/data/members-directory';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { KbApi } from './data/kb-api';
import { INDEX_STATE, formatBytes, indexLabel, isStale } from './data/kb-ui';

const KB_ID = /^[a-f0-9]{24}$/;

/**
 * One knowledge document: the sanitised render (the API's `bodyHtml`, through Angular's
 * sanitizer, never client-rendered HTML), the cited passage when opened from an AI citation,
 * indexing state and passages, and for managers: editing with version conflicts, version
 * history, publish/unpublish, re-index and delete. `id = new` creates an article.
 */
@Component({
  selector: 'rs-kb-article-page',
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    SkeletonComponent,
  ],
  templateUrl: './kb-article.page.html',
  styleUrl: './kb-article.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KbArticlePageComponent {
  readonly id = input.required<string>();

  private readonly auth = inject(AuthService);
  private readonly api = inject(KbApi);
  private readonly live = inject(WorkspaceEvents);
  private readonly toast = inject(ToastService);
  private readonly confirm = inject(ConfirmService);
  private readonly router = inject(Router);
  private readonly sanitizer = inject(DomSanitizer);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);

  protected readonly formatDateTime = formatDateTime;
  protected readonly formatBytes = formatBytes;
  protected readonly indexState = INDEX_STATE;
  protected readonly indexLabel = indexLabel;
  protected readonly isStale = isStale;
  protected readonly maxBody = KB_LIMITS.articleBodyMax;

  private readonly query = toSignal(
    inject(ActivatedRoute).queryParamMap.pipe(map((p) => p.get('chunk'))),
    {
      initialValue: null,
    },
  );

  protected readonly workspaceId = computed(() => this.auth.activeWorkspace()?.id ?? null);
  protected readonly canWrite = computed(() => {
    this.auth.role();
    return this.auth.can('kb.write');
  });
  /** Owners and admins mark articles as "verified policy" (`ai.configure`). */
  protected readonly canVerify = computed(() => {
    this.auth.role();
    return this.auth.can('ai.configure');
  });
  private readonly aiApi = inject(AiApi);
  private readonly directory = inject(MembersDirectory);
  /** The verified-policy mark of this article (null: none; undefined: not loaded). */
  protected readonly verifiedMark = signal<AiVerifiedDocument | null | undefined>(undefined);
  /** none, current (this version is verified) or lapsed (edited after it was verified). */
  protected readonly verification = computed<'none' | 'current' | 'lapsed' | null>(() => {
    const mark = this.verifiedMark();
    const d = this.doc();
    if (mark === undefined || !d) return null;
    if (!mark) return 'none';
    return mark.current && mark.docVersion === d.version ? 'current' : 'lapsed';
  });
  protected readonly verifiedBy = computed(() => {
    const by = this.verifiedMark()?.verifiedBy ?? null;
    return by ? (this.directory.find(by) ?? 'a former member') : 'an admin';
  });
  protected readonly creating = computed(() => this.id() === 'new');

  protected readonly doc = signal<KbDocument | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly notFound = signal(false);
  protected readonly chunks = signal<readonly KbChunk[] | null>(null);
  protected readonly collections = signal<readonly KbCollection[]>([]);
  protected readonly versions = signal<
    readonly { version: number; title: string; createdAt: string; size: number }[] | null
  >(null);
  protected readonly viewing = signal<KbDocumentVersion | null>(null);
  protected readonly busy = signal<string | null>(null);

  protected readonly editing = signal(false);
  protected readonly title = signal('');
  protected readonly body = signal('');
  protected readonly tags = signal('');
  protected readonly visibility = signal<'internal' | 'public'>('internal');
  protected readonly collectionId = signal('');
  protected readonly baseVersion = signal(0);
  protected readonly conflict = signal<KbDocument | null>(null);
  protected readonly formError = signal<string | null>(null);
  protected readonly tab = signal<'write' | 'preview'>('write');
  /** Sanitised render of the unsaved text (null: show the saved version). */
  protected readonly draftHtml = signal<string | null>(null);
  protected readonly previewState = signal<'idle' | 'loading' | 'error'>('idle');
  protected readonly previewError = signal<string | null>(null);
  private previewSeq = 0;

  protected readonly html = computed(() => {
    const d = this.doc();
    return d ? (this.sanitizer.sanitize(SecurityContext.HTML, d.bodyHtml) ?? '') : '';
  });
  /** The passage an AI citation points at (opened with ?chunk=). */
  protected readonly cited = computed(() => {
    const id = this.query();
    return id ? (this.chunks()?.find((c) => c.id === id) ?? null) : null;
  });
  protected readonly dirty = computed(() => {
    const d = this.doc();
    if (this.creating()) return !!(this.title().trim() || this.body().trim());
    return (
      !!d &&
      (this.title() !== d.title ||
        this.body() !== d.body ||
        this.tags() !== d.tags.join(', ') ||
        this.visibility() !== d.visibility ||
        this.collectionId() !== (d.collectionId ?? ''))
    );
  });

  constructor() {
    effect(() => {
      const ws = this.workspaceId();
      const id = this.id();
      untracked(() => {
        if (!ws) return;
        void this.loadCollections(ws);
        if (id === 'new') {
          this.startCreate();
          return;
        }
        void this.load(ws, id);
      });
    });

    toObservable(this.workspaceId)
      .pipe(
        switchMap((ws) => (ws ? this.live.events(ws) : EMPTY)),
        filter(
          (e) =>
            e.kind === 'event' &&
            e.type === 'kb.document.changed' &&
            e.data.documentId === this.id(),
        ),
        takeUntilDestroyed(),
      )
      .subscribe(() => {
        const ws = this.workspaceId();
        if (ws) void this.refresh(ws);
      });
  }

  private startCreate(): void {
    this.doc.set(null);
    this.editing.set(true);
    this.title.set('');
    this.body.set('');
    this.tags.set('');
    this.visibility.set('internal');
    this.collectionId.set('');
  }

  private async loadCollections(ws: string): Promise<void> {
    try {
      this.collections.set((await firstValueFrom(this.api.collections(ws))).collections);
    } catch {
      this.collections.set([]);
    }
  }

  protected async load(ws: string, id: string): Promise<void> {
    this.loadError.set(null);
    this.notFound.set(false);
    this.doc.set(null);
    this.editing.set(false);
    this.viewing.set(null);
    this.versions.set(null);
    if (!KB_ID.test(id)) {
      this.notFound.set(true);
      return;
    }
    try {
      const d = await firstValueFrom(this.api.document(ws, id));
      this.doc.set(d);
      void this.loadChunks(ws, id);
      if (this.canWrite()) void this.loadVersions(ws, id);
      void this.loadVerified(ws, id);
      this.afterRender();
    } catch (err: unknown) {
      const e = toAppError(err);
      if (e.status === 404) this.notFound.set(true);
      else this.loadError.set(e);
    }
  }

  protected retry(): void {
    const ws = this.workspaceId();
    if (ws) void this.load(ws, this.id());
  }

  /** Live indexing progress: update status fields; never overwrite an open editor. */
  private async refresh(ws: string): Promise<void> {
    try {
      const d = await firstValueFrom(this.api.document(ws, this.id()));
      const current = this.doc();
      if (this.editing() && current && d.version !== current.version) {
        this.toast.info('Someone else changed this article', {
          description: `Version ${d.version} was saved. Saving your edit will ask you to resolve it.`,
        });
      }
      this.doc.set(d);
      if (d.index.state === 'ready') void this.loadChunks(ws, d.id);
      if (this.canWrite()) void this.loadVersions(ws, d.id);
      if (!this.editing()) this.afterRender();
    } catch {
      // Deleted or no longer visible: the next action will say so.
    }
  }

  private async loadVerified(ws: string, id: string): Promise<void> {
    this.verifiedMark.set(undefined);
    if (!this.canVerify()) return;
    void this.directory.load(ws);
    try {
      const { documents } = await firstValueFrom(this.aiApi.verifiedDocuments(ws));
      if (id === this.id())
        this.verifiedMark.set(documents.find((v) => v.documentId === id) ?? null);
    } catch {
      // Without the list the toggle is hidden; nothing else depends on it.
    }
  }

  /**
   * "Verified policy": drafts may state refunds, credits, approvals, timelines, prices and
   * account actions from this article without a review flag. Bound to the current version.
   */
  protected async setVerified(on: boolean): Promise<void> {
    const ws = this.workspaceId();
    const d = this.doc();
    if (!ws || !d || this.busy()) return;
    if (on) {
      const ok = await this.confirm.ask({
        title: `Mark "${d.title}" as verified policy?`,
        message:
          'AI drafts may then state refunds, credits, approvals, timelines, prices and account actions from this article without asking an agent to check them. The mark covers this version (v' +
          String(d.version) +
          '); any later edit removes it until someone verifies it again. The change is audited.',
        confirmLabel: 'Mark as verified policy',
      });
      if (!ok) return;
    }
    this.busy.set('verify');
    try {
      if (on) this.verifiedMark.set(await firstValueFrom(this.aiApi.verifyDocument(ws, d.id)));
      else {
        await firstValueFrom(this.aiApi.unverifyDocument(ws, d.id));
        this.verifiedMark.set(null);
      }
      this.toast.success(on ? 'Marked as verified policy' : 'Verified-policy mark removed');
    } catch (err: unknown) {
      this.toast.error('The mark was not changed', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  private async loadChunks(ws: string, id: string): Promise<void> {
    try {
      this.chunks.set((await firstValueFrom(this.api.chunks(ws, id))).chunks);
      this.afterRender();
    } catch {
      this.chunks.set(null);
    }
  }

  private async loadVersions(ws: string, id: string): Promise<void> {
    try {
      this.versions.set((await firstValueFrom(this.api.versions(ws, id))).versions);
    } catch {
      this.versions.set(null);
    }
  }

  protected showWrite(): void {
    this.previewSeq++;
    this.previewState.set('idle');
    this.tab.set('write');
  }

  /**
   * Preview: unsaved changes are rendered by the server's sanitiser (`/kb/preview`, the same
   * one a save uses); without changes the saved render is shown. Only on an explicit click.
   */
  protected async showPreview(): Promise<void> {
    this.tab.set('preview');
    const ws = this.workspaceId();
    this.draftHtml.set(null);
    this.previewError.set(null);
    if (!ws || !this.canWrite() || !this.dirty() || !this.body().trim()) {
      this.previewState.set('idle');
      this.afterRender();
      return;
    }
    const seq = ++this.previewSeq;
    this.previewState.set('loading');
    try {
      const res = await firstValueFrom(this.api.preview(ws, this.body()));
      if (seq !== this.previewSeq) return;
      this.draftHtml.set(this.sanitizer.sanitize(SecurityContext.HTML, res.bodyHtml) ?? '');
      this.previewState.set('idle');
      this.afterRender();
    } catch (err: unknown) {
      if (seq !== this.previewSeq) return;
      this.previewError.set(toAppError(err).message);
      this.previewState.set('error');
      this.afterRender();
    }
  }

  /** Harden links in the render and bring the cited passage (or #anchor) into view. */
  private afterRender(): void {
    afterNextRender(
      () => {
        const root = this.host.nativeElement;
        const body = root.querySelector<HTMLElement>('.kb-body');
        if (body) hardenLinks(body);
        root.querySelector<HTMLElement>('[data-testid="kb-cited"]')?.focus();
      },
      { injector: this.injector },
    );
  }

  protected startEdit(): void {
    const d = this.doc();
    if (!d) return;
    this.title.set(d.title);
    this.body.set(d.body);
    this.tags.set(d.tags.join(', '));
    this.visibility.set(d.visibility);
    this.collectionId.set(d.collectionId ?? '');
    this.baseVersion.set(d.version);
    this.conflict.set(null);
    this.formError.set(null);
    this.tab.set('write');
    this.editing.set(true);
  }

  protected async cancelEdit(): Promise<void> {
    if (this.dirty()) {
      const ok = await this.confirm.ask({
        title: 'Discard your changes?',
        message: 'Your edits to this article are not saved.',
        confirmLabel: 'Discard',
        tone: 'danger',
      });
      if (!ok) return;
    }
    if (this.creating()) {
      void this.router.navigateByUrl('/knowledge');
      return;
    }
    this.editing.set(false);
    this.conflict.set(null);
  }

  private tagList(): string[] {
    return [
      ...new Set(
        this.tags()
          .split(',')
          .map((t) => t.trim().toLowerCase())
          .filter(Boolean),
      ),
    ].slice(0, KB_LIMITS.tagsMax);
  }

  protected async save(event?: Event): Promise<void> {
    event?.preventDefault();
    const ws = this.workspaceId();
    if (!ws) return;
    const title = this.title().trim();
    if (!title) {
      this.formError.set('Give the article a title.');
      return;
    }
    if (this.body().length > KB_LIMITS.articleBodyMax) {
      this.formError.set('The article is too long.');
      return;
    }
    this.formError.set(null);
    this.busy.set('save');
    try {
      if (this.creating()) {
        const res = await firstValueFrom(
          this.api.createArticle(ws, {
            title: title.slice(0, KB_LIMITS.titleMax),
            body: this.body(),
            visibility: this.visibility(),
            tags: this.tagList(),
            collectionId: this.collectionId() || null,
          }),
        );
        this.toast.success(
          res.deduplicated ? 'An identical article already exists' : 'Article created',
          {
            description: 'Saved as a draft. Publish it when it is ready for the AI to cite.',
          },
        );
        this.editing.set(false);
        await this.router.navigate(['/knowledge', res.document.id]);
        return;
      }
      const d = await firstValueFrom(
        this.api.update(ws, this.id(), {
          version: this.baseVersion(),
          title: title.slice(0, KB_LIMITS.titleMax),
          body: this.body(),
          visibility: this.visibility(),
          tags: this.tagList(),
          collectionId: this.collectionId() || null,
        }),
      );
      this.doc.set(d);
      this.editing.set(false);
      this.conflict.set(null);
      this.toast.success('Saved', {
        description:
          d.status === 'published'
            ? 'Re-indexing; the AI uses the new text when it is ready.'
            : undefined,
      });
      void this.loadVersions(ws, d.id);
      this.afterRender();
    } catch (err: unknown) {
      const e = toAppError(err);
      if (e.status === 409 && !this.creating()) {
        // Someone saved first: keep this edit, show what changed, let the person decide.
        try {
          this.conflict.set(await firstValueFrom(this.api.document(ws, this.id())));
        } catch {
          this.formError.set(e.message);
        }
      } else {
        this.formError.set(e.message);
      }
    } finally {
      this.busy.set(null);
    }
  }

  /** Conflict: base the edit on the latest version (keeping the person's text) and save again. */
  protected async overwrite(): Promise<void> {
    const latest = this.conflict();
    if (!latest) return;
    this.baseVersion.set(latest.version);
    this.conflict.set(null);
    await this.save();
  }

  protected takeTheirs(): void {
    const latest = this.conflict();
    if (!latest) return;
    this.doc.set(latest);
    this.conflict.set(null);
    this.editing.set(false);
    this.afterRender();
  }

  protected async setPublished(publish: boolean): Promise<void> {
    const ws = this.workspaceId();
    const d = this.doc();
    if (!ws || !d) return;
    if (!publish) {
      const ok = await this.confirm.ask({
        title: `Unpublish "${d.title}"?`,
        message: 'The AI stops citing it at once. It stays here as a draft.',
        confirmLabel: 'Unpublish',
      });
      if (!ok) return;
    }
    this.busy.set('publish');
    try {
      this.doc.set(await firstValueFrom(this.api.publish(ws, d.id, publish)));
      this.toast.success(publish ? 'Published: the AI may cite it' : 'Unpublished');
    } catch (err: unknown) {
      this.toast.error('Not changed', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected async reindex(): Promise<void> {
    const ws = this.workspaceId();
    const d = this.doc();
    if (!ws || !d) return;
    this.busy.set('reindex');
    try {
      const res = await firstValueFrom(this.api.reindex(ws, d.id));
      this.doc.update((x) => (x ? { ...x, index: res.document.index } : x));
      this.toast.info(res.queued ? 'Re-indexing' : 'Already indexed');
    } catch (err: unknown) {
      this.toast.error('Not re-indexed', { description: toAppError(err).message });
    } finally {
      this.busy.set(null);
    }
  }

  protected async remove(): Promise<void> {
    const ws = this.workspaceId();
    const d = this.doc();
    if (!ws || !d) return;
    const ok = await this.confirm.ask({
      title: `Delete "${d.title}"?`,
      message:
        'It is removed from the knowledge base and the AI stops citing it. This cannot be undone.',
      confirmLabel: 'Delete',
      tone: 'danger',
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.remove(ws, d.id));
      this.toast.success('Deleted');
      await this.router.navigateByUrl('/knowledge');
    } catch (err: unknown) {
      this.toast.error('Not deleted', { description: toAppError(err).message });
    }
  }

  protected async viewVersion(version: number): Promise<void> {
    const ws = this.workspaceId();
    if (!ws) return;
    try {
      this.viewing.set(await firstValueFrom(this.api.version(ws, this.id(), version)));
    } catch (err: unknown) {
      this.toast.error('Could not load that version', { description: toAppError(err).message });
    }
  }

  /** Restore = edit with the old title/body, based on the current version (a new version). */
  protected restore(v: KbDocumentVersion): void {
    this.startEdit();
    this.title.set(v.title);
    this.body.set(v.body);
    this.viewing.set(null);
    this.toast.info(`Version ${v.version} loaded into the editor`, {
      description: 'Review and save to restore it.',
    });
  }
}
