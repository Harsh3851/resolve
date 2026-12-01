/**
 * Render-free budget scenario (Phase 9): the BUILT API (`apps/api/dist/main.js`, NODE_ENV=
 * production) with `--max-old-space-size=400`, pinned to one CPU core and, when the user systemd
 * instance allows it, a CPU quota (BUDGET_CPU_QUOTA, default 10 %: Render free is 0.1 CPU),
 * driven through a realistic scripted day:
 *   sign-up -> AI on -> tickets (AI triage + drafts) -> KB articles + PDF upload -> KB search ->
 *   ticket reads -> widget chats with live streams -> webhooks.
 * External AI calls are answered by evals/perf/budget-probe.mjs (preloaded), which also samples
 * event-loop delay and RSS inside the API process.
 *
 *   npm run build -w @resolve/shared -w @resolve/api
 *   MYSQL_HOST=... MYSQL_USER=... MYSQL_PASSWORD=... BUDGET_MYSQL_DATABASE=resolve_test_budget \
 *     npx tsx evals/perf/render-budget.ts
 *
 * Prints a JSON report (per-step p50/p95, time-to-ready, RSS peak, event-loop lag) and exits 1
 * when the RSS peak passes 480 MiB.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { connect as netConnect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { createConnection } from 'mysql2/promise';

process.env['MONGOMS_VERSION'] ??= '7.0.24';
const API_DIR = fileURLToPath(new URL('../..', import.meta.url));
const env = process.env;
const DB = env['BUDGET_MYSQL_DATABASE'] ?? 'resolve_test_budget';
const QUOTA = env['BUDGET_CPU_QUOTA'] ?? '10%';
const SCALE = Number(env['BUDGET_SCALE'] ?? 1);
const n = (x: number) => Math.max(1, Math.round(x * SCALE));

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => {
        resolve(port);
      });
    });
  });
const percentile = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length
    ? Math.round((s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)] ?? 0) * 10) / 10
    : 0;
};

async function main(): Promise<void> {
  if (!existsSync(join(API_DIR, 'dist/main.js'))) throw new Error('build the API first');
  for (const k of ['MYSQL_HOST', 'MYSQL_USER']) if (!env[k]) throw new Error(`set ${k}`);
  // Fresh schema, migrated by the API's own migrate script.
  const admin = await createConnection({
    host: env['MYSQL_HOST'],
    port: Number(env['MYSQL_PORT'] ?? 3306),
    user: env['MYSQL_USER'],
    password: env['MYSQL_PASSWORD'] ?? '',
  });
  await admin.query(`DROP DATABASE IF EXISTS \`${DB}\``);
  await admin.query(`CREATE DATABASE \`${DB}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci`);
  await admin.end();

  const replSet = await MongoMemoryReplSet.create({
    replSet: {
      count: 1,
      storageEngine: 'wiredTiger',
      auth: { enable: true, customRootName: 'app', customRootPwd: 'budget-pw' },
    },
  });
  const mongoUri = new URL(replSet.getUri('resolve_budget'));
  mongoUri.username = 'app';
  mongoUri.password = 'budget-pw';
  mongoUri.searchParams.set('authSource', 'admin');
  const rtt = Number(env['BUDGET_MONGO_RTT_MS'] ?? 0);
  const apiPort = await freePort();
  const base = `http://127.0.0.1:${String(apiPort)}`;
  const proxySecret = randomBytes(36).toString('base64url');
  const probeOut = join(tmpdir(), `budget-probe-${String(process.pid)}.json`);
  const apiEnv: NodeJS.ProcessEnv = {
    PATH: env['PATH'],
    ENV_FILE: '/dev/null',
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(apiPort),
    LOG_LEVEL: 'warn',
    TRUST_PROXY: '1',
    MYSQL_HOST: env['MYSQL_HOST'],
    MYSQL_PORT: env['MYSQL_PORT'] ?? '3306',
    MYSQL_USER: env['MYSQL_USER'],
    MYSQL_PASSWORD: env['MYSQL_PASSWORD'] ?? '',
    MYSQL_DATABASE: DB,
    MYSQL_SSL_MODE: 'disabled',
    MYSQL_ALLOW_PLAINTEXT: 'true',
    MONGO_URI: mongoUri.toString(),
    MONGO_ALLOW_PLAINTEXT: 'true',
    CORS_ORIGINS: 'https://app.example',
    APP_BASE_URL: 'https://app.example',
    PROXY_SHARED_SECRET: proxySecret,
    ACCESS_TOKEN_SECRET: randomBytes(36).toString('base64url'),
    CSRF_SECRET: randomBytes(36).toString('base64url'),
    ENCRYPTION_KEYS: `k1:${randomBytes(32).toString('base64')}`,
    MAIL_TRANSPORT: 'smtp',
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: '465',
    SMTP_USER: 'budget@example.com',
    SMTP_PASSWORD: 'unused',
    MAIL_FROM: 'Resolve <budget@example.com>',
    GROQ_API_KEY: `gsk_${randomBytes(24).toString('hex')}`,
    CLOUDFLARE_ACCOUNT_ID: randomBytes(16).toString('hex'),
    CLOUDFLARE_API_TOKEN: randomBytes(24).toString('hex'),
    BUDGET_PROBE_OUT: probeOut,
    BUDGET_CASSETTE: join(API_DIR, 'evals/ai/cassettes/groq__openai_gpt-oss-20b.json'),
  };
  const migrate = spawnSync(process.execPath, ['dist/scripts/migrate.js', 'latest'], {
    cwd: API_DIR,
    env: apiEnv,
    encoding: 'utf8',
  });
  if (migrate.status !== 0) throw new Error(`migrate failed: ${migrate.stderr}`);

  // BUDGET_MONGO_RTT_MS: a TCP proxy adds this round-trip time between the API and MongoDB (Atlas
  // from Render is a network hop away; a local mongod is not). Direct connection to the primary.
  // Set up after the (synchronous) migration, which would otherwise block the proxy's own loop.
  if (rtt > 0) {
    const target = Number(mongoUri.port);
    const proxy = createServer((client) => {
      const upstream = netConnect(target, '127.0.0.1');
      const delay = (from: Socket, to: Socket) => {
        from.on('data', (chunk) => {
          setTimeout(() => to.write(chunk), rtt / 2);
        });
      };
      delay(client, upstream);
      delay(upstream, client);
      const end = () => {
        client.destroy();
        upstream.destroy();
      };
      client.on('error', end).on('close', end);
      upstream.on('error', end).on('close', end);
    });
    const proxyPort = await freePort();
    await new Promise<void>((r) => proxy.listen(proxyPort, '127.0.0.1', r));
    // Never keeps the driver alive after the run.
    proxy.unref();
    const proxied = new URL(mongoUri.toString());
    proxied.port = String(proxyPort);
    proxied.searchParams.delete('replicaSet');
    proxied.searchParams.set('directConnection', 'true');
    apiEnv['MONGO_URI'] = proxied.toString();
  }

  // One core, and a CPU quota when a user systemd instance is available (Render free: 0.1 CPU).
  const nodeArgs = [
    '--max-old-space-size=400',
    '--import',
    './evals/perf/budget-probe.mjs',
    'dist/main.js',
  ];
  const quota = spawnSync('systemd-run', [
    '--user',
    '--scope',
    '-q',
    '-p',
    `CPUQuota=${QUOTA}`,
    'true',
  ]);
  const useQuota = quota.status === 0 && QUOTA !== 'none';
  const cmd = useQuota ? 'systemd-run' : 'taskset';
  const args = useQuota
    ? [
        '--user',
        '--scope',
        '-q',
        '-p',
        `CPUQuota=${QUOTA}`,
        'taskset',
        '-c',
        '0',
        process.execPath,
        ...nodeArgs,
      ]
    : ['-c', '0', process.execPath, ...nodeArgs];
  const t0 = Date.now();
  // systemd-run needs the user bus; the API itself only sees apiEnv plus these two.
  const bus = {
    ...(env['XDG_RUNTIME_DIR'] ? { XDG_RUNTIME_DIR: env['XDG_RUNTIME_DIR'] } : {}),
    ...(env['DBUS_SESSION_BUS_ADDRESS']
      ? { DBUS_SESSION_BUS_ADDRESS: env['DBUS_SESSION_BUS_ADDRESS'] }
      : {}),
  };
  const api: ChildProcess = spawn(cmd, args, {
    cwd: API_DIR,
    env: { ...apiEnv, ...(useQuota ? bus : {}) },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const headers = (token?: string, extra: Record<string, string> = {}) => ({
    'Content-Type': 'application/json',
    'X-Resolve-Proxy-Secret': proxySecret,
    'X-Resolve-Client-IP': `203.0.113.${String(1 + Math.floor(Math.random() * 200))}`,
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  });
  const timings: Record<string, number[]> = {};
  const marks: { step: string; at: number }[] = [];
  const mark = (step: string) => marks.push({ step, at: Date.now() });
  const call = async (
    step: string,
    method: string,
    path: string,
    body?: unknown,
    token?: string,
    extra?: Record<string, string>,
  ) => {
    const s = performance.now();
    const res = await fetch(`${base}${path}`, {
      method,
      headers: headers(token, extra),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    (timings[step] ??= []).push(performance.now() - s);
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = text;
    }
    return { status: res.status, json: json as Record<string, unknown> };
  };
  const report: Record<string, unknown> = {
    cpu: useQuota ? `1 core, CPUQuota ${QUOTA}` : '1 core (taskset; no quota)',
    scale: SCALE,
  };
  try {
    mark('boot');
    // Time to ready (cold start).
    for (;;) {
      if (Date.now() - t0 > 120_000) throw new Error('API not ready after 120 s');
      try {
        const r = await fetch(`${base}/ready`);
        if (r.ok) break;
      } catch {
        // not listening yet
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    report['timeToReadyMs'] = Date.now() - t0;
    report['mongoRttMs'] = rtt;
    if (env['BUDGET_COLD_ONLY'] === '1') {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      return;
    }

    mark('signup+ai');
    // Owner: sign up, verify through the database (no mail in this scenario), sign in.
    const email = `budget-${String(Date.now())}@example.com`;
    const password = 'Correct-horse-battery-42';
    const signup = await call('signup', 'POST', '/api/v1/auth/signup', {
      email,
      password,
      displayName: 'Budget Owner',
      workspaceName: 'Budget Desk',
    });
    if (signup.status !== 202) throw new Error(`signup ${String(signup.status)}`);
    const db = await createConnection({
      host: env['MYSQL_HOST'],
      port: Number(env['MYSQL_PORT'] ?? 3306),
      user: env['MYSQL_USER'],
      password: env['MYSQL_PASSWORD'] ?? '',
      database: DB,
    });
    for (let i = 0; i < 50; i++) {
      const [rows] = await db.query('UPDATE users SET email_verified_at = NOW(3) WHERE email = ?', [
        email,
      ]);
      if ((rows as { affectedRows: number }).affectedRows === 1) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await db.end();
    const login = await call('login', 'POST', '/api/v1/auth/login', { email, password });
    const token = String(login.json['accessToken']);
    const me = await call('me', 'GET', '/api/v1/auth/me', undefined, token);
    const ws = String((me.json['workspaces'] as { id: string }[])[0]?.id);
    const W = `/api/v1/workspaces/${ws}`;

    // AI on (Groq, replayed by the probe): triage and drafts for every customer message.
    const ai = await call('ai.settings', 'GET', `${W}/ai/settings`, undefined, token);
    await call(
      'ai.settings',
      'PATCH',
      `${W}/ai/settings`,
      {
        enabled: true,
        consentVersion: ai.json['currentConsentVersion'],
        autoTriage: true,
        draftsEnabled: true,
      },
      token,
    );

    mark('kb.ingest');
    // KB: articles (published, public) and one PDF-like upload are not needed by AI first.
    const kbStart = performance.now();
    for (let i = 0; i < n(120); i++) {
      await call(
        'kb.create',
        'POST',
        `${W}/kb/documents`,
        {
          title: `Help article ${String(i)}`,
          body: `# Help article ${String(i)}\n\n## Refunds\n\nRefunds for order ${String(i)} are issued within ${String(5 + (i % 9))} days of the return reaching us. Keep the parcel label.\n\n## Delivery\n\nParcels to zone ${String(i % 12)} take ${String(2 + (i % 5))} working days. Tracking updates every few hours.\n\n## Account\n\nReset your password from the sign-in page; codes expire after 30 minutes.`,
          status: 'published',
          visibility: 'public',
        },
        token,
      );
    }
    // Wait for indexing to settle.
    for (;;) {
      const st = await call('kb.status', 'GET', `${W}/kb/status`, undefined, token);
      const pending =
        JSON.stringify(st.json)
          .match(/"(queued|processing)":(\d+)/g)
          ?.reduce((s, m) => s + Number(m.split(':')[1]), 0) ?? 0;
      if (pending === 0 || performance.now() - kbStart > 600_000) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    report['kbIngestMs'] = Math.round(performance.now() - kbStart);

    mark('tickets+ai');
    // Tickets with AI triage + drafts (jobs run in the same process, as on Render ROLE=all).
    for (let i = 0; i < n(60); i++) {
      await call(
        'tickets.create',
        'POST',
        `${W}/tickets`,
        {
          subject: `Refund for order ${String(i)}`,
          customer: { email: `customer${String(i)}@example.com`, name: `Customer ${String(i)}` },
          text: `Hello, my parcel for order ${String(i)} arrived damaged. How long does a refund take?`,
        },
        token,
      );
    }

    mark('kb.search');
    // KB search, sequential and 4 concurrent.
    const questions = [
      'how long does a refund take',
      'parcel delivery time zone',
      'reset my password code expired',
      'tracking updates parcel',
      'keep the parcel label for return',
    ];
    // Agents search a few times a minute, not back to back: a 300 ms think time keeps the scenario
    // under the configured Workers AI request cap (EMBEDDINGS_MAX_RPM, 300/min = 5/s), which a
    // tight loop would measure instead of the search itself.
    const search = (step: string, q: string) =>
      call(step, 'GET', `${W}/kb/search?q=${encodeURIComponent(q)}`, undefined, token);
    for (let i = 0; i < n(60); i++) {
      await search('kb.search', questions[i % questions.length] ?? '');
      await new Promise((r) => setTimeout(r, 300));
    }
    // Bursts: 4 agents searching at the same moment, every 2 s.
    for (let burst = 0; burst < n(15); burst++) {
      await Promise.all(
        Array.from({ length: 4 }, (_, c) =>
          search('kb.search.concurrent', questions[(burst + c) % questions.length] ?? ''),
        ),
      );
      await new Promise((r) => setTimeout(r, 2_000));
    }

    // Ticket reads: list and detail, 4 concurrent agents.
    const list = await call('tickets.list', 'GET', `${W}/tickets?limit=50`, undefined, token);
    const ids = ((list.json['tickets'] ?? []) as { id: string }[]).map((t) => t.id);
    await Promise.all(
      Array.from({ length: 4 }, async (_, c) => {
        for (let i = 0; i < n(25); i++) {
          await call('tickets.list', 'GET', `${W}/tickets?limit=50`, undefined, token);
          const id = ids[(i * 4 + c) % Math.max(1, ids.length)];
          if (id) await call('tickets.detail', 'GET', `${W}/tickets/${id}`, undefined, token);
        }
      }),
    );

    mark('widget');
    // Widget: enable, then visitors chat (session, KB suggestion, 3 messages).
    const origin = 'https://shop.example';
    const enabled = await call(
      'widget.settings',
      'PATCH',
      `${W}/widget`,
      { enabled: true, allowedOrigins: [origin] },
      token,
    );
    const key = String(enabled.json['publicKey']);
    for (let v = 0; v < n(25); v++) {
      const ip = `198.51.100.${String(v % 250)}`;
      const s = await call(
        'widget.session',
        'POST',
        '/api/v1/widget/sessions',
        { key },
        undefined,
        { Origin: origin, 'X-Resolve-Client-IP': ip },
      );
      const vt = String(s.json['token']);
      const auth = { Origin: origin, Authorization: `Bearer ${vt}`, 'X-Resolve-Client-IP': ip };
      await call(
        'widget.suggest',
        'GET',
        `/api/v1/widget/kb/suggest?q=${encodeURIComponent('refund parcel damaged')}`,
        undefined,
        undefined,
        auth,
      );
      for (let m = 0; m < 3; m++) {
        await call(
          'widget.message',
          'POST',
          '/api/v1/widget/messages',
          { text: `Visitor ${String(v)} message ${String(m)}` },
          undefined,
          auth,
        );
      }
    }

    mark('webhooks');
    // Webhooks: one endpoint (deliveries fail fast: the host does not resolve), events flow.
    await call(
      'webhooks.create',
      'POST',
      `${W}/webhooks`,
      {
        // A reserved name that never resolves: deliveries fail fast and are retried with backoff.
        url: 'https://hooks.budget.example/resolve',
        events: ['ticket.created', 'message.created'],
      },
      token,
    );
    for (let i = 0; i < n(20); i++) {
      await call(
        'tickets.create',
        'POST',
        `${W}/tickets`,
        {
          subject: `Webhook ticket ${String(i)}`,
          customer: { email: `hook${String(i)}@example.com` },
          text: 'Where is my order?',
        },
        token,
      );
    }
    mark('drain');
    // Let the background jobs (triage, drafts, deliveries) drain for a while.
    await new Promise((r) => setTimeout(r, Number(env['BUDGET_DRAIN_MS'] ?? 30_000)));

    mark('end');
    const probe = JSON.parse(readFileSync(probeOut, 'utf8')) as {
      peakRssMiB: number;
      peakHeapMiB: number;
      windows: { t: number; maxLagMs: number; rssMiB: number }[];
    };
    const perStep: Record<string, { maxLagMs: number; peakRssMiB: number }> = {};
    for (let i = 0; i < marks.length - 1; i++) {
      const a = marks[i];
      const b = marks[i + 1];
      if (!a || !b) continue;
      const ws = probe.windows.filter((w) => w.t > a.at && w.t <= b.at + 1000);
      perStep[a.step] = {
        maxLagMs: Math.max(0, ...ws.map((w) => w.maxLagMs)),
        peakRssMiB: Math.max(0, ...ws.map((w) => w.rssMiB)),
      };
    }
    report['perStep'] = perStep;
    report['steps'] = Object.fromEntries(
      Object.entries(timings).map(([k, xs]) => [
        k,
        { count: xs.length, p50Ms: percentile(xs, 50), p95Ms: percentile(xs, 95) },
      ]),
    );
    const afterReady = probe.windows.filter((w) => w.t > (marks[1]?.at ?? 0));
    report['api'] = {
      peakRssMiB: probe.peakRssMiB,
      peakHeapMiB: probe.peakHeapMiB,
      maxLagAfterReadyMs: Math.max(0, ...afterReady.map((w) => w.maxLagMs)),
      p95WindowLagAfterReadyMs: percentile(
        afterReady.map((w) => w.maxLagMs),
        95,
      ),
    };
  } finally {
    api.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 2_000));
    await replSet.stop();
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  const peak = (report['api'] as { peakRssMiB?: number } | undefined)?.peakRssMiB ?? 0;
  if (peak > 480) {
    process.stderr.write(`API RSS peak ${String(peak)} MiB exceeds the 480 MiB budget\n`);
    process.exitCode = 1;
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
