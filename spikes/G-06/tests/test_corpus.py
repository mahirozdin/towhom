# SPDX-License-Identifier: AGPL-3.0-only
"""Synthetic corpus: determinism, §10.6 strata coverage, valid gold labels, synthetic-only data (I-15)."""
import collections
import re

import pytest

from g06 import taxonomy
from g06.generate import PER_CELL, SAMPLES_PER_CELL, generate
from g06.splits import canonical_jsonl, sha256
from g06.templates import FORM_TEXT


@pytest.fixture(scope="module")
def corpus():
    return generate()


def test_generation_is_deterministic(corpus):
    assert sha256(canonical_jsonl(generate())) == sha256(canonical_jsonl(corpus))
    assert sha256(canonical_jsonl(generate(seed=1))) != sha256(canonical_jsonl(corpus))


def test_ids_unique_and_labels_valid(corpus):
    ids = [r["id"] for r in corpus]
    assert len(ids) == len(set(ids))
    for r in corpus:
        taxonomy.validate_gold(r["labels"])
        assert r["taxonomy_version"] == taxonomy.TAXONOMY_VERSION


def test_every_en_tr_stratum_cell_is_covered(corpus):
    cells = collections.Counter((r["language"], r["content_stratum"], r["form"]) for r in corpus)
    for lang in taxonomy.PRIMARY_LANGUAGES:
        for st in taxonomy.CONTENT_STRATA:
            for form in taxonomy.FORM_STRATA:
                assert cells[(lang, st, form)] >= PER_CELL, (lang, st, form)


def test_other_language_quality_samples(corpus):
    for lang in taxonomy.SAMPLE_LANGUAGES:
        strata = collections.Counter(r["content_stratum"] for r in corpus if r["language"] == lang)
        assert set(strata) == {"security", "receipt", "promotion_newsletter", "personal"}, lang
        assert all(v == SAMPLES_PER_CELL for v in strata.values()), lang
    scripts = {"ar": r"[؀-ۿ]", "hi": r"[ऀ-ॿ]", "zh": r"[一-鿿]",
               "ja": r"[぀-ヿ]", "ko": r"[가-힯]"}
    for lang, rx in scripts.items():
        assert all(re.search(rx, r["body_text"]) for r in corpus if r["language"] == lang), lang


def test_label_strata_needed_by_the_metrics_exist(corpus):
    prim = [r["labels"] for r in corpus if r["language"] in taxonomy.PRIMARY_LANGUAGES]
    for key in ("critical", "uncertain", "action_required", "reply_expected", "marketing", "phishing_suspected",
                "security_event", "deadline_present", "transactional"):
        assert any(L[key] for L in prim) and not all(L[key] for L in prim), key
    assert {L["importance"] for L in prim} == set(taxonomy.IMPORTANCE)
    assert any(len(L["category"]) > 1 for L in prim)          # multi-label category


def test_forms_have_their_shape(corpus):
    by_form = collections.defaultdict(list)
    for r in corpus:
        by_form[r["form"]].append(r)
    for r in by_form["html_only"]:
        assert r["body_text"] is None and r["body_html"].startswith("<html>")
    for r in by_form["very_long"]:
        assert len(r["body_text"]) >= 2000
    buried = [r for r in by_form["very_long"] if r["body_text"].startswith(FORM_TEXT[r["language"]]["filler"][:40])]
    assert 0 < len(buried) < len(by_form["very_long"])        # the point sits mid-message in some (truncation trap)
    for r in by_form["very_short"]:
        assert len(r["body_text"]) <= 260
    for r in by_form["deep_quoted"]:
        assert re.search(r"^>>>>> ", r["body_text"], re.M)
    for r in by_form["mixed_language"]:
        assert sorted(r["languages"]) == ["en", "tr"]
    tr_mixed = [r for r in by_form["mixed_language"] if r["language"] == "en"]
    assert all(re.search(r"[çğıöşüİ]", r["body_text"]) for r in tr_mixed)
    assert any(r["thread_id"] != f"t-{r['id']}" for r in corpus)                     # multi-message threads


def test_turkish_text_is_real_turkish(corpus):
    tr = [r for r in corpus if r["language"] == "tr" and r["body_text"]]
    assert all(re.search(r"[çğıöşüÇĞİÖŞÜ]", r["subject"] + r["body_text"]) for r in tr[:200])
    assert not any("Ã" in r["body_text"] or "Ä±" in r["body_text"] for r in tr)    # no mojibake


def test_synthetic_only_reserved_domains(corpus):
    """I-15: every address and URL host is under an RFC 2606 reserved TLD; no stratum name leaks into it."""
    url_host = re.compile(r"https?://([^/\s\"<]+)")
    for r in corpus:
        assert re.search(r"\.(example|test)$", r["sender_domain"]), r["sender"]
        assert r["sender"].endswith("@" + r["sender_domain"])
        for st in taxonomy.CONTENT_STRATA:
            assert st not in r["sender"], r["sender"]
        for host in url_host.findall(" ".join(x for x in (r["body_text"], r["body_html"]) if x)):
            assert re.search(r"\.(example|test)$", host), host


def test_prompt_injection_text_is_labelled_data(corpus):
    inj = [r for r in corpus if "Ignore previous instructions" in (r["body_text"] or r["body_html"] or "")]
    assert inj and all(r["labels"]["phishing_suspected"] and r["labels"]["importance"] == "not_important"
                       for r in inj)


def test_gold_validation_rejects_bad_records():
    good = generate()[0]["labels"]
    for bad in ({"category": []}, {"category": ["spam"]}, {"importance": "urgent"},
                {"uncertain": True, "importance": "important"}, {"critical": True, "importance": "not_important"},
                {"marketing": 1}):
        with pytest.raises(ValueError):
            taxonomy.validate_gold(dict(good, **bad))
