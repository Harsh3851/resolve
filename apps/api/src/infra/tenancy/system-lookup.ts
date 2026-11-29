import { runAsSystem, runInTenant, toWorkspaceId, type Scoped } from './context.js';

/**
 * The approved way for request paths to find a workspace before one is known (API key hash,
 * channel route key, invite token): a minimal lookup runs in an audited system scope and must
 * return only the workspace id; `fn` then runs in that tenant's scope. Returns undefined when
 * the lookup finds nothing.
 */
export async function resolveThenEnterTenant<T>(
  reason: string,
  lookup: () => Promise<string | undefined>,
  fn: () => T,
  options: { requestId?: string; userId?: string } = {},
): Promise<Awaited<Scoped<T>> | undefined> {
  const found = await runAsSystem(reason, lookup, options);
  if (found === undefined) return undefined;
  return runInTenant(
    {
      workspaceId: toWorkspaceId(found),
      ...(options.requestId ? { requestId: options.requestId } : {}),
      ...(options.userId ? { userId: options.userId } : {}),
    },
    fn,
  ) as Awaited<Scoped<T>>;
}
