#!/usr/bin/env bash
# Run the main CI checks within the cloud container's resource limits.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# The container runs its own ClickHouse; it has no Docker for the test stack.
export CHKIT_TEST_STACK=external

bun run check:workspace-deps
bunx turbo run typecheck lint build --concurrency=1
# Run all other package tests through Turbo. Run the complete CLI suite separately
# without its parallel workers: the concurrent run times out in the cloud container.
# Keep its package.json timeout and every test/assertion unchanged. The Kafka
# suite needs the Docker test stack, which the cloud container does not have.
bunx turbo run test --filter='!chkit' --filter='!@chkit/kafka-e2e' --concurrency=1 -- --max-concurrency=1
(
  cd packages/cli
  bun test src --timeout 15000 --max-concurrency=1
)
bun run check:packed-deps
