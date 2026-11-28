/**
 * Must be the first import in main.ts. zod reads `globalThis.__zod_globalConfig` when its
 * core module loads and checks `jitless` before probing `new Function` for its JIT fast path.
 * The production CSP forbids eval and enforces Trusted Types (ADR-0015), so the probe would
 * raise a violation; jitless keeps zod on its interpreter path. Setting the global directly
 * (instead of calling `z.config`) keeps zod itself out of the initial bundle.
 */
const holder = globalThis as { __zod_globalConfig?: { jitless?: boolean } };
holder.__zod_globalConfig = { ...holder.__zod_globalConfig, jitless: true };

export {};
