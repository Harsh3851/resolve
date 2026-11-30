import { createHash, createHmac, randomBytes } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

/*
 * Outbound HTTP for tenant-directed calls (ARCHITECTURE 7.3): agent tools (Phase 5), KB URL import
 * (Phase 4) and webhooks (Phase 6). Built on node:http(s) without any global agent:
 *
 * - DNS is resolved ONCE per request; every resolved address must be public, and the socket is
 *   pinned to the checked address through a custom `lookup`, while the URL hostname stays the TLS
 *   servername and Host header (SNI and certificate verification intact). A second resolution that
 *   could return a private address (DNS rebinding) never happens. The connected peer address is
 *   checked again on connect.
 * - Blocked ranges cover the IANA special-purpose registries for IPv4 and IPv6 (loopback,
 *   RFC 1918, link-local incl. 169.254.169.254, CGNAT, multicast, 0.0.0.0/8, ::, ::/96,
 *   ::ffff:0:0/96, 64:ff9b::/96, 2002::/16, ULA, ...).
 * - https only unless `allowHttp` (never in production); credentials in URLs are refused; the
 *   caller can pin the host to an allowlist.
 * - Redirects are never followed (a 3xx is an error), there is a total deadline and a response
 *   size cap, only an allowlist of request headers is sent, and proxy environment variables are
 *   ignored (node:http does not read them).
 */

export type SafeHttpErrorCode =
  | 'invalid_url'
  | 'scheme_not_allowed'
  | 'credentials_in_url'
  | 'host_not_allowed'
  | 'dns_failure'
  | 'blocked_address'
  | 'redirect_blocked'
  | 'response_too_large'
  | 'timeout'
  | 'network_error'
  | 'header_not_allowed'
  | 'port_not_allowed';

export class SafeHttpError extends Error {
  constructor(
    readonly code: SafeHttpErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'SafeHttpError';
  }
}

const IPV4_BLOCKED: readonly [string, number][] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.31.196.0', 24], // AS112
  ['192.52.193.0', 24], // AMT
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['192.175.48.0', 24], // AS112
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, incl. 255.255.255.255 broadcast
];

const IPV6_BLOCKED: readonly [string, number][] = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['::', 96], // IPv4-compatible (deprecated)
  ['::ffff:0:0', 96], // IPv4-mapped
  ['::ffff:0:0:0', 96], // IPv4-translated
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard-only
  ['2001::', 23], // IETF protocol assignments (Teredo, ORCHID, ...)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
  ['5f00::', 16], // SRv6 SIDs
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

// One list per family: a single BlockList also matches IPv4 addresses against IPv4-mapped IPv6
// rules (::ffff:0:0/96 would then block every IPv4 address).
const BLOCKED_V4 = new BlockList();
const BLOCKED_V6 = new BlockList();
for (const [net, prefix] of IPV4_BLOCKED) BLOCKED_V4.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of IPV6_BLOCKED) BLOCKED_V6.addSubnet(net, prefix, 'ipv6');

/** True when `address` is not a routable public unicast address (or is not an IP at all). */
export function isBlockedAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 0) return true;
  return family === 4 ? BLOCKED_V4.check(address, 'ipv4') : BLOCKED_V6.check(address, 'ipv6');
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

/** Resolves a hostname to every address (tests inject a fake to simulate rebinding). */
export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

const systemResolver: Resolver = async (hostname) => {
  const all = await dnsLookup(hostname, { all: true, order: 'verbatim' });
  return all.map((a) => ({ address: a.address, family: a.family === 6 ? 6 : 4 }));
};

/** Request headers a caller may set; everything else (Host, Cookie, Authorization...) is refused. */
const ALLOWED_HEADERS = new Set(['accept', 'content-type', 'user-agent']);
const ALLOWED_HEADER_PREFIX = 'x-resolve-';

export interface SafeHttpClientOptions {
  /** Accept http:// URLs (development and tests only; production config never sets it). */
  allowHttp: boolean;
  resolver?: Resolver;
  defaultTimeoutMs?: number;
  defaultMaxResponseBytes?: number;
  /**
   * Addresses exempt from the block list. TESTS ONLY (a fake endpoint on 127.0.0.1); no
   * configuration path sets it.
   */
  testOnlyAllowedAddresses?: readonly string[];
}

export interface SafeHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers?: Readonly<Record<string, string>>;
  body?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  /** When set, the URL host must be one of these (case-insensitive, exact). */
  allowedHosts?: readonly string[];
  signal?: AbortSignal;
}

export interface SafeHttpResponse {
  status: number;
  headers: Readonly<Record<string, string>>;
  body: Buffer;
  /** The address the connection was pinned to (diagnostics, tests). */
  remoteAddress: string;
  text(): string;
  json(): unknown;
}

function normaliseHost(hostname: string): string {
  const h = hostname.toLowerCase().replace(/\.$/, '');
  return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
}

export class SafeHttpClient {
  private readonly resolver: Resolver;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly exempt: ReadonlySet<string>;

  constructor(private readonly opts: SafeHttpClientOptions) {
    this.resolver = opts.resolver ?? systemResolver;
    this.timeoutMs = opts.defaultTimeoutMs ?? 10_000;
    this.maxBytes = opts.defaultMaxResponseBytes ?? 64 * 1024;
    this.exempt = new Set(opts.testOnlyAllowedAddresses ?? []);
  }

  private blocked(address: string): boolean {
    return !this.exempt.has(address) && isBlockedAddress(address);
  }

  /** Parses and checks a URL without connecting (also used to validate configuration). */
  checkUrl(raw: string, allowedHosts?: readonly string[]): URL {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      throw new SafeHttpError('invalid_url', 'The URL is not valid');
    }
    if (url.protocol !== 'https:' && !(this.opts.allowHttp && url.protocol === 'http:')) {
      throw new SafeHttpError('scheme_not_allowed', 'Only https URLs are allowed');
    }
    if (url.username || url.password) {
      throw new SafeHttpError('credentials_in_url', 'URLs must not contain credentials');
    }
    // Only the standard TLS ports, so status/timeout differences cannot map arbitrary ports
    // (review L3). The test/development client (allowHttp) may use any port.
    if (!this.opts.allowHttp && url.port !== '' && url.port !== '443' && url.port !== '8443') {
      throw new SafeHttpError('port_not_allowed', 'Only ports 443 and 8443 are allowed');
    }
    const host = normaliseHost(url.hostname);
    if (allowedHosts && !allowedHosts.some((h) => normaliseHost(h) === host)) {
      throw new SafeHttpError('host_not_allowed', 'The host is not on the allowlist');
    }
    if (isIP(host) !== 0 && this.blocked(host)) {
      throw new SafeHttpError('blocked_address', 'The address is not a public address');
    }
    return url;
  }

  /** Checks a URL and that its host currently resolves to public addresses only (no request). */
  async assertPublic(raw: string, allowedHosts?: readonly string[]): Promise<URL> {
    const url = this.checkUrl(raw, allowedHosts);
    await this.resolve(normaliseHost(url.hostname));
    return url;
  }

  /** Resolves once and checks every address; returns the address to pin the connection to. */
  private async resolve(host: string): Promise<ResolvedAddress> {
    if (isIP(host) !== 0) return { address: host, family: isIP(host) === 6 ? 6 : 4 };
    let addresses: ResolvedAddress[];
    try {
      addresses = await this.resolver(host);
    } catch (err) {
      throw new SafeHttpError('dns_failure', 'The host name could not be resolved', {
        cause: err,
      });
    }
    if (addresses.length === 0) {
      throw new SafeHttpError('dns_failure', 'The host name could not be resolved');
    }
    // Every address must be public: a mixed answer is how rebinding attacks start.
    if (addresses.some((a) => this.blocked(a.address))) {
      throw new SafeHttpError('blocked_address', 'The host resolves to a non-public address');
    }
    const [first] = addresses;
    if (!first) throw new SafeHttpError('dns_failure', 'The host name could not be resolved');
    return first;
  }

  private buildHeaders(req: SafeHttpRequest): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {
      accept: 'application/json',
      'user-agent': 'Resolve/1.0 (+tools)',
      connection: 'close',
    };
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      const key = name.toLowerCase();
      if (!ALLOWED_HEADERS.has(key) && !key.startsWith(ALLOWED_HEADER_PREFIX)) {
        throw new SafeHttpError('header_not_allowed', `Header ${key} may not be set`);
      }
      if (/[\r\n]/.test(value)) {
        throw new SafeHttpError('header_not_allowed', `Header ${key} has an invalid value`);
      }
      headers[key] = value;
    }
    if (req.body !== undefined) headers['content-length'] = Buffer.byteLength(req.body);
    return headers;
  }

  async request(req: SafeHttpRequest): Promise<SafeHttpResponse> {
    const url = this.checkUrl(req.url, req.allowedHosts);
    const host = normaliseHost(url.hostname);
    const headers = this.buildHeaders(req);
    const pinned = await this.resolve(host);
    const timeoutMs = req.timeoutMs ?? this.timeoutMs;
    const maxBytes = req.maxResponseBytes ?? this.maxBytes;

    // Pin: whatever the resolver said a moment ago is what the socket connects to.
    const lookup: LookupFunction = (_hostname, options, callback) => {
      if (options.all) {
        callback(null, [{ address: pinned.address, family: pinned.family }]);
      } else {
        callback(null, pinned.address, pinned.family);
      }
    };
    const isHttps = url.protocol === 'https:';
    const send = isHttps ? httpsRequest : httpRequest;

    return new Promise<SafeHttpResponse>((resolve, reject) => {
      let settled = false;
      const finish = (err: Error | null, res?: SafeHttpResponse) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        req.signal?.removeEventListener('abort', onAbort);
        if (err) reject(err);
        else if (res) resolve(res);
      };
      const outgoing = send({
        protocol: url.protocol,
        hostname: host,
        port: url.port || (isHttps ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers,
        agent: false,
        lookup,
        ...(isHttps ? { servername: isIP(host) === 0 ? host : undefined } : {}),
      });
      const timer = setTimeout(() => {
        outgoing.destroy();
        finish(new SafeHttpError('timeout', `No complete response within ${String(timeoutMs)} ms`));
      }, timeoutMs);
      timer.unref();
      const onAbort = () => {
        outgoing.destroy();
        finish(new SafeHttpError('timeout', 'The request was cancelled'));
      };
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener('abort', onAbort, { once: true });

      outgoing.on('socket', (socket) => {
        socket.once('connect', () => {
          const peer = socket.remoteAddress ?? '';
          if (peer !== pinned.address || this.blocked(peer)) {
            outgoing.destroy();
            finish(new SafeHttpError('blocked_address', 'Connected to an unexpected address'));
          }
        });
      });
      outgoing.on('error', (err) => {
        finish(new SafeHttpError('network_error', 'The request failed', { cause: err }));
      });
      outgoing.on('response', (res: IncomingMessage) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          outgoing.destroy();
          finish(new SafeHttpError('redirect_blocked', 'Redirects are not followed'));
          return;
        }
        const declared = Number(res.headers['content-length'] ?? NaN);
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy();
          outgoing.destroy();
          finish(new SafeHttpError('response_too_large', 'The response is too large'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            outgoing.destroy();
            finish(new SafeHttpError('response_too_large', 'The response is too large'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          finish(new SafeHttpError('network_error', 'The response failed', { cause: err }));
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks);
          const flat: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (v !== undefined) flat[k] = Array.isArray(v) ? v.join(', ') : v;
          }
          finish(null, {
            status,
            headers: flat,
            body,
            remoteAddress: pinned.address,
            text: () => body.toString('utf8'),
            json: () => JSON.parse(body.toString('utf8')) as unknown,
          });
        });
      });
      if (req.body !== undefined) outgoing.write(req.body);
      outgoing.end();
    });
  }
}

/** A fresh signing secret for a tenant endpoint (256 bits, base64url). */
export function newSigningSecret(): string {
  return `whsec_${randomBytes(32).toString('base64url')}`;
}

/**
 * Request signature for tenant endpoints, sent as
 * `X-Resolve-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, t.METHOD.path?query.sha256(body))>`.
 * The receiver recomputes it and rejects stale timestamps (5 minutes), like webhooks (ADR-0013).
 */
export function signRequest(
  secret: string,
  method: string,
  url: URL,
  body: string,
  nowSeconds: number,
): string {
  const t = String(Math.floor(nowSeconds));
  const bodyHash = createHash('sha256').update(body).digest('hex');
  const base = `${t}.${method.toUpperCase()}.${url.pathname}${url.search}.${bodyHash}`;
  const v1 = createHmac('sha256', secret).update(base).digest('hex');
  return `t=${t},v1=${v1}`;
}
