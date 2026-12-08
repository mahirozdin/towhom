# SPDX-License-Identifier: AGPL-3.0-only
"""Download a candidate's files at its pinned revision into .hf-cache/<id>/ (gitignored) and check every weight
file against the SHA-256 pinned in candidates.py. Standard library + curl (resume, retries).

Files are fetched from https://huggingface.co/<repo>/resolve/<revision>/<path>; a weight file whose hash does
not match is deleted and the run stops, so the bake-off never scores an unpinned artifact.
"""
import concurrent.futures
import hashlib
import os
import subprocess

from .candidates import by_id

ROOT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".hf-cache")

FILES = {
    "gliner25-multi-decide": ["config.json", "encoder_config/config.json", "model.safetensors", "tokenizer.json",
                              "tokenizer_config.json", "README.md"],
    "gliner25-decide": ["config.json", "encoder_config/config.json", "model.safetensors", "special_tokens_map.json",
                        "tokenizer.json", "tokenizer_config.json", "README.md"],
    "laya-multilingual": ["config.json", "encoder/config.json", "model.safetensors", "rl_agent_config.json",
                          "tokenizer/tokenizer.json", "tokenizer/tokenizer_config.json", "README.md"],
    "laya": ["config.json", "encoder/config.json", "model.safetensors", "rl_agent_config.json",
             "tokenizer/tokenizer.json", "tokenizer/tokenizer_config.json", "README.md"],
    "jevk5-lite": ["config.json", "lite_config.json", "model.safetensors", "scorer.safetensors", "tokenizer.json",
                   "tokenizer_config.json", "NOTICE", "SHA256SUMS", "README.md"],
}


def local_dir(cid):
    return os.path.join(ROOT, cid)


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _get(url, dest):
    """curl with resume and retries (a truncated urllib stream once passed silently; the SHA check caught it)."""
    tmp = dest + ".part"
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    subprocess.run(["curl", "-fsSL", "--retry", "8", "--retry-all-errors", "-C", "-", "-A", "g06-spike-fetch",
                    "-o", tmp, url], check=True)
    os.replace(tmp, dest)


def verify(cid):
    """Raise when a pinned weight file is missing or its SHA-256 differs."""
    c = by_id(cid)
    for rel, want in c["weights"].items():
        path = os.path.join(local_dir(cid), rel)
        got = sha256_file(path) if os.path.exists(path) else None
        if got != want:
            raise RuntimeError(f"{cid}/{rel}: sha256 {got} != pinned {want}")


def fetch(cid):
    c = by_id(cid)
    jobs = []
    for rel in FILES[cid]:
        dest = os.path.join(local_dir(cid), rel)
        if os.path.exists(dest):
            continue
        jobs.append((f"https://huggingface.co/{c['repo']}/resolve/{c['revision']}/{rel}", dest))
    with concurrent.futures.ThreadPoolExecutor(4) as ex:
        list(ex.map(lambda j: _get(*j), jobs))
    try:
        verify(cid)
    except RuntimeError:
        for rel in c["weights"]:
            p = os.path.join(local_dir(cid), rel)
            if os.path.exists(p):
                os.remove(p)
        raise
    return local_dir(cid)
