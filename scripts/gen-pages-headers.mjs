#!/usr/bin/env node
// Writes apps/web/public/_headers from the nginx security-headers snippet (ADR-0016).
import { writeFileSync } from 'node:fs';
import { PAGES_HEADERS, renderPagesHeaders } from './lib/security-headers.mjs';

writeFileSync(PAGES_HEADERS, renderPagesHeaders());
process.stdout.write(`wrote ${PAGES_HEADERS}\n`);
