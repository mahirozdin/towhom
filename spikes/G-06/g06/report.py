# SPDX-License-Identifier: AGPL-3.0-only
"""Bake-off tables for docs/benchmarks/g06-decision-model.md, computed from the committed predictions.

The benchmark page holds these tables between `<!-- bakeoff:start -->` / `<!-- bakeoff:end -->` markers and a
test regenerates them, so a number in the docs cannot drift from the predictions it came from.
"""
import json
import os

from . import evaluate as E
from . import splits as S
from .bakeoff import predictions_path
from .candidates import benchmarked
from .taxonomy import BINARY_TASKS, PRIMARY_LANGUAGES

COHORTS = ("en", "tr", "other")


def load_predictions(cid, split="test"):
    with open(predictions_path(cid, split), encoding="utf-8") as f:
        return [json.loads(line) for line in f if line.strip()]


def cohorts(gold, preds, bootstrap_iterations=500):
    E.check_predictions(gold, preds)
    by_id = {p["id"]: p for p in preds}
    out = {}
    for name in COHORTS:
        idx = [i for i, g in enumerate(gold)
               if (g["language"] == name if name in PRIMARY_LANGUAGES else g["language"] not in PRIMARY_LANGUAGES)]
        out[name] = E.cohort_metrics([gold[i] for i in idx], [by_id[gold[i]["id"]] for i in idx],
                                     bootstrap_iterations=bootstrap_iterations)
    return out


def _p(x):
    return "–" if x["value"] is None else f"{x['value']:.2f} [{x['ci95'][0]:.2f}, {x['ci95'][1]:.2f}] (n={x['n']})"


def _f(v):
    return "–" if v is None else f"{v:.2f}"


def bakeoff_markdown(split="test"):
    gold = S.load_split(split, "evaluate")
    rows = [("train prior (reference)", E.prior_predictions(S.load_split("train", "train"), gold))]
    rows += [(c["id"], load_predictions(c["id"], split)) for c in benchmarked()]
    results = [(name, cohorts(gold, preds)) for name, preds in rows]

    lines = ["| Candidate | Cohort | n | Category macro-F1 [95 % CI] | Importance acc. | Important FN rate | "
             "Critical recall | Important actionable recall | Promo exclusion P / R | Importance ECE | Coverage | "
             "Override burden / 100 |",
             "|---|---|---:|---|---|---|---|---|---|---:|---:|---:|"]
    for name, res in results:
        for co in COHORTS:
            m = res[co]
            ci = m["category"]["macro_f1_ci95"]
            lines.append(
                f"| {name} | {co} | {m['n']} | {_f(m['category']['macro_f1'])} [{_f(ci[0])}, {_f(ci[1])}] | "
                f"{_p(m['importance']['accuracy'])} | {_p(m['important_fn_rate'])} | {_p(m['critical_recall'])} | "
                f"{_p(m['important_actionable_recall'])} | {_f(m['promotion_exclusion_precision']['value'])} / "
                f"{_f(m['promotion_exclusion_recall']['value'])} | {_f(m['importance_ece'])} | "
                f"{_f(m['abstain_coverage']['value'])} | {m['override_burden_per_100']:.1f} |")
    lines += ["", "Binary tasks, F1 (EN / TR):", "",
              "| Candidate | " + " | ".join(BINARY_TASKS) + " | sender_type macro-F1 | urgency macro-F1 |",
              "|---|" + "---|" * (len(BINARY_TASKS) + 2)]
    for name, res in results:
        cells = [f"{_f(res['en']['binary'][t]['f1'])} / {_f(res['tr']['binary'][t]['f1'])}" for t in BINARY_TASKS]
        for t in ("sender_type", "urgency"):
            cells.append(f"{_f(res['en'][t]['macro_f1'])} / {_f(res['tr'][t]['macro_f1'])}")
        lines.append(f"| {name} | " + " | ".join(cells) + " |")
    lines += ["", "[TARGET] check (EN / TR; `met*` = the whole 95 % interval clears the target):", "",
              "| Candidate | " + " | ".join(E.TARGETS) + " |", "|---|" + "---|" * len(E.TARGETS)]
    for name, res in results:
        cells = []
        for key in E.TARGETS:
            st = []
            for co in PRIMARY_LANGUAGES:
                t = res[co]["targets"][key]
                st.append("met*" if t["ci_clears_target"] else t["status"])
            cells.append(" / ".join(st))
        lines.append(f"| {name} | " + " | ".join(cells) + " |")
    return "\n".join(lines)


def run_table(split="test"):
    from .bakeoff import run_path
    lines = ["| Candidate | Revision | Runtime | CPU threads | s / message (FP32, incidental) |", "|---|---|---|---:|---:|"]
    for c in benchmarked():
        with open(run_path(c["id"], split), encoding="utf-8") as f:
            r = json.load(f)
        rt = c["runtime"]
        lines.append(f"| {c['id']} | `{c['revision'][:12]}` | {rt[0]} {r['runtime'][rt[0]]} | {r['cpu_threads']} | {r['seconds_per_message']} |")
    return "\n".join(lines)


if __name__ == "__main__":
    print(run_table())
    print()
    print(bakeoff_markdown())
