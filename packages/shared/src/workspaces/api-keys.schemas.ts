import * as z from 'zod';
import { apiKeyScopeSchema } from '../auth/rbac.js';
import { isoDateTimeSchema, labelSchema, ulidSchema } from '../common/primitives.js';

export const apiKeySchema = z.object({
  id: ulidSchema,
  name: z.string(),
  kind: z.enum(['server', 'widget_public']),
  /** First characters of the key, safe to display for identification. */
  prefix: z.string(),
  scopes: z.array(apiKeyScopeSchema),
  createdBy: ulidSchema.nullable(),
  createdAt: isoDateTimeSchema,
  lastUsedAt: isoDateTimeSchema.nullable(),
  revokedAt: isoDateTimeSchema.nullable(),
});
export type ApiKey = z.infer<typeof apiKeySchema>;

export const apiKeyListResponseSchema = z.object({
  apiKeys: z.array(apiKeySchema),
  /** Pass as `before` for the next page; null on the last page. */
  nextBefore: ulidSchema.nullable().optional(),
});
export type ApiKeyListResponse = z.infer<typeof apiKeyListResponseSchema>;

export const createApiKeyRequestSchema = z.object({
  name: labelSchema(100),
  scopes: z
    .array(apiKeyScopeSchema)
    .min(1)
    .max(16)
    .refine((s) => new Set(s).size === s.length, 'scopes must be unique'),
});
export type CreateApiKeyRequest = z.infer<typeof createApiKeyRequestSchema>;

/** The secret is returned exactly once, at creation; only its hash is stored. */
export const createApiKeyResponseSchema = z.object({
  apiKey: apiKeySchema,
  secret: z.string(),
});
export type CreateApiKeyResponse = z.infer<typeof createApiKeyResponseSchema>;

export const apiKeyParamsSchema = z.object({ workspaceId: ulidSchema, keyId: ulidSchema });
