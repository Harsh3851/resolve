// Preload for the Render-budget scenario (evals/perf/render-budget.ts), loaded into the BUILT
// API with `node --import`. It never ships: production code is unchanged.
// - Samples event-loop delay (perf_hooks histogram) and RSS/heap every 250 ms and writes the
//   running maxima to $BUDGET_PROBE_OUT every second.
// - Stands in for the two external AI services the scenario cannot call: Cloudflare Workers AI
//   embeddings (hashed bag-of-words, 384 dimensions) and Groq chat completions (replies taken
//   from the recorded eval cassettes, by output shape), each with a realistic network delay.
import { readFileSync, writeFileSync } from 'node:fs';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

const out = process.env.BUDGET_PROBE_OUT;
const histogram = monitorEventLoopDelay({ resolution: 10 });
histogram.enable();
const stats = { peakRssMiB: 0, peakHeapMiB: 0, samples: 0, windows: [] };
const mib = (n) => Math.round((n / 1048576) * 10) / 10;
let windowPeakRss = 0;
setInterval(() => {
  const m = process.memoryUsage();
  stats.peakRssMiB = Math.max(stats.peakRssMiB, mib(m.rss));
  stats.peakHeapMiB = Math.max(stats.peakHeapMiB, mib(m.heapUsed));
  windowPeakRss = Math.max(windowPeakRss, mib(m.rss));
  stats.samples++;
}, 250).unref();
// One window per second: the worst event-loop delay and RSS in it (wall-clock timestamp), so
// the driver can attribute lag to scenario steps and leave out the boot.
setInterval(() => {
  stats.windows.push({
    t: Date.now(),
    maxLagMs: Math.round(histogram.max / 1e6),
    rssMiB: windowPeakRss,
  });
  if (stats.windows.length > 4000) stats.windows.shift();
  histogram.reset();
  windowPeakRss = 0;
  if (out && stats.windows.length % 5 === 0) writeFileSync(out, JSON.stringify(stats));
}, 1000).unref();
process.on('message', () => undefined);

// ------------------------------------------------------------------ external AI stand-ins

const DIMS = 384;
function embed(text) {
  const v = new Float32Array(DIMS);
  for (const w of text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)) {
    let h = 2166136261;
    for (let i = 0; i < w.length; i++) h = Math.imul(h ^ w.charCodeAt(i), 16777619);
    v[(h >>> 0) % DIMS] += 1;
  }
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Array.from(v, (x) => x / n);
}

const cassette = (() => {
  try {
    return Object.values(JSON.parse(readFileSync(process.env.BUDGET_CASSETTE ?? '', 'utf8')));
  } catch {
    return [];
  }
})();
const texts = cassette.filter((c) => typeof c?.text === 'string').map((c) => c.text);
const triageReplies = texts.filter((t) => /"category"/.test(t));
const draftReplies = texts.filter(
  (t) => /"(sentences|body|answer)"/.test(t) && !/"category"/.test(t),
);
let turn = 0;
const pick = (list) => list[turn++ % Math.max(1, list.length)] ?? '{}';

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.hostname === 'api.cloudflare.com' && url.pathname.includes('/ai/run/')) {
    const body = JSON.parse(String(init?.body ?? '{}'));
    await sleep(40);
    const data = (Array.isArray(body.text) ? body.text : [body.text ?? '']).map(embed);
    return new Response(
      JSON.stringify({ success: true, result: { shape: [data.length, DIMS], data } }),
      {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      },
    );
  }
  if (url.hostname === 'api.groq.com') {
    const body = JSON.parse(String(init?.body ?? '{}'));
    const system = String(body.messages?.[0]?.content ?? '');
    const content = /triage|categor/i.test(system) ? pick(triageReplies) : pick(draftReplies);
    await sleep(600);
    return new Response(
      JSON.stringify({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { prompt_tokens: 900, completion_tokens: 200 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  }
  return realFetch(input, init);
};
