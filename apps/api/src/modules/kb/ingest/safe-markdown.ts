import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';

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
 * Parsing runs in a worker thread with a deadline, so no input, however adversarial, can block
 * the API's event loop; a run over the deadline is killed and the content is rejected as too
 * complex.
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
  allowedSchemesByTag: { img: ['http', 'https'] },
  allowProtocolRelative: false,
  disallowedTagsMode: 'discard',
};
`;

const WORKER_SOURCE =
  String.raw`
const { parentPort, workerData } = require('node:worker_threads');
` +
  CORE +
  String.raw`
(async () => {
  const { fromMarkdown } = await import(workerData.fromMarkdown);
  const { toMarkdown } = await import(workerData.toMarkdown);
  const { micromark } = await import(workerData.micromark);
  const sanitizeHtml = require(workerData.sanitizeHtml);
  parentPort.on('message', (msg) => {
    try {
      const tree = fromMarkdown(msg.src);
      sanitiseTree(tree);
      const markdown = toMarkdown(tree, { bullet: '-', fences: true, rule: '-' }).trim();
      const html = sanitizeHtml(micromark(markdown), HTML_OPTIONS);
      parentPort.postMessage({ id: msg.id, ok: true, markdown, html });
    } catch (e) {
      parentPort.postMessage({ id: msg.id, ok: false, error: String((e && e.message) || e) });
    }
  });
  parentPort.postMessage({ ready: true });
})().catch((e) => parentPort.postMessage({ fatal: String((e && e.message) || e) }));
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
  private worker: Worker | undefined;
  private ready: Promise<void> | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private queued = 0;
  /** Jobs per tenant key (queued or running): one workspace cannot fill the queue. */
  private readonly perKey = new Map<string, number>();
  private seq = 0;

  constructor(
    private readonly opts: { timeoutMs?: number; maxQueue?: number; maxPerKey?: number } = {},
  ) {}

  private start(): Promise<void> {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        fromMarkdown: packageEntryUrl('mdast-util-from-markdown'),
        toMarkdown: packageEntryUrl('mdast-util-to-markdown'),
        micromark: packageEntryUrl('micromark'),
        sanitizeHtml: require.resolve('sanitize-html'),
      },
      resourceLimits: { maxOldGenerationSizeMb: 256 },
    });
    worker.unref();
    this.worker = worker;
    this.ready = new Promise<void>((resolve, reject) => {
      const onMessage = (m: Reply) => {
        if (m.ready) {
          worker.off('message', onMessage);
          resolve();
        } else if (m.fatal) {
          reject(new Error(`markdown sanitiser failed to start: ${m.fatal}`));
        }
      };
      worker.on('message', onMessage);
      worker.once('error', reject);
      worker.once('exit', () => {
        if (this.worker === worker) {
          this.worker = undefined;
          this.ready = undefined;
        }
        reject(new Error('markdown sanitiser exited'));
      });
    });
    return this.ready;
  }

  private async run(src: string): Promise<SanitisedMarkdown> {
    if (!this.worker || !this.ready) await this.start();
    else await this.ready;
    const worker = this.worker;
    if (!worker) throw new Error('markdown sanitiser unavailable');
    const id = ++this.seq;
    return new Promise<SanitisedMarkdown>((resolve, reject) => {
      const timer = setTimeout(() => {
        worker.off('message', onMessage);
        this.worker = undefined;
        this.ready = undefined;
        void worker.terminate();
        reject(new MarkdownTooComplexError());
      }, this.opts.timeoutMs ?? 8_000);
      const onMessage = (m: Reply) => {
        if (m.id !== id) return;
        clearTimeout(timer);
        worker.off('message', onMessage);
        if (m.ok && typeof m.markdown === 'string' && typeof m.html === 'string') {
          resolve({ markdown: m.markdown, html: m.html });
        } else {
          reject(new Error(`markdown sanitiser error: ${m.error ?? 'unknown'}`));
        }
      };
      worker.on('message', onMessage);
      worker.postMessage({ id, src });
    });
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
    const job = this.chain.then(() => this.run(src));
    this.chain = job.catch(() => undefined);
    return job.finally(() => {
      this.queued--;
      if (key !== undefined) {
        const n = (this.perKey.get(key) ?? 1) - 1;
        if (n <= 0) this.perKey.delete(key);
        else this.perKey.set(key, n);
      }
    });
  }

  async close(): Promise<void> {
    const w = this.worker;
    this.worker = undefined;
    this.ready = undefined;
    await w?.terminate();
  }
}

/** Process-wide sanitiser (one worker). */
export const markdownSanitiser = new MarkdownSanitiser();
