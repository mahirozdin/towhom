# SPDX-License-Identifier: AGPL-3.0-only
"""P2.07: serving-runtime benchmark helpers, the committed serving records and the docs table (no model runs)."""
import json
import os
import re

import pytest

from g06 import serving as SV
from g06.candidates import by_id
from g06.taxonomy import BINARY_TASKS

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DOC = os.path.join(HERE, "..", "..", "docs", "benchmarks", "g06-decision-model.md")


# ---- pure helpers ------------------------------------------------------------------------------------------

def test_percentile_is_nearest_rank():
    # nearest rank: ceil(q/100 · n)-th smallest value
    assert SV.percentile(list(range(1, 101)), 95) == 95
    assert SV.percentile(list(range(1, 21)), 95) == 19
    assert SV.percentile([7.0], 95) == 7.0
    assert SV.percentile([5, 1, 4, 2, 3], 50) == 3
    assert SV.percentile([3, 1, 2], 100) == 3
    with pytest.raises(ValueError):
        SV.percentile([], 95)
    with pytest.raises(ValueError):
        SV.percentile([1], 0)


def test_latency_summary_reports_milliseconds():
    s = SV.latency_summary([0.010] * 19 + [0.200])
    assert s == {"n": 20, "mean_ms": 19.5, "p50_ms": 10.0, "p95_ms": 10.0, "max_ms": 200.0}


def test_decisions_follow_the_evaluator_decoding():
    probs = {"category": {"finance": 0.5, "travel": 0.49, "work": 0.9},
             "importance": {"important": 0.4, "normal": 0.4, "low": 0.2},
             "marketing": {"yes": 0.2, "no": 0.8}}
    assert SV.decisions(probs) == {"category": ("finance", "work"), "importance": "important", "marketing": "no"}


def _run(logit, cat_p, imp):
    return {"logits": {"category": {"finance": logit, "work": 0.0}, "importance": {"important": 1.0, "low": 0.0}},
            "probs": {"category": {"finance": cat_p, "work": 0.1}, "importance": imp}}


def test_parity_counts_logit_drift_and_changed_decisions():
    ref = {"m1": _run(1.0, 0.7, {"important": 0.6, "low": 0.4}), "m2": _run(-2.0, 0.1, {"important": 0.9, "low": 0.1})}
    cand = {"m1": _run(1.25, 0.4, {"important": 0.6, "low": 0.4}), "m2": _run(-2.0, 0.1, {"important": 0.2, "low": 0.8})}
    p = SV.parity(ref, cand)
    assert p["messages"] == 2 and p["logits"] == 8
    assert p["max_abs_logit_diff"] == pytest.approx(0.25)
    assert p["mean_abs_logit_diff"] == pytest.approx(0.25 / 8)
    assert p["decisions"] == 4 and p["decision_agreement"] == pytest.approx(0.5)
    assert p["messages_with_a_changed_decision"] == 2
    assert SV.parity(ref, ref)["decision_agreement"] == 1.0


@pytest.mark.parametrize("mutate,msg", [
    (lambda c: c.pop("m2"), "same message ids"),
    (lambda c: c["m1"]["logits"].pop("importance"), "task sets differ"),
    (lambda c: c["m1"]["logits"]["category"].pop("work"), "label sets differ"),
])
def test_parity_refuses_mismatched_runs(mutate, msg):
    ref = {"m1": _run(1.0, 0.7, {"important": 0.6, "low": 0.4}), "m2": _run(1.0, 0.7, {"important": 0.6, "low": 0.4})}
    cand = {"m1": _run(1.0, 0.7, {"important": 0.6, "low": 0.4}), "m2": _run(1.0, 0.7, {"important": 0.6, "low": 0.4})}
    mutate(cand)
    with pytest.raises(ValueError, match=msg):
        SV.parity(ref, cand)


def test_cost_is_core_hours_per_million_messages():
    # 4 threads at 2 msg/s = 2 core-seconds per message = 2e6 core-seconds per 10^6 = 555.6 core-hours
    assert SV.core_hours_per_million(2.0, 4) == pytest.approx(2e6 / 3600)
    assert SV.core_hours_per_million(10.0, 1) == pytest.approx(1e5 / 3600)


def test_targets_are_strict_less_than():
    assert SV.LATENCY_TARGETS_MS == {"fixed": 50.0, "boxes": 150.0, "preprocess": 5.0}
    assert SV.target_status(49.99, 50.0) == "met"
    assert SV.target_status(50.0, 50.0) == "not_met"


def test_sample_takes_english_and_turkish_in_split_order():
    gold = [{"id": f"{lang}{i}", "language": lang} for i in range(4) for lang in ("en", "tr", "de")]
    assert [g["id"] for g in SV.sample(gold, 2)] == ["en0", "en1", "tr0", "tr1"]


def test_box_set_is_a_bounded_label_batch():
    assert 2 <= len(SV.BOX_LABELS) <= 16 and all(SV.BOX_LABELS.values())


# ---- committed serving records -----------------------------------------------------------------------------

RECORDED = [c for c in SV.SERVING_CANDIDATES if os.path.exists(SV.record_path(c))]


def test_the_primary_candidate_has_a_serving_record():
    assert "gliner25-multi-decide" in RECORDED


@pytest.mark.parametrize("cid", RECORDED)
def test_serving_record_is_complete_and_pinned(cid):
    r, c = SV.load_record(cid), by_id(cid)
    assert (r["repo"], r["revision"], r["weights_sha256"]) == (c["repo"], c["revision"], c["weights"])
    assert r["bench"] == SV.BENCH_VERSION and r["split"] == "test" and r["box_set"] == SV.BOX_SET_VERSION
    assert set(r["modes"]) == set(SV.MODES), "every runtime of the comparison is measured"
    assert r["machine"]["gpu"] is None and r["gpu"].startswith("NOT RUN: ") and "M12" in r["gpu"]
    assert r["machine"]["loadavg_before"] and r["machine"]["loadavg_after"], "machine load is part of the evidence"
    n = 2 * SV.SAMPLE_PER_LANGUAGE["fixed"]
    for mode, m in r["modes"].items():
        assert m["fixed"]["n"] == n and m["boxes"]["n"] == 2 * SV.SAMPLE_PER_LANGUAGE["boxes"], mode
        assert m["fixed"]["p50_ms"] <= m["fixed"]["p95_ms"] <= m["fixed"]["max_ms"], mode
        assert m["process_ready_s"] > 0 and m["rss_end"]["rss_mb"] > 0, mode
        if mode != "sidecar":
            assert m["throughput_msgs_per_s"] > 0
            assert m["core_hours_per_million"] == pytest.approx(
                SV.core_hours_per_million(m["throughput_msgs_per_s"], r["threads"]), abs=0.05)
        if mode != "torch":
            assert m["parity_vs_torch"]["messages"] == n
    assert r["export"]["int8_mb"] < r["export"]["fp32_mb"]


@pytest.mark.parametrize("cid", RECORDED)
def test_onnx_export_reproduces_torch_and_int8_is_judged_on_decisions(cid):
    r = SV.load_record(cid)
    fp32, sidecar = r["modes"]["ort-fp32"]["parity_vs_torch"], r["modes"]["sidecar"]["parity_vs_torch"]
    tasks = 1 + 3 + len(BINARY_TASKS)  # category + sender_type/importance/urgency + binaries
    assert fp32["decisions"] == fp32["messages"] * tasks
    assert fp32["max_abs_logit_diff"] <= SV.PARITY_FP32_MAX_ABS_LOGIT, "FP32 ONNX export must match torch"
    assert fp32["decision_agreement"] == 1.0
    assert sidecar["max_abs_logit_diff"] <= 1e-9, "the sidecar serves the very same torch model"
    int8 = r["modes"]["ort-int8"]["parity_vs_torch"]
    assert 0 <= int8["decision_agreement"] <= 1
    # the verdict on INT8 is recorded, whichever side of the bar it falls
    assert r["int8_verdict"] == ("within_bar" if int8["decision_agreement"] >= SV.PARITY_INT8_MIN_DECISION_AGREEMENT
                                 else "below_bar")


def test_serving_doc_table_matches_the_committed_records():
    with open(DOC, encoding="utf-8") as f:
        text = f.read()
    m = re.search(r"<!-- serving:start -->\n(.*?)\n<!-- serving:end -->", text, re.S)
    assert m, "serving markers missing in docs/benchmarks/g06-decision-model.md"
    assert m.group(1).strip() == SV.serving_markdown().strip()


# ---- bench orchestration (P2.11: cached ONNX export) -------------------------------------------------------

def _fake_bench_env(monkeypatch, tmp_path, export_calls):
    monkeypatch.setattr(SV, "ONNX_ROOT", str(tmp_path / ".onnx"))
    monkeypatch.setattr(SV, "RESULTS", str(tmp_path / "results"))
    monkeypatch.setenv("TMPDIR", str(tmp_path))
    monkeypatch.setattr(SV, "preprocess_latency", lambda: SV.latency_summary([0.001]))

    def fake_export(cid, threads=SV.THREADS):
        export_calls.append(cid)
        return {"export_seconds": 1.0, "quantize_seconds": 1.0, "fp32_mb": 1.0, "int8_mb": 0.5}
    monkeypatch.setattr(SV, "export", fake_export)

    def fake_run(argv, cwd=None, check=False):
        out = argv[argv.index("--out") + 1]
        run = {"scores": {"m1": _run(1.0, 0.7, {"important": 0.6, "low": 0.4})}, "tokens_fixed": [10, 12],
               "tokens_boxes": [20], "tokens_schema_only_fixed": 5, "tokens_schema_only_boxes": 8,
               "throughput_msgs_per_s": 10.0}
        with open(out, "w", encoding="utf-8") as f:
            json.dump(run, f)
    monkeypatch.setattr(SV.subprocess, "run", fake_run)


def test_bench_records_the_saved_export_info_when_onnx_files_are_cached(monkeypatch, tmp_path):
    cid = SV.SERVING_CANDIDATES[0]
    calls = []
    _fake_bench_env(monkeypatch, tmp_path, calls)
    paths = SV.onnx_paths(cid)
    os.makedirs(os.path.dirname(paths["fp32"]))
    for p in paths.values():
        open(p, "wb").close()
    saved = {"export_seconds": 61.2, "quantize_seconds": 9.4, "fp32_mb": 1103.0, "int8_mb": 349.0,
             "exporter": "torch.onnx dynamo, opset 18", "quantization": "onnxruntime quantize_dynamic, QInt8 weights"}
    with open(SV._export_info_path(cid), "w", encoding="utf-8") as f:
        json.dump(saved, f)
    rec = SV.bench(cid, modes=("torch", "ort-fp32"))
    assert calls == [], "cached ONNX files are not re-exported"
    assert rec["export"] == saved
    assert SV.load_record(cid)["export"] == saved


def test_bench_exports_when_onnx_files_are_missing_or_their_info_is_lost(monkeypatch, tmp_path):
    cid = SV.SERVING_CANDIDATES[0]
    calls = []
    _fake_bench_env(monkeypatch, tmp_path, calls)
    assert SV.bench(cid, modes=("torch", "ort-fp32"))["export"]["fp32_mb"] == 1.0 and calls == [cid]
    paths = SV.onnx_paths(cid)
    os.makedirs(os.path.dirname(paths["fp32"]))
    for p in paths.values():
        open(p, "wb").close()  # cached models without export.json: export again to measure sizes and timings
    assert SV.bench(cid, modes=("torch", "ort-fp32"))["export"]["int8_mb"] == 0.5 and calls == [cid, cid]
    assert "export" not in SV.bench(cid, modes=("torch",)) and calls == [cid, cid], "torch-only runs need no ONNX"
