import { type KbDocumentSummary, type KbIndexState } from '@resolve/shared';
import { type BadgeTone } from '../../../ui/badge/badge.component';

export const INDEX_STATE: Record<KbIndexState, { label: string; tone: BadgeTone }> = {
  queued: { label: 'Queued', tone: 'neutral' },
  processing: { label: 'Indexing', tone: 'info' },
  ready: { label: 'Searchable', tone: 'success' },
  failed: { label: 'Indexing failed', tone: 'danger' },
};

/** "Indexing 12/40" while embedding, else the state label. */
export function indexLabel(doc: KbDocumentSummary): string {
  const p = doc.index.progress;
  if (doc.index.state === 'processing' && p && p.total > 0)
    return `Indexing ${p.embedded}/${p.total}`;
  return INDEX_STATE[doc.index.state].label;
}

/** Drafts are searchable by managers only; a published one with an old index is still served. */
export function isStale(doc: KbDocumentSummary): boolean {
  return doc.index.indexedVersion !== null && doc.index.indexedVersion < doc.version;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
