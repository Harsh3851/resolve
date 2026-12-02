import * as z from 'zod';
import {
  emailLinkTokenSchema,
  emailSchema,
  isoDateTimeSchema,
  labelSchema,
  ulidSchema,
} from '../common/primitives.js';
import { newPasswordSchema, presentedPasswordSchema } from './password-policy.js';
import { roleSchema } from './rbac.js';

export const displayNameSchema = labelSchema(100);
export const workspaceNameSchema = labelSchema(100);

/** POST /auth/signup. Always answered with 202 (no account enumeration). */
export const signupRequestSchema = z.object({
  email: emailSchema,
  password: newPasswordSchema,
  displayName: displayNameSchema,
  workspaceName: workspaceNameSchema,
});
export type SignupRequest = z.infer<typeof signupRequestSchema>;

/** POST /auth/login. */
export const loginRequestSchema = z.object({
  email: emailSchema,
  password: presentedPasswordSchema,
});
export type LoginRequest = z.infer<typeof loginRequestSchema>;

export const userSchema = z.object({
  id: ulidSchema,
  email: z.string(),
  displayName: z.string(),
  emailVerified: z.boolean(),
  createdAt: isoDateTimeSchema,
});
export type User = z.infer<typeof userSchema>;

/**
 * Body of login, refresh and invite acceptance for new users. The refresh token travels only
 * in the httpOnly `__Secure-rs_rt` cookie; the CSRF token in the readable `__Host-rs_csrf`
 * cookie, which the web app echoes in `X-CSRF-Token` on /auth/refresh and /auth/logout.
 */
export const sessionResponseSchema = z.object({
  accessToken: z.string(),
  tokenType: z.literal('Bearer'),
  /** Access token lifetime in seconds. */
  expiresIn: z.number().int().positive(),
  user: userSchema,
});
export type SessionResponse = z.infer<typeof sessionResponseSchema>;

export const workspaceSummarySchema = z.object({
  id: ulidSchema,
  name: z.string(),
  slug: z.string(),
  role: roleSchema,
});
export type WorkspaceSummary = z.infer<typeof workspaceSummarySchema>;

/** GET /auth/me. */
export const meResponseSchema = z.object({
  user: userSchema,
  workspaces: z.array(workspaceSummarySchema),
  lastWorkspaceId: ulidSchema.nullable(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;

export const verifyEmailRequestSchema = z.object({ token: emailLinkTokenSchema });
export type VerifyEmailRequest = z.infer<typeof verifyEmailRequestSchema>;

export const forgotPasswordRequestSchema = z.object({ email: emailSchema });
export type ForgotPasswordRequest = z.infer<typeof forgotPasswordRequestSchema>;

export const resetPasswordRequestSchema = z.object({
  token: emailLinkTokenSchema,
  password: newPasswordSchema,
});
export type ResetPasswordRequest = z.infer<typeof resetPasswordRequestSchema>;

export const changePasswordRequestSchema = z.object({
  currentPassword: presentedPasswordSchema,
  newPassword: newPasswordSchema,
});
export type ChangePasswordRequest = z.infer<typeof changePasswordRequestSchema>;

/** Invisible marks that only change how a name reads: LRM, RLM, ALM, zero-width space and no-break, word joiner. */
const INVISIBLE_MARKS = /[\u200B\u200E\u200F\u061C\u2060\uFEFF]/gu;
/**
 * Zero-width (non-)joiners shape Indic and Persian words, so they are kept between two letters
 * (or a letter and its mark); anywhere else they only hide a name's edges.
 */
const STRAY_JOINERS = /(?<![\p{L}\p{M}])[\u200C\u200D]|[\u200C\u200D](?![\p{L}\p{M}])/gu;

/**
 * A display name a signed-in user sets for themselves (Settings > Account): invisible direction
 * marks and zero-width characters removed (joiners inside a word are kept), trimmed, NFC, 1-80
 * characters, no control or bidi-override characters, and at least one letter or digit in any
 * script, so a name cannot be blank-looking (only spaces or zero-width characters).
 */
export const profileDisplayNameSchema = z
  .string()
  .transform((value) => value.replace(INVISIBLE_MARKS, '').replace(STRAY_JOINERS, ''))
  .pipe(labelSchema(80))
  .refine((value) => /[\p{L}\p{N}]/u.test(value), 'must contain a letter or digit');

/** PATCH /auth/me. Only the display name can change here (email change is a separate flow). */
export const updateProfileRequestSchema = z.object({ displayName: profileDisplayNameSchema });
export type UpdateProfileRequest = z.infer<typeof updateProfileRequestSchema>;

export const updateProfileResponseSchema = z.object({ user: userSchema });
export type UpdateProfileResponse = z.infer<typeof updateProfileResponseSchema>;

/**
 * Deleting one's own account (release security RS-M3) needs the typed email and the password.
 * Workspaces where the user is the only member are deleted with it (purged after 30 days).
 */
export const deleteAccountRequestSchema = z.object({
  confirmEmail: z.string().trim().min(3).max(254),
  password: presentedPasswordSchema,
});
export type DeleteAccountRequest = z.infer<typeof deleteAccountRequestSchema>;

/** One signed-in device: a refresh-token family. */
export const sessionSchema = z.object({
  id: ulidSchema,
  createdAt: isoDateTimeSchema,
  lastUsedAt: isoDateTimeSchema,
  expiresAt: isoDateTimeSchema,
  userAgent: z.string().nullable(),
  ip: z.string().nullable(),
  current: z.boolean(),
});
export type Session = z.infer<typeof sessionSchema>;

export const sessionListResponseSchema = z.object({ sessions: z.array(sessionSchema) });
export type SessionListResponse = z.infer<typeof sessionListResponseSchema>;

export const sessionIdParamsSchema = z.object({ sessionId: ulidSchema });
