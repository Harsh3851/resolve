import type { Insertable, Kysely, Selectable, Updateable } from 'kysely';
import type { Database } from '../../infra/mysql/db.js';
import type { AiSettingsTable, ToolConfigsTable } from '../../infra/mysql/schema-ai.js';
import type { WorkspaceId } from '../../infra/tenancy/context.js';

/*
 * MySQL side of the AI layer (tenant tables, ADR-0007): settings and consent, tool endpoints and
 * the per-workspace daily usage counters. Every statement carries `workspace_id = <scope>` so the
 * Kysely tenant guard accepts it only in that workspace's scope.
 */

export type AiSettingsRow = Selectable<AiSettingsTable>;
export type ToolConfigRow = Selectable<ToolConfigsTable>;

/** Settings columns as the service writes them (JSON columns as arrays). */
export type AiSettingsWrite = Omit<
  Insertable<AiSettingsTable>,
  'allowed_providers' | 'categories'
> & {
  allowed_providers: string[];
  categories: string[];
};
export type AiSettingsPatch = Omit<
  Updateable<AiSettingsTable>,
  'workspace_id' | 'created_at' | 'allowed_providers' | 'categories'
> & { allowed_providers?: string[]; categories?: string[] };

export const AI_OPS_METRIC = 'ai_ops';
/** Widget-originated AI operations: a separate counter, never charged to `ai_ops`. */
export const AI_WIDGET_OPS_METRIC = 'ai_ops_widget';
/** Share of the workspace's daily quota (and of its provider fair share) widget traffic may use. */
export const WIDGET_SLICE_SHARE = 0.2;

/** Which counter an AI operation is charged to: anonymous widget traffic has its own slice. */
export type AiSlice = 'main' | 'widget';

/** The widget slice's daily operations for a workspace quota (none when the plan has none). */
export const widgetQuota = (quota: number): number =>
  quota <= 0 ? 0 : Math.max(1, Math.floor(quota * WIDGET_SLICE_SHARE));
export const AI_TOKENS_IN_METRIC = 'ai_tokens_in';
export const AI_TOKENS_OUT_METRIC = 'ai_tokens_out';

/** BIGINT values arrive as strings (mysql2 bigNumberStrings). */
const toInt = (v: unknown): number => Number(v);

/** UTC day as stored in `usage_counters.day`. */
export const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

export class AiSettingsRepository {
  constructor(private readonly db: Kysely<Database>) {}

  findSettings(ws: WorkspaceId): Promise<AiSettingsRow | undefined> {
    return this.db
      .selectFrom('ai_settings')
      .selectAll()
      .where('ai_settings.workspace_id', '=', ws)
      .executeTakeFirst();
  }

  async insertSettings(row: AiSettingsWrite): Promise<void> {
    await this.db
      .insertInto('ai_settings')
      .values({
        ...row,
        allowed_providers: JSON.stringify(row.allowed_providers),
        categories: JSON.stringify(row.categories),
      })
      .execute();
  }

  async updateSettings(ws: WorkspaceId, patch: AiSettingsPatch): Promise<void> {
    const { allowed_providers, categories, ...rest } = patch;
    await this.db
      .updateTable('ai_settings')
      .set({
        ...rest,
        ...(allowed_providers ? { allowed_providers: JSON.stringify(allowed_providers) } : {}),
        ...(categories ? { categories: JSON.stringify(categories) } : {}),
      })
      .where('ai_settings.workspace_id', '=', ws)
      .execute();
  }

  /** The workspace's plan quota of AI operations per UTC day (`workspaces.ai_daily_quota`). */
  async dailyQuota(ws: WorkspaceId): Promise<number> {
    const row = await this.db
      .selectFrom('workspaces')
      .select('workspaces.ai_daily_quota')
      .where('workspaces.id', '=', ws)
      .executeTakeFirst();
    return row?.ai_daily_quota ?? 0;
  }

  // ---------------------------------------------------------------- tool endpoints

  findTool(ws: WorkspaceId, tool: 'get_order_status'): Promise<ToolConfigRow | undefined> {
    return this.db
      .selectFrom('tool_configs')
      .selectAll()
      .where('tool_configs.workspace_id', '=', ws)
      .where('tool_configs.tool', '=', tool)
      .executeTakeFirst();
  }

  async insertTool(row: Insertable<ToolConfigsTable>): Promise<void> {
    await this.db.insertInto('tool_configs').values(row).execute();
  }

  async updateTool(
    ws: WorkspaceId,
    tool: 'get_order_status',
    patch: Omit<Updateable<ToolConfigsTable>, 'id' | 'workspace_id' | 'tool' | 'created_at'>,
  ): Promise<void> {
    await this.db
      .updateTable('tool_configs')
      .set(patch)
      .where('tool_configs.workspace_id', '=', ws)
      .where('tool_configs.tool', '=', tool)
      .execute();
  }

  // ---------------------------------------------------------------- usage counters

  /**
   * Atomically takes one unit of `metric` for the day if fewer than `limit` are taken. The row
   * is created first (INSERT IGNORE), then a conditional `count < limit` update claims the unit:
   * one statement per claim, so concurrent callers can never exceed the limit.
   */
  async reserve(ws: WorkspaceId, day: string, metric: string, limit: number): Promise<boolean> {
    if (limit <= 0) return false;
    await this.db
      .insertInto('usage_counters')
      .ignore()
      .values({ workspace_id: ws, day, metric, count: 0 })
      .execute();
    const r = await this.db
      .updateTable('usage_counters')
      .set((eb) => ({ count: eb('usage_counters.count', '+', 1) }))
      .where('usage_counters.workspace_id', '=', ws)
      .where('usage_counters.day', '=', day)
      .where('usage_counters.metric', '=', metric)
      .where('usage_counters.count', '<', limit)
      .executeTakeFirst();
    return Number(r.numUpdatedRows) === 1;
  }

  /** Gives back a unit taken by reserve() (the operation produced no provider call). */
  async refund(ws: WorkspaceId, day: string, metric: string): Promise<void> {
    await this.db
      .updateTable('usage_counters')
      .set((eb) => ({ count: eb('usage_counters.count', '-', 1) }))
      .where('usage_counters.workspace_id', '=', ws)
      .where('usage_counters.day', '=', day)
      .where('usage_counters.metric', '=', metric)
      .where('usage_counters.count', '>', 0)
      .execute();
  }

  async add(ws: WorkspaceId, day: string, metric: string, n: number): Promise<void> {
    if (n <= 0) return;
    await this.db
      .insertInto('usage_counters')
      .ignore()
      .values({ workspace_id: ws, day, metric, count: 0 })
      .execute();
    await this.db
      .updateTable('usage_counters')
      .set((eb) => ({ count: eb('usage_counters.count', '+', n) }))
      .where('usage_counters.workspace_id', '=', ws)
      .where('usage_counters.day', '=', day)
      .where('usage_counters.metric', '=', metric)
      .execute();
  }

  async usage(ws: WorkspaceId, day: string): Promise<Record<string, number>> {
    const rows = await this.db
      .selectFrom('usage_counters')
      .select(['usage_counters.metric', 'usage_counters.count'])
      .where('usage_counters.workspace_id', '=', ws)
      .where('usage_counters.day', '=', day)
      .execute();
    return Object.fromEntries(rows.map((r) => [r.metric, toInt(r.count)]));
  }
}
