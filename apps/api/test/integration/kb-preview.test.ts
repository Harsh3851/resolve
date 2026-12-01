/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { API_KEY_SCOPES } from '@resolve/shared';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  addMember,
  bearer,
  createUser,
  startInstance,
  startStores,
  stopStores,
  type Instance,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import { HashEmbeddings } from '../helpers/kb-harness.js';

/**
 * Article editor preview (POST /kb/preview): the same sandboxed sanitiser as a save, no
 * persistence, owners/admins only, size-capped and rate limited.
 */
let stores: Stores;
let inst: Instance;
let owner: TestUser;
const preview = (u: TestUser, markdown: unknown, ws = u.workspaceId) =>
  request(inst.app)
    .post(`${API}/workspaces/${ws}/kb/preview`)
    .set(bearer(u.accessToken))
    .send({ markdown });

beforeAll(async () => {
  stores = await startStores();
  inst = startInstance(stores, {
    kb: { embeddings: new HashEmbeddings(), previewsPerMinute: 25 },
  });
  owner = await createUser(inst);
}, 120_000);

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

const XSS: readonly string[] = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '[click](javascript:alert(1))',
  '[click](JaVaScRiPt:alert(1))',
  '[click](&#106;avascript:alert(1))',
  '[click](java\u0000script:alert(1))',
  '[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)',
  '[x](vbscript:msgbox(1))',
  '![img](javascript:alert(1))',
  '<iframe src="https://evil.example"></iframe>',
  '<a href="javascript:alert(1)">x</a>',
  '<svg onload=alert(1)>',
  '<details open ontoggle=alert(1)>',
  '[ref]: javascript:alert(1)\n\n[ref]',
  '<div style="background:url(javascript:alert(1))">x</div>',
  '<form action="https://evil.example"><input></form>',
  '`<script>alert(1)</script>`',
];

describe('KB markdown preview', () => {
  it('returns the safe source and sanitised HTML for ordinary markdown', async () => {
    const res = await preview(
      owner,
      '# Refunds\n\nWithin **30 days**. See [policy](https://help.example/refunds).',
    );
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.body.bodyHtml).toContain('<h1>Refunds</h1>');
    expect(res.body.bodyHtml).toContain('<strong>30 days</strong>');
    expect(res.body.bodyHtml).toContain('href="https://help.example/refunds"');
    expect(res.body.body).toContain('# Refunds');
  });

  it('neutralises the XSS corpus in both the source and the HTML', async () => {
    for (const payload of XSS) {
      const res = await preview(owner, `Before\n\n${payload}\n\nAfter`);
      expect(res.status, payload).toBe(200);
      const html = String(res.body.bodyHtml).toLowerCase();
      for (const bad of [
        '<script',
        'javascript:',
        'vbscript:',
        'data:text/html',
        '<iframe',
        '<svg',
        '<form',
        ' onerror',
        ' onload',
        ' ontoggle',
        ' style=',
      ]) {
        expect(html, `${payload} -> ${bad}`).not.toContain(bad);
      }
      const src = String(res.body.body).toLowerCase();
      expect(src, payload).not.toMatch(/\]\(\s*(?:javascript|vbscript|data):/);
    }
  });

  it('stores nothing', async () => {
    const before = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/kb/documents`)
      .set(bearer(owner.accessToken));
    await preview(owner, '# Draft only\n\nNever saved.');
    const after = await request(inst.app)
      .get(`${API}/workspaces/${owner.workspaceId}/kb/documents`)
      .set(bearer(owner.accessToken));
    expect(after.body.documents).toEqual(before.body.documents);
  });

  it('caps the size (VAL) and refuses non-string input', async () => {
    const big = await preview(owner, 'a'.repeat(200_001));
    expect(big.status).toBe(400);
    expect(big.body.error.details[0].path).toBe('body.markdown');
    expect((await preview(owner, { $ne: 1 })).status).toBe(400);
    expect((await preview(owner, 'a'.repeat(200_000))).status).toBe(200);
  });

  it('is for owners and admins only (RBAC), never other workspaces (XT) or API keys', async () => {
    const admin = await addMember(inst, owner, owner.workspaceId, 'admin');
    expect((await preview(admin, 'ok')).status).toBe(200);
    for (const role of ['agent', 'viewer'] as const) {
      const m = await addMember(inst, owner, owner.workspaceId, role);
      expect((await preview(m, 'ok')).status, role).toBe(403);
    }
    const outsider = await createUser(inst);
    expect((await preview(outsider, 'ok', owner.workspaceId)).status).toBe(404);
    const key = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/api-keys`)
      .set(bearer(owner.accessToken))
      .send({ name: 'kb', scopes: [...API_KEY_SCOPES] });
    const viaKey = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/kb/preview`)
      .set(bearer(key.body.secret as string))
      .send({ markdown: 'ok' });
    expect(viaKey.status).toBe(401);
  });

  it('rate limits previews per member (RL)', async () => {
    const m = await addMember(inst, owner, owner.workspaceId, 'admin');
    const codes: number[] = [];
    for (let i = 0; i < 27; i++) codes.push((await preview(m, `# ${String(i)}`)).status);
    expect(codes.slice(0, 25).every((c) => c === 200)).toBe(true);
    expect(codes.slice(25)).toEqual([429, 429]);
  });
});

describe('KB size limits (release sweep RS-H2)', () => {
  it('caps articles and the text extracted from uploads at 200 000 characters', async () => {
    const tooLong = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/kb/documents`)
      .set(bearer(owner.accessToken))
      .send({ title: 'Too long', body: 'a '.repeat(100_001) });
    expect(tooLong.status).toBe(400);
    const upload = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/kb/documents/upload`)
      .set(bearer(owner.accessToken))
      .attach('file', Buffer.from('word '.repeat(40_001)), {
        filename: 'long.txt',
        contentType: 'text/plain',
      });
    expect(upload.status).toBe(413);
    expect(upload.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    const fits = await request(inst.app)
      .post(`${API}/workspaces/${owner.workspaceId}/kb/documents/upload`)
      .set(bearer(owner.accessToken))
      .attach('file', Buffer.from('word '.repeat(39_000)), {
        filename: 'fits.txt',
        contentType: 'text/plain',
      });
    expect(fits.status).toBe(201);
  });
});
