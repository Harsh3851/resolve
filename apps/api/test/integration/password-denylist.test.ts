/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  bearer,
  createUser,
  PASSWORD,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  UA,
  uniqueEmail,
  type Instance,
  type Stores,
} from '../helpers/api-harness.js';

/* The server-side deny-list on every route that sets a new password (security P2). */
let stores: Stores;
let inst: Instance;

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores);
  await resetDatabase(stores.db);
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

describe('common passwords are refused for new passwords', () => {
  it('sign-up: 400 with the field, before any account work', async () => {
    const res = await request(inst.app)
      .post(`${API}/auth/signup`)
      .set('User-Agent', UA)
      .send({
        email: uniqueEmail('common'),
        password: 'Stratocaster',
        displayName: 'Common',
        workspaceName: 'Common desk',
      });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: [
        { path: 'body.password', message: expect.stringContaining('too common') as unknown },
      ],
    });
  });

  it('password change: 400 for a listed password, 204 for a strong one', async () => {
    const user = await createUser(inst);
    const change = (newPassword: string) =>
      request(inst.app)
        .post(`${API}/auth/password/change`)
        .set(bearer(user.accessToken))
        .set('User-Agent', UA)
        .send({ currentPassword: PASSWORD, newPassword });
    const refused = await change('BERLUSCONI');
    expect(refused.status).toBe(400);
    expect(refused.body.error.details[0].path).toBe('body.newPassword');
    expect((await change('a quieter horse battery 77')).status).toBe(204);
  });
});
