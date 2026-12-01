import * as z from 'zod';
import { isoDateTimeSchema, ulidSchema } from '../common/primitives.js';
import { sessionResponseSchema } from '../auth/auth.schemas.js';
import type { ApiContract } from './contracts.js';

/*
 * Phase 9: the public live demo ("Try the live demo"). A visitor gets a temporary workspace of
 * their own, seeded with deterministic sample data, and is signed in to it as an Admin with the
 * normal session cookies. Everything is deleted when the demo expires. Demo workspaces never
 * send email or call external URLs, their AI work runs on a small live budget and then on
 * clearly labelled recorded responses, and a few settings are read-only (403 DEMO_RESTRICTED).
 */

/** Lifetime of a demo workspace (minutes); the session cookies expire with it. */
export const DEMO_TTL_MINUTES = 60;

/** POST /demo/sessions takes no input (an explicit click in the web app). */
export const createDemoSessionRequestSchema = z.object({});
export type CreateDemoSessionRequest = z.infer<typeof createDemoSessionRequestSchema>;

export const demoInfoSchema = z.object({
  workspaceId: ulidSchema,
  /** When the workspace and the session are deleted (the UI banner counts down to it). */
  expiresAt: isoDateTimeSchema,
});
export type DemoInfo = z.infer<typeof demoInfoSchema>;

/** 201: a normal session (refresh + CSRF cookies are set) plus the demo's workspace and expiry. */
export const demoSessionResponseSchema = z.object({
  session: sessionResponseSchema,
  demo: demoInfoSchema,
});
export type DemoSessionResponse = z.infer<typeof demoSessionResponseSchema>;

/** A reply or survey a demo workspace would have emailed: recorded instead of sent. */
export const demoSimulatedEmailSchema = z.object({
  to: z.string(),
  subject: z.string(),
  kind: z.enum(['ticket_reply', 'csat_request', 'other']),
  ticketId: z.string().nullable(),
  at: isoDateTimeSchema,
});
export type DemoSimulatedEmail = z.infer<typeof demoSimulatedEmailSchema>;

/** GET /demo/session: the signed-in visitor's demo (404 for non-demo accounts). */
export const demoStatusResponseSchema = demoInfoSchema.extend({
  ai: z.object({
    /** Live model calls left before AI answers switch to recorded responses. */
    liveCallsLeft: z.number().int().min(0),
    /** Recorded (canned, labelled) responses served after the live budget ran out. */
    recordedResponses: z.number().int().min(0),
  }),
  /** Changes left in this demo (writes are capped to protect the shared free-tier storage). */
  writesLeft: z.number().int().min(0),
  /** Newest first, at most 20. */
  simulatedEmails: z.array(demoSimulatedEmailSchema),
});
export type DemoStatusResponse = z.infer<typeof demoStatusResponseSchema>;

function contract<const C extends ApiContract>(c: C): C {
  return c;
}

const V1 = '/api/v1';

export const DEMO_CONTRACTS = {
  createDemoSession: contract({
    operationId: 'createDemoSession',
    method: 'post',
    path: `${V1}/demo/sessions`,
    summary:
      'Start the live demo: creates a temporary, seeded workspace, signs the caller in as its Admin (sets the refresh and CSRF cookies like login) and returns when it expires. 404 when the demo is switched off, 429 with Retry-After per client network or for the daily cap, 503 with Retry-After when all demo slots are in use.',
    tag: 'demo',
    auth: 'none',
    body: createDemoSessionRequestSchema,
    responses: { 201: demoSessionResponseSchema },
    errors: [404, 503],
  }),
  getDemoSession: contract({
    operationId: 'getDemoSession',
    method: 'get',
    path: `${V1}/demo/session`,
    summary:
      "The signed-in visitor's demo: workspace, expiry, AI budget, writes left and the emails it simulated. 404 for accounts that are not demo accounts.",
    tag: 'demo',
    auth: 'bearer',
    responses: { 200: demoStatusResponseSchema },
    errors: [404],
  }),
} as const;
