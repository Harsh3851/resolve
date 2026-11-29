import { fileURLToPath } from 'node:url';
import { loadEnvFile } from '../../src/config/env-file.js';
import { setSystemScopeAuditor } from '../../src/infra/tenancy/context.js';

// Local runs read credentials from the gitignored repo-root .env; CI injects real env vars.
loadEnvFile(process.env['ENV_FILE'] ?? fileURLToPath(new URL('../../../../.env', import.meta.url)));
// Pin the mongod used by mongodb-memory-server so tests never download a different build.
process.env['MONGOMS_VERSION'] ??= '7.0.24';
// System-scope audits go to a silent sink in tests (suites that assert on them swap it).
setSystemScopeAuditor(() => undefined);
