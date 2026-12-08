#!/usr/bin/env bash
# Reset all data to the seed state (databases re-created, Redis emptied).
# Works with the Docker Compose stack if it is running, otherwise with a local Postgres + Redis.
set -euo pipefail
cd "$(dirname "$0")/.."

if [ -n "$(docker compose ps -q postgres 2>/dev/null)" ]; then
  for db in account_db tuition_db payment_db; do
    docker compose exec -T postgres psql -q -U postgres -d postgres -c "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null
  done
  for f in db/init/*.sql; do
    docker compose exec -T postgres psql -q -v ON_ERROR_STOP=1 -U postgres -d postgres -f "/docker-entrypoint-initdb.d/$(basename "$f")" >/dev/null
  done
  docker compose exec -T redis redis-cli flushall >/dev/null
else
  for db in account_db tuition_db payment_db; do
    psql -q -d postgres -c "DROP DATABASE IF EXISTS $db WITH (FORCE)" >/dev/null
  done
  for f in db/init/*.sql; do psql -q -v ON_ERROR_STOP=1 -d postgres -f "$f" >/dev/null; done
  redis-cli flushall >/dev/null
fi
sleep 1 # let the services' connection pools drop the old connections
echo "Data reset to seed."
