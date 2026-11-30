/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { readFileSync } from 'node:fs';
import { buildOpenApiDocument, CONTRACTS, type ApiContract } from '@resolve/shared';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { composeApi } from '../../src/compose.js';
import { readVersion } from '../../src/config/version.js';
import { createApp } from '../../src/http/app.js';
import { createMysql } from '../../src/infra/mysql/db.js';
import { silentLogger } from '../helpers/test-app.js';

// Nothing here connects: pools and connections are lazy, routes are only inspected.
const mysql = createMysql({
  host: '127.0.0.1',
  port: 1,
  user: 'x',
  password: '',
  database: 'x_test',
  poolSize: 1,
  ssl: { mode: 'disabled' },
});
const mongo = mongoose.createConnection();
const api = composeApi({
  config: {
    env: 'development',
    corsOrigins: ['http://localhost:4200'],
    appBaseUrl: 'http://localhost:4200',
    auth: {
      accessTokenSecret: 'a'.repeat(40),
      csrfSecret: 'b'.repeat(40),
      ephemeralSecrets: false,
    },
    mail: { transport: 'outbox', from: 'a@b.c', outboxPath: '/dev/null' },
  },
  logger: silentLogger,
  version: readVersion(),
  mysql,
  mongo,
});

afterAll(async () => {
  await api.stop();
  await mysql.destroy();
  await mongo.close();
});

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
}

describe('API contracts', () => {
  it('mounts exactly one route per contract, with the contract method and path', () => {
    const contracts = Object.values(CONTRACTS) as ApiContract[];
    expect([...api.boundOperations].sort()).toEqual(contracts.map((c) => c.operationId).sort());
    // JSON routes plus the routers mounted under /api/v1 before the JSON parser (raw-body
    // webhooks at /api/v1, the public widget API at /api/v1/widget).
    const routers = [
      ...api.routes.map((r) => ({ prefix: '/api/v1', router: r.router })),
      ...api.rawRoutes
        .filter((r) => r.path === '/api/v1' || r.path.startsWith('/api/v1/'))
        .map((r) => ({ prefix: r.path, router: r.router })),
    ].map((r) => ({ prefix: r.prefix, stack: (r.router as unknown as { stack: Layer[] }).stack }));
    const mounted = routers
      .flatMap(({ prefix, stack }) => stack.map((l) => ({ prefix, l })))
      .filter(({ l }) => l.route)
      .flatMap(({ prefix, l }) =>
        Object.keys(l.route?.methods ?? {}).map((m) => `${m} ${prefix}${l.route?.path ?? ''}`),
      )
      .sort();
    expect(mounted).toEqual(contracts.map((c) => `${c.method} ${c.path}`).sort());
  });

  it('the committed openapi.json matches the zod contracts (run `npm run openapi -w @resolve/api`)', () => {
    const committed = JSON.parse(
      readFileSync(new URL('../../openapi.json', import.meta.url), 'utf8'),
    ) as unknown;
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildOpenApiDocument(readVersion()))));
  });

  it('documents auth, permissions and error responses per operation', () => {
    const doc = buildOpenApiDocument('t') as {
      paths: Record<
        string,
        Record<
          string,
          { security: unknown[]; responses: Record<string, unknown>; 'x-permission'?: string }
        >
      >;
    };
    const login = doc.paths['/api/v1/auth/login']?.['post'];
    expect(login?.security).toEqual([]);
    expect(Object.keys(login?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '400', '429']),
    );
    const members = doc.paths['/api/v1/workspaces/{workspaceId}/members']?.['get'];
    expect(members?.security).toEqual([{ bearerAuth: [] }, { apiKeyAuth: [] }]);
    expect(members?.['x-permission']).toBe('members.read');
    expect(Object.keys(members?.responses ?? {})).toEqual(
      expect.arrayContaining(['200', '401', '403', '404']),
    );
  });

  it('serves the document at /api/docs outside production', async () => {
    const app = createApp({
      config: {
        trustProxy: false,
        corsOrigins: [],
        rateLimit: { windowMs: 60_000, maxPerIp: 100 },
        readinessTimeoutMs: 100,
      },
      logger: silentLogger,
      version: 't',
      readiness: [],
      isDraining: () => false,
      rawRoutes: api.rawRoutes,
      routes: api.routes,
    });
    for (const path of ['/api/docs', '/api/docs/openapi.json']) {
      const res = await request(app).get(path);
      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe('3.1.0');
    }
    const prod = composeApi({
      config: {
        env: 'production',
        corsOrigins: [],
        appBaseUrl: 'https://x',
        auth: {
          accessTokenSecret: 'a'.repeat(40),
          csrfSecret: 'b'.repeat(40),
          ephemeralSecrets: false,
        },
        mail: { transport: 'outbox', from: 'a@b.c', outboxPath: '/dev/null' },
      },
      logger: silentLogger,
      version: 't',
      mysql,
      mongo,
    });
    expect(prod.rawRoutes.map((r) => r.path)).not.toContain('/api/docs');
    await prod.stop();
  });
});
