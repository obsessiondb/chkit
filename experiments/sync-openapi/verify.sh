#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ ${1:-} != --offline ]]; then
  exec python3 offline.py bash verify.sh --offline "$@"
fi
shift
python3 - <<'PY'
import socket
try:
    socket.socket()
except PermissionError:
    pass
else:
    raise RuntimeError("Network guard missing")
PY
[[ "$(bun --no-env-file --version)" == 1.4.4 ]]
[[ "$(node -p "require('effect/package.json').version")" == 4.2.1 ]]
[[ "$(node -p "require('./codegen/node_modules/@effect/openapi-generator/package.json').version")" == 4.2.1 ]]
tsc=../../node_modules/.bin/tsc
flags=(--strict --skipLibCheck --module nodenext --target es2022 --noUncheckedIndexedAccess --types bun --customConditions source)
test_files=(./test/*.test.ts)
mkdir -p generated

generate() {
  local spec=$1 output=$2 format=$3
  codegen/node_modules/.bin/openapigen -s "$spec" -f "$format" > "generated/$output.ts" 2>"generated/$output.log" ||
    { cat "generated/$output.log"; exit 1; }
  wc -lc "generated/$output.ts"
  cut -d ' ' -f 2 "generated/$output.log" | sort | uniq -c
}

generate spec.json schema httpclient
generate spec.json types httpclient-type-only
"$tsc" -p .
"$tsc" -p layer
../../node_modules/.bin/biome lint *.ts test/*.ts attio/*.ts

# Run the actual call sites against a breaking change without touching the baseline files.
python3 - <<'PY'
import json
spec = json.load(open("spec.json"))
op = spec["paths"]["/objects/{object}/records/query"]["post"]
op["requestBody"]["content"]["application/json"]["schema"]["properties"]["limit"]["type"] = "string"
json.dump(spec, open("generated/changed.json", "w"))
PY
generate generated/changed.json changed-schema httpclient
generate generated/changed.json changed-types httpclient-type-only
for file in schema typed operation json; do
  sed -e "s|'\./|'../|g" -e "s|'../generated/|'./changed-|g" "$file.ts" > "generated/call-$file.ts"
done
if "$tsc" "${flags[@]}" --noEmit generated/call-*.ts > generated/drift.log; then
  echo 'Expected type failures after changing limit' >&2
  exit 1
fi
python3 - <<'END'
import re
log = open('generated/drift.log').read()
errors = re.findall(r'^generated/call-(\w+)\.ts.*?error TS.*?(?=^\S|\Z)', log, re.M | re.S)
assert sorted(errors) == ['json', 'operation', 'schema', 'typed'] and log.count('error TS') == 4, log
for block in re.split(r'(?=^generated/)', log, flags=re.M)[1:]:
    assert "Type 'number' is not assignable to type 'string'" in block, block
print("Expected limit type mismatch detected in", *errors)
END

if [[ $# == 1 ]]; then
  echo "0d39525ec7ade39ac0f1b8140233d01a5c181e7ac46718c35be6e1122e79f1df  $1" | sha256sum -c -
  python3 - "$1" <<'PY'
import json, sys
spec = json.load(open(sys.argv[1]))
path = "/v2/objects/{object}/records"
spec["paths"] = {key: {"post": spec["paths"][key]["post"]} for key in (path + "/query", path)}
json.dump(spec, open("generated/subset.json", "w"))
PY
  generate "$1" full httpclient
  generate "$1" full-types httpclient-type-only
  generate generated/subset.json attio httpclient
  generate generated/subset.json attio-types httpclient-type-only
  "$tsc" "${flags[@]}" --noEmit attio/probe.ts
  test_files+=(./attio/probe.ts)
elif [[ $# != 0 ]]; then
  exit 2
fi

modules=(generated/schema.ts generated/types.ts)
if [[ $# == 1 ]]; then
  modules+=(generated/{full,full-types,attio,attio-types}.ts)
fi
"$tsc" "${flags[@]}" --outDir generated/esm "${modules[@]}"
SPEC="${1:-}" node --input-type=module - "${modules[@]}" <<'JS'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
for (const path of process.argv.slice(2)) {
  const api = await import('./' + path.replace('generated/', 'generated/esm/').replace('.ts', '.js'))
  const keys = Object.keys(api.make()).filter(key => key !== 'httpClient')
  if (path.includes('full')) {
    const spec = JSON.parse(readFileSync(process.env.SPEC, 'utf8'))
    const expected = Object.entries(spec.paths).flatMap(([path, methods]) => Object.keys(methods).map(m => m.toUpperCase() + path))
    assert.deepEqual(keys.sort(), expected.sort())
  }
  console.log(path, keys.length, 'operations')
}
JS
bun --no-env-file --no-install --conditions=source test "${test_files[@]}"
