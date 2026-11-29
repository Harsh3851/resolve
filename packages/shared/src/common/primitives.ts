import * as z from 'zod';

/** ULID (Crockford base32, 26 chars, upper case). Used for every id that crosses the API. */
export const ulidSchema = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/, 'must be a ULID')
  .meta({ example: '01JDZ8Q6V3C2M4X7Y9B0N1P2R3' });

/** ISO-8601 UTC timestamp as serialised by the API. */
export const isoDateTimeSchema = z.iso.datetime({ offset: false });

/** Opaque single-use token from an email link (256-bit, base64url, no padding). */
export const emailLinkTokenSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'must be a 43-character base64url token');

/**
 * Email address, canonicalised: trimmed, Unicode NFC and lower-cased. Case-insensitive but
 * accent-sensitive (`josé@x.com` and `jose@x.com` are different accounts), see ARCHITECTURE 3.1.
 */
export const emailSchema = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .transform((value) => value.normalize('NFC').toLowerCase())
  .pipe(z.email({ pattern: z.regexes.unicodeEmail }));

// Control characters (C0, DEL, C1) and Unicode bidi overrides are never valid in names.
const UNSAFE_TEXT = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;

/** A short human label (display name, workspace name): trimmed, NFC, no control characters. */
export function labelSchema(max: number) {
  return z
    .string()
    .trim()
    .transform((value) => value.normalize('NFC'))
    .pipe(
      z
        .string()
        .min(1, 'must not be empty')
        .max(max)
        .refine((value) => !UNSAFE_TEXT.test(value), 'must not contain control characters'),
    );
}

/** Workspace slug: lower-case letters, digits and single hyphens, 3 to 48 characters. */
export const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,47}$/,
    'use 3-48 lower-case letters, digits and single hyphens',
  );

/** Keyset page of a newest-first list: entries with ids below `before`, at most `limit`. */
export const listPageQuerySchema = z.object({
  before: ulidSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export type ListPageQuery = z.infer<typeof listPageQuerySchema>;

/** 202 Accepted body for requests whose outcome is intentionally not disclosed. */
export const acceptedResponseSchema = z.object({ status: z.literal('accepted') });
export type AcceptedResponse = z.infer<typeof acceptedResponseSchema>;
