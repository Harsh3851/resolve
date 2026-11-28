import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

/**
 * Loads KEY=VALUE pairs from a dotenv file into `target` without overriding variables that
 * are already set (real environment always wins). A missing file is not an error: in
 * containers configuration comes only from the environment.
 */
export function loadEnvFile(path: string, target: NodeJS.ProcessEnv = process.env): boolean {
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  for (const [key, value] of Object.entries(parseEnv(content))) {
    if (target[key] === undefined && value !== undefined) target[key] = value;
  }
  return true;
}
