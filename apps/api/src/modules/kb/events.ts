import type { ClientSession } from 'mongoose';
import type { KbIndexState } from '@resolve/shared';
import type { WorkspaceId } from '../../infra/tenancy/context.js';

/**
 * Realtime hook for the KB (ADR-0008). Every KB mutation and every ingestion state change is
 * published here, inside the Mongo transaction that made the change when there is one, so an
 * outbox-backed sink commits the event atomically with it. The composition root passes the
 * sink; until the SSE event catalogue carries `kb.document.changed`, compose uses a sink that
 * only logs at debug level (the UI then refreshes KB lists by polling the status fields).
 */
export type KbDocumentAction =
  | 'created'
  | 'updated'
  | 'deleted'
  | 'published'
  | 'unpublished'
  | 'index_queued'
  | 'index_started'
  | 'indexed'
  | 'index_failed';

export interface KbDocumentChangedEvent {
  type: 'kb.document.changed';
  documentId: string;
  action: KbDocumentAction;
  version: number | null;
  indexState: KbIndexState | null;
}

export interface KbEventSink {
  publish(
    workspaceId: WorkspaceId,
    event: KbDocumentChangedEvent,
    session?: ClientSession,
  ): Promise<void>;
}
