import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { TicketTrashService } from './trash.js';

/** Per-ticket delete, the trash, restore and "delete permanently now" (owner/admin only). */
export function registerTicketTrashRoutes(bind: Bind, trash: TicketTrashService): void {
  bind(CONTRACTS.deleteTicket, [], async ({ params, query }, _req, res) => {
    res.json(await trash.delete(tenantContext(res), params.ticketId, query.reason));
  });

  bind(CONTRACTS.bulkDeleteTickets, [], async ({ body }, _req, res) => {
    res.json(await trash.bulkDelete(tenantContext(res), body));
  });

  bind(CONTRACTS.listTicketTrash, [], async ({ query }, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await trash.list(tenantContext(res), query));
  });

  bind(CONTRACTS.restoreTicket, [], async ({ params }, _req, res) => {
    res.json(await trash.restore(tenantContext(res), params.ticketId));
  });

  bind(CONTRACTS.purgeTicket, [], async ({ params, body }, _req, res) => {
    await trash.purgeNow(tenantContext(res), params.ticketId, body.confirmNumber);
    res.status(204).end();
  });
}
