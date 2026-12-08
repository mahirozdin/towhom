# SPDX-License-Identifier: AGPL-3.0-only
"""CLI: python3 -m g06 {export,lock,stats,evaluate,baseline} — run from spikes/G-06."""
import argparse
import collections
import json
import os
import sys

from . import evaluate as E
from . import splits as S
from .generate import generate
from .taxonomy import CONTENT_STRATA, FORM_STRATA, PRIMARY_LANGUAGES


def stats_markdown(split_map):
    """Composition tables for the datasheet (between the generated-stats markers)."""
    lines = ["| Split | Messages | sha256 |", "|---|---:|---|"]
    lock = S.build_lock(split_map)
    for s in S.SPLITS:
        lines.append(f"| {s} | {lock['splits'][s]['messages']} | `{lock['splits'][s]['sha256'][:16]}…` |")
    lines.append(f"| **total** | {lock['total_messages']} | |")
    allrec = [r for s in S.SPLITS for r in split_map[s]]
    lines += ["", "| Language | " + " | ".join(S.SPLITS) + " | total |", "|---|" + "---:|" * (len(S.SPLITS) + 1)]
    for lang in sorted({r["language"] for r in allrec}, key=lambda l: (l not in PRIMARY_LANGUAGES, l)):
        row = [sum(r["language"] == lang for r in split_map[s]) for s in S.SPLITS]
        lines.append(f"| {lang} | " + " | ".join(map(str, row)) + f" | {sum(row)} |")
    prim = [r for r in allrec if r["language"] in PRIMARY_LANGUAGES]
    lines += ["", "EN + TR messages per content stratum × form stratum (all splits):", "",
              "| Content stratum | " + " | ".join(FORM_STRATA) + " |", "|---|" + "---:|" * len(FORM_STRATA)]
    c = collections.Counter((r["content_stratum"], r["form"]) for r in prim)
    for st in CONTENT_STRATA:
        lines.append(f"| {st} | " + " | ".join(str(c[(st, f)]) for f in FORM_STRATA) + " |")
    lab = collections.Counter()
    for r in prim:
        L = r["labels"]
        lab[f"importance={L['importance']}"] += 1
        for k in ("critical", "uncertain", "action_required", "reply_expected", "marketing", "phishing_suspected"):
            lab[k] += L[k]
    lines += ["", "EN + TR gold label counts: " + ", ".join(f"{k} {v}" for k, v in sorted(lab.items())) + "."]
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="g06")
    sub = ap.add_subparsers(dest="cmd", required=True)
    ex = sub.add_parser("export", help="write train/dev/test JSONL (never the hold-out) after checking the lock")
    ex.add_argument("--out", required=True)
    lk = sub.add_parser("lock", help="check the corpus against corpus.lock.json; --write re-pins it")
    lk.add_argument("--write", action="store_true")
    sub.add_parser("stats", help="print the datasheet composition tables")
    ev = sub.add_parser("evaluate", help="score a predictions JSONL against a split")
    ev.add_argument("--split", required=True, choices=S.SPLITS)
    ev.add_argument("--pred", required=True)
    ev.add_argument("--final-report", action="store_true", help="required to open the locked hold-out")
    bl = sub.add_parser("baseline", help="evaluate a reference predictor (oracle or train-prior)")
    bl.add_argument("kind", choices=("oracle", "prior"))
    bl.add_argument("--split", default="test", choices=("dev", "test"))
    a = ap.parse_args(argv)

    if a.cmd == "lock":
        lock = S.build_lock(S.assign(generate()))
        if a.write:
            with open(S.LOCK_PATH, "w", encoding="utf-8") as f:
                json.dump(lock, f, indent=2, sort_keys=True)
                f.write("\n")
            print(f"wrote {S.LOCK_PATH}")
            return 0
        ok = lock == S.read_lock()
        print("lock OK" if ok else "lock MISMATCH: the generator output changed (re-pin only with a recorded reason)")
        return 0 if ok else 1
    if a.cmd == "stats":
        print(stats_markdown(S.assign(generate())))
        return 0
    if a.cmd == "export":
        os.makedirs(a.out, exist_ok=True)
        for s in ("train", "dev", "test"):
            with open(os.path.join(a.out, f"{s}.jsonl"), "w", encoding="utf-8") as f:
                f.write(S.canonical_jsonl(S.load_split(s, "evaluate")))
        print(f"wrote train/dev/test to {a.out} (the hold-out stays locked)")
        return 0
    if a.cmd == "evaluate":
        gold = S.load_split(a.split, "final_report" if a.final_report else "evaluate")
        with open(a.pred, encoding="utf-8") as f:
            preds = [json.loads(line) for line in f if line.strip()]
    else:
        gold = S.load_split(a.split, "evaluate")
        preds = E.oracle_predictions(gold) if a.kind == "oracle" else \
            E.prior_predictions(S.load_split("train", "train"), gold)
    json.dump(E.evaluate(gold, preds), sys.stdout, indent=1, sort_keys=True)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())
