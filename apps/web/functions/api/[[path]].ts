import { proxyToApi, type ProxyEnv } from '../_lib/proxy.js';

/** Pages Function: every /api/* request is streamed to the API (ADR-0016). */
export const onRequest = (context: { request: Request; env: ProxyEnv }): Promise<Response> =>
  proxyToApi(context.request, context.env);
