# SPDX-License-Identifier: AGPL-3.0-only
"""§10.6 metric primitives against hand-computed values (expected values derived from the definitions)."""
import pytest

from g06 import metrics as M


def test_prf_and_zero_division():
    assert M.prf(3, 1, 1) == pytest.approx((0.75, 0.75, 0.75))
    assert M.prf(0, 0, 0) == (0.0, 0.0, 0.0)
    assert M.prf(0, 2, 0) == (0.0, 0.0, 0.0)
    p, r, f = M.prf(1, 0, 3)
    assert (p, r) == (1.0, 0.25) and f == pytest.approx(0.4)


def test_wilson_interval_known_values():
    lo, hi = M.wilson(9, 10)          # textbook Wilson 95 % interval for 9/10
    assert lo == pytest.approx(0.5958, abs=1e-4) and hi == pytest.approx(0.9821, abs=1e-4)
    lo, hi = M.wilson(0, 10)
    assert lo == 0.0 and hi == pytest.approx(0.2775, abs=1e-4)
    assert M.wilson(0, 0) == (None, None)
    assert M.proportion(0, 0) == {"value": None, "ci95": [None, None], "n": 0}


def test_ece_and_brier():
    scores, ys = [0.9, 0.9, 0.1, 0.1], [1, 0, 0, 0]
    # bin 9: conf 0.9, acc 0.5 → 0.4 × 2/4; bin 1: conf 0.1, acc 0 → 0.1 × 2/4
    assert M.ece(scores, ys) == pytest.approx(0.25)
    assert M.brier(scores, ys) == pytest.approx((0.01 + 0.81 + 0.01 + 0.01) / 4)
    assert M.ece([1.0, 0.0], [1, 0]) == 0.0      # score 1.0 falls in the last bin, not past it
    assert M.ece([], []) is None and M.brier([], []) is None
    with pytest.raises(ValueError):
        M.ece([1.2], [1])


def test_multilabel_micro_macro():
    gold = [{"a"}, {"a", "b"}, {"c"}]
    pred = [{"a"}, {"b"}, {"b"}]
    rep = M.multilabel_report(gold, pred, ["a", "b", "c", "d"])
    # a: tp1 fn1 → f1 2/3; b: tp1 fp1 → 1/2... p=0.5 r=1 → 2/3; c: fn1 → 0; d undefined (left out)
    assert rep["per_label"]["a"]["f1"] == pytest.approx(2 / 3)
    assert rep["per_label"]["b"]["f1"] == pytest.approx(2 / 3)
    assert rep["per_label"]["c"]["f1"] == 0.0
    assert rep["macro_labels"] == 3
    assert rep["macro_f1"] == pytest.approx((2 / 3 + 2 / 3 + 0) / 3)
    # pooled tp 2, fp 1, fn 2 → p 2/3, r 1/2 → f1 4/7
    assert rep["micro_f1"] == pytest.approx(4 / 7)
    assert M.multilabel_report([set()], [set()], ["a"])["macro_f1"] is None


def test_confusion_matrix_and_single_label_macro():
    gold = ["x", "x", "y", "z"]
    pred = ["x", "y", "y", "y"]
    cm = M.confusion_matrix(gold, pred, ["x", "y", "z"])
    assert cm == {"x": {"x": 1, "y": 1, "z": 0}, "y": {"x": 0, "y": 1, "z": 0}, "z": {"x": 0, "y": 1, "z": 0}}
    # x: p1 r.5 → 2/3; y: p 1/3 r 1 → .5; z: 0
    assert M.macro_f1_single(gold, pred, ["x", "y", "z"]) == pytest.approx((2 / 3 + 0.5 + 0) / 3)


def test_bootstrap_is_seeded_and_bounded():
    vals = [1, 0, 1, 1, 0, 1, 1, 1]
    stat = lambda ix: sum(vals[i] for i in ix) / len(ix)
    a = M.bootstrap_ci(len(vals), stat, iterations=300, seed=7)
    assert a == M.bootstrap_ci(len(vals), stat, iterations=300, seed=7)
    assert 0.0 <= a[0] <= 0.75 <= a[1] <= 1.0
    assert M.bootstrap_ci(5, lambda ix: 0.4) == [0.4, 0.4]
    assert M.bootstrap_ci(0, stat) == [None, None]
