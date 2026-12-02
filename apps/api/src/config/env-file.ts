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

/**
 * Empty means unset. Hosting dashboards (Render's Blueprint form, `.env` templates) leave
 * optional variables present but empty; zod would then validate `''` against the variable's
 * format (an email, a 32-character secret, a number) and refuse to boot. Every parser in
 * src/config reads the environment through this, so `''` (or whitespace only) behaves exactly
 * like an absent variable: optional ones take their default, required ones still fail.
 */
export function withoutEmptyValues(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && value.trim() !== '') out[key] = value;
  }
  return out;
}

/** Names of the variables that are present but empty (for clearer error messages). */
export function emptyKeys(source: NodeJS.ProcessEnv): ReadonlySet<string> {
  return new Set(
    Object.entries(source)
      .filter(([, value]) => value?.trim() === '')
      .map(([key]) => key),
  );
}
