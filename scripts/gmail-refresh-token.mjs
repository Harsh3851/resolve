#!/usr/bin/env node
/*
 * Obtains the Gmail API refresh token for MAIL_TRANSPORT=gmail_api (ADR-0020,
 * docs/DEPLOY-SETUP.md section 5), once, on your laptop:
 *
 *   node --env-file=$HOME/.config/resolve/gmail-oauth.env scripts/gmail-refresh-token.mjs
 *
 * The env file (chmod 600, never committed) holds GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET of
 * the "Desktop app" OAuth client. The script runs the OAuth 2.0 loopback flow (RFC 8252) with
 * PKCE and a state check (a callback with another state, e.g. a stale tab or a forged link, is
 * answered 400 and ignored; the run keeps waiting for its own): it listens on 127.0.0.1 on a
 * random port, prints the Google consent
 * URL, and when you sign in AS THE SUPPORT MAILBOX and allow "Send email on your behalf" it
 * exchanges the code and prints the refresh token once. Nothing is written to disk. The only
 * scope requested is gmail.send (no read access to the mailbox).
 *
 * Options:
 *   --login-hint=<address>   preselect the Google account (default resolve.support.demo@gmail.com)
 *   --timeout-s=<seconds>    give up waiting for the browser (whole seconds, 1..3600, default 300)
 *   --auth-url / --token-url  override Google's endpoints; loopback http URLs only (tests)
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';

const opt = (name) =>
  process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? undefined;
const fail = (message) => {
  process.stderr.write(`gmail-refresh-token: ${message}\n`);
  process.exit(1);
};

/** Google's endpoints, or a loopback stub (tests); anything else is refused. */
function endpoint(value, fallback) {
  if (!value) return fallback;
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    fail(`--auth-url/--token-url must be http://127.0.0.1 test stubs, got ${url.origin}`);
  }
  return url.toString();
}

const clientId = process.env.GMAIL_CLIENT_ID?.trim();
const clientSecret = process.env.GMAIL_CLIENT_SECRET?.trim();
if (!clientId || !clientSecret) {
  fail(
    'set GMAIL_CLIENT_ID and GMAIL_CLIENT_SECRET (run with node --env-file=<file>, see the header)',
  );
}
const authUrl = endpoint(opt('auth-url'), AUTH_URL);
const tokenUrl = endpoint(opt('token-url'), TOKEN_URL);
const loginHint = opt('login-hint') ?? 'resolve.support.demo@gmail.com';
const timeoutRaw = opt('timeout-s') ?? '300';
if (!/^\d{1,4}$/.test(timeoutRaw) || Number(timeoutRaw) < 1 || Number(timeoutRaw) > 3_600) {
  fail('--timeout-s must be a whole number of seconds from 1 to 3600');
}
const timeoutMs = Number(timeoutRaw) * 1_000;
/** Google's machine-readable error code, or a placeholder (never free text from the response). */
const errorCode = (value) =>
  typeof value === 'string' && /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : '(no error code)';

const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const state = randomBytes(16).toString('base64url');

const page = (title, body) =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px system-ui;margin:3rem"><h1>${title}</h1><p>${body}</p>`;

const server = createServer();
const done = new Promise((resolve, reject) => {
  server.on('request', (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404).end();
      return;
    }
    const error = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    if (url.searchParams.get('state') !== state) {
      // Not this run's callback (an old tab, or a forged link): refuse it without exchanging
      // anything, and keep waiting for the real one until the timeout.
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end(
        page('State mismatch', 'This link does not belong to the current run; use the latest URL.'),
      );
      process.stderr.write(
        'Ignored a callback with the wrong state (stale tab or possible CSRF); still waiting ...\n',
      );
      return;
    }
    if (error || !code) {
      res.writeHead(400, { 'content-type': 'text/html' });
      res.end(page('Not authorised', 'Consent was not given. You can close this tab.'));
      reject(new Error(`authorisation failed: ${error ? errorCode(error) : 'no code'}`));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(page('Done', 'You can close this tab and return to the terminal.'));
    resolve(code);
  });
});

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const redirectUri = `http://127.0.0.1:${String(server.address().port)}/callback`;
const consent = new URL(authUrl);
consent.search = new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirectUri,
  response_type: 'code',
  scope: SCOPE,
  // offline + consent: Google returns a refresh token (again) even if consent was given before.
  access_type: 'offline',
  prompt: 'consent',
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state,
  login_hint: loginHint,
}).toString();

process.stderr.write(
  `Open this URL in a browser, sign in as ${loginHint} and allow sending mail:\n\n${consent.toString()}\n\nWaiting on ${redirectUri} ...\n`,
);

const timer = setTimeout(() => {
  server.close();
  fail(`no answer from the browser within ${String(timeoutMs / 1000)} s`);
}, timeoutMs);

try {
  const code = await done;
  const res = await fetch(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      code_verifier: verifier,
    }),
    redirect: 'error',
    signal: AbortSignal.timeout(15_000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    // Google's machine-readable error only (never echo the request, it carries the secret).
    fail(`token exchange failed: ${String(res.status)} ${errorCode(body.error)}`);
  }
  const scopes = String(body.scope ?? '').split(' ');
  if (!scopes.includes(SCOPE)) fail('the token does not carry the gmail.send scope');
  if (scopes.some((s) => s !== SCOPE)) {
    fail(`unexpected extra scopes (${scopes.join(', ')}); the client must request gmail.send only`);
  }
  if (typeof body.refresh_token !== 'string' || body.refresh_token.length === 0) {
    fail(
      'Google returned no refresh token; remove the app at https://myaccount.google.com/permissions and run again',
    );
  }
  process.stderr.write(
    '\nGMAIL_REFRESH_TOKEN (shown once; paste it into Render as a secret, then clear the terminal):\n\n',
  );
  process.stdout.write(`${body.refresh_token}\n`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  clearTimeout(timer);
  server.close();
}
