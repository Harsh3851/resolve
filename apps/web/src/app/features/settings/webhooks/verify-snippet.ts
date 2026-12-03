/**
 * Reference verifier for webhook receivers, the same code as docs/webhooks.md (and the API's
 * own signing tests). Shown on Settings > Webhooks with a copy button.
 */
export const VERIFY_SNIPPET = `import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyResolveWebhook(
  secret: string, // whsec_... from the endpoint's creation or rotation
  header: string | undefined, // X-Resolve-Signature
  rawBody: string, // the exact bytes received, as UTF-8
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = 300,
): boolean {
  if (!header) return false;
  let t: number | null = null;
  const sigs: string[] = [];
  for (const part of header.split(',')) {
    const [k, v] = part.trim().split('=', 2);
    if (k === 't' && v && /^\\d{1,12}$/.test(v)) t = Number(v);
    else if (k === 'v1' && v && /^[a-f0-9]{64}$/.test(v)) sigs.push(v);
  }
  if (t === null || sigs.length === 0) return false;
  if (Math.abs(nowSeconds - t) > toleranceSeconds) return false; // stale: possible replay
  const expected = createHmac('sha256', secret).update(\`\${t}.\${rawBody}\`).digest();
  return sigs.some((s) => timingSafeEqual(Buffer.from(s, 'hex'), expected));
}
`;
