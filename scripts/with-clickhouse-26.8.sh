#!/bin/sh
# Runs a command against its own ClickHouse 26.8, the version ObsessionDB is
# built on. The server listens 10000 above the port of the default test stack.
unset CLICKHOUSE_URL CLICKHOUSE_HOST
export CHKIT_TEST_CLICKHOUSE=26.8 CHKIT_TEST_PORT=$((${CHKIT_TEST_PORT:-8123} + 10000))
bun run "$(dirname "$0")/infra-up.ts" clickhouse && exec "$@"
