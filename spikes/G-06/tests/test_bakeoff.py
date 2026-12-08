# SPDX-License-Identifier: AGPL-3.0-only
"""P2.06: license audit rules, serialized state, question set, committed bake-off results and the docs tables."""
import json
import os
import re

import pytest

from g06 import evaluate as E
from g06 import splits as S
from g06.bakeoff import ADAPTERS, predictions_path, run, run_path
from g06.candidates import BLUEPRINT_ROWS, CANDIDATES, PERMISSIVE, benchmarked
from g06.fetch import FILES
from g06.questions import CHOICE_QUESTIONS, QUESTION_SET_VERSION, to_prediction
from g06.state import MAX_BODY_CHARS, serialize
from g06.taxonomy import BINARY_TASKS, CATEGORIES

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOC = os.path.join(HERE, "..", "..", "docs", "benchmarks", "g06-decision-model.md")
HEX40, HEX64 = re.compile(r"^[0-9a-f]{40}$"), re.compile(r"^[0-9a-f]{64}$")


# ---- license / provenance audit ----------------------------------------------------------------------------

def test_every_blueprint_row_is_audited():
    assert {c["row"] for c in CANDIDATES} == set(BLUEPRINT_ROWS)
    assert len({c["id"] for c in CANDIDATES}) == len(CANDIDATES)


@pytest.mark.parametrize("c", CANDIDATES, ids=lambda c: c["id"])
def test_audit_record_is_complete_and_permissive(c):
    assert HEX40.match(c["revision"]), "every candidate is pinned to a repository revision"
    assert c["weights_license"] in PERMISSIVE and c["license_evidence"]
    assert all(lic in PERMISSIVE for _, lic in c["base"]), "base weights must be permissive too (ADR-0014)"
    assert c["runtime"][2] in PERMISSIVE
    assert c["training_data"] and c["i05"]
    if "not published" in c["training_data"]:
        assert "training data undisclosed" in c["data_flags"], "undisclosed provenance must be flagged"
    assert c["verdict"] in ("eligible", "eligible_with_flags", "excluded")
    if c["verdict"] == "eligible_with_flags":
        assert c["data_flags"]


@pytest.mark.parametrize("c", CANDIDATES, ids=lambda c: c["id"])
def test_llms_are_never_scored_and_unscored_candidates_say_why(c):
    if c["architecture"] != "encoder":
        assert c["verdict"] == "excluded" and c["bakeoff"] != "zero-shot", "I-05: no LLM in classification"
    if c["bakeoff"] != "zero-shot":
        assert c["bakeoff"].startswith("not run: ") and len(c["bakeoff"]) > 20


@pytest.mark.parametrize("c", benchmarked(), ids=lambda c: c["id"])
def test_benchmarked_candidates_pin_their_weights(c):
    assert c["weights"] and all(HEX64.match(h) for h in c["weights"].values())
    assert set(c["weights"]) <= set(FILES[c["id"]]) and c["id"] in ADAPTERS


def test_runner_refuses_the_holdout():
    with pytest.raises(ValueError, match="hold-out"):
        run("gliner25-multi-decide", split="holdout")


# ---- serialized state ----------------------------------------------------------------------------------------

def _rec(**kw):
    rec = {"headers": {"list_unsubscribe": True, "list_id": False, "auto_submitted": False, "precedence": "bulk",
                       "from_domain": "shop.example", "reply_to_differs": False},
           "subject": "Sale ends today", "body_text": "Everything is 20 % off.", "body_html": None}
    rec.update(kw)
    return rec


def test_state_carries_header_facts_subject_and_body():
    s = serialize(_rec())
    assert s.splitlines()[0] == ("[HEADERS] list_unsubscribe: yes | list_id: no | auto_submitted: no | "
                                 "precedence: bulk | from_domain: shop.example | reply_to_differs: no")
    assert "[SUBJECT] Sale ends today" in s and s.endswith("[BODY] Everything is 20 % off.")


def test_state_turns_html_only_mail_into_text():
    s = serialize(_rec(body_text=None, body_html="<html><style>p{color:red}</style><p>Merhaba &amp; hoş geldiniz</p>"
                                                 "<script>alert(1)</script><div>Şifre: <b>sıfırla</b></div></html>"))
    body = s.split("[BODY] ", 1)[1]
    assert body == "Merhaba & hoş geldiniz\nŞifre: sıfırla"


def test_state_keeps_head_and_tail_of_long_mail():
    long = "HEAD " + "x" * 5000 + " TAIL"
    body = serialize(_rec(body_text=long)).split("[BODY] ", 1)[1]
    assert body.startswith("HEAD ") and body.endswith(" TAIL") and "[...]" in body
    assert len(body) <= MAX_BODY_CHARS + 10


def test_state_never_leaks_gold_or_strata():
    for r in S.load_split("test", "evaluate"):
        s = serialize(r)
        assert r["content_stratum"] not in s.split("\n")[0] and r["template_id"] not in s
        assert "labels" not in s and r["subject"] in s


# ---- question set → prediction record ------------------------------------------------------------------------

def _raw():
    raw = {"category": {"finance": 0.9, "receipt": 0.6}, "sender_type": {"automated": 0.8, "human": 0.2},
           "importance": {"important": 0.7, "not_important": 0.2, "needs_review": 0.1},
           "urgency": {"high": 0.6, "normal": 0.3, "low": 0.1}}
    raw.update({t: 0.25 for t in BINARY_TASKS})
    return raw


def test_question_set_covers_taxonomy_v1():
    assert tuple(CHOICE_QUESTIONS["category"]["labels"]) == CATEGORIES
    assert CHOICE_QUESTIONS["category"]["multi_label"] and QUESTION_SET_VERSION


def test_to_prediction_fills_every_label_and_is_accepted_by_the_evaluator():
    p = to_prediction("m1", _raw())
    assert set(p["category"]) == set(CATEGORIES) and p["category"]["personal"] == 0.0
    assert p["action_required"] == 0.25
    E.check_predictions([{"id": "m1"}], [p])
    assert E.decide(p)["category"] == ["finance", "receipt"] and E.decide(p)["importance"] == "important"


@pytest.mark.parametrize("mutate,msg", [
    (lambda r: r["category"].update({"spam": 0.4}), "unknown label"),
    (lambda r: r.pop("phishing_suspected"), "missing binary"),
    (lambda r: r.update({"mood": {}}), "unknown task"),
    (lambda r: r.update({"marketing": float("nan")}), "NaN"),
])
def test_to_prediction_rejects_renamed_or_missing_outputs(mutate, msg):
    raw = _raw()
    mutate(raw)
    with pytest.raises(ValueError, match=msg):
        to_prediction("m1", raw)


def test_to_prediction_clamps_scores_into_unit_interval():
    raw = _raw()
    raw["marketing"], raw["category"]["finance"] = 1.0000001, -1e-9
    p = to_prediction("m1", raw)
    assert p["marketing"] == 1.0 and p["category"]["finance"] == 0.0


# ---- committed results and docs drift ------------------------------------------------------------------------

@pytest.mark.parametrize("c", benchmarked(), ids=lambda c: c["id"])
def test_committed_predictions_cover_the_test_split_and_match_the_pins(c):
    gold = S.load_split("test", "evaluate")
    with open(predictions_path(c["id"], "test"), encoding="utf-8") as f:
        preds = [json.loads(line) for line in f if line.strip()]
    E.check_predictions(gold, preds)
    with open(run_path(c["id"], "test"), encoding="utf-8") as f:
        r = json.load(f)
    assert (r["repo"], r["revision"], r["weights_sha256"]) == (c["repo"], c["revision"], c["weights"])
    assert r["question_set"] == QUESTION_SET_VERSION and r["corpus"] == S.read_lock()["generator_version"]
    assert r["messages"] == len(gold) and r["mode"] == "zero-shot, no tuning"


def test_nothing_was_scored_on_the_holdout():
    results = os.path.join(HERE, "results")
    assert not [f for _, _, fs in os.walk(results) for f in fs if "holdout" in f]


def test_benchmark_doc_tables_match_the_committed_predictions():
    from g06.report import bakeoff_markdown, run_table
    with open(DOC, encoding="utf-8") as f:
        text = f.read()
    m = re.search(r"<!-- bakeoff:start -->\n(.*?)\n<!-- bakeoff:end -->", text, re.S)
    assert m, "bakeoff markers missing in docs/benchmarks/g06-decision-model.md"
    assert m.group(1).strip() == (run_table() + "\n\n" + bakeoff_markdown()).strip()
