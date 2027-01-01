#!/usr/bin/env bash
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
export CHKIT_TEST_STACK=external

bun run check:workspace-deps
bunx turbo run typecheck lint build --concurrency=1
# The concurrent CLI suite times out in the cloud container, and the Kafka suite needs Docker.
bunx turbo run test --filter='!chkit' --filter='!@chkit/kafka-e2e' --concurrency=1 -- --max-concurrency=1
(
  cd packages/cli
  bun test src --timeout 15000 --max-concurrency=1
)
bun run check:packed-deps
