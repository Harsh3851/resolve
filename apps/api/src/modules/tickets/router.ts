import { pipeline } from 'node:stream/promises';
import { attachmentFileName, CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import { sanitizeEmailHtml } from '../inbound/email.js';
import type { TicketsService } from './service.js';

/** `attachment; filename="..."; filename*=UTF-8''...` with a safe ASCII fallback (RFC 6266). */
export function contentDisposition(type: 'attachment' | 'inline', name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'attachment';
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

export function registerTicketRoutes(bind: Bind, tickets: TicketsService): void {
  bind(CONTRACTS.listTickets, [], async ({ query }, _req, res) => {
    res.json(await tickets.list(tenantContext(res), query));
  });

  bind(CONTRACTS.createTicket, [], async ({ body }, _req, res) => {
    res.status(201).json(await tickets.create(tenantContext(res), body));
  });

  bind(CONTRACTS.getTicket, [], async ({ params }, _req, res) => {
    res.json(await tickets.get(tenantContext(res), params.ticketId));
  });

  bind(CONTRACTS.updateTicket, [], async ({ params, body }, _req, res) => {
    res.json(await tickets.update(tenantContext(res), params.ticketId, body));
  });

  bind(CONTRACTS.replyToTicket, [], async ({ params, body }, _req, res) => {
    const htmlSanitized = sanitizeEmailHtml(body.html);
    res
      .status(201)
      .json(await tickets.reply(tenantContext(res), params.ticketId, { ...body, htmlSanitized }));
  });

  bind(CONTRACTS.addTicketNote, [], async ({ params, body }, _req, res) => {
    res.status(201).json(await tickets.note(tenantContext(res), params.ticketId, body));
  });

  bind(CONTRACTS.assignTicket, [], async ({ params, body }, _req, res) => {
    res.json(await tickets.assign(tenantContext(res), params.ticketId, body.assigneeId));
  });

  bind(CONTRACTS.mergeTickets, [], async ({ params, body }, _req, res) => {
    res.json(await tickets.merge(tenantContext(res), params.ticketId, body));
  });

  bind(CONTRACTS.bulkUpdateTickets, [], async ({ body }, _req, res) => {
    res.json(await tickets.bulk(tenantContext(res), body));
  });

  bind(CONTRACTS.listTicketMessages, [], async ({ params, query }, _req, res) => {
    res.json(await tickets.listMessages(tenantContext(res), params.ticketId, query));
  });

  bind(CONTRACTS.getTicketMessage, [], async ({ params }, _req, res) => {
    res.json({
      message: await tickets.getMessage(tenantContext(res), params.ticketId, params.messageId),
    });
  });

  bind(CONTRACTS.downloadAttachment, [], async ({ params, query }, _req, res) => {
    const { file, inline, stream } = await tickets.openAttachment(
      tenantContext(res),
      params.ticketId,
      params.messageId,
      params.attachmentId,
    );
    // Never a page of the app (ADR-0022): a sandboxed, unsniffable download; raster images may
    // be shown inline (the dashboard fetches them with the token and uses a blob: URL).
    const disposition = inline && query.disposition === 'inline' ? 'inline' : 'attachment';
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
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    // pipeline destroys the GridFS stream if the client goes away mid-download.
    await pipeline(stream, res);
  });

  bind(CONTRACTS.retryMessageDelivery, [], async ({ params }, _req, res) => {
    res.json(await tickets.retryDelivery(tenantContext(res), params.ticketId, params.messageId));
  });
}
