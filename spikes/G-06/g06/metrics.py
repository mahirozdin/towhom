# SPDX-License-Identifier: AGPL-3.0-only
"""Blueprint §10.6 metrics, standard library only.

Conventions (documented in the README and tested):
- precision = tp / (tp + fp), recall = tp / (tp + fn), F1 = 2pr / (p + r); a zero denominator gives 0.0.
- A label with no gold and no predicted positives has an undefined F1 and is left out of macro-F1.
- Proportions carry a 95 % Wilson score interval; F1 values carry a seeded percentile bootstrap interval.
"""
import math
import random

Z95 = 1.959963984540054


def safe_div(a, b):
    return a / b if b else 0.0


def prf(tp, fp, fn):
    p, r = safe_div(tp, tp + fp), safe_div(tp, tp + fn)
    return p, r, safe_div(2 * p * r, p + r)


def wilson(successes, n, z=Z95):
    """95 % Wilson score interval for a proportion; (None, None) when n == 0."""
    if n == 0:
        return None, None
    p = successes / n
    denom = 1 + z * z / n
    centre = (p + z * z / (2 * n)) / denom
    margin = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / denom
    return max(0.0, centre - margin), min(1.0, centre + margin)


def proportion(successes, n):
    lo, hi = wilson(successes, n)
    return {"value": safe_div(successes, n) if n else None, "ci95": [lo, hi], "n": n}


def binary_counts(gold, pred):
    tp = sum(1 for g, p in zip(gold, pred) if g and p)
    fp = sum(1 for g, p in zip(gold, pred) if not g and p)
    fn = sum(1 for g, p in zip(gold, pred) if g and not p)
    return tp, fp, fn


def binary_report(gold, pred):
    tp, fp, fn = binary_counts(gold, pred)
    p, r, f = prf(tp, fp, fn)
    return {"precision": p, "recall": r, "f1": f, "support": tp + fn, "tp": tp, "fp": fp, "fn": fn,
            "recall_ci95": list(wilson(tp, tp + fn)), "precision_ci95": list(wilson(tp, tp + fp))}


def multilabel_report(gold_sets, pred_sets, labels):
    """Per-label P/R/F1, micro-F1 (pooled counts) and macro-F1 (mean over labels with a defined F1)."""
    per, pooled, macro = {}, [0, 0, 0], []
    for lab in labels:
        tp, fp, fn = binary_counts([lab in g for g in gold_sets], [lab in p for p in pred_sets])
        p, r, f = prf(tp, fp, fn)
        per[lab] = {"precision": p, "recall": r, "f1": f, "support": tp + fn}
        pooled = [pooled[0] + tp, pooled[1] + fp, pooled[2] + fn]
        if tp + fp + fn:
            macro.append(f)
    return {"per_label": per, "micro_f1": prf(*pooled)[2],
            "macro_f1": sum(macro) / len(macro) if macro else None, "macro_labels": len(macro)}


def macro_f1_single(gold, pred, labels):
    fs = []
    for lab in labels:
        tp, fp, fn = binary_counts([g == lab for g in gold], [p == lab for p in pred])
        if tp + fp + fn:
            fs.append(prf(tp, fp, fn)[2])
    return sum(fs) / len(fs) if fs else None


def confusion_matrix(gold, pred, labels):
    """rows = gold label, columns = predicted label."""
    m = {g: {p: 0 for p in labels} for g in labels}
    for g, p in zip(gold, pred):
        m[g][p] += 1
    return m


def ece(scores, outcomes, bins=10):
    """Expected calibration error with equal-width bins over [0, 1]; scores are P(positive)."""
    if not scores:
        return None
    total, acc = len(scores), [[0, 0.0, 0] for _ in range(bins)]  # count, sum of scores, positives
    for s, y in zip(scores, outcomes):
        if not 0.0 <= s <= 1.0:
            raise ValueError(f"score outside [0, 1]: {s}")
        b = min(int(s * bins), bins - 1)
        acc[b][0] += 1
        acc[b][1] += s
        acc[b][2] += 1 if y else 0
    return sum(c / total * abs(ss / c - pos / c) for c, ss, pos in acc if c)


def brier(scores, outcomes):
    if not scores:
        return None
    return sum((s - (1.0 if y else 0.0)) ** 2 for s, y in zip(scores, outcomes)) / len(scores)


def bootstrap_ci(n, statistic, iterations=500, seed=0, alpha=0.05):
    """Percentile bootstrap over resampled index lists; `statistic(indices)` may return None (skipped)."""
    if n == 0:
        return [None, None]
    rng, vals = random.Random(seed), []
    for _ in range(iterations):
        v = statistic([rng.randrange(n) for _ in range(n)])
        if v is not None:
            vals.append(v)
    if not vals:
        return [None, None]
    vals.sort()
    lo = vals[int(math.floor(alpha / 2 * (len(vals) - 1)))]
    hi = vals[int(math.ceil((1 - alpha / 2) * (len(vals) - 1)))]
    return [lo, hi]
