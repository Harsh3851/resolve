/**
 * Adversarial-input timing (review C2, H3, H4; card masking: re-review 2), kept out of the unit suite because timings
 * depend on the machine. Each case runs the reviewer's worst inputs at the size caps and fails
 * (exit 1) when a bound is missed. For the markdown sanitiser, which runs in a worker, the bound
 * is on the API's event-loop lag while it works, not on its own duration.
 *
 *   npm run perf:kb -w @resolve/api
 */
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { maskHtml, maskPaymentCards } from '../../src/infra/privacy/card-mask.js';
import { maskRawMessage } from '../../src/infra/privacy/mime-mask.js';
import { minimisePii } from '../../src/infra/privacy/pii.js';
import { chunkDocument } from '../../src/modules/kb/ingest/chunker.js';
import { htmlToMarkdown, normaliseText } from '../../src/modules/kb/ingest/normalise.js';
import { MarkdownSanitiser } from '../../src/modules/kb/ingest/safe-markdown.js';

const N = 500_000;
const results: { name: string; ms: number; boundMs: number; ok: boolean }[] = [];

function time(name: string, boundMs: number, fn: () => unknown): void {
  const t = performance.now();
  fn();
  const ms = Math.round(performance.now() - t);
  results.push({ name, ms, boundMs, ok: ms < boundMs });
}

async function main(): Promise<void> {
  // Synchronous code on the request path: linear, so 500 000 characters stay well under a second.
  const inputs: Record<string, string> = {
    'unclosed tags': '<a '.repeat(N / 3),
    brackets: '['.repeat(N),
    'link without close': `[x](${'a'.repeat(N)}`,
    'trailing spaces': `${' '.repeat(N)}x`,
    'punctuation run': '!'.repeat(N),
  };
  for (const [name, text] of Object.entries(inputs)) {
    time(`normaliseText: ${name}`, 500, () => normaliseText(text));
    time(`htmlToMarkdown: ${name}`, 1_500, () => htmlToMarkdown(text));
  }
  time('chunker: 1 000 000 chars without spaces', 2_000, () =>
    chunkDocument({ title: 't', body: 'x'.repeat(1_000_000) }),
  );
  time('chunker: 1 000 000 punctuation chars', 2_000, () =>
    chunkDocument({ title: 't', body: '!'.repeat(1_000_000) }),
  );
  time('minimisePii: 100 000 letters without @', 500, () => minimisePii('a'.repeat(100_000)));
  time('minimisePii: 100 000 chars of dotted labels', 500, () => minimisePii('a.'.repeat(50_000)));

  // Card masking (re-review 2: 54 s for one mail): an inbound mail's HTML at its 200 000-character
  // cap (masked twice per mail), text at 1 000 000 characters, and the IMAP quarantine's raw
  // message at the poller's 15 MB cap.
  time('maskHtml: 200 000 chars of cards', 1_000, () =>
    maskHtml('<p>4111111111111111</p>'.repeat(8_700)),
  );
  time('maskHtml: 440 000 chars of unclosed tags', 1_000, () =>
    maskHtml('<a title="1'.repeat(40_000)),
  );
  time('maskPaymentCards: 1 000 000 chars of cards and codes', 2_000, () =>
    maskPaymentCards('4111111111111111 cvv 123 '.repeat(40_000)),
  );
  const raw = (head: string, body: string) => Buffer.from(`${head}\r\n\r\n${body}`, 'latin1');
  time('maskRawMessage: base64 body after 1 000 000 spaces', 1_000, () =>
    maskRawMessage(
      raw('Content-Transfer-Encoding: base64', `${' '.repeat(N * 2)}NDExMSAxMTExIDExMTEgMTExMQ==`),
    ),
  );
  // 15 MB of solid card numbers (650 000 cards) is the adversarial worst case for the background
  // poller: linear, a few seconds; the quadratic code needed hours at this size.
  time('maskRawMessage: 15 MB HTML part of cards', 20_000, () =>
    maskRawMessage(raw('Content-Type: text/html', '<p>4111111111111111</p>'.repeat(650_000))),
  );
  time('maskRawMessage: 15 MB quoted-printable of "= "', 20_000, () =>
    maskRawMessage(raw('Content-Transfer-Encoding: quoted-printable', '= '.repeat(7_500_000))),
  );

  // The sanitiser parses in a worker: the event loop must stay responsive meanwhile.
  const sanitiser = new MarkdownSanitiser({ timeoutMs: 30_000 });
  await sanitiser.sanitise('warm up');
  const lag = monitorEventLoopDelay({ resolution: 10 });
  lag.enable();
  for (const [name, text] of Object.entries(inputs)) {
    const t = performance.now();
    const outcome = await sanitiser.sanitise(text).then(
      () => 'ok',
      (e: unknown) => (e instanceof Error ? e.name : 'error'),
    );
    results.push({
      name: `sanitiser (worker): ${name} -> ${outcome}`,
      ms: Math.round(performance.now() - t),
      boundMs: Number.POSITIVE_INFINITY,
      ok: true,
    });
  }
  lag.disable();
  await sanitiser.close();
  const maxLagMs = Math.round(lag.max / 1e6);
  results.push({
    name: 'event-loop max lag while sanitising',
    ms: maxLagMs,
    boundMs: 200,
    ok: maxLagMs < 200,
  });

  process.stdout.write(`${JSON.stringify({ redos: results }, null, 2)}\n`);
  if (results.some((r) => !r.ok)) process.exit(1);
}

main().catch((err: unknown) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exit(1);
});
