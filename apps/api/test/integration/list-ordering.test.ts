/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startInstance,
  startStores,
  stopStores,
  uniqueEmail,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';

/** DB-ordered, keyset-paged lists (review M7): newest first, stable under concurrent inserts. */
let stores: Stores;
let inst: Instance;
let owner: TestUser;

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores);
  await resetDatabase(stores.db);
  owner = await createUser(inst);
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

const base = () => `${API}/workspaces/${owner.workspaceId}`;
const get = (path: string) =>
  request(inst.app).get(`${base()}${path}`).set(bearer(owner.accessToken));

async function pageAll(path: string, key: string, limit: number): Promise<string[][]> {
  const pages: string[][] = [];
  let before: string | null = null;
  do {
    const sep = path.includes('?') ? '&' : '?';
    const res = await get(
      `${path}${sep}limit=${String(limit)}${before ? `&before=${before}` : ''}`,
    );
    expect(res.status).toBe(200);
    pages.push((res.body[key] as { id: string }[]).map((x) => x.id));
    before = res.body.nextBefore as string | null;
  } while (before);
  return pages;
}

describe('keyset-paged lists', () => {
  it('invites: newest first, every item exactly once, stable when new rows arrive mid-paging', async () => {
    for (let n = 0; n < 7; n++) {
      const r = await request(inst.app)
        .post(`${base()}/invites`)
        .set(bearer(owner.accessToken))
        .send({ email: uniqueEmail('page'), role: 'viewer' });
      expect(r.status).toBe(201);
    }
    const pages = await pageAll('/invites', 'invites', 3);
    expect(pages.map((p) => p.length)).toEqual([3, 3, 1]);
    const ids = pages.flat();
    expect(new Set(ids).size).toBe(7);
    expect(ids).toEqual([...ids].sort().reverse());

    const first = await get('/invites?limit=3');
    await request(inst.app)
      .post(`${base()}/invites`)
      .set(bearer(owner.accessToken))
      .send({ email: uniqueEmail('late'), role: 'viewer' });
    const second = await get(`/invites?limit=3&before=${first.body.nextBefore as string}`);
    expect(second.body.invites.map((x: { id: string }) => x.id)).toEqual(pages[1]);
    expect((await get('/invites')).body.invites).toHaveLength(8);
  });

  it('API keys: newest first with keyset paging', async () => {
    for (let n = 0; n < 5; n++) {
      await request(inst.app)
        .post(`${base()}/api-keys`)
        .set(bearer(owner.accessToken))
        .send({ name: `key ${String(n)}`, scopes: ['workspace.read'] });
    }
    const pages = await pageAll('/api-keys', 'apiKeys', 2);
    expect(pages.map((p) => p.length)).toEqual([2, 2, 1]);
    const ids = pages.flat();
    expect(ids).toEqual([...ids].sort().reverse());
    const names = (await get('/api-keys')).body.apiKeys.map((k: { name: string }) => k.name);
    expect(names).toEqual(['key 4', 'key 3', 'key 2', 'key 1', 'key 0']);
  });

  it('audit log: newest first, filtered pages stay complete, invalid cursors are rejected', async () => {
    const pages = await pageAll('/audit-logs?action=invite.created', 'entries', 4);
    const ids = pages.flat();
    expect(ids).toHaveLength(8);
    expect(ids).toEqual([...ids].sort().reverse());
    expect((await get('/audit-logs?before=not-a-ulid')).status).toBe(400);
    expect((await get('/invites?limit=0')).status).toBe(400);
    expect((await get('/api-keys?limit=101')).status).toBe(400);
  });
});
