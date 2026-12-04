import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed, toObservable } from '@angular/core/rxjs-interop';
import { Router, RouterLink } from '@angular/router';
import {
  type AiVerifiedDocument,
  KB_LIMITS,
  KB_UPLOAD_TYPES,
  type KbCitation,
  type KbCollection,
  type KbDocumentSummary,
  type KbStatusResponse,
} from '@resolve/shared';
import { EMPTY, filter, firstValueFrom, switchMap } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatRelative } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { EmptyStateComponent } from '../../ui/empty-state/empty-state.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { CommitSelectComponent } from '../../ui/forms/commit-select.component';
import { type SelectOption } from '../../ui/forms/select.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { ToastService } from '../../ui/toast/toast.service';
import { AiApi } from '../ai/data/ai-api';
import { WorkspaceEvents } from '../../core/realtime/workspace-events';
import { KbApi } from './data/kb-api';
import { INDEX_STATE, formatBytes, indexLabel } from './data/kb-ui';

/** A text field of a form (file fields read as empty). */
function fieldText(data: FormData, name: string): string {
  const value = data.get(name);
  return typeof value === 'string' ? value : '';
}

const ACCEPT = Object.values(KB_UPLOAD_TYPES)
  .flatMap((t) => t.extensions)
  .join(',');

/**
 * Knowledge base: collections, the document list with filters and live indexing state,
 * content search, new articles and file uploads. Everyone with `kb.read` reads; owners and
 * admins (`kb.write`) manage.
 */
@Component({
  selector: 'rs-knowledge-page',
  imports: [
    RouterLink,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    CommitSelectComponent,
    EmptyStateComponent,
    ErrorStateComponent,
    IconComponent,
    SkeletonComponent,
  ],
  templateUrl: './knowledge.page.html',
  styleUrl: './knowledge.page.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class KnowledgePageComponent {
  private readonly auth = inject(AuthService);
  private readonly api = inject(KbApi);
  private readonly live = inject(WorkspaceEvents);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly aiApi = inject(AiApi);
  private readonly confirm = inject(ConfirmService);

  /** Owners and admins see and change which articles are verified for AI (`ai.configure`). */
  protected readonly canVerify = computed(() => {
    this.auth.role();
    return this.auth.can('ai.configure');
  });
  /** Verified-policy marks by document id (null until loaded or for other roles). */
  protected readonly verified = signal<ReadonlyMap<string, AiVerifiedDocument> | null>(null);
  protected readonly verifying = signal<string | null>(null);
  /** Verified for AI at the current version, verified at an older version, or not at all. */
  protected verification(d: KbDocumentSummary): 'current' | 'lapsed' | 'none' {
    const mark = this.verified()?.get(d.id);
    if (!mark) return 'none';
    return mark.docVersion === d.version ? 'current' : 'lapsed';
  }
  protected readonly verifiedCount = computed(() => {
    const docs = this.docs() ?? [];
    return docs.filter((d) => d.status === 'published' && this.verification(d) === 'current')
      .length;
  });
  protected readonly publishedCount = computed(
    () => (this.docs() ?? []).filter((d) => d.status === 'published').length,
  );

  protected readonly accept = ACCEPT;
  protected readonly maxBytes = KB_LIMITS.uploadMaxBytes;
  protected readonly indexState = INDEX_STATE;
  protected readonly indexLabel = indexLabel;
  protected readonly formatBytes = formatBytes;
  protected readonly formatRelative = formatRelative;

  protected readonly workspaceId = computed(() => this.auth.activeWorkspace()?.id ?? null);
  protected readonly canWrite = computed(() => {
    this.auth.role();
    return this.auth.can('kb.write');
  });

  protected readonly collections = signal<readonly KbCollection[]>([]);
  protected readonly collectionId = signal<string>('');
  protected readonly status = signal<string>('');
  protected readonly visibility = signal<string>('');
  protected readonly docs = signal<readonly KbDocumentSummary[] | null>(null);
  protected readonly nextBefore = signal<string | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly loadingMore = signal(false);
  protected readonly kbStatus = signal<KbStatusResponse | null>(null);

  protected readonly query = signal('');
  protected readonly results = signal<readonly KbCitation[] | null>(null);
  protected readonly searching = signal(false);
  protected readonly searchDegraded = signal(false);

  protected readonly uploading = signal(false);
  protected readonly showUpload = signal(false);
  protected readonly uploadError = signal<string | null>(null);
  protected readonly newCollection = signal('');

  protected readonly statusOptions: readonly SelectOption[] = [
    { value: '', label: 'Any status' },
    { value: 'published', label: 'Published' },
    { value: 'draft', label: 'Draft' },
  ];
  protected readonly visibilityOptions: readonly SelectOption[] = [
    { value: '', label: 'Any visibility' },
    { value: 'internal', label: 'Internal' },
    { value: 'public', label: 'Public' },
  ];
  protected readonly collectionName = computed(
    () => new Map(this.collections().map((c) => [c.id, c.name])),
  );

  constructor() {
    effect(() => {
      const ws = this.workspaceId();
      this.collectionId();
      this.status();
      this.visibility();
      untracked(() => {
        if (ws) void this.load(ws);
      });
    });
    effect(() => {
      const ws = this.workspaceId();
      untracked(() => {
        if (!ws) return;
        void this.loadCollections(ws);
        void this.loadStatus(ws);
        void this.loadVerified(ws);
      });
    });
    toObservable(this.workspaceId)
      .pipe(
        switchMap((ws) => (ws ? this.live.events(ws) : EMPTY)),
        filter((e) => e.kind === 'reset' || e.type === 'kb.document.changed'),
        takeUntilDestroyed(),
      )
      .subscribe((e) => {
        const ws = this.workspaceId();
        if (!ws) return;
        if (e.kind === 'reset') {
          void this.load(ws);
          return;
        }
        if (e.type === 'kb.document.changed') {
          void this.refreshOne(ws, e.data.documentId, e.data.action === 'deleted');
          void this.loadStatus(ws);
        }
      });
  }

  private filters() {
    return {
      ...(this.collectionId() ? { collectionId: this.collectionId() } : {}),
      ...(this.status() ? { status: this.status() as 'draft' | 'published' } : {}),
      ...(this.visibility() ? { visibility: this.visibility() as 'internal' | 'public' } : {}),
    };
  }

  protected async load(ws: string): Promise<void> {
    this.loadError.set(null);
    try {
      const res = await firstValueFrom(this.api.documents(ws, { ...this.filters(), limit: 50 }));
      this.docs.set(res.documents);
      this.nextBefore.set(res.nextBefore);
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected reload(): void {
    const ws = this.workspaceId();
    if (ws) void this.load(ws);
  }

  protected async more(): Promise<void> {
    const ws = this.workspaceId();
    const before = this.nextBefore();
    if (!ws || !before) return;
    this.loadingMore.set(true);
    try {
      const res = await firstValueFrom(
        this.api.documents(ws, { ...this.filters(), before, limit: 50 }),
      );
      this.docs.update((d) => [...(d ?? []), ...res.documents]);
      this.nextBefore.set(res.nextBefore);
    } catch (err: unknown) {
      this.toast.error('Could not load more', { description: toAppError(err).message });
    } finally {
      this.loadingMore.set(false);
    }
  }

  private async loadCollections(ws: string): Promise<void> {
    try {
      this.collections.set((await firstValueFrom(this.api.collections(ws))).collections);
    } catch {
      // The list still works without collection names.
    }
  }

  private async loadVerified(ws: string): Promise<void> {
    if (!this.canVerify()) return;
    try {
      const { documents } = await firstValueFrom(this.aiApi.verifiedDocuments(ws));
      this.verified.set(new Map(documents.map((d) => [d.documentId, d])));
    } catch {
      // The list works without the marks; the article page still shows its own.
      this.verified.set(null);
    }
  }

  /** Marks a published article as verified policy (or removes the mark), as on its page. */
  protected async setVerified(d: KbDocumentSummary, on: boolean): Promise<void> {
    const ws = this.workspaceId();
    if (!ws || this.verifying()) return;
    if (on) {
      const ok = await this.confirm.ask({
        title: `Verify "${d.title}" for AI?`,
        message: `AI drafts may then state refunds, credits, approvals, timelines, prices and account actions from this article without holding them back. Check the article first. The mark covers this version (v${String(d.version)}); any later edit removes it. The change is audited.`,
        confirmLabel: 'Verify for AI',
      });
      if (!ok) return;
    }
    this.verifying.set(d.id);
    try {
      if (on) {
        const mark = await firstValueFrom(this.aiApi.verifyDocument(ws, d.id));
        this.verified.update((m) => new Map(m ?? []).set(d.id, mark));
      } else {
        await firstValueFrom(this.aiApi.unverifyDocument(ws, d.id));
        this.verified.update((m) => {
          const next = new Map(m ?? []);
          next.delete(d.id);
          return next;
        });
      }
      this.toast.success(on ? `"${d.title}" verified for AI` : 'Verification removed');
    } catch (err: unknown) {
      this.toast.error('The mark was not changed', { description: toAppError(err).message });
    } finally {
      this.verifying.set(null);
    }
  }

  private async loadStatus(ws: string): Promise<void> {
    try {
      this.kbStatus.set(await firstValueFrom(this.api.status(ws)));
    } catch {
      this.kbStatus.set(null);
    }
  }

  /** A live `kb.document.changed`: replace (or drop) that row with the server's version. */
  private async refreshOne(ws: string, documentId: string, deleted: boolean): Promise<void> {
    if (deleted) {
      this.docs.update((d) => d?.filter((x) => x.id !== documentId) ?? null);
      return;
    }
    try {
      const doc = await firstValueFrom(this.api.document(ws, documentId));
      this.docs.update((d) => {
        if (!d) return d;
        const i = d.findIndex((x) => x.id === doc.id);
        if (i < 0) return [doc, ...d];
        const next = [...d];
        if (Date.parse(doc.updatedAt) >= Date.parse(next[i]?.updatedAt ?? '')) next[i] = doc;
        return next;
      });
    } catch {
      // Gone or not visible to this role: leave the list as it is.
    }
  }

  protected async search(event: Event): Promise<void> {
    event.preventDefault();
    const ws = this.workspaceId();
    const q = this.query().trim();
    if (!ws) return;
    if (!q) {
      this.results.set(null);
      return;
    }
    this.searching.set(true);
    try {
      const res = await firstValueFrom(
        this.api.search(ws, q.slice(0, KB_LIMITS.queryMax), this.canWrite()),
      );
      this.results.set(res.results);
      this.searchDegraded.set(res.degraded);
    } catch (err: unknown) {
      this.toast.error('Search failed', { description: toAppError(err).message });
    } finally {
      this.searching.set(false);
    }
  }

  protected clearSearch(): void {
    this.query.set('');
    this.results.set(null);
  }

  protected async addCollection(event: Event): Promise<void> {
    event.preventDefault();
    const ws = this.workspaceId();
    const name = this.newCollection().trim();
    if (!ws || !name) return;
    try {
      const c = await firstValueFrom(
        this.api.createCollection(ws, { name: name.slice(0, 100), description: '' }),
      );
      this.collections.update((list) => [...list, c]);
      this.newCollection.set('');
    } catch (err: unknown) {
      this.toast.error('Collection not created', { description: toAppError(err).message });
    }
  }

  protected async upload(
    event: Event,
    input: HTMLInputElement,
    form: HTMLFormElement,
  ): Promise<void> {
    event.preventDefault();
    const ws = this.workspaceId();
    const file = input.files?.[0];
    this.uploadError.set(null);
    if (!ws) return;
    if (!file) {
      this.uploadError.set('Choose a file to upload.');
      return;
    }
    const ext = file.name.slice(file.name.lastIndexOf('.')).toLowerCase();
    if (!ACCEPT.split(',').includes(ext)) {
      this.uploadError.set('Use a Markdown, text, HTML or PDF file (.md, .txt, .html, .pdf).');
      return;
    }
    if (file.size > KB_LIMITS.uploadMaxBytes) {
      this.uploadError.set(
        `The file is ${formatBytes(file.size)}; the limit is ${formatBytes(KB_LIMITS.uploadMaxBytes)}.`,
      );
      return;
    }
    const data = new FormData(form);
    this.uploading.set(true);
    try {
      const res = await firstValueFrom(
        this.api.upload(ws, file, {
          title: fieldText(data, 'title').trim() || undefined,
          collectionId: this.collectionId() || undefined,
          status: data.get('publish') ? 'published' : 'draft',
          visibility: data.get('public') ? 'public' : 'internal',
          tags: fieldText(data, 'tags'),
        }),
      );
      form.reset();
      this.showUpload.set(false);
      this.docs.update((d) => [res.document, ...(d ?? []).filter((x) => x.id !== res.document.id)]);
      this.toast.success(res.deduplicated ? 'Already in the knowledge base' : 'Uploaded', {
        description: res.deduplicated
          ? 'An identical document exists; it is shown instead.'
          : 'It becomes searchable when indexing finishes.',
      });
    } catch (err: unknown) {
      const error = toAppError(err);
      // A 413 with a storage reason is the workspace or owner allowance, not the file size.
      this.uploadError.set(
        error.status === 413 && !error.reason
          ? `The file is too large (limit ${formatBytes(KB_LIMITS.uploadMaxBytes)}).`
          : error.status === 415
            ? 'This file type or its content is not supported (the content must match the extension).'
            : error.message,
      );
    } finally {
      this.uploading.set(false);
    }
  }

  protected open(doc: { documentId: string; anchor: string | null; chunkId: string }): void {
    void this.router.navigate(['/knowledge', doc.documentId], {
      queryParams: { chunk: doc.chunkId },
      ...(doc.anchor ? { fragment: doc.anchor } : {}),
    });
  }
}
