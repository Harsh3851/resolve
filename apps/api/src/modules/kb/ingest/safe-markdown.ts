import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { heavyJobs, runSandboxed } from './sandbox.js';

/**
 * Markdown sanitisation on a real CommonMark AST (review H1, C2).
 *
 * The source is parsed with micromark/mdast (linear, CommonMark-exact: code spans, fences,
 * nested brackets and character references are understood exactly as a renderer will), raw
 * `html` nodes are dropped, link/image/definition URLs pass a scheme allowlist after entity
 * decoding and removal of whitespace/control characters, and the tree is serialised back to
 * markdown. That safe source is what the KB stores, chunks and embeds. A sanitised HTML render
 * (micromark with HTML and dangerous protocols disabled, then a sanitize-html allowlist) is
 * stored next to it for any client (Phase 7 widget) that cannot run its own sanitiser.
 *
 * Parsing runs in a sandboxed child process (96 MB heap, 160 MiB RSS watchdog, 8 s deadline;
 * see sandbox.ts) that shares the per-instance heavy-job slot with PDF extraction, so no input,
 * however adversarial, can block the API's event loop or grow its memory; a run that is killed
 * rejects the content as too complex.
 */
export interface SanitisedMarkdown {
  /** Safe markdown source (no raw HTML, only allowlisted URL schemes). */
  markdown: string;
  /** Sanitised HTML render of `markdown`. */
  html: string;
}

export class MarkdownTooComplexError extends Error {
  constructor(message = 'The content is too complex to process; split it into smaller documents') {
    super(message);
    this.name = 'MarkdownTooComplexError';
  }
}

export class MarkdownBusyError extends Error {
  constructor() {
    super('The server is busy processing documents; retry shortly');
    this.name = 'MarkdownBusyError';
  }
}

/**
 * Cheap linear pre-parse guard (DoS, review follow-up): CommonMark parsing is super-linear on
 * some degenerate inputs (long runs of `[`, `<a `, backticks, emphasis delimiters). Real
 * articles never have more than a quarter of `<`, `[` and backticks, or more than half ASCII
 * punctuation, in any 4 KB window, so such input is rejected before it reaches the parser.
 */
export function pathologicalMarkup(src: string): boolean {
  const W = 4_096;
  let markup = 0;
  let punct = 0;
  const isMarkup = (c: number) => c === 60 || c === 91 || c === 96; // < [ `
  const isPunct = (c: number) =>
    (c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126);
  for (let i = 0; i < src.length; i++) {
    const c = src.charCodeAt(i);
    if (isMarkup(c)) markup++;
    if (isPunct(c)) punct++;
    if (i >= W) {
      const o = src.charCodeAt(i - W);
      if (isMarkup(o)) markup--;
      if (isPunct(o)) punct--;
    }
    const size = Math.min(i + 1, W);
    if (size >= 512 && (markup > size * 0.25 || punct > size * 0.5)) return true;
  }
  return false;
}

/** Input bound before any parsing (characters). Larger bodies are rejected up front. */
export const SANITISE_MAX_CHARS = 1_000_000;

/**
 * Worker source (CommonJS, plain JS so it can be shared verbatim with the tests). `safeUrl`
 * mirrors browser URL parsing: character references are already decoded by the CommonMark
 * parser; whitespace and C0 controls inside the scheme are ignored by browsers, so they are
 * removed before the scheme is compared with the allowlist.
 */
const CORE = String.raw`
const SAFE_SCHEMES = new Set(['http', 'https', 'mailto', 'tel']);
function safeUrl(raw) {
  if (typeof raw !== 'string') return '#';
  const compact = raw.replace(/[\u0000-\u0020\u007F-\u009F\u200B-\u200D\u2060\uFEFF]+/g, '');
  const m = /^([a-z][a-z0-9+.\-]*):/i.exec(compact);
  if (!m) return raw.trim() === '' ? '#' : raw;
  return SAFE_SCHEMES.has(m[1].toLowerCase()) ? raw : '#';
}
function sanitiseTree(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node.children)) {
    node.children = node.children.filter((c) => c && c.type !== 'html');
    for (const c of node.children) sanitiseTree(c);
  }
  if (node.type === 'link' || node.type === 'image' || node.type === 'definition') {
    node.url = safeUrl(node.url);
  }
}
const HTML_OPTIONS = {
  allowedTags: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'hr', 'blockquote', 'pre', 'code',
    'em', 'strong', 'del', 'ul', 'ol', 'li', 'a', 'img', 'table', 'thead', 'tbody', 'tr', 'th', 'td'],
  allowedAttributes: { a: ['href', 'title'], img: ['src', 'alt', 'title'], ol: ['start'], code: ['class'] },
  allowedClasses: { code: [/^language-[A-Za-z0-9_+-]{1,32}$/] },
  allowedSchemes: ['http', 'https', 'mailto', 'tel'],
  // Remote images become links (review L-R5): no tracking pixels or hot-linked content in
  // public articles shown to end customers.
  transformTags: {
    img: (_tag, attribs) => ({ tagName: 'a', attribs: { href: attribs.src || '#' }, text: attribs.alt || 'image' }),
  },
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
};
`;

const CHILD_SOURCE =
  CORE +
  String.raw`
(async () => {
  const { src } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
  const { fromMarkdown } = await import(process.env.MD_FROM);
  const { toMarkdown } = await import(process.env.MD_TO);
  const { micromark } = await import(process.env.MD_RENDER);
  const sanitizeHtml = require(process.env.MD_SANITIZE);
  const tree = fromMarkdown(src);
  sanitiseTree(tree);
  const markdown = toMarkdown(tree, { bullet: '-', fences: true, rule: '-' }).trim();
  const html = sanitizeHtml(micromark(markdown), HTML_OPTIONS);
  process.stdout.write(JSON.stringify({ ok: true, markdown, html }));
})().catch((e) => {
  process.stdout.write(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
});
`;

/** Entry file URL of an ESM-only package (vitest does not support import.meta.resolve). */
export function packageEntryUrl(name: string, from = fileURLToPath(import.meta.url)): string {
  let dir = dirname(from);
  for (;;) {
    const pkgJson = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(pkgJson)) {
      const pkg = JSON.parse(readFileSync(pkgJson, 'utf8')) as {
        exports?: unknown;
        module?: string;
        main?: string;
      };
      const pick = (e: unknown): string | undefined => {
        if (typeof e === 'string') return e;
        if (e && typeof e === 'object') {
          const o = e as Record<string, unknown>;
          return pick(o['.'] ?? o['import'] ?? o['default']);
        }
        return undefined;
      };
      const entry = pick(pkg.exports) ?? pkg.module ?? pkg.main ?? 'index.js';
      return pathToFileURL(join(dirname(pkgJson), entry)).href;
    }
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`package ${name} not found`);
    dir = parent;
  }
}

interface Reply {
  id?: number;
  ok?: boolean;
  markdown?: string;
  html?: string;
  error?: string;
  ready?: boolean;
  fatal?: string;
}

const require = createRequire(import.meta.url);

/**
 * One reusable worker, jobs run one at a time (queue bounded); a job over its deadline kills
 * the worker (the next job starts a fresh one).
 */
export class MarkdownSanitiser {
  private queued = 0;
  /** Jobs per tenant key (queued or running): one workspace cannot fill the queue. */
  private readonly perKey = new Map<string, number>();
  private moduleEnv: Record<string, string> | undefined;

  constructor(
    private readonly opts: {
      timeoutMs?: number;
      maxQueue?: number;
      maxPerKey?: number;
      maxRssBytes?: number;
      heapMb?: number;
    } = {},
  ) {}

  private env(): Record<string, string> {
    this.moduleEnv ??= {
      MD_FROM: packageEntryUrl('mdast-util-from-markdown'),
      MD_TO: packageEntryUrl('mdast-util-to-markdown'),
      MD_RENDER: packageEntryUrl('micromark'),
      MD_SANITIZE: require.resolve('sanitize-html'),
    };
    return this.moduleEnv;
  }

  /**
   * One sandboxed child per job (review R2): small heap, RSS watchdog, deadline, and it shares
   * the per-instance heavy-job slot with PDF extraction, so the API's memory budget holds.
   */
  private async run(src: string): Promise<SanitisedMarkdown> {
    const run = await heavyJobs.run(() =>
      runSandboxed({
        source: CHILD_SOURCE,
        env: this.env(),
        input: JSON.stringify({ src }),
        heapMb: this.opts.heapMb ?? 96,
        maxRssBytes: this.opts.maxRssBytes ?? 160 * 1024 * 1024,
        timeoutMs: this.opts.timeoutMs ?? 8_000,
      }),
    );
    const out = run.output as Reply | null;
    if (out?.ok && typeof out.markdown === 'string' && typeof out.html === 'string') {
      return { markdown: out.markdown, html: out.html };
    }
    if (run.killedFor !== null || run.exitCode !== 0) throw new MarkdownTooComplexError();
    throw new Error(`markdown sanitiser error: ${out?.error ?? 'unknown'}`);
  }

  /**
   * Sanitises markdown (input already normalised). Rejects oversize or degenerate input up
   * front; `key` (the workspace) limits how many jobs one tenant may have queued or running.
   */
  sanitise(src: string, key?: string): Promise<SanitisedMarkdown> {
    if (src.length > SANITISE_MAX_CHARS) {
      return Promise.reject(
        new MarkdownTooComplexError(
          `The document has more than ${String(SANITISE_MAX_CHARS)} characters; split it into smaller files`,
        ),
      );
    }
    if (pathologicalMarkup(src)) {
      return Promise.reject(
        new MarkdownTooComplexError(
          'The content has an unusual amount of markup characters and was not processed',
        ),
      );
    }
    const perKey = key === undefined ? 0 : (this.perKey.get(key) ?? 0);
    if (this.queued >= (this.opts.maxQueue ?? 16) || perKey >= (this.opts.maxPerKey ?? 2)) {
      return Promise.reject(new MarkdownBusyError());
    }
    this.queued++;
    if (key !== undefined) this.perKey.set(key, perKey + 1);
    return this.run(src).finally(() => {
      this.queued--;
      if (key !== undefined) {
        const n = (this.perKey.get(key) ?? 1) - 1;
        if (n <= 0) this.perKey.delete(key);
        else this.perKey.set(key, n);
      }
    });
  }

  /** Nothing is kept running between jobs. */
  close(): Promise<void> {
    return Promise.resolve();
  }
}

/** Process-wide sanitiser (one worker). */
export const markdownSanitiser = new MarkdownSanitiser();
