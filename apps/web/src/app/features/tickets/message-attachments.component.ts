import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  NgZone,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { MatDialog, MatDialogConfig } from '@angular/material/dialog';
import {
  attachmentFileName,
  isAttachmentContentType,
  type Attachment,
  type AttachmentNote,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { IconButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import type { IconName } from '../../ui/icon/icons';
import { ToastService } from '../../ui/toast/toast.service';
import {
  AttachmentViewerComponent,
  type AttachmentViewerData,
} from './attachment-viewer.component';
import { AttachmentsApi } from './data/attachments-api';

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Why a file has no content, in words (ADR-0022 notes). */
export const ATTACHMENT_NOTE_TEXT: Record<AttachmentNote, string> = {
  unsupported_type: 'Not kept: only PNG, JPEG, WebP and PDF files are stored',
  too_large: 'Not kept: over the 2 MB or image size limit',
  too_many: 'Not kept: only the first 5 files of a message are stored',
  quota_exceeded: 'Not kept: the workspace storage allowance is used up',
  not_stored: 'Content not stored',
};

/** Previews fetched per message at most (each is one authenticated request). */
const MAX_PREVIEWS = 5;

/** A short type label and icon for a file card. */
function fileKind(a: Attachment): { label: string; icon: IconName } {
  if (a.contentType === 'application/pdf') return { label: 'PDF', icon: 'file-text' };
  if (a.contentType.startsWith('image/')) {
    const sub = a.contentType.slice(6).toUpperCase();
    return { label: sub === 'JPEG' ? 'JPG' : sub, icon: 'image' };
  }
  return { label: 'File', icon: 'file' };
}

/**
 * The files of one thread message. Stored raster images show as a thumbnail card (fetched with
 * the token, shown through a blob: URL in an <img>) that opens a full-size viewer; every other
 * file is a file card with its type, name, size and a download. Downloads are fetched with the
 * token and saved through a blob: link, never opened in the app origin. A preview that cannot be
 * fetched or decoded (a CSP without blob:, a corrupt file) falls back to the file card. Files kept
 * as metadata say why.
 */
@Component({
  selector: 'rs-message-attachments',
  imports: [IconButtonDirective, IconComponent],
  template: `
    <ul class="files" role="list" aria-label="Attachments" data-testid="message-attachments">
      @for (a of attachments(); track $index; let i = $index) {
        <li class="item" data-testid="attachment">
          @if (a.id && thumb(a, i)) {
            <figure class="thumb-card" data-testid="attachment-thumb">
              <button
                type="button"
                class="thumb-open"
                [attr.aria-label]="'View image ' + a.name"
                [disabled]="!previews()[a.id]"
                (click)="view(a)"
                data-testid="attachment-open"
              >
                @if (previews()[a.id]; as src) {
                  <img
                    class="thumb"
                    [src]="src"
                    [alt]="'Preview of ' + a.name"
                    (error)="previewFailed(a.id)"
                    data-testid="attachment-preview"
                  />
                } @else {
                  <span class="thumb-loading" aria-hidden="true">
                    <rs-icon name="image" [size]="20" />
                  </span>
                }
              </button>
              <figcaption class="caption">
                <span class="name" [attr.title]="a.name">{{ a.name }}</span>
                <span class="size">{{ size(a.size) }}</span>
                <button
                  type="button"
                  rsIconButton
                  size="sm"
                  [label]="'Download ' + a.name"
                  [loading]="downloading() === a.id"
                  (click)="download(a)"
                  data-testid="attachment-download"
                >
                  <rs-icon name="download" />
                </button>
              </figcaption>
            </figure>
          } @else {
            <div class="file-card" [class.missing]="!a.id" data-testid="attachment-file">
              <span class="glyph" aria-hidden="true">
                <rs-icon [name]="a.id ? kind(a).icon : 'paperclip'" [size]="18" />
              </span>
              <span class="meta">
                <span class="name text" [attr.title]="a.name">{{ a.name }}</span>
                <span class="size">
                  @if (a.id) {
                    {{ kind(a).label }} ·
                  }
                  {{ size(a.size) }}
                </span>
                @if (!a.id && a.note) {
                  <span class="note" data-testid="attachment-note">{{ noteText[a.note] }}</span>
                }
              </span>
              @if (a.id) {
                <button
                  type="button"
                  rsIconButton
                  size="sm"
                  [label]="'Download ' + a.name"
                  [loading]="downloading() === a.id"
                  (click)="download(a)"
                  data-testid="attachment-download"
                >
                  <rs-icon name="download" />
                </button>
              }
            </div>
          }
        </li>
      }
      @if (omitted()) {
        <li class="omitted">{{ omitted() }} more not kept (the message was over the size limit)</li>
      }
    </ul>
  `,
  styles: `
    :host {
      display: block;
      min-width: 0;
    }
    .files {
      display: flex;
      flex-wrap: wrap;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
      font: var(--rs-text-body-sm);
      list-style: none;
    }
    .item {
      display: flex;
      min-width: 0;
      max-width: 100%;
    }
    /* Image: the real aspect ratio inside at most 240 x 180, name and download beneath. */
    .thumb-card {
      display: grid;
      width: max-content;
      /* 240 px of image plus the 1 px border on each side. */
      max-width: min(242px, 100%);
      margin: 0;
      overflow: hidden;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-raised);
    }
    .thumb-open {
      display: grid;
      place-items: center;
      min-width: 96px;
      min-height: 72px;
      margin: 0;
      padding: 0;
      border: 0;
      background: var(--rs-surface-sunken);
      cursor: zoom-in;
    }
    .thumb-open:disabled {
      cursor: progress;
    }
    .thumb-open:focus-visible {
      outline-offset: -2px;
    }
    .thumb {
      display: block;
      width: auto;
      height: auto;
      min-width: 96px;
      min-height: 72px;
      max-width: min(240px, 100%);
      max-height: 180px;
      object-fit: contain;
    }
    .thumb-loading {
      display: grid;
      place-items: center;
      width: 160px;
      max-width: 100%;
      height: 120px;
      color: var(--rs-text-subtle);
    }
    .caption {
      display: flex;
      align-items: center;
      gap: var(--rs-space-1);
      min-width: 0;
      padding: var(--rs-space-1) var(--rs-space-1) var(--rs-space-1) var(--rs-space-2);
      border-top: 1px solid var(--rs-border);
    }
    .caption .name {
      flex: 1 1 auto;
      min-width: 0;
    }
    /* Every other file: a compact card with a type glyph. */
    .file-card {
      display: flex;
      align-items: center;
      gap: var(--rs-space-2);
      width: 18rem;
      max-width: 100%;
      min-width: 0;
      padding: var(--rs-space-2);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-md);
      background: var(--rs-surface-raised);
    }
    .file-card.missing {
      border-style: dashed;
      background: transparent;
    }
    .glyph {
      display: grid;
      flex: none;
      place-items: center;
      width: 2.25rem;
      height: 2.25rem;
      border-radius: var(--rs-radius-sm);
      background: var(--rs-accent-soft);
      color: var(--rs-accent-text);
    }
    .missing .glyph {
      background: var(--rs-neutral-bg);
      color: var(--rs-text-muted);
    }
    .meta {
      display: grid;
      flex: 1 1 auto;
      gap: 1px;
      min-width: 0;
    }
    .name {
      overflow: hidden;
      color: var(--rs-text);
      font: var(--rs-text-body-sm);
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .size,
    .note,
    .omitted {
      color: var(--rs-text-muted);
      font: var(--rs-text-caption);
    }
    .size {
      flex: none;
      white-space: nowrap;
    }
    .omitted {
      flex-basis: 100%;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MessageAttachmentsComponent {
  private readonly api = inject(AttachmentsApi);
  private readonly auth = inject(AuthService);
  private readonly toast = inject(ToastService);
  private readonly dialog = inject(MatDialog);
  private readonly zone = inject(NgZone);

  readonly ticketId = input.required<string>();
  readonly messageId = input.required<string>();
  readonly attachments = input.required<readonly Attachment[]>();
  readonly omitted = input(0);

  protected readonly previews = signal<Record<string, string>>({});
  /** Previews that could not be fetched or decoded: shown as file cards instead. */
  protected readonly failed = signal<ReadonlySet<string>>(new Set());
  protected readonly downloading = signal<string | null>(null);
  protected readonly size = formatBytes;
  protected readonly kind = fileKind;
  protected readonly noteText = ATTACHMENT_NOTE_TEXT;

  private readonly urls = new Set<string>();
  /** Previews being fetched: a re-run of the effect never asks for them again. */
  private readonly inFlight = new Set<string>();
  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      for (const url of this.urls) URL.revokeObjectURL(url);
      this.urls.clear();
    });
    effect(() => {
      const wanted = this.attachments()
        .filter((a): a is Attachment & { id: string } => a.previewable && a.id !== null)
        .slice(0, MAX_PREVIEWS);
      // Depends on the attachments only: a preview arriving must not start the others again.
      untracked(() => {
        for (const a of wanted) void this.loadPreview(a.id);
      });
    });
  }

  /** A thumbnail card: a stored raster image among the first previews that has not failed. */
  protected thumb(a: Attachment, index: number): boolean {
    if (!a.previewable || !a.id || this.failed().has(a.id)) return false;
    const before = this.attachments()
      .slice(0, index)
      .filter((x) => x.previewable && x.id !== null).length;
    return before < MAX_PREVIEWS;
  }

  protected previewFailed(id: string): void {
    this.failed.update((s) => new Set([...s, id]));
  }

  private ref(attachmentId: string) {
    const workspaceId = this.auth.activeWorkspace()?.id;
    if (!workspaceId) return null;
    return { workspaceId, ticketId: this.ticketId(), messageId: this.messageId(), attachmentId };
  }

  private async loadPreview(id: string): Promise<void> {
    if (this.inFlight.has(id) || this.previews()[id] || this.failed().has(id)) return;
    const ref = this.ref(id);
    if (!ref) return;
    this.inFlight.add(id);
    try {
      const blob = await firstValueFrom(this.api.fetch(ref, 'inline'));
      if (this.destroyed) return;
      const url = URL.createObjectURL(blob);
      this.urls.add(url);
      this.previews.update((p) => ({ ...p, [id]: url }));
    } catch {
      // No thumbnail: the file card keeps the download.
      if (!this.destroyed) this.previewFailed(id);
    } finally {
      this.inFlight.delete(id);
    }
  }

  /** Opens the full-size viewer; focus returns to the thumbnail when it closes. */
  protected view(a: Attachment): void {
    const src = a.id ? this.previews()[a.id] : undefined;
    if (!src) return;
    const config = Object.assign(new MatDialogConfig<AttachmentViewerData>(), {
      data: {
        name: a.name,
        size: formatBytes(a.size),
        src,
        download: () => this.download(a),
      },
      width: 'auto',
      maxWidth: 'min(96vw, 72rem)',
      maxHeight: '92vh',
      ariaLabel: `Image ${a.name}`,
      autoFocus: 'first-tabbable',
      restoreFocus: true,
      backdropClass: 'rs-backdrop',
      panelClass: 'rs-viewer-panel',
    });
    this.dialog.open(AttachmentViewerComponent, config);
  }

  protected async download(a: Attachment): Promise<void> {
    if (!a.id || this.downloading()) return;
    const ref = this.ref(a.id);
    if (!ref) return;
    this.downloading.set(a.id);
    try {
      const blob = await firstValueFrom(this.api.fetch(ref));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      // Saved under an extension that matches the verified type, whatever the sender named it.
      link.download = isAttachmentContentType(a.contentType)
        ? attachmentFileName(a.name, a.contentType)
        : a.name;
      link.rel = 'noopener';
      document.body.append(link);
      link.click();
      link.remove();
      // Revoked a little later (some browsers read the URL after click returns); outside Angular,
      // so the pending timer never holds up change detection or stability.
      this.zone.runOutsideAngular(() => {
        setTimeout(() => {
          URL.revokeObjectURL(url);
        }, 30_000);
      });
    } catch (err) {
      this.toast.error('Could not download the file', { description: toAppError(err).message });
    } finally {
      this.downloading.set(null);
    }
  }
}
