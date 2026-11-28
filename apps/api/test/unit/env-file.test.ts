import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadEnvFile } from '../../src/config/env-file.js';

describe('loadEnvFile', () => {
  it('loads values without overriding variables already set', () => {
    const dir = mkdtempSync(join(tmpdir(), 'resolve-env-'));
    const file = join(dir, '.env');
    writeFileSync(file, 'A=from-file\nB="quoted value"\n# comment\n');
    const target: NodeJS.ProcessEnv = { A: 'from-env' };
    expect(loadEnvFile(file, target)).toBe(true);
    expect(target).toEqual({ A: 'from-env', B: 'quoted value' });
  });

  it('returns false for a missing file', () => {
    expect(loadEnvFile('/nonexistent/resolve/.env', {})).toBe(false);
  });
});
