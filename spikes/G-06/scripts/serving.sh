#!/usr/bin/env bash
# SPDX-License-Identifier: AGPL-3.0-only
# P2.07 serving-runtime benchmark (manual, slow, CPU): ONNX Runtime FP32/INT8 in-process vs the gliner2 sidecar.
# Usage: scripts/serving.sh [candidate ...]   (default: gliner25-multi-decide gliner25-decide)
# Reuses the gitignored .venv-bakeoff and adds the pinned ONNX packages (requirements-serving.txt); exports each
# encoder to the gitignored .onnx/<candidate>/ (~1.4 GB), writes results/<candidate>/serving.json and prints the
# docs table (python -m g06.serving report). Not part of K1: the committed records are what the tests check.
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
cd "$HERE"
PY=.venv-bakeoff/bin/python
if ! "$PY" -c 'import torch, gliner2, onnxruntime, onnx, onnxscript' >/dev/null 2>&1; then
  command -v uv >/dev/null || { echo "serving.sh: uv is not installed (docs/development/setup.md)" >&2; exit 1; }
  UV_PYTHON_DOWNLOADS=never uv venv -q --allow-existing --python "$(command -v python3)" .venv-bakeoff
  uv pip install -q --python "$PY" --index-strategy unsafe-best-match -r requirements-serving.txt
fi
export USE_TF=0 HF_HUB_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1 TOKENIZERS_PARALLELISM=false
"$PY" -m g06.serving bench "$@"
