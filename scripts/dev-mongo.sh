#!/usr/bin/env bash
# Thin wrapper so the dev mongod can be started from any shell: scripts/dev-mongo.sh
set -euo pipefail
cd "$(dirname "$0")/.."
exec node scripts/dev-mongo.mjs "$@"
