import * as z from 'zod';
import { apiErrorSchema } from '../http/error.js';
import { CONTRACTS, type ApiContract } from './contracts.js';

type JsonObject = Record<string, unknown>;

const ERROR_DESCRIPTIONS: Readonly<Record<number, string>> = {
  400: 'Validation failed (`VALIDATION_FAILED`, with field paths in `details`) or bad request',
  401: 'Missing, expired, tampered or revoked credentials (`UNAUTHENTICATED`)',
  403: 'Authenticated but not allowed (`FORBIDDEN`; see `reason`)',
  404: 'Not found, or the workspace is not visible to the caller (never 403 for non-members)',
  409: 'Conflict with current state (`CONFLICT`; see `reason`)',
  413: 'Payload too large (`PAYLOAD_TOO_LARGE`)',
  415: 'Unsupported media or file type (`UNSUPPORTED_MEDIA_TYPE`; see `reason`)',
  429: 'Rate limited (`RATE_LIMITED`); honour `Retry-After`',
  503: 'A dependency (for example email delivery) is unavailable (`SERVICE_UNAVAILABLE`)',
};

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonObject {
  const out = z.toJSONSchema(schema, {
    io,
    target: 'draft-2020-12',
    unrepresentable: 'any',
  }) as JsonObject;
  delete out['$schema'];
  return out;
}

function parameters(schema: z.ZodType | undefined, location: 'path' | 'query'): JsonObject[] {
  if (!schema) return [];
  const json = jsonSchema(schema, 'input');
  const props = (json['properties'] ?? {}) as Record<string, JsonObject>;
  const required = new Set((json['required'] ?? []) as string[]);
  return Object.entries(props).map(([name, s]) => ({
    name,
    in: location,
    required: location === 'path' || required.has(name),
    schema: s,
  }));
}

function security(auth: ApiContract['auth']): JsonObject[] {
  switch (auth) {
    case 'none':
      return [];
    case 'bearer':
      return [{ bearerAuth: [] }];
    case 'bearerOrApiKey':
      return [{ bearerAuth: [] }, { apiKeyAuth: [] }];
    case 'refreshCookie':
      return [{ refreshCookie: [], csrfHeader: [] }];
    case 'widgetKey':
      return [];
    case 'widgetVisitor':
      return [{ widgetVisitor: [] }];
  }
}

function errorStatuses(c: ApiContract): number[] {
  const set = new Set<number>(c.errors ?? []);
  if (c.body || c.params || c.query) set.add(400);
  if (c.auth !== 'none') set.add(401);
  if (c.auth === 'refreshCookie' || c.permission) set.add(403);
  if (c.path.includes(':workspaceId')) set.add(404);
  set.add(429);
  return [...set].sort((a, b) => a - b);
}

/** Builds the OpenAPI 3.1 document for every contract (JSON Schema 2020-12 from zod). */
export function buildOpenApiDocument(
  version: string,
  contracts: readonly ApiContract[] = Object.values(CONTRACTS),
): JsonObject {
  const paths: Record<string, Record<string, JsonObject>> = {};
  for (const c of contracts) {
    const path = c.path.replace(/:([A-Za-z]+)/g, '{$1}');
    const responses: Record<string, JsonObject> = {};
    for (const [status, schema] of Object.entries(c.responses)) {
      responses[status] = c.stream
        ? {
            description:
              c.stream === 'text/csv'
                ? 'CSV file'
                : c.stream === 'application/octet-stream'
                  ? 'File content (the stored type is sent as Content-Type)'
                  : 'Event stream',
            content: {
              [c.stream]: {
                schema:
                  c.stream === 'application/octet-stream'
                    ? { type: 'string', format: 'binary' }
                    : { type: 'string' },
              },
            },
          }
        : schema
          ? {
              description: 'Success',
              content: { 'application/json': { schema: jsonSchema(schema, 'output') } },
            }
          : { description: 'Success (no content)' };
    }
    for (const status of errorStatuses(c)) {
      responses[String(status)] = {
        description: ERROR_DESCRIPTIONS[status] ?? 'Error',
        content: { 'application/json': { schema: { $ref: '#/components/schemas/ApiError' } } },
      };
    }
    const operation: JsonObject = {
      operationId: c.operationId,
      summary: c.summary,
      tags: [c.tag],
      security: security(c.auth),
      parameters: [...parameters(c.params, 'path'), ...parameters(c.query, 'query')],
      responses,
    };
    if (c.permission) operation['x-permission'] = c.permission;
    if (c.upload) {
      const fields = c.body ? jsonSchema(c.body, 'input') : { type: 'object', properties: {} };
      const props = (fields['properties'] ?? {}) as JsonObject;
      const required = (fields['required'] ?? []) as string[];
      operation['requestBody'] = {
        required: true,
        content: {
          'multipart/form-data': {
            schema: {
              ...fields,
              properties: {
                ...props,
                [c.upload.field]: {
                  type: 'string',
                  format: 'binary',
                  description: `At most ${String(c.upload.maxBytes)} bytes.`,
                },
              },
              required: [...required, c.upload.field],
            },
          },
        },
      };
    } else if (c.rawBody) {
      operation['requestBody'] = {
        required: true,
        content: Object.fromEntries(
          c.rawBody.map((type) => [type, { schema: { type: 'object' } }]),
        ),
      };
    } else if (c.body) {
      operation['requestBody'] = {
        required: true,
        content: { 'application/json': { schema: jsonSchema(c.body, 'input') } },
      };
    }
    (paths[path] ??= {})[c.method] = operation;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Resolve API',
      version,
      description:
        'Multi-tenant AI support desk API. Errors use the envelope `{ error: { code, message, reason?, requestId?, details? } }`.',
    },
    servers: [{ url: '/' }],
    tags: [
      { name: 'auth' },
      { name: 'workspaces' },
      { name: 'members' },
      { name: 'invites' },
      { name: 'api-keys' },
      { name: 'audit' },
      { name: 'kb' },
      { name: 'tickets' },
      { name: 'sla' },
      { name: 'channels' },
      { name: 'realtime' },
      { name: 'inbound' },
      { name: 'ai' },
      { name: 'widget' },
      { name: 'webhooks' },
      { name: 'analytics' },
      { name: 'ops' },
      { name: 'demo' },
      { name: 'notifications' },
    ],
    paths,
    components: {
      schemas: { ApiError: jsonSchema(apiErrorSchema, 'output') },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Access token (HS256, 15 min) from login/refresh.',
        },
        apiKeyAuth: {
          type: 'http',
          scheme: 'bearer',
          description: 'Workspace API key `rs_sk_...`, limited to its scopes.',
        },
        refreshCookie: { type: 'apiKey', in: 'cookie', name: '__Secure-rs_rt' },
        widgetVisitor: {
          type: 'http',
          scheme: 'bearer',
          description:
            'Signed widget visitor token (1 h, rotating) from createWidgetSession; only from its Origin.',
        },
        csrfHeader: {
          type: 'apiKey',
          in: 'header',
          name: 'X-CSRF-Token',
          description:
            'Must equal the `__Host-rs_csrf` cookie; an allowlisted Origin is also required.',
        },
      },
    },
  };
}
