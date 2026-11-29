import { isIP } from 'node:net';

function expandIpv6(ip: string): number[] | undefined {
  const zone = ip.indexOf('%');
  const addr = zone >= 0 ? ip.slice(0, zone) : ip;
  let head = addr;
  let tail = '';
  const dbl = addr.indexOf('::');
  if (dbl >= 0) {
    head = addr.slice(0, dbl);
    tail = addr.slice(dbl + 2);
  }
  const parse = (part: string): number[] => {
    if (!part) return [];
    const groups: number[] = [];
    for (const g of part.split(':')) {
      if (g.includes('.')) {
        const octets = g.split('.').map(Number);
        groups.push(
          ((octets[0] ?? 0) << 8) | (octets[1] ?? 0),
          ((octets[2] ?? 0) << 8) | (octets[3] ?? 0),
        );
      } else {
        groups.push(parseInt(g, 16));
      }
    }
    return groups;
  };
  const h = parse(head);
  const t = parse(tail);
  const fill = 8 - h.length - t.length;
  if (fill < 0 || (dbl < 0 && fill !== 0)) return undefined;
  return [...h, ...new Array<number>(fill).fill(0), ...t];
}

/**
 * Network prefix used to bind a refresh grace window to "the same network": IPv4 /24,
 * IPv6 /56 (IPv4-mapped IPv6 is treated as IPv4). Unparseable input maps to itself.
 */
export function networkPrefix(ip: string | null | undefined): string {
  if (!ip) return '';
  const family = isIP(ip);
  if (family === 4) return `${ip.split('.').slice(0, 3).join('.')}.0/24`;
  if (family !== 6) return ip;
  const groups = expandIpv6(ip);
  if (!groups) return ip;
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (mapped) {
    const a = groups[6] ?? 0;
    const b = groups[7] ?? 0;
    return `${a >> 8}.${a & 255}.${b >> 8}.0/24`;
  }
  const g3 = (groups[3] ?? 0) & 0xff00;
  return `${groups
    .slice(0, 3)
    .map((g) => g.toString(16))
    .join(':')}:${g3.toString(16)}::/56`;
}
