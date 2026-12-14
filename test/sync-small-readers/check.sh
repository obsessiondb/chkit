#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
exec env -i PATH="$PATH" HOME="$HOME" unshare --user --map-root-user --net bash -eu <<'CHECK'
dir=test/sync-small-readers
[[ "$(bun --version)" == 1.4.4 ]] || { echo "Expected Bun 1.4.4" >&2; exit 1; }
bun --no-env-file -e 'if (require("effect/package.json").version !== "4.2.1") throw Error("Expected Effect 4.2.1")'
bun --no-env-file node_modules/typescript/bin/tsc -p "$dir"
node_modules/.bin/biome lint --error-on-warnings "$dir"
bun --no-env-file --conditions=source test "./$dir/test/"
CHECK
