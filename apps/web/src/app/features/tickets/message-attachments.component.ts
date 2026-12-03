import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  NgZone,
  effect,
  inject,
  input,
  signal,
} from '@angular/core';
import {
  attachmentFileName,
  isAttachmentContentType,
  type Attachment,
  type AttachmentNote,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { IconComponent } from '../../ui/icon/icon.component';
import { ToastService } from '../../ui/toast/toast.service';
import { AttachmentsApi } from './data/attachments-api';

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** Why a file has no content, in words (ADR-0022 notes). */
export const ATTACHMENT_NOTE_TEXT: Record<AttachmentNote, string> = {
  unsupported_type: 'Not kept: only PNG, JPEG, WebP and PDF files are stored',
  too_large: 'Not kept: over the 2 MB limit',
  too_many: 'Not kept: only the first 5 files of a message are stored',
  quota_exceeded: 'Not kept: the workspace storage allowance is used up',
  not_stored: 'Content not stored',
};

/** Previews fetched per message at most (each is one authenticated request). */
const MAX_PREVIEWS = 5;

/**
 * The files of one thread message. Stored files can be downloaded (fetched with the token, then
 * saved through a blob: URL, never opened in the app origin); stored raster images also get a
 * thumbnail through a blob: URL in an <img>. Files kept as metadata say why.
 */
@Component({
  selector: 'rs-message-attachments',
  imports: [ButtonDirective, IconComponent],
  template: `
    <ul class="files" role="list" aria-label="Attachments" data-testid="message-attachments">
      @for (a of attachments(); track $index) {
        <li class="file" data-testid="attachment">
          @if (a.id && previews()[a.id]; as src) {
            <img
              class="thumb"
              [src]="src"
              [alt]="'Preview of ' + a.name"
              data-testid="attachment-preview"
            />
          }
          <span class="meta">
            <span class="name">
              <rs-icon name="paperclip" [size]="14" />
              <span class="text" [attr.title]="a.name">{{ a.name }}</span>
              <span class="muted size">({{ size(a.size) }})</span>
            </span>
            @if (!a.id && a.note) {
              <span class="muted note" data-testid="attachment-note">{{ noteText[a.note] }}</span>
            }
          </span>
          @if (a.id) {
            <button
              type="button"
              rsButton
              size="sm"
              variant="ghost"
              [loading]="downloading() === a.id"
              [attr.aria-label]="'Download ' + a.name"
              (click)="download(a)"
              data-testid="attachment-download"
            >
              <rs-icon name="download" /> Download
            </button>
          }
        </li>
      }
      @if (omitted()) {
        <li class="muted">{{ omitted() }} more not kept (the message was over the size limit)</li>
      }
    </ul>
  `,
  styles: `
    :host {
      display: block;
    }
    .files {
      display: grid;
      gap: var(--rs-space-2);
      margin: 0;
      padding: 0;
      font: var(--rs-text-body-sm);
      list-style: none;
    }
    .file {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: var(--rs-space-2);
      min-width: 0;
    }
    .thumb {
      display: block;
      width: 96px;
      height: 72px;
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-sm, 6px);
      object-fit: cover;
      background: var(--rs-surface-2, transparent);
    }
    .meta {
      display: grid;
      flex: 1 1 12rem;
      gap: 2px;
      min-width: 0;
    }
    .name {
      display: flex;
      align-items: center;
      gap: var(--rs-space-1);
      min-width: 0;
    }
    .text {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .size {
      flex: none;
      white-space: nowrap;
    }
    .muted {
      color: var(--rs-text-muted);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class MessageAttachmentsComponent {
  private readonly api = inject(AttachmentsApi);
  private readonly auth = inject(AuthService);
  private readonly toast = inject(ToastService);
  private readonly zone = inject(NgZone);

  readonly ticketId = input.required<string>();
  readonly messageId = input.required<string>();
  readonly attachments = input.required<readonly Attachment[]>();
  readonly omitted = input(0);

  protected readonly previews = signal<Record<string, string>>({});
  protected readonly downloading = signal<string | null>(null);
  protected readonly size = formatBytes;
  protected readonly noteText = ATTACHMENT_NOTE_TEXT;

  private readonly urls = new Set<string>();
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
      for (const a of wanted) void this.loadPreview(a.id);
    });
  }

  private ref(attachmentId: string) {
    const workspaceId = this.auth.activeWorkspace()?.id;
    if (!workspaceId) return null;
    return { workspaceId, ticketId: this.ticketId(), messageId: this.messageId(), attachmentId };
  }

  private async loadPreview(id: string): Promise<void> {
    if (this.previews()[id]) return;
    const ref = this.ref(id);
    if (!ref) return;
    try {
      const blob = await firstValueFrom(this.api.fetch(ref, 'inline'));
      if (this.destroyed) return;
      const url = URL.createObjectURL(blob);
      this.urls.add(url);
      this.previews.update((p) => ({ ...p, [id]: url }));
    } catch {
      // No thumbnail; the file can still be downloaded.
    }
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
