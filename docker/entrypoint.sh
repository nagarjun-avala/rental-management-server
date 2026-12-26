#!/bin/sh
# Container entrypoint for the HomeLedger API image.
# Before the API starts, sync the schema like the Render start command:
#   pre-push SQL -> prisma db push -> safeguards (all safe to run again).
# SKIP_DB_SYNC=1 skips it (e.g. for the worker, or a second API container).
set -e

if [ "${SKIP_DB_SYNC:-0}" != "1" ]; then
  node dist/scripts/db-safeguards.js --pre
  npx --no-install prisma db push --config prisma7.config.ts
  node dist/scripts/db-safeguards.js
fi

exec "$@"
