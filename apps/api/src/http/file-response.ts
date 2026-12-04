import { pipeline } from 'node:stream/promises';
import { attachmentFileName } from '@resolve/shared';
import type { Response } from 'express';
import type { StoredFile } from '../infra/storage/attachment-store.js';

/** `attachment; filename="..."; filename*=UTF-8''...` with a safe ASCII fallback (RFC 6266). */
export function contentDisposition(type: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'attachment';
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

/**
 * Streams a stored attachment (ADR-0022, ADR-0023): never a page of any origin, but a sandboxed,
 * unsniffable, uncacheable download under a name whose extension matches the verified type.
 * `inline` is honoured only when the file is a raster image (`inlineAllowed`); the dashboard and
 * the widget fetch it with their token and show it through a blob: URL.
 */
export async function sendStoredFile(
  res: Response,
  hit: { file: StoredFile; inline: boolean; stream: NodeJS.ReadableStream },
  requested: 'attachment' | 'inline',
): Promise<void> {
  const { file, stream } = hit;
  const disposition = hit.inline && requested === 'inline' ? 'inline' : 'attachment';
  res.status(200).set({
    'Content-Type': file.meta.contentType,
    'Content-Length': String(file.length),
    // The extension always matches the verified type (files stored before names were fixed too).
    'Content-Disposition': contentDisposition(
      disposition,
      attachmentFileName(file.meta.name, file.meta.contentType),
    ),
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "sandbox; default-src 'none'",
    'Cache-Control': 'private, no-store',
    // Only CORS reads (with a token) may use it cross-origin; no-cors embedding is refused.
    'Cross-Origin-Resource-Policy': 'same-origin',
  });
  // pipeline destroys the GridFS stream if the client goes away mid-download.
  await pipeline(stream, res);
}
