#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# P2.06 zero-shot bake-off (manual, slow: downloads ~5.5 GB of pinned weights into .hf-cache/, CPU inference).
# Usage: scripts/bakeoff.sh [candidate ...]   (default: every zero-shot candidate in g06/candidates.py)
# Builds the gitignored .venv-bakeoff with uv from requirements-bakeoff.txt on the system Python, writes
# results/<candidate>/test.{predictions.jsonl,run.json}, then prints the docs tables (python -m g06.report).
# Not part of K1: the committed predictions are what the tests check.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
PY=.venv-bakeoff/bin/python
if ! "$PY" -c 'import torch, gliner2, laya, jevk5' >/dev/null 2>&1; then
  command -v uv >/dev/null || { echo "bakeoff.sh: uv is not installed (docs/development/setup.md)" >&2; exit 1; }
  UV_PYTHON_DOWNLOADS=never uv venv -q --allow-existing --python "$(command -v python3)" .venv-bakeoff
  uv pip install -q --python "$PY" --index-strategy unsafe-best-match -r requirements-bakeoff.txt
fi
if [ $# -eq 0 ]; then
  set -- $("$PY" -c 'from g06.candidates import benchmarked; print(" ".join(c["id"] for c in benchmarked()))')
fi
export USE_TF=0 HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 TOKENIZERS_PARALLELISM=false
for c in "$@"; do
  "$PY" -m g06.bakeoff "$c"
done
"$PY" -m g06.report
