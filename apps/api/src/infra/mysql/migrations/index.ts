import type { Migration } from 'kysely';

/**
 * Ordered registry of MySQL migrations. Keys are `YYYYMMDDHHmm_snake_case_name` and sort
 * lexically in execution order. Each migration lives in its own file in this folder and
 * must implement both `up` and `down`. An explicit registry (instead of a folder scan)
 * keeps migrations type-checked and works identically from src (tsx) and dist (node).
 */
export const migrations: Readonly<Record<string, Migration>> = {};
