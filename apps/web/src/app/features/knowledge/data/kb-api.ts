import { Injectable, inject } from '@angular/core';
import {
  type CreateKbArticleRequest,
  type CreateKbCollectionRequest,
  type KbDocumentListQuery,
  type KbSearchDebugRequest,
  type UpdateKbDocumentRequest,
  kbChunkListResponseSchema,
  kbCollectionListResponseSchema,
  kbCollectionSchema,
  kbDocumentListResponseSchema,
  kbDocumentQueuedResponseSchema,
  kbDocumentResponseSchema,
  kbDocumentSchema,
  kbDocumentVersionListResponseSchema,
  kbDocumentVersionSchema,
  previewKbMarkdownResponseSchema,
  kbSearchDebugResponseSchema,
  kbSearchResponseSchema,
  kbStatusResponseSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../../../core/api/api-client';
import { endpoint } from '../../../core/identity/endpoints';

export interface UploadFields {
  readonly title?: string;
  readonly collectionId?: string;
  readonly status: 'draft' | 'published';
  readonly visibility: 'internal' | 'public';
  readonly tags: string;
}

/** Typed calls for the Phase 4 knowledge base contracts (packages/shared/src/api/knowledge.ts). */
@Injectable({ providedIn: 'root' })
export class KbApi {
  private readonly api = inject(ApiClient);

  /** Server render of unsaved markdown (same sanitiser as a save; nothing is stored). */
  preview(workspaceId: string, markdown: string) {
    return this.api.post(
      endpoint('previewKbMarkdown', { workspaceId }),
      { markdown },
      previewKbMarkdownResponseSchema,
    );
  }

  collections(workspaceId: string) {
    return this.api.get(
      endpoint('listKbCollections', { workspaceId }),
      kbCollectionListResponseSchema,
    );
  }

  createCollection(workspaceId: string, body: CreateKbCollectionRequest) {
    return this.api.post(endpoint('createKbCollection', { workspaceId }), body, kbCollectionSchema);
  }

  deleteCollection(workspaceId: string, collectionId: string): Observable<void> {
    return this.api.send('delete', endpoint('deleteKbCollection', { workspaceId, collectionId }));
  }

  documents(workspaceId: string, query: Partial<KbDocumentListQuery>) {
    const params: Record<string, string> = {};
    // Optional properties are absent, not undefined (exactOptionalPropertyTypes).
    for (const [key, value] of Object.entries(query)) params[key] = String(value);
    return this.api.get(
      endpoint('listKbDocuments', { workspaceId }),
      kbDocumentListResponseSchema,
      {
        params,
      },
    );
  }

  document(workspaceId: string, documentId: string) {
    return this.api.get(endpoint('getKbDocument', { workspaceId, documentId }), kbDocumentSchema);
  }

  createArticle(workspaceId: string, body: Partial<CreateKbArticleRequest>) {
    return this.api.post(
      endpoint('createKbArticle', { workspaceId }),
      body,
      kbDocumentResponseSchema,
    );
  }

  upload(workspaceId: string, file: File, fields: UploadFields) {
    const form = new FormData();
    form.append('file', file, file.name);
    if (fields.title) form.append('title', fields.title);
    if (fields.collectionId) form.append('collectionId', fields.collectionId);
    form.append('status', fields.status);
    form.append('visibility', fields.visibility);
    if (fields.tags) form.append('tags', fields.tags);
    return this.api.post(
      endpoint('uploadKbDocument', { workspaceId }),
      form,
      kbDocumentResponseSchema,
    );
  }

  update(workspaceId: string, documentId: string, body: UpdateKbDocumentRequest) {
    return this.api.patch(
      endpoint('updateKbDocument', { workspaceId, documentId }),
      body,
      kbDocumentSchema,
    );
  }

  remove(workspaceId: string, documentId: string): Observable<void> {
    return this.api.send('delete', endpoint('deleteKbDocument', { workspaceId, documentId }));
  }

  publish(workspaceId: string, documentId: string, publish: boolean) {
    return this.api.post(
      endpoint(publish ? 'publishKbDocument' : 'unpublishKbDocument', { workspaceId, documentId }),
      {},
      kbDocumentSchema,
    );
  }

  versions(workspaceId: string, documentId: string) {
    return this.api.get(
      endpoint('listKbDocumentVersions', { workspaceId, documentId }),
      kbDocumentVersionListResponseSchema,
    );
  }

  version(workspaceId: string, documentId: string, version: number) {
    return this.api.get(
      endpoint('getKbDocumentVersion', { workspaceId, documentId, version: String(version) }),
      kbDocumentVersionSchema,
    );
  }

  chunks(workspaceId: string, documentId: string) {
    return this.api.get(
      endpoint('listKbDocumentChunks', { workspaceId, documentId }),
      kbChunkListResponseSchema,
    );
  }

  reindex(workspaceId: string, documentId: string) {
    return this.api.post(
      endpoint('reindexKbDocument', { workspaceId, documentId }),
      {},
      kbDocumentQueuedResponseSchema,
    );
  }

  status(workspaceId: string) {
    return this.api.get(endpoint('getKbStatus', { workspaceId }), kbStatusResponseSchema);
  }

  search(workspaceId: string, q: string, includeDrafts: boolean) {
    return this.api.get(endpoint('searchKb', { workspaceId }), kbSearchResponseSchema, {
      params: { q, k: '8', includeDrafts: String(includeDrafts) },
    });
  }

  debug(workspaceId: string, body: Partial<KbSearchDebugRequest> & { q: string }) {
    return this.api.post(
      endpoint('debugKbSearch', { workspaceId }),
      body,
      kbSearchDebugResponseSchema,
    );
  }
}
