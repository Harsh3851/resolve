import { proxyToApi, type ProxyEnv } from './_lib/proxy.js';

/** Pages Function: /health is answered by the API (the web shell shows API status). */
export const onRequest = (context: { request: Request; env: ProxyEnv }): Promise<Response> =>
  proxyToApi(context.request, context.env);
