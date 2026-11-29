import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildOpenApiDocument } from '@resolve/shared';
import { readVersion } from '../config/version.js';

/** Writes apps/api/openapi.json from the shared zod contracts (npm run openapi -w @resolve/api). */
const target = fileURLToPath(new URL('../../openapi.json', import.meta.url));
writeFileSync(target, `${JSON.stringify(buildOpenApiDocument(readVersion()), null, 2)}\n`);
process.stdout.write(`wrote ${target}\n`);
