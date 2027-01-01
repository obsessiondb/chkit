#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
export CHKIT_TEST_PORT=$((${CHKIT_TEST_PORT:-8123} + 10000))
trap 'bun run infra:down' EXIT
trap 'exit 130' INT TERM
status=0
[ $# -gt 0 ] || set -- 26.3 latest
for CHKIT_TEST_CLICKHOUSE in "$@"; do
  export CHKIT_TEST_CLICKHOUSE
  echo "ClickHouse $CHKIT_TEST_CLICKHOUSE"
  docker compose -f test/infra/docker-compose.yml pull -q clickhouse
  bunx turbo run test:clickhouse-version --continue=dependencies-successful || status=1
done
exit "$status"
