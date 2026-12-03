import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { sendStoredFile } from '../../http/file-response.js';
import { tenantContext } from '../../http/middleware/auth.js';
import { sanitizeEmailHtml } from '../inbound/email.js';
import type { TicketsService } from './service.js';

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
    const hit = await tickets.openAttachment(
      tenantContext(res),
      params.ticketId,
      params.messageId,
      params.attachmentId,
    );
    // Never a page of the app (ADR-0022): a sandboxed, unsniffable download; raster images may
    // be shown inline (the dashboard fetches them with the token and uses a blob: URL).
    await sendStoredFile(res, hit, query.disposition);
  });

  bind(CONTRACTS.retryMessageDelivery, [], async ({ params }, _req, res) => {
    res.json(await tickets.retryDelivery(tenantContext(res), params.ticketId, params.messageId));
  });
}
