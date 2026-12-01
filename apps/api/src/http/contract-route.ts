import type { ApiContract } from '@resolve/shared';
import type { Request, RequestHandler, Response, Router } from 'express';
import type * as z from 'zod';
import type { AuthGuards } from './middleware/auth.js';
import { route, type RouteInput } from './middleware/validate.js';

export const API_PREFIX = '/api/v1';

type Part<C, K extends string> = C extends Record<K, infer S extends z.ZodType> ? S : undefined;
export interface SchemasOf<C> {
  body: Part<C, 'body'>;
  query: Part<C, 'query'>;
  params: Part<C, 'params'>;
  headers: undefined;
}

export interface BinderDeps {
  guards: AuthGuards;
  /** Per authenticated principal (user or API key), ADR-0012. */
  principalLimiter: RequestHandler;
  /** Per workspace, ADR-0012. */
  workspaceLimiter: RequestHandler;
  /** Mandatory allowlisted Origin for cookie routes. */
  originCheck: RequestHandler;
  /**
   * Per-route policy on the authenticated principal, run after authorize (or after authenticate
   * on account routes) with the contract itself, so it applies to the matched route whatever
   * the request path looked like (the live demo's containment, release security RS-H1).
   */
  contractGuard?: (contract: ApiContract) => RequestHandler | undefined;
}

export type Bind = <C extends ApiContract>(
  contract: C,
  extra: readonly RequestHandler[],
  handler: (input: RouteInput<SchemasOf<C>>, req: Request, res: Response) => Promise<void>,
) => void;

/**
 * Mounts a route from its contract: the guards are derived from `contract.auth`,
 * `:workspaceId` and `contract.permission`, and the inputs are validated with the contract's
 * schemas, so the implementation cannot drift from the documented (OpenAPI) behaviour.
 * Order: authenticate -> principal limit -> resolveTenant -> workspace limit -> authorize ->
 * contract guard -> route-specific middleware -> validation -> handler. Validation runs after
 * authorization, so unauthorised callers learn nothing from validation errors.
 */
export function createBinder(router: Router, deps: BinderDeps, bound: Set<string>): Bind {
  return (contract, extra, handler) => {
    if (!contract.path.startsWith(API_PREFIX)) throw new Error(`${contract.operationId}: bad path`);
    if (bound.has(contract.operationId)) throw new Error(`${contract.operationId}: bound twice`);
    bound.add(contract.operationId);
    const chain: RequestHandler[] = [];
    if (contract.auth === 'bearer' || contract.auth === 'bearerOrApiKey') {
      chain.push(
        deps.guards.authenticate(contract.auth === 'bearerOrApiKey'),
        deps.principalLimiter,
      );
    }
    if (contract.auth === 'refreshCookie') chain.push(deps.originCheck);
    if (contract.path.includes(':workspaceId')) {
      if (!contract.permission)
        throw new Error(`${contract.operationId}: tenant route needs a permission`);
      chain.push(
        deps.guards.resolveTenant,
        deps.workspaceLimiter,
        deps.guards.authorize(contract.permission),
      );
    }
    const policy = deps.contractGuard?.(contract);
    if (policy) chain.push(policy);
    chain.push(...extra);
    const schemas = {
      ...(contract.body ? { body: contract.body } : {}),
      ...(contract.query ? { query: contract.query } : {}),
      ...(contract.params ? { params: contract.params } : {}),
    } as unknown as SchemasOf<typeof contract>;
    router[contract.method](
      contract.path.slice(API_PREFIX.length),
      ...chain,
      route(schemas, handler),
    );
  };
}
