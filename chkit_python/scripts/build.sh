#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

rm -rf dist
uv build --quiet --out-dir dist
# twine 7 needs rich>=14, which chkit-py excludes, so it gets its own environment. Keep its version
# in step with pypa/gh-action-pypi-publish.
uvx --from twine==7.0.0 twine check --strict dist/*

wheel=$(ls dist/*.whl)
uv run --isolated --no-project --with "$wheel" python -c \
  "import chkit, chkit_plugin_backfill, chkit_plugin_codegen, chkit_plugin_obsessiondb; print(chkit.__version__)"
uv run --isolated --no-project --with "$wheel" chkit --version
