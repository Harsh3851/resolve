import { createHash, createHmac } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isBlockedAddress,
  SafeHttpClient,
  SafeHttpError,
  signRequest,
  type ResolvedAddress,
} from '../../src/infra/http/safe-http-client.js';

/**
 * SafeHttpClient (ARCHITECTURE 7.3): one test per blocked range, scheme/credential/allowlist
 * checks, DNS pinning (one resolution, connection to the checked address), rebinding (mixed and
 * changing answers), redirects, size caps, timeouts and the request-header allowlist.
 */

const BLOCKED: readonly [string, string][] = [
  ['0.0.0.0/8', '0.1.2.3'],
  ['10.0.0.0/8', '10.20.30.40'],
  ['100.64.0.0/10 (CGNAT)', '100.100.1.1'],
  ['127.0.0.0/8', '127.0.0.1'],
  ['169.254.0.0/16 (metadata)', '169.254.169.254'],
  ['172.16.0.0/12', '172.31.255.1'],
  ['192.0.0.0/24', '192.0.0.8'],
  ['192.0.2.0/24', '192.0.2.10'],
  ['192.88.99.0/24', '192.88.99.1'],
  ['192.168.0.0/16', '192.168.1.1'],
  ['198.18.0.0/15', '198.19.0.1'],
  ['198.51.100.0/24', '198.51.100.7'],
  ['203.0.113.0/24', '203.0.113.9'],
  ['224.0.0.0/4 (multicast)', '239.255.255.250'],
  ['240.0.0.0/4 (reserved)', '255.255.255.255'],
  [':: (unspecified)', '::'],
  ['::1 (loopback)', '::1'],
  ['::/96 (IPv4-compatible)', '::7f00:1'],
  ['::ffff:0:0/96 (IPv4-mapped)', '::ffff:127.0.0.1'],
  ['64:ff9b::/96 (NAT64)', '64:ff9b::a00:1'],
  ['64:ff9b:1::/48', '64:ff9b:1::1'],
  ['100::/64 (discard)', '100::1'],
  ['2001::/23 (Teredo etc.)', '2001:0:4136:e378::1'],
  ['2001:db8::/32 (documentation)', '2001:db8::1'],
  ['2002::/16 (6to4)', '2002:a00:1::1'],
  ['fc00::/7 (ULA)', 'fd12:3456::1'],
  ['fe80::/10 (link-local)', 'fe80::1'],
  ['fec0::/10 (site-local)', 'fec0::1'],
  ['ff00::/8 (multicast)', 'ff02::1'],
];

describe('blocked address ranges', () => {
  it.each(BLOCKED)('blocks %s (%s)', (_range, ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each(['93.184.216.34', '1.1.1.1', '2606:4700:4700::1111', '8.8.8.8'])(
    'allows the public address %s',
    (ip) => {
      expect(isBlockedAddress(ip)).toBe(false);
    },
  );

  it('treats a non-IP as blocked', () => {
    expect(isBlockedAddress('localhost')).toBe(true);
  });
});

const LOCAL = '127.0.0.2';
let server: Server;
let port = 0;
const hits: { path: string; headers: Record<string, unknown> }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push({ path: req.url ?? '', headers: req.headers });
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data' });
      res.end();
    } else if (req.url === '/big') {
      res.writeHead(200, { 'content-type': 'application/json' });
      // Chunked: no Content-Length, so the cap is enforced while streaming.
      for (let i = 0; i < 20; i++) res.write('x'.repeat(8 * 1024));
      res.end();
    } else if (req.url === '/big-declared') {
      res.writeHead(200, { 'content-length': String(1_000_000) });
      res.end();
    } else if (req.url === '/slow') {
      setTimeout(() => {
        res.end('{}');
      }, 2_000);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, LOCAL, resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

function client(answers: Record<string, string[][]>, calls: string[] = []) {
  return new SafeHttpClient({
    allowHttp: true,
    defaultTimeoutMs: 1_000,
    testOnlyAllowedAddresses: [LOCAL],
    resolver: (host) => {
      calls.push(host);
      const queue = answers[host];
      const next = queue && queue.length > 1 ? queue.shift() : queue?.[0];
      if (!next) return Promise.reject(new Error('ENOTFOUND'));
      return Promise.resolve(
        next.map((address): ResolvedAddress => ({
          address,
          family: address.includes(':') ? 6 : 4,
        })),
      );
    },
  });
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (err) {
    if (err instanceof SafeHttpError) return err.code;
    throw err;
  }
}

describe('SafeHttpClient requests', () => {
  it('resolves once, pins the connection to the checked address and keeps the host name', async () => {
    const calls: string[] = [];
    const c = client({ 'orders.test': [[LOCAL]] }, calls);
    const res = await c.request({ method: 'GET', url: `http://orders.test:${String(port)}/ok` });
    expect(res.status).toBe(200);
    expect(res.json()).toEqual({ ok: true });
    expect(res.remoteAddress).toBe(LOCAL);
    // orders.test does not exist in real DNS: the request only works through the pinned answer.
    expect(calls).toEqual(['orders.test']);
    expect(hits.at(-1)?.headers['host']).toBe(`orders.test:${String(port)}`);
  });

  it('refuses http in production mode, credentials in URLs and hosts outside the allowlist', async () => {
    const prod = new SafeHttpClient({ allowHttp: false });
    expect(await code(prod.request({ method: 'GET', url: 'https://example.com:8080/' }))).toBe(
      'port_not_allowed',
    );
    expect(await code(prod.request({ method: 'GET', url: 'http://example.com/' }))).toBe(
      'scheme_not_allowed',
    );
    const c = client({ 'orders.test': [[LOCAL]] });
    expect(await code(c.request({ method: 'GET', url: 'http://u:p@orders.test/' }))).toBe(
      'credentials_in_url',
    );
    expect(
      await code(
        c.request({
          method: 'GET',
          url: `http://orders.test:${String(port)}/ok`,
          allowedHosts: ['api.shop.test'],
        }),
      ),
    ).toBe('host_not_allowed');
    expect(await code(c.request({ method: 'GET', url: 'ftp://orders.test/' }))).toBe(
      'scheme_not_allowed',
    );
  });

  it('blocks private IP literals and hosts resolving to private addresses', async () => {
    const c = client({ 'internal.test': [['10.0.0.5']], 'meta.test': [['169.254.169.254']] });
    expect(await code(c.request({ method: 'GET', url: 'http://169.254.169.254/latest' }))).toBe(
      'blocked_address',
    );
    expect(await code(c.request({ method: 'GET', url: 'http://[::1]/' }))).toBe('blocked_address');
    expect(await code(c.request({ method: 'GET', url: 'http://internal.test/' }))).toBe(
      'blocked_address',
    );
    expect(await code(c.request({ method: 'GET', url: 'http://meta.test/' }))).toBe(
      'blocked_address',
    );
    expect(await code(c.request({ method: 'GET', url: 'http://nowhere.test/' }))).toBe(
      'dns_failure',
    );
  });

  it('defeats DNS rebinding: mixed answers fail, and each request re-checks its own answer', async () => {
    const mixed = client({ 'rebind.test': [[LOCAL, '192.168.0.10']] });
    expect(
      await code(mixed.request({ method: 'GET', url: `http://rebind.test:${String(port)}/ok` })),
    ).toBe('blocked_address');
    // First answer passes, the next resolution flips to a private address and is refused.
    const flipping = client({ 'flip.test': [[LOCAL], ['10.9.8.7']] });
    expect(
      await code(flipping.request({ method: 'GET', url: `http://flip.test:${String(port)}/ok` })),
    ).toBe('ok');
    expect(
      await code(flipping.request({ method: 'GET', url: `http://flip.test:${String(port)}/ok` })),
    ).toBe('blocked_address');
  });

  it('never follows redirects (not even to the metadata service)', async () => {
    const c = client({ 'orders.test': [[LOCAL]] });
    const before = hits.length;
    expect(
      await code(c.request({ method: 'GET', url: `http://orders.test:${String(port)}/redirect` })),
    ).toBe('redirect_blocked');
    expect(hits.length).toBe(before + 1);
  });

  it('caps response sizes (declared and streamed) and enforces the deadline', async () => {
    const c = client({ 'orders.test': [[LOCAL]] });
    const url = (p: string) => `http://orders.test:${String(port)}${p}`;
    expect(
      await code(c.request({ method: 'GET', url: url('/big'), maxResponseBytes: 64 * 1024 })),
    ).toBe('response_too_large');
    expect(await code(c.request({ method: 'GET', url: url('/big-declared') }))).toBe(
      'response_too_large',
    );
    expect(await code(c.request({ method: 'GET', url: url('/slow'), timeoutMs: 200 }))).toBe(
      'timeout',
    );
  });

  it('sends only allowlisted headers', async () => {
    const c = client({ 'orders.test': [[LOCAL]] });
    const url = `http://orders.test:${String(port)}/ok`;
    for (const name of ['Host', 'Cookie', 'Authorization', 'X-Forwarded-For']) {
      expect(await code(c.request({ method: 'GET', url, headers: { [name]: 'x' } }))).toBe(
        'header_not_allowed',
      );
    }
    expect(
      await code(
        c.request({ method: 'GET', url, headers: { 'x-resolve-tool': 'a\r\nInjected: 1' } }),
      ),
    ).toBe('header_not_allowed');
    await c.request({ method: 'GET', url, headers: { 'X-Resolve-Tool': 'getOrderStatus' } });
    expect(hits.at(-1)?.headers['x-resolve-tool']).toBe('getOrderStatus');
  });

  it('assertPublic validates configuration without connecting', async () => {
    const c = client({ 'public.test': [['93.184.216.34']], 'private.test': [['172.16.0.1']] });
    await expect(c.assertPublic('http://public.test/orders')).resolves.toBeInstanceOf(URL);
    expect(await code(c.assertPublic('http://private.test/orders'))).toBe('blocked_address');
  });
});

describe('request signatures', () => {
  it('signs timestamp, method, path and body hash with the workspace secret', () => {
    const url = new URL('https://shop.test/orders/status?x=1');
    const sig = signRequest('whsec_secret', 'post', url, '{"orderId":"A1"}', 1_700_000_000.9);
    const bodyHash = createHash('sha256').update('{"orderId":"A1"}').digest('hex');
    const expected = createHmac('sha256', 'whsec_secret')
      .update(`1700000000.POST./orders/status?x=1.${bodyHash}`)
      .digest('hex');
    expect(sig).toBe(`t=1700000000,v1=${expected}`);
  });
});
