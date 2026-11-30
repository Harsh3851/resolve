#!/usr/bin/env node
/*
 * Generates every application secret for a deployment (docs/DEPLOY-SETUP.md, step 6), locally,
 * with Node's CSPRNG. Nothing is written to disk or sent anywhere: copy the values into the
 * Render dashboard and the Cloudflare Pages settings, then clear your terminal.
 *
 *   node scripts/gen-secrets.mjs          # human-readable, grouped by where each value goes
 *   node scripts/gen-secrets.mjs --env    # KEY=value lines (for a local .env.production test)
 *   --operator=<label>                    # operator label for OPERATOR_TOKENS (default harsh)
 *
 * Third-party credentials (Atlas/TiDB passwords, Gmail app password, Groq/Gemini/Cloudflare
 * keys) are created in those consoles, not here.
 */
import { createHash, randomBytes } from 'node:crypto';

const b64url = (n) => randomBytes(n).toString('base64url');

const proxySecret = b64url(48); // >= 32 chars; shared by the Pages Function and the API
const operatorToken = `op_${b64url(32)}`; // kept by the operator; only its hash is deployed
const operatorLabel = (
  process.argv.find((a) => a.startsWith('--operator='))?.slice(11) ?? 'harsh'
).toLowerCase();
const secrets = {
  ACCESS_TOKEN_SECRET: b64url(48), // HS256 signing key for access tokens (>= 32 bytes)
  CSRF_SECRET: b64url(48), // HMAC key for the double-submit CSRF token
  PROXY_SHARED_SECRET: proxySecret,
  // AES-256-GCM keys for *_enc columns: kid:base64(32 bytes); the first encrypts, all decrypt.
  ENCRYPTION_KEYS: `k1:${randomBytes(32).toString('base64')}`,
  // One named token per operator (label:sha256); the audit log records the label.
  OPERATOR_TOKENS: `${operatorLabel}:${createHash('sha256').update(operatorToken).digest('hex')}`,
};

if (process.argv.includes('--env')) {
  for (const [k, v] of Object.entries(secrets)) process.stdout.write(`${k}=${v}\n`);
  process.stdout.write(
    `# operator token (keep in your password manager, NOT on Render): ${operatorToken}\n`,
  );
} else {
  const line = (k, v) => process.stdout.write(`  ${k.padEnd(24)} ${v}\n`);
  process.stdout.write('Render > resolve-api > Environment (mark each as secret):\n');
  for (const [k, v] of Object.entries(secrets)) line(k, v);
  process.stdout.write(
    '\nCloudflare Pages > resolve-web > Settings > Variables and secrets (Production, Encrypt):\n',
  );
  line('PROXY_SHARED_SECRET', proxySecret);
  process.stdout.write(
    '\nYour password manager only (send as X-Resolve-Operator-Token to /api/v1/ops/*):\n',
  );
  line('operator token', operatorToken);
  process.stdout.write(
    '\nRotate later: ACCESS_TOKEN_SECRET -> move the old value to ACCESS_TOKEN_PREVIOUS_SECRET;\n' +
      'ENCRYPTION_KEYS -> prepend a new k2:... and keep k1 until every row is re-encrypted.\n',
  );
}
