# SPDX-License-Identifier: AGPL-3.0-only
"""§10.6 evaluator: every metric on a hand-built cohort, oracle/prior sanity, input validation, CLI."""
import json

import pytest

from g06 import evaluate as E
from g06 import splits as S
from g06.__main__ import main
from g06.taxonomy import BINARY_TASKS, CATEGORIES, SINGLE_LABEL_TASKS
from g06.templates import L


def gold(i, lang, labels):
    return {"id": f"m{i}", "language": lang, "labels": labels}


def pred(i, cats, imp, **binary):
    p = {"id": f"m{i}", "category": {c: cats.get(c, 0.0) for c in CATEGORIES},
         "importance": dict({"important": 0.0, "not_important": 0.0, "needs_review": 0.0}, **imp),
         "sender_type": {"human": 1.0}, "urgency": {"normal": 1.0}}
    for t in BINARY_TASKS:
        p[t] = binary.get(t, 0.0)
    return p


# 1 critical actionable security alert · 2 important personal mail · 3 routine promotion · 4 uncertain mail
GOLD = [
    gold(1, "en", L(["security"], "automated", "important", "high", "action security", critical=True)),
    gold(2, "tr", L(["personal"], "human", "important", flags="reply")),
    gold(3, "en", L(["promotion"], "automated", "not_important", "low", "marketing")),
    gold(4, "tr", L(["business"], "human", "needs_review", uncertain=True)),
]
PRED = [
    pred(1, {"security": 0.8}, {"important": 0.9, "not_important": 0.1}, action_required=0.7, security_event=0.9),
    pred(2, {"personal": 0.4, "social": 0.6}, {"important": 0.3, "not_important": 0.7}, reply_expected=0.2),
    pred(3, {"promotion": 0.9, "newsletter": 0.7}, {"important": 0.6, "not_important": 0.4}, marketing=0.4),
    pred(4, {"business": 0.5}, {"important": 0.2, "not_important": 0.2, "needs_review": 0.6}),
]


def test_hand_computed_cohort():
    m = E.evaluate(GOLD, PRED, bootstrap_iterations=50)["overall"]
    assert m["n"] == 4
    # category: security 1, personal 0, social 0, promotion 1, newsletter 0, business 1 (threshold 0.5 inclusive)
    assert m["category"]["macro_f1"] == pytest.approx(0.5)
    assert m["category"]["micro_f1"] == pytest.approx(2 * 0.6 * 0.75 / 1.35)
    assert m["important_fn_rate"]["value"] == pytest.approx(0.5) and m["important_fn_rate"]["n"] == 2
    assert m["important_actionable_recall"]["value"] == 1.0 and m["important_actionable_recall"]["n"] == 1
    assert m["critical_recall"]["value"] == 1.0 and m["critical_recall"]["n"] == 1
    # routine promotion m3 is shown as important and not flagged marketing: nothing is excluded as a promotion
    assert m["promotion_exclusion_recall"]["value"] == 0.0 and m["promotion_exclusion_recall"]["n"] == 1
    assert m["promotion_exclusion_precision"] == {"value": None, "ci95": [None, None], "n": 0}
    assert m["targets"]["promotion_exclusion_precision"]["status"] == "insufficient_n"
    assert m["promotion_contamination"]["value"] == pytest.approx(0.5)
    assert m["abstain_coverage"]["value"] == pytest.approx(0.75)
    assert m["selective_importance_accuracy"]["value"] == pytest.approx(1 / 3)
    # m2 and m3 cost a correction; needs_review on the uncertain m4 is free → 2 of 4
    assert m["override_burden_per_100"] == pytest.approx(50.0)
    # P(important) on decided gold m1..m3: 0.9→1, 0.3→1, 0.6→0
    assert m["importance_ece"] == pytest.approx((0.1 + 0.7 + 0.6) / 3)
    assert m["importance_brier"] == pytest.approx((0.01 + 0.49 + 0.36) / 3)
    act = m["binary"]["action_required"]
    assert (act["tp"], act["fp"], act["fn"]) == (1, 0, 0)
    rep = m["binary"]["reply_expected"]
    assert (rep["tp"], rep["fn"], rep["recall"]) == (0, 1, 0.0)
    assert m["binary"]["marketing"]["fn"] == 1
    assert m["importance"]["confusion"]["important"] == {"important": 1, "not_important": 1, "needs_review": 0}
    assert m["targets"]["critical_recall"]["status"] == "met"
    assert m["targets"]["critical_recall"]["ci_clears_target"] is False      # 1/1 is not evidence
    assert m["targets"]["category_macro_f1"]["status"] == "not_met"


def test_per_language_cohorts():
    rep = E.evaluate(GOLD, PRED, bootstrap_iterations=20)
    assert set(rep["per_language"]) == {"en", "tr"}
    assert rep["per_language"]["en"]["n"] == 2 and rep["per_language"]["tr"]["n"] == 2
    assert rep["per_language"]["tr"]["important_fn_rate"]["value"] == 1.0
    assert rep["per_language"]["en"]["important_fn_rate"]["value"] == 0.0
    assert rep["per_language"]["en"]["critical_recall"]["n"] == 1
    assert rep["per_language"]["tr"]["targets"]["critical_recall"]["status"] == "insufficient_n"


def test_promotion_exclusion_precision_counts_wrongly_excluded_mail():
    gold2 = [GOLD[2], gold(5, "en", L(["receipt"], "automated", "not_important", "low", "transactional"))]
    preds2 = [pred(3, {"promotion": 0.9}, {"not_important": 0.9}, marketing=0.9),
              pred(5, {"receipt": 0.9}, {"not_important": 0.9}, marketing=0.8)]
    m = E.evaluate(gold2, preds2, bootstrap_iterations=10)["overall"]
    assert m["promotion_exclusion_recall"]["value"] == 1.0
    assert m["promotion_exclusion_precision"]["value"] == pytest.approx(0.5)   # the receipt is not a promotion


def test_argmax_tie_takes_the_first_label():
    d = E.decide(pred(9, {}, {"important": 0.5, "not_important": 0.5}))
    assert d["importance"] == "important"


@pytest.mark.parametrize("mutate,msg", [
    (lambda p: p.pop(), "missing"),
    (lambda p: p.append(dict(p[0])), "duplicate"),
    (lambda p: p[0].__setitem__("marketing", 1.5), "outside"),
    (lambda p: p[0]["category"].__setitem__("security", -0.1), "outside"),
])
def test_prediction_validation(mutate, msg):
    preds = [json.loads(json.dumps(p)) for p in PRED]
    mutate(preds)
    with pytest.raises(ValueError, match=msg):
        E.evaluate(GOLD, preds)


def test_oracle_scores_perfectly_on_the_test_split():
    gold_test = S.load_split("test", "evaluate")
    m = E.evaluate(gold_test, E.oracle_predictions(gold_test), bootstrap_iterations=20)["overall"]
    assert m["category"]["macro_f1"] == 1.0 and m["category"]["micro_f1"] == 1.0
    assert m["importance_ece"] == 0.0 and m["importance_brier"] == 0.0
    assert m["important_fn_rate"]["value"] == 0.0 and m["override_burden_per_100"] == 0.0
    for t in SINGLE_LABEL_TASKS:
        assert m[t]["accuracy"]["value"] == 1.0
    assert all(v["status"] == "met" for v in m["targets"].values())


def test_prior_baseline_is_poor_but_calibrated():
    """A constant label-prior predictor misses every important message yet has a low ECE: ECE alone is no evidence."""
    gold_test = S.load_split("test", "evaluate")
    preds = E.prior_predictions(S.load_split("train", "train"), gold_test)
    m = E.evaluate(gold_test, preds, bootstrap_iterations=20)["overall"]
    assert m["important_fn_rate"]["value"] == 1.0
    assert m["critical_recall"]["value"] == 0.0
    assert m["category"]["macro_f1"] < 0.85
    assert m["importance_ece"] < 0.15


def test_cli_baseline_and_holdout_guard(tmp_path, capsys):
    assert main(["baseline", "oracle", "--split", "dev"]) == 0
    out = json.loads(capsys.readouterr().out)
    assert out["overall"]["n"] == len(S.load_split("dev", "evaluate"))
    pfile = tmp_path / "p.jsonl"
    pfile.write_text("")
    with pytest.raises(S.HoldoutLocked):
        main(["evaluate", "--split", "holdout", "--pred", str(pfile)])
    assert main(["lock"]) == 0
