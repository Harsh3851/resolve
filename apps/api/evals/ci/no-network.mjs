// Preload for the AI eval in CI (`node --import ./evals/ci/no-network.mjs`): replay must never
// reach an AI provider. fetch and DNS lookups for anything but loopback throw, so a cassette
// miss or a stray live call fails loudly instead of spending quota or leaking prompts.
import dns from 'node:dns';

const LOCAL = new Set(['localhost', '127.0.0.1', '::1']);
const blocked = (host) =>
  new Error(`network blocked in eval replay: ${String(host)} (cassettes only, ADR-0014)`);

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (!LOCAL.has(url.hostname)) return Promise.reject(blocked(url.hostname));
  return realFetch(input, init);
};

const realLookup = dns.lookup;
dns.lookup = (host, ...rest) => {
  if (!LOCAL.has(host)) {
    const cb = rest.at(-1);
    if (typeof cb === 'function') {
      process.nextTick(() => cb(blocked(host)));
      return;
    }
    throw blocked(host);
  }
  return realLookup(host, ...rest);
};
const realPromiseLookup = dns.promises.lookup;
dns.promises.lookup = (host, ...rest) =>
  LOCAL.has(host) ? realPromiseLookup(host, ...rest) : Promise.reject(blocked(host));
