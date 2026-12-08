# SPDX-License-Identifier: AGPL-3.0-only
"""§10.6 evaluator: gold records + model predictions → metrics overall and per language cohort.

Prediction record (one per message id; scores are model outputs in [0, 1]):
    {"id": ..., "category": {label: score}, "sender_type": {label: score}, "importance": {label: score},
     "urgency": {label: score}, "action_required": score, ..., "phishing_suspected": score}
Decisions: a category or binary task is on when its score >= the threshold (default 0.5); single-label
tasks take the arg-max label. A `needs_review` importance decision is an abstention.
"""
from . import metrics as M
from .taxonomy import BINARY_TASKS, CATEGORIES, SINGLE_LABEL_TASKS

# Blueprint §10.6 [TARGET]s: unmeasured starting targets, compared but never reported as results by themselves.
TARGETS = {
    "critical_recall": (">=", 0.98),
    "important_actionable_recall": (">=", 0.95),
    "promotion_exclusion_precision": (">=", 0.95),
    "promotion_exclusion_recall": (">=", 0.95),
    "category_macro_f1": (">=", 0.85),
    "importance_ece": ("<=", 0.05),
}


def decide(pred, threshold=0.5):
    out = {"category": sorted(l for l, s in pred["category"].items() if s >= threshold)}
    for task, labels in SINGLE_LABEL_TASKS.items():
        scores = pred[task]
        out[task] = max(labels, key=lambda l: (scores.get(l, 0.0), -labels.index(l)))
    for task in BINARY_TASKS:
        out[task] = pred[task] >= threshold
    return out


def check_predictions(gold, preds):
    ids = {r["id"] for r in gold}
    pids = [p["id"] for p in preds]
    if len(set(pids)) != len(pids):
        raise ValueError("duplicate prediction ids")
    missing, extra = ids - set(pids), set(pids) - ids
    if missing or extra:
        raise ValueError(f"prediction ids differ from gold: {len(missing)} missing, {len(extra)} extra")
    for p in preds:
        for task in ("category",) + tuple(SINGLE_LABEL_TASKS):
            for label, s in p[task].items():
                if not 0.0 <= s <= 1.0:
                    raise ValueError(f"{p['id']} {task}.{label} score {s} outside [0, 1]")
        for task in BINARY_TASKS:
            if not 0.0 <= p[task] <= 1.0:
                raise ValueError(f"{p['id']} {task} score {p[task]} outside [0, 1]")


def cohort_metrics(gold, preds, threshold=0.5, bootstrap_iterations=500):
    """Metrics for one cohort; `gold` and `preds` are aligned lists."""
    n = len(gold)
    G = [g["labels"] for g in gold]
    D = [decide(p, threshold) for p in preds]
    out = {"n": n}

    cat = M.multilabel_report([set(g["category"]) for g in G], [set(d["category"]) for d in D], CATEGORIES)
    cat["macro_f1_ci95"] = M.bootstrap_ci(n, lambda ix: M.multilabel_report(
        [set(G[i]["category"]) for i in ix], [set(D[i]["category"]) for i in ix], CATEGORIES)["macro_f1"],
        iterations=bootstrap_iterations)
    out["category"] = cat

    for task, labels in SINGLE_LABEL_TASKS.items():
        gl, pl = [g[task] for g in G], [d[task] for d in D]
        out[task] = {"accuracy": M.proportion(sum(a == b for a, b in zip(gl, pl)), n),
                     "macro_f1": M.macro_f1_single(gl, pl, labels),
                     "confusion": M.confusion_matrix(gl, pl, labels)}

    out["binary"] = {}
    for task in BINARY_TASKS:
        rep = M.binary_report([g[task] for g in G], [d[task] for d in D])
        scores, ys = [p[task] for p in preds], [g[task] for g in G]
        rep["ece"], rep["brier"] = M.ece(scores, ys), M.brier(scores, ys)
        out["binary"][task] = rep

    # Importance-specific metrics.
    imp_g, imp_d = [g["importance"] for g in G], [d["importance"] for d in D]
    gold_imp = [i for i in range(n) if imp_g[i] == "important"]
    out["important_fn_rate"] = M.proportion(sum(imp_d[i] == "not_important" for i in gold_imp), len(gold_imp))
    act = [i for i in gold_imp if G[i]["action_required"]]
    out["important_actionable_recall"] = M.proportion(sum(imp_d[i] == "important" for i in act), len(act))
    crit = [i for i in range(n) if G[i]["critical"]]
    out["critical_recall"] = M.proportion(sum(imp_d[i] == "important" for i in crit), len(crit))
    # Routine promotion/newsletter exclusion: gold positive = marketing and not important; predicted positive =
    # predicted marketing and predicted not_important (kept out of Important as routine promotion).
    routine = {i for i in range(n) if G[i]["marketing"] and imp_g[i] == "not_important"}
    excluded = {i for i in range(n) if D[i]["marketing"] and imp_d[i] == "not_important"}
    tp = len(routine & excluded)
    out["promotion_exclusion_precision"] = M.proportion(tp, len(excluded))
    out["promotion_exclusion_recall"] = M.proportion(tp, len(routine))
    shown = [i for i in range(n) if imp_d[i] == "important"]
    out["promotion_contamination"] = M.proportion(sum(G[i]["marketing"] for i in shown), len(shown))
    covered = [i for i in range(n) if imp_d[i] != "needs_review"]
    out["abstain_coverage"] = M.proportion(len(covered), n)
    out["selective_importance_accuracy"] = M.proportion(sum(imp_d[i] == imp_g[i] for i in covered), len(covered))
    # Override burden: messages the user has to correct, per 100 messages. A needs_review decision on a gold
    # uncertain message is the intended outcome and costs nothing; any other importance mismatch costs one.
    burden = sum(1 for i in range(n) if imp_d[i] != imp_g[i] and not (imp_d[i] == "needs_review" and G[i]["uncertain"]))
    out["override_burden_per_100"] = 100.0 * burden / n if n else None
    # Calibration of P(important) on messages whose gold importance is decided.
    decided = [i for i in range(n) if not G[i]["uncertain"]]
    scores = [preds[i]["importance"].get("important", 0.0) for i in decided]
    ys = [imp_g[i] == "important" for i in decided]
    out["importance_ece"], out["importance_brier"] = M.ece(scores, ys), M.brier(scores, ys)
    out["targets"] = target_report(out)
    return out


def target_report(m):
    """Compare against the [TARGET]s; 'insufficient_n' when the cohort has no sample for a metric.
    ECE has no interval here, so its `ci_clears_target` is None."""
    rep = {}
    for key, (op, bound) in TARGETS.items():
        if key == "category_macro_f1":
            value, n, ci = m["category"]["macro_f1"], m["n"], m["category"]["macro_f1_ci95"]
        elif key == "importance_ece":
            value, n, ci = m["importance_ece"], m["n"], [None, None]
        else:
            value, n, ci = m[key]["value"], m[key]["n"], m[key]["ci95"]
        if value is None or not n:
            status, ci_meets = "insufficient_n", None
        else:
            status = "met" if (value >= bound if op == ">=" else value <= bound) else "not_met"
            # Whether the whole 95 % interval clears the target (a point estimate on a small n is not evidence).
            ci_meets = None if ci[0] is None else (ci[0] >= bound if op == ">=" else ci[1] <= bound)
        rep[key] = {"target": f"{op} {bound}", "value": value, "n": n, "ci95": ci, "status": status,
                    "ci_clears_target": ci_meets}
    return rep


def evaluate(gold, preds, threshold=0.5, bootstrap_iterations=500):
    check_predictions(gold, preds)
    by_id = {p["id"]: p for p in preds}
    aligned = [by_id[g["id"]] for g in gold]
    report = {"overall": cohort_metrics(gold, aligned, threshold, bootstrap_iterations), "per_language": {}}
    for lang in sorted({g["language"] for g in gold}):
        idx = [i for i, g in enumerate(gold) if g["language"] == lang]
        report["per_language"][lang] = cohort_metrics([gold[i] for i in idx], [aligned[i] for i in idx],
                                                      threshold, bootstrap_iterations)
    return report


# Reference predictors that exercise the evaluator (not candidate models).
def oracle_predictions(gold):
    """Gold labels as one-hot scores: every metric at its best value."""
    out = []
    for g in gold:
        L = g["labels"]
        p = {"id": g["id"], "category": {c: 1.0 if c in L["category"] else 0.0 for c in CATEGORIES}}
        for task, labels in SINGLE_LABEL_TASKS.items():
            p[task] = {l: 1.0 if l == L[task] else 0.0 for l in labels}
        for task in BINARY_TASKS:
            p[task] = 1.0 if L[task] else 0.0
        out.append(p)
    return out


def prior_predictions(train, gold):
    """Label frequencies from `train` as constant scores for every message in `gold` (majority baseline)."""
    n = len(train)
    cat = {c: sum(c in r["labels"]["category"] for r in train) / n for c in CATEGORIES}
    single = {t: {l: sum(r["labels"][t] == l for r in train) / n for l in labels} for t, labels in SINGLE_LABEL_TASKS.items()}
    binary = {t: sum(r["labels"][t] for r in train) / n for t in BINARY_TASKS}
    return [dict({"id": g["id"], "category": dict(cat)}, **{t: dict(v) for t, v in single.items()}, **binary)
            for g in gold]

