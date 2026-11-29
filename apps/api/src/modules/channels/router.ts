import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import { tenantContext } from '../../http/middleware/auth.js';
import type { ChannelsService } from './service.js';

export function registerChannelRoutes(bind: Bind, channels: ChannelsService): void {
  bind(CONTRACTS.listChannels, [], async (_input, _req, res) => {
    res.json(await channels.list(tenantContext(res)));
  });

  bind(CONTRACTS.createChannel, [], async ({ body }, _req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .status(201)
      .json(await channels.create(tenantContext(res), body));
  });

  bind(CONTRACTS.rotateChannelSecrets, [], async ({ params }, _req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json(await channels.rotate(tenantContext(res), params.channelId));
  });

  bind(CONTRACTS.deleteChannel, [], async ({ params }, _req, res) => {
    await channels.delete(tenantContext(res), params.channelId);
    res.status(204).end();
  });
}
