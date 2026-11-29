import {
  ensureModelFiles,
  defaultModelCacheDir,
  modelRoot,
} from '../modules/kb/embeddings/model-files.js';

/**
 * Downloads and verifies the pinned local embedding model (development, tests, CI) once:
 *   npm run models:fetch -w @resolve/api
 * Afterwards the local provider never needs the network. EMBEDDINGS_MODEL_CACHE overrides the
 * cache directory (default ~/.cache/resolve/models).
 */
const dir = process.env['EMBEDDINGS_MODEL_CACHE'] ?? defaultModelCacheDir();
ensureModelFiles(dir)
  .then(() => {
    process.stdout.write(`model files verified in ${modelRoot(dir)}\n`);
  })
  .catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
