import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  BackupCryptoError,
  decryptStream,
  encryptStream,
  MAGIC,
  passphraseFrom,
} from '../../../../scripts/lib/backup-crypto.mjs';

/*
 * Operations scripts (docs/DEPLOY.md section 8, DEPLOY-SETUP.md section 5): the backup file
 * encryption, and the Gmail refresh-token loopback flow against a stub of Google's endpoints.
 * The full backup -> restore round trip runs in test/integration/backup-scripts.test.ts.
 */

const ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const PASS = 'correct horse battery staple 42';

async function collect(src: Buffer[], transform: NodeJS.ReadWriteStream): Promise<Buffer> {
  const out: Buffer[] = [];
  await pipeline(
    Readable.from(src),
    transform,
    new Writable({
      write(chunk: Buffer, _enc, cb) {
        out.push(chunk);
        cb();
      },
    }),
  );
  return Buffer.concat(out);
}

describe('backup encryption (AES-256-GCM, scrypt)', () => {
  it('round-trips any chunking, with a fresh salt and iv per file', async () => {
    const plain = randomBytes(200_000);
    const a = await collect([plain.subarray(0, 7), plain.subarray(7)], await encryptStream(PASS));
    const b = await collect([plain], await encryptStream(PASS));
    expect(a.subarray(0, MAGIC.length)).toEqual(MAGIC);
    expect(a.subarray(0, 38)).not.toEqual(b.subarray(0, 38));
    expect(a.length).toBe(plain.length + 38 + 16);
    const pieces = [a.subarray(0, 3), a.subarray(3, 40), a.subarray(40, 41), a.subarray(41)];
    expect((await collect(pieces, decryptStream(PASS))).equals(plain)).toBe(true);
    expect(
      (await collect([await collect([], await encryptStream(PASS))], decryptStream(PASS))).length,
    ).toBe(0);
  });

  it('refuses a wrong passphrase, a modified, truncated or foreign file', async () => {
    const enc = await collect([Buffer.from('secret rows')], await encryptStream(PASS));
    await expect(collect([enc], decryptStream(`${PASS}x`))).rejects.toThrow(/authentication/);
    const flipped = Buffer.from(enc);
    flipped[45] = (flipped[45] ?? 0) ^ 1;
    await expect(collect([flipped], decryptStream(PASS))).rejects.toThrow(/authentication/);
    await expect(collect([enc.subarray(0, enc.length - 1)], decryptStream(PASS))).rejects.toThrow(
      BackupCryptoError,
    );
    await expect(collect([enc.subarray(0, 20)], decryptStream(PASS))).rejects.toThrow(/truncated/);
    await expect(
      collect([Buffer.from('-- MySQL dump 10.13\n'.repeat(4))], decryptStream(PASS)),
    ).rejects.toThrow(/not a Resolve backup/);
  });

  it('requires a passphrase of at least 20 characters', () => {
    expect(() => passphraseFrom({})).toThrow(/BACKUP_PASSPHRASE/);
    expect(() => passphraseFrom({ BACKUP_PASSPHRASE: 'x'.repeat(19) })).toThrow(/20/);
    expect(passphraseFrom({ BACKUP_PASSPHRASE: PASS })).toBe(PASS);
  });
});

// ------------------------------------------------------------------ backup/restore inputs

/** Runs an ES module snippet with the repository root as cwd; returns stdout/stderr/status. */
function runModule(code: string, env: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: ROOT,
    env: { PATH: process.env['PATH'] ?? '', ...env },
    encoding: 'utf8',
  });
}

const hasMyPrintDefaults = (() => {
  try {
    execFileSync('my_print_defaults', ['--help'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('MySQL defaults file (scripts/lib/backup-common.mjs)', () => {
  const PW = "a\"b\\c\nhost=evil\r#x 'q' end ";
  const writeDefaults = (settings: Record<string, unknown>) =>
    runModule(
      `import { mysqlDefaultsFile } from './scripts/lib/backup-common.mjs';
       const file = await mysqlDefaultsFile(process.env.OUT, ${JSON.stringify(settings)});
       process.stdout.write(file);`,
      { OUT: tmpdir() },
    );

  it('escapes the password so line breaks cannot start another option line', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resolve-cnf-'));
    try {
      const r = runModule(
        `import { mysqlDefaultsFile } from './scripts/lib/backup-common.mjs';
         import { readFileSync } from 'node:fs';
         const file = await mysqlDefaultsFile(process.env.OUT, {
           host: 'db.example', port: 4000, user: 'resolve', password: process.env.PW,
           sslMode: 'disabled',
         });
         process.stdout.write(readFileSync(file, 'utf8'));`,
        { OUT: dir, PW },
      );
      expect(r.status).toBe(0);
      const lines = r.stdout.trimEnd().split('\n');
      expect(lines).toEqual([
        '[client]',
        'host=db.example',
        'port=4000',
        'user=resolve',
        'password="a\\"b\\\\c\\nhost=evil\\r#x \'q\' end "',
        'ssl-mode=DISABLED',
      ]);
      if (hasMyPrintDefaults) {
        // The MySQL client's own parser reads back exactly the original password.
        const parsed = execFileSync('my_print_defaults', [
          '-s',
          `--defaults-file=${join(dir, 'mysql.cnf')}`,
          'client',
        ]).toString();
        expect(parsed).toBe(
          `--host=db.example\n--port=4000\n--user=resolve\n--password=${PW}\n--ssl-mode=DISABLED\n`,
        );
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses control characters in the unquoted host and user, and NUL in the password', () => {
    const base = { host: 'db', port: 3306, user: 'u', password: 'p', sslMode: 'disabled' };
    const host = writeDefaults({ ...base, host: 'db\nssl-mode=DISABLED' });
    expect(host.status).not.toBe(0);
    expect(host.stderr).toContain('MYSQL_HOST contains a control character');
    const user = writeDefaults({ ...base, user: 'u\r' });
    expect(user.stderr).toContain('MYSQL_USER contains a control character');
    const nul = writeDefaults({ ...base, password: 'p\u0000q' });
    expect(nul.stderr).toContain('NUL are not supported');
  });
});

describe('scripts/restore.mjs manifest names', () => {
  it('refuses paths outside the backup directory before reading any file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'resolve-restore-'));
    try {
      const sha = createHash('sha256').update('').digest('hex');
      const cases: [Record<string, unknown>, string][] = [
        [{ files: { '../secrets.env': { sha256: sha } } }, 'invalid file'],
        [{ files: { '/etc/passwd': { sha256: sha } } }, 'invalid file'],
        [{ files: { 'a/b.enc': { sha256: sha } } }, 'invalid file'],
        [{ files: { 'x..y': { sha256: sha } } }, 'invalid file'],
        [
          { files: { 'ok.enc': { sha256: sha } }, mysql: { file: '../../db.sql.gz.enc' } },
          'invalid file',
        ],
        [
          { files: { 'ok.enc': { sha256: sha } }, mongo: { file: 'unlisted.enc' } },
          'not listed in the manifest',
        ],
      ];
      for (const [manifest, message] of cases) {
        await writeFile(join(dir, 'manifest.json'), JSON.stringify({ format: 1, ...manifest }));
        const r = spawnSync(process.execPath, ['scripts/restore.mjs', dir], {
          cwd: ROOT,
          env: { PATH: process.env['PATH'] ?? '', BACKUP_PASSPHRASE: PASS },
          encoding: 'utf8',
        });
        expect(r.status).toBe(1);
        expect(r.stderr).toContain(message);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

// ------------------------------------------------------------------ Gmail refresh token script

interface TokenRequest {
  form: URLSearchParams;
}
let google: Server;
let googleBase = '';
const tokenRequests: TokenRequest[] = [];
let tokenReply: (form: URLSearchParams) => { status: number; body: unknown } = () => ({
  status: 200,
  body: {},
});

beforeAll(async () => {
  google = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString());
      tokenRequests.push({ form });
      const r = tokenReply(form);
      res.writeHead(r.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(r.body));
    });
  });
  await new Promise<void>((r) => google.listen(0, '127.0.0.1', r));
  googleBase = `http://127.0.0.1:${String((google.address() as AddressInfo).port)}`;
});
afterAll(async () => {
  google.closeAllConnections();
  await new Promise((r) => google.close(r));
});

/** Runs the script; `onConsent` plays the browser with the printed consent URL. */
function runTokenScript(
  env: Record<string, string>,
  onConsent: (consent: URL) => Promise<void>,
  timeoutArg = '--timeout-s=20',
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [
        'scripts/gmail-refresh-token.mjs',
        `--auth-url=${googleBase}/auth`,
        `--token-url=${googleBase}/token`,
        timeoutArg,
      ],
      { cwd: ROOT, env: { PATH: process.env['PATH'] ?? '', ...env } },
    );
    let stdout = '';
    let stderr = '';
    let started = false;
    child.stdout.on('data', (c: Buffer) => (stdout += c.toString()));
    child.stderr.on('data', (c: Buffer) => {
      stderr += c.toString();
      const url = /(http:\/\/127\.0\.0\.1:\d+\/auth\?\S+)/.exec(stderr)?.[1];
      if (url && !started) {
        started = true;
        void onConsent(new URL(url));
      }
    });
    child.on('close', (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

const CREDS = {
  GMAIL_CLIENT_ID: 'cid.apps.googleusercontent.com',
  GMAIL_CLIENT_SECRET: 'GOCSPX-stub',
};
const SEND = 'https://www.googleapis.com/auth/gmail.send';

describe('scripts/gmail-refresh-token.mjs (loopback OAuth with PKCE)', () => {
  it('requests gmail.send only, offline, with PKCE and state, and prints the refresh token once', async () => {
    tokenRequests.length = 0;
    let challenge = '';
    tokenReply = (form) => {
      const verifier = form.get('code_verifier') ?? '';
      const ok = createHash('sha256').update(verifier).digest('base64url') === challenge;
      return ok && form.get('code') === 'auth-code-1'
        ? { status: 200, body: { access_token: 'at', refresh_token: '1//rt-stub', scope: SEND } }
        : { status: 400, body: { error: 'invalid_grant' } };
    };
    const r = await runTokenScript(CREDS, async (consent) => {
      const p = consent.searchParams;
      expect(p.get('scope')).toBe(SEND);
      expect(p.get('access_type')).toBe('offline');
      expect(p.get('prompt')).toBe('consent');
      expect(p.get('code_challenge_method')).toBe('S256');
      expect(p.get('client_id')).toBe(CREDS.GMAIL_CLIENT_ID);
      expect(p.get('login_hint')).toBe('resolve.support.demo@gmail.com');
      challenge = p.get('code_challenge') ?? '';
      const redirect = new URL(p.get('redirect_uri') ?? '');
      expect(redirect.hostname).toBe('127.0.0.1');
      redirect.searchParams.set('code', 'auth-code-1');
      redirect.searchParams.set('state', p.get('state') ?? '');
      expect((await fetch(redirect)).status).toBe(200);
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('1//rt-stub\n');
    expect(r.stderr).not.toContain('GOCSPX-stub');
    const form = tokenRequests[0]?.form;
    expect(form?.get('grant_type')).toBe('authorization_code');
    expect(form?.get('client_secret')).toBe('GOCSPX-stub');
  }, 30_000);

  it('ignores a callback with the wrong state and keeps waiting for its own', async () => {
    tokenRequests.length = 0;
    tokenReply = (form) =>
      form.get('code') === 'auth-code-2'
        ? { status: 200, body: { access_token: 'at', refresh_token: '1//rt-2', scope: SEND } }
        : { status: 400, body: { error: 'invalid_grant' } };
    const r = await runTokenScript(CREDS, async (consent) => {
      const forged = new URL(consent.searchParams.get('redirect_uri') ?? '');
      forged.searchParams.set('code', 'stolen');
      forged.searchParams.set('state', 'forged');
      expect((await fetch(forged)).status).toBe(400);
      const real = new URL(consent.searchParams.get('redirect_uri') ?? '');
      real.searchParams.set('code', 'auth-code-2');
      real.searchParams.set('state', consent.searchParams.get('state') ?? '');
      expect((await fetch(real)).status).toBe(200);
    });
    expect(r.code).toBe(0);
    expect(r.stderr).toContain('Ignored a callback with the wrong state');
    expect(r.stdout).toBe('1//rt-2\n');
    // Only the real code was exchanged; the forged one never reached the token endpoint.
    expect(tokenRequests.map((t) => t.form.get('code'))).toEqual(['auth-code-2']);
  }, 30_000);

  it('times out, without exchanging anything, when only wrong-state callbacks arrive', async () => {
    tokenRequests.length = 0;
    const r = await runTokenScript(
      CREDS,
      async (consent) => {
        const forged = new URL(consent.searchParams.get('redirect_uri') ?? '');
        forged.searchParams.set('code', 'stolen');
        forged.searchParams.set('state', 'forged');
        expect((await fetch(forged)).status).toBe(400);
      },
      '--timeout-s=2',
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('no answer from the browser within 2 s');
    expect(r.stdout).toBe('');
    expect(tokenRequests).toHaveLength(0);
  }, 30_000);

  it('validates --timeout-s and keeps Google error text out of its output', async () => {
    for (const bad of ['--timeout-s=0', '--timeout-s=abc', '--timeout-s=3601', '--timeout-s=1.5']) {
      const r = await runTokenScript(CREDS, () => Promise.resolve(), bad);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('--timeout-s must be a whole number of seconds from 1 to 3600');
    }
    tokenReply = () => ({ status: 400, body: { error: 'bad grant for someone@example.org' } });
    const r = await runTokenScript(CREDS, async (consent) => {
      const redirect = new URL(consent.searchParams.get('redirect_uri') ?? '');
      redirect.searchParams.set('code', 'c');
      redirect.searchParams.set('state', consent.searchParams.get('state') ?? '');
      await fetch(redirect);
    });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('token exchange failed: 400 (no error code)');
    expect(r.stderr).not.toContain('someone@example.org');
  }, 30_000);

  it('refuses tokens with extra scopes or without a refresh token', async () => {
    for (const body of [
      { refresh_token: '1//x', scope: `${SEND} https://mail.google.com/` },
      { scope: SEND },
    ]) {
      tokenReply = () => ({ status: 200, body: { access_token: 'at', ...body } });
      const r = await runTokenScript(CREDS, async (consent) => {
        const redirect = new URL(consent.searchParams.get('redirect_uri') ?? '');
        redirect.searchParams.set('code', 'c');
        redirect.searchParams.set('state', consent.searchParams.get('state') ?? '');
        await fetch(redirect);
      });
      expect(r.code).toBe(1);
      expect(r.stdout).toBe('');
      expect(r.stderr).toMatch(/extra scopes|no refresh token/);
    }
  }, 30_000);

  it('needs the client id and secret, and only loopback endpoint overrides', async () => {
    const r = await runTokenScript({}, () => Promise.resolve());
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET');
    const evil = await new Promise<{ code: number | null; stderr: string }>((resolve) => {
      const child = spawn(
        process.execPath,
        ['scripts/gmail-refresh-token.mjs', '--token-url=https://evil.example/token'],
        { cwd: ROOT, env: { PATH: process.env['PATH'] ?? '', ...CREDS } },
      );
      let stderr = '';
      child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
      child.on('close', (code) => {
        resolve({ code, stderr });
      });
    });
    expect(evil.code).toBe(1);
    expect(evil.stderr).toContain('must be http://127.0.0.1');
  }, 30_000);
});
