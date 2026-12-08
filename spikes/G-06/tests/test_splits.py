# SPDX-License-Identifier: AGPL-3.0-only
"""Leak-free splits (thread/sender/domain/campaign/text, time, stratified) and the locked hold-out."""
import copy
import json

import pytest

from g06 import splits as S
from g06 import taxonomy
from g06.generate import generate


@pytest.fixture(scope="module")
def split_map():
    return S.assign(generate())


def test_every_message_lands_in_exactly_one_split(split_map):
    ids = [r["id"] for s in S.SPLITS for r in split_map[s]]
    assert len(ids) == len(set(ids)) == len(generate())


def test_no_group_key_crosses_splits(split_map):
    assert S.leaks(split_map) == []
    for kind in ("thread", "sender", "domain", "campaign", "text"):
        where = {}
        for s in S.SPLITS:
            for r in split_map[s]:
                for k in S.group_keys(r):
                    if k.startswith(kind + ":"):
                        assert where.setdefault(k, s) == s, k


def test_leak_check_catches_an_injected_duplicate(split_map):
    tampered = copy.deepcopy(split_map)
    dup = dict(tampered["train"][0], id="injected")
    tampered["holdout"].append(dup)
    assert any("holdout" in x for x in S.leaks(tampered))
    camp = next(r for r in tampered["train"] if r["campaign_id"])
    other = dict(tampered["test"][0], campaign_id=camp["campaign_id"])
    tampered["test"][0] = other
    assert any(x.startswith("campaign:") for x in S.leaks(tampered))


def test_freemail_domain_is_not_a_group_key():
    rec = next(r for r in generate() if r["sender_domain"] == "freemail.example")
    assert not any(k.startswith("domain:") for k in S.group_keys(rec))


def test_split_is_time_ordered_within_each_cell(split_map):
    order = {s: i for i, s in enumerate(S.SPLITS)}
    first = {}
    for g in S.groups(generate()):
        f = min(g, key=lambda r: (r["sent_at"], r["id"]))
        split = next(s for s in S.SPLITS if any(x["id"] == f["id"] for x in split_map[s]))
        first.setdefault((f["language"], f["content_stratum"]), []).append((f["sent_at"], order[split]))
    for cell, items in first.items():
        items.sort()
        ranks = [o for _, o in items]
        assert ranks == sorted(ranks), cell        # later groups never sit in an earlier split


def test_stratified_coverage(split_map):
    for s in S.SPLITS:
        cells = {(r["language"], r["content_stratum"]) for r in split_map[s] if r["language"] in taxonomy.PRIMARY_LANGUAGES}
        assert len(cells) == len(taxonomy.PRIMARY_LANGUAGES) * len(taxonomy.CONTENT_STRATA), s
    for s in ("train", "dev"):
        assert not [r for r in split_map[s] if r["language"] in taxonomy.SAMPLE_LANGUAGES]
    for lang in taxonomy.SAMPLE_LANGUAGES:
        assert any(r["language"] == lang for r in split_map["test"]), lang


def test_lock_matches_the_generated_corpus(split_map):
    assert S.build_lock(split_map) == S.read_lock()


@pytest.mark.parametrize("purpose", ["train", "tune", "evaluate"])
def test_holdout_is_locked_for_everything_but_the_final_report(purpose):
    with pytest.raises(S.HoldoutLocked):
        S.load_split("holdout", purpose)


def test_holdout_opens_for_the_final_report_and_matches_the_lock(split_map):
    assert S.load_split("holdout", "final_report") == split_map["holdout"]
    with pytest.raises(ValueError):
        S.load_split("holdout", "peek")


def test_a_changed_generator_is_refused(tmp_path):
    lock = S.read_lock()
    lock["splits"]["test"]["sha256"] = "0" * 64
    p = tmp_path / "corpus.lock.json"
    p.write_text(json.dumps(lock))
    with pytest.raises(RuntimeError, match="does not match the lock"):
        S.load_split("test", "evaluate", path=str(p))
