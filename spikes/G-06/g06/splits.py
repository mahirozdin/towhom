# SPDX-License-Identifier: AGPL-3.0-only
"""Leak-free splits and the locked hold-out.

Grouping: messages that share a thread, a sender address, a non-freemail sender domain, a campaign or an
exact normalised text are joined (union-find) into one group; a group never straddles two splits.
Assignment: each group belongs to the (language, content stratum) cell of its first message; inside a cell the
groups are ordered by first timestamp and the latest ones go to the hold-out, then test, then dev, the rest to
train — so the split is by thread/sender/domain/campaign, by time, and stratified. A cell with fewer than four
groups goes to train only. The other-language quality samples are evaluation-only: their earlier groups go to
test and the later half to the hold-out, never to train or dev.

The hold-out is locked: its SHA-256 is pinned in corpus.lock.json and `load_split("holdout", purpose=...)`
refuses every purpose except the final report.
"""
import hashlib
import json
import os
import re

from .generate import FREEMAIL, GENERATOR_VERSION, SEED, generate
from .taxonomy import SAMPLE_LANGUAGES, TAXONOMY_VERSION

SPLITS = ("train", "dev", "test", "holdout")
SHARE = {"dev": 0.15, "test": 0.15, "holdout": 0.15}
PURPOSES = ("train", "tune", "evaluate", "final_report")
LOCK_PATH = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "corpus.lock.json")


class HoldoutLocked(PermissionError):
    pass


def normalised_text(rec):
    text = " ".join(x for x in (rec["subject"], rec["body_text"] or "", rec["body_html"] or "") if x)
    return re.sub(r"\s+", " ", text.casefold()).strip()


def group_keys(rec):
    keys = [f"thread:{rec['thread_id']}", f"sender:{rec['sender'].casefold()}",
            "text:" + hashlib.sha256(normalised_text(rec).encode()).hexdigest()]
    if rec["sender_domain"] not in FREEMAIL:
        keys.append(f"domain:{rec['sender_domain'].casefold()}")
    if rec["campaign_id"]:
        keys.append(f"campaign:{rec['campaign_id']}")
    return keys


def groups(records):
    """→ list of groups (lists of records), union-find over group_keys."""
    parent = list(range(len(records)))

    def find(i):
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    owner = {}
    for i, rec in enumerate(records):
        for k in group_keys(rec):
            if k in owner:
                a, b = find(owner[k]), find(i)
                if a != b:
                    parent[max(a, b)] = min(a, b)
            else:
                owner[k] = i
    out = {}
    for i, rec in enumerate(records):
        out.setdefault(find(i), []).append(rec)
    return list(out.values())


def assign(records):
    """→ {split: [records sorted by id]}."""
    cells = {}
    for g in groups(records):
        first = min(g, key=lambda r: (r["sent_at"], r["id"]))
        cells.setdefault((first["language"], first["content_stratum"]), []).append((first["sent_at"], first["id"], g))
    out = {s: [] for s in SPLITS}
    for (lang, _), gs in sorted(cells.items()):
        gs.sort(key=lambda x: (x[0], x[1]))
        n = len(gs)
        if lang in SAMPLE_LANGUAGES:         # quality samples are evaluation-only: earlier half test, rest hold-out
            sizes = {"holdout": n // 2, "test": n - n // 2, "dev": 0}
        elif n < 4:
            sizes = {"holdout": 0, "test": 0, "dev": 0}
        else:
            sizes = {s: max(1, round(SHARE[s] * n)) for s in ("holdout", "test", "dev")}
        bounds, end = {}, n
        for s in ("holdout", "test", "dev"):
            bounds[s] = (end - sizes[s], end)
            end -= sizes[s]
        bounds["train"] = (0, end)
        for s, (a, b) in bounds.items():
            for _, _, g in gs[a:b]:
                out[s].extend(g)
    for s in out:
        out[s].sort(key=lambda r: r["id"])
    return out


def leaks(split_map):
    """→ list of '<key> in <split> and <split>' strings; empty means leak-free."""
    seen, bad = {}, []
    for s in SPLITS:
        for rec in split_map[s]:
            for k in group_keys(rec):
                if k in seen and seen[k] != s:
                    bad.append(f"{k} in {seen[k]} and {s}")
                seen.setdefault(k, s)
    return bad


def canonical_jsonl(records):
    return "".join(json.dumps(r, ensure_ascii=False, sort_keys=True, separators=(",", ":")) + "\n" for r in records)


def sha256(text):
    return hashlib.sha256(text.encode()).hexdigest()


def build_lock(split_map):
    return {
        "generator_version": GENERATOR_VERSION, "seed": SEED, "taxonomy_version": TAXONOMY_VERSION,
        "splits": {s: {"messages": len(split_map[s]), "sha256": sha256(canonical_jsonl(split_map[s]))} for s in SPLITS},
        "total_messages": sum(len(split_map[s]) for s in SPLITS),
    }


def read_lock(path=LOCK_PATH):
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def load_split(name, purpose, path=LOCK_PATH):
    """Regenerate one split and verify it against the lock. The hold-out opens only for the final report."""
    if name not in SPLITS:
        raise ValueError(f"unknown split {name!r}")
    if purpose not in PURPOSES:
        raise ValueError(f"unknown purpose {purpose!r}; one of {PURPOSES}")
    if name == "holdout" and purpose != "final_report":
        raise HoldoutLocked("the locked hold-out is only read for the final report, never for training or tuning")
    records = assign(generate())[name]
    want = read_lock(path)["splits"][name]["sha256"]
    got = sha256(canonical_jsonl(records))
    if got != want:
        raise RuntimeError(f"split {name} sha256 {got} does not match the lock {want}: the generator changed")
    return records
