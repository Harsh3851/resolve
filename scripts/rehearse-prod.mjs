#!/usr/bin/env node
/*
 * Local production rehearsal (docs/DEPLOY.md, section 7). Starts:
 *   - a throwaway MongoDB replica set with authentication (mongodb-memory-server),
 *   - the BUILT API (apps/api/dist/main.js) with NODE_ENV=production under a 400 MB heap,
 *   - scripts/pages-local.mjs (the real Pages Function proxy + the Pages build output),
 * then runs scripts/smoke-prod.mjs against it and reports the API's resident memory.
 *
 * Needs: `npm run build -w @resolve/shared -w @resolve/api` and `node scripts/build-pages.mjs`,
 * and a migrated MySQL test schema: MYSQL_HOST/MYSQL_USER/MYSQL_PASSWORD/MYSQL_TEST_DATABASE.
 *   node scripts/rehearse-prod.mjs
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';

const root = fileURLToPath(new URL('..', import.meta.url));
const env = process.env;
for (const k of ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_TEST_DATABASE']) {
  if (!env[k]) throw new Error(`set ${k} (a migrated test schema)`);
}
const freePort = () =>
  new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });

const replSet = await MongoMemoryReplSet.create({
  replSet: {
    count: 1,
    storageEngine: 'wiredTiger',
    auth: { enable: true, customRootName: 'app', customRootPwd: 'rehearsal-pw' },
  },
});
const mongo = new URL(replSet.getUri('resolve_rehearsal'));
mongo.username = 'app';
mongo.password = 'rehearsal-pw';
mongo.searchParams.set('authSource', 'admin');

const apiPort = await freePort();
const webPort = await freePort();
const webOrigin = `http://127.0.0.1:${webPort}`;
const proxySecret = randomBytes(36).toString('base64url');
const children = [];
const stop = async (code) => {
  for (const c of children) {
    try {
      process.kill(-c.pid, 'SIGTERM'); // the whole group (npx -> tsx -> node)
    } catch {
      c.kill('SIGTERM');
    }
  }
  await replSet.stop();
  process.exit(code);
};

const operatorToken = randomBytes(32).toString('base64url');
const api = spawn(process.execPath, ['--max-old-space-size=400', 'dist/main.js'], {
  cwd: `${root}apps/api`,
  env: {
    PATH: env.PATH,
    ENV_FILE: '/dev/null',
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    LOG_LEVEL: 'warn',
    TRUST_PROXY: '1',
    // Plain-text database connections and an http origin, as in the compose stack (the real
    // deployment uses TLS and https; these switches are refused only for their own scope).
    MYSQL_HOST: env.MYSQL_HOST,
    MYSQL_PORT: env.MYSQL_PORT ?? '3306',
    MYSQL_USER: env.MYSQL_USER,
    MYSQL_PASSWORD: env.MYSQL_PASSWORD ?? '',
    MYSQL_DATABASE: env.MYSQL_TEST_DATABASE,
    MYSQL_SSL_MODE: 'disabled',
    MYSQL_ALLOW_PLAINTEXT: 'true',
    MONGO_URI: mongo.toString(),
    MONGO_ALLOW_PLAINTEXT: 'true',
    CORS_ORIGINS: webOrigin,
    CORS_ALLOW_HTTP: 'true',
    APP_BASE_URL: webOrigin,
    PROXY_SHARED_SECRET: proxySecret,
    // The operator kill switch must work through the proxy (release security RS-M2).
    OPERATOR_TOKENS: `rehearsal:${createHash('sha256').update(operatorToken).digest('hex')}`,
    ACCESS_TOKEN_SECRET: randomBytes(36).toString('base64url'),
    CSRF_SECRET: randomBytes(36).toString('base64url'),
    ENCRYPTION_KEYS: `k1:${randomBytes(32).toString('base64')}`,
    MAIL_TRANSPORT: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '465',
    SMTP_USER: 'rehearsal@example.com',
    SMTP_PASSWORD: 'unused',
    MAIL_FROM: 'Resolve <rehearsal@example.com>',
  },
  stdio: ['ignore', 'inherit', 'inherit'],
  detached: true,
});
children.push(api);

const waitFor = async (url, ms) => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`${url} not up after ${ms} ms`);
};
const rss = () => {
  const m = /VmRSS:\s+(\d+) kB/.exec(readFileSync(`/proc/${api.pid}/status`, 'utf8'));
  return m ? Math.round(Number(m[1]) / 1024) : -1;
};

try {
  const t0 = Date.now();
  await waitFor(`http://127.0.0.1:${apiPort}/ready`, 90_000);
  process.stdout.write(`API ready in ${Date.now() - t0} ms, RSS ${rss()} MB (heap cap 400 MB)\n`);
  const web = spawn('npx', ['tsx', 'scripts/pages-local.mjs'], {
    cwd: root,
    env: {
      ...env,
      PORT: String(webPort),
      API_URL: `http://127.0.0.1:${apiPort}`,
      PROXY_SHARED_SECRET: proxySecret,
    },
    stdio: ['ignore', 'inherit', 'inherit'],
    detached: true,
  });
  children.push(web);
  await waitFor(`${webOrigin}/health`, 60_000);
  const smoke = spawn(
    process.execPath,
    ['scripts/smoke-prod.mjs', '--base', webOrigin, '--api', `http://127.0.0.1:${apiPort}`],
    { cwd: root, stdio: 'inherit', env: { ...env, OPERATOR_TOKEN: operatorToken } },
  );
  const code = await new Promise((r) => smoke.on('exit', r));
  process.stdout.write(`API RSS after smoke: ${rss()} MB\n`);
  await stop(code ?? 1);
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  await stop(1);
}
