import * as z from 'zod';
import { withoutEmptyValues } from './env-file.js';

/**
 * Live demo switches (Phase 9, `modules/demo`). The demo is an unauthenticated generator of
 * accounts and workspaces, so it is OFF unless `DEMO_ENABLED=true` (release security RS-M1);
 * the other variables tune its limits and default to values sized for the free plan
 * (`modules/demo/config.ts`). Invalid values fail at boot like the rest of the config.
 */
const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1')
  .optional();

export const demoEnvSchema = z.object({
  DEMO_ENABLED: bool,
  DEMO_TTL_MINUTES: z.coerce.number().int().min(5).max(240).optional(),
  DEMO_MAX_CONCURRENT: z.coerce.number().int().min(1).max(200).optional(),
  DEMO_DAILY_CREATIONS: z.coerce.number().int().positive().optional(),
  DEMO_AI_CALLS_PER_DEMO: z.coerce.number().int().min(0).max(100).optional(),
  DEMO_AI_CALLS_PER_DAY: z.coerce.number().int().min(0).optional(),
  DEMO_AI_TOKEN_SHARE: z.coerce.number().min(0).max(1).optional(),
});
export type DemoEnv = z.infer<typeof demoEnvSchema>;

export const DEMO_ENV_KEYS: readonly string[] = Object.keys(demoEnvSchema.shape);

export function parseDemoEnv(source: NodeJS.ProcessEnv): DemoEnv {
  const parsed = demoEnvSchema.safeParse(withoutEmptyValues(source));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new Error(`Invalid demo configuration: ${issues.join('; ')}`);
  }
  return parsed.data;
}
