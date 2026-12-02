import { Injectable, inject } from '@angular/core';
import { type Observable } from 'rxjs';
import { ApiClient } from '../../../core/api/api-client';
import { endpoint } from '../../../core/identity/endpoints';

export interface AttachmentRef {
  workspaceId: string;
  ticketId: string;
  messageId: string;
  attachmentId: string;
}

/**
 * Stored attachment content (ADR-0022). Files are fetched with the bearer token as a Blob, never
 * navigated to: raster previews go through a blob: URL in an <img>, everything else is saved.
 */
@Injectable({ providedIn: 'root' })
export class AttachmentsApi {
  private readonly api = inject(ApiClient);

  fetch(ref: AttachmentRef, disposition: 'attachment' | 'inline' = 'attachment'): Observable<Blob> {
    return this.api.blob(endpoint('downloadAttachment', { ...ref }), {
      params: { disposition },
    });
  }
}
