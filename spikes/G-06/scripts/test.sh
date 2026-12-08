#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# G-06 acceptance test (K1: npm run verify:task -- spikes/G-06): checks the corpus against corpus.lock.json and
# runs the pytest suite (corpus, splits, locked hold-out, §10.6 metrics, evaluator, datasheet).
# pytest lives in a spike-local .venv (gitignored) built with uv from the pinned requirements-dev.txt; the
# system interpreter is used as is (no Python download).
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
PY=.venv/bin/python
if ! "$PY" -c 'import pytest' >/dev/null 2>&1; then
  command -v uv >/dev/null || { echo "test.sh: uv is not installed (docs/development/setup.md)" >&2; exit 1; }
  UV_PYTHON_DOWNLOADS=never uv venv -q --allow-existing --python "$(command -v python3)" .venv
  uv pip install -q --python "$PY" -r requirements-dev.txt
fi
"$PY" -m g06 lock
"$PY" -m pytest
