import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

/**
 * Pinned local model for development, tests and CI (ADR-0011): Xenova/bge-small-en-v1.5 at a
 * fixed Hugging Face commit, int8-quantised ONNX. Files are downloaded once into the cache
 * directory (default ~/.cache/resolve/models, override EMBEDDINGS_MODEL_CACHE) and verified by
 * SHA-256; afterwards loading never touches the network. Production never loads this model.
 */
export const LOCAL_MODEL_ID = 'Xenova/bge-small-en-v1.5';
export const LOCAL_MODEL_REVISION = 'ea104dacec62c0de699686887e3f920caeb4f3e3';

export const LOCAL_MODEL_FILES = [
  {
    path: 'config.json',
    size: 683,
    sha256: 'fa73f90bf92c8cace1fbcb709626306f2bdbc9ea3e5b5f94b440df9b6aa56350',
  },
  {
    path: 'tokenizer.json',
    size: 711_396,
    sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66',
  },
  {
    path: 'tokenizer_config.json',
    size: 366,
    sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3',
  },
  {
    path: 'onnx/model_quantized.onnx',
    size: 34_014_426,
    sha256: '6c9c6101a956d62dfb5e7190c538226c0c5bb9cb27b651234b6df063ee7dbfe4',
  },
] as const;

export function defaultModelCacheDir(): string {
  return join(homedir(), '.cache', 'resolve', 'models');
}

/** Root passed to transformers.js as `localModelPath` (it appends the model id). */
export function modelRoot(cacheDir: string): string {
  return join(cacheDir, `bge-small-en-v1.5@${LOCAL_MODEL_REVISION.slice(0, 12)}`);
}

async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

const verified = new Set<string>();

export class ModelFilesError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ModelFilesError';
  }
}

/**
 * Makes sure every pinned file is present with the expected hash; downloads missing or corrupt
 * files when `allowDownload` (default). Returns the model root.
 */
export async function ensureModelFiles(
  cacheDir: string,
  opts: { allowDownload?: boolean; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<string> {
  const root = modelRoot(cacheDir);
  if (verified.has(root)) return root;
  const dir = join(root, LOCAL_MODEL_ID);
  for (const file of LOCAL_MODEL_FILES) {
    const target = join(dir, file.path);
    const ok = await stat(target)
      .then(async (s) => s.size === file.size && (await sha256File(target)) === file.sha256)
      .catch(() => false);
    if (ok) continue;
    if (opts.allowDownload === false) {
      throw new ModelFilesError(
        `Local embedding model file ${file.path} is missing in ${dir}. Run "npm run models:fetch -w @resolve/api" once with network access.`,
      );
    }
    const url = `https://huggingface.co/${LOCAL_MODEL_ID}/resolve/${LOCAL_MODEL_REVISION}/${file.path}`;
    let res: Response;
    try {
      res = await (opts.fetchImpl ?? fetch)(url, {
        signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
      });
    } catch (err) {
      throw new ModelFilesError(`Could not download ${file.path} (network)`, { cause: err });
    }
    if (!res.ok)
      throw new ModelFilesError(`Could not download ${file.path} (${String(res.status)})`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (bytes.length !== file.size || digest !== file.sha256) {
      throw new ModelFilesError(`Downloaded ${file.path} does not match the pinned SHA-256`);
    }
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${String(process.pid)}.tmp`;
    await writeFile(tmp, bytes);
    await rename(tmp, target).catch(async (err: unknown) => {
      await rm(tmp, { force: true });
      throw err;
    });
  }
  verified.add(root);
  return root;
}
