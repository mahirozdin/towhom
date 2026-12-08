# SPDX-License-Identifier: AGPL-3.0-only
"""P2.07 serving-runtime benchmark: ONNX Runtime in-process vs a `gliner2` model-serving sidecar (ADR-0008).

Same model, same serialized state (state.py) and the same neutral question set (questions.py) as the P2.06
bake-off; only the runtime differs. Every mode runs in its own fresh process so cold start and RSS are clean:

- `torch`     gliner2 2.2.0 in-process on PyTorch FP32 (the compute inside the sidecar; reference for parity)
- `sidecar`   the same gliner2 model behind a local HTTP sidecar (stdlib http.server, keep-alive client);
              latency is the full request round trip including JSON
- `ort-fp32`  the encoder exported to ONNX (torch.onnx dynamo exporter) and run by ONNX Runtime FP32
- `ort-int8`  that ONNX encoder after ONNX Runtime dynamic INT8 weight quantization

In the ORT modes only the encoder runs in ONNX Runtime; tokenization, schema prompt building, the label-embedding
gather and the per-label MLP head stay in gliner2/torch (they are a small share of the compute: the encoder is
>95 % of FLOPs). Parity compares every task logit with the torch run of the same messages.

Workloads per mode (synthetic `test` split only, EN + TR messages; the hold-out stays locked):
fixed task set at batch 1 (warm), a bounded custom-box label batch at batch 1 (warm), and batch-8 throughput.
Preprocessing (state serialization, standard library) is timed in the parent over the whole test split.

Numbers come from the shared Ubuntu dev machine (no GPU), not the reference server: the reference-server and GPU
measurements are pending M12. Cost is reported in CPU core-hours per million messages; a price per core-hour is
not invented here (it comes with the M12 hosting decision).

Run: `scripts/serving.sh [candidate ...]` (manual, slow). K1 never runs models; it checks the committed record.
"""
import argparse
import datetime as dt
import json
import math
import os
import platform
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RESULTS = os.path.join(HERE, "results")
ONNX_ROOT = os.path.join(HERE, ".onnx")

MODES = ("torch", "sidecar", "ort-fp32", "ort-int8")
SERVING_CANDIDATES = ("gliner25-multi-decide", "gliner25-decide")
BENCH_VERSION = "g06-serving-1"
THREADS = 4
SAMPLE_PER_LANGUAGE = {"fixed": 24, "boxes": 12}
WARMUP = 3
THROUGHPUT_BATCH = 8

# Latency [TARGET]s from docs/architecture/decision-engine.md (blueprint §10.6), milliseconds, p95.
LATENCY_TARGETS_MS = {"fixed": 50.0, "boxes": 150.0, "preprocess": 5.0}
# Parity bars, set before the run: FP32 export must reproduce torch to float rounding; INT8 is judged on decisions.
PARITY_FP32_MAX_ABS_LOGIT = 1e-3
PARITY_INT8_MIN_DECISION_AGREEMENT = 0.95

# A bounded custom-box label batch (one multi-label head of user-defined boxes), written before any run.
BOX_SET_VERSION = "g06-boxes-1"
BOX_LABELS = {
    "travel": "trips, bookings, tickets and itineraries",
    "invoices": "bills, invoices and payment requests to keep for accounting",
    "school": "messages from a school, a teacher or about a child's classes",
    "hiring": "job applications, recruiters and interview scheduling",
    "family": "family members, relatives and family plans",
    "health": "doctors, clinics, appointments and test results",
    "home": "rent, landlord, utilities, repairs and the household",
    "side-project": "a personal side project, its users and collaborators",
}


# ---- pure helpers (tested without models) ------------------------------------------------------------------

def percentile(values, q):
    """Nearest-rank percentile: the smallest value with at least q % of the sample at or below it."""
    if not values:
        raise ValueError("percentile of an empty sample")
    if not 0 < q <= 100:
        raise ValueError("q must be in (0, 100]")
    s = sorted(values)
    return s[max(0, math.ceil(q / 100 * len(s)) - 1)]


def latency_summary(seconds, digits=2):
    ms = [s * 1000 for s in seconds]
    return {"n": len(ms), "mean_ms": round(sum(ms) / len(ms), digits), "p50_ms": round(percentile(ms, 50), digits),
            "p95_ms": round(percentile(ms, 95), digits), "max_ms": round(max(ms), digits)}


def decisions(probs, multi_label=("category",)):
    """Decoded decisions from per-task probabilities: a multi-label task keeps every label with p >= 0.5, any
    other task takes the arg-max (ties: first label in the given order), the evaluator's own decoding."""
    out = {}
    for task, labels in probs.items():
        if task in multi_label:
            out[task] = tuple(sorted(label for label, p in labels.items() if p >= 0.5))
        else:
            best = None
            for label, p in labels.items():
                if best is None or p > labels[best]:
                    best = label
            out[task] = best
    return out


def parity(reference, candidate):
    """Compare per-message logits and decoded decisions of two runs of the same messages."""
    if set(reference) != set(candidate):
        raise ValueError("parity needs the same message ids in both runs")
    max_abs, total_abs, n_logits, agree, n_dec, msgs_differ = 0.0, 0.0, 0, 0, 0, 0
    for mid in sorted(reference):
        ref, cand = reference[mid], candidate[mid]
        if set(ref["logits"]) != set(cand["logits"]):
            raise ValueError(f"{mid}: task sets differ")
        for task, labels in ref["logits"].items():
            if set(labels) != set(cand["logits"][task]):
                raise ValueError(f"{mid}/{task}: label sets differ")
            for label, v in labels.items():
                d = abs(v - cand["logits"][task][label])
                max_abs, total_abs, n_logits = max(max_abs, d), total_abs + d, n_logits + 1
        dr, dc = decisions(ref["probs"]), decisions(cand["probs"])
        same = [dr[t] == dc[t] for t in dr]
        agree, n_dec = agree + sum(same), n_dec + len(same)
        msgs_differ += not all(same)
    return {"messages": len(reference), "logits": n_logits, "max_abs_logit_diff": max_abs,
            "mean_abs_logit_diff": total_abs / n_logits if n_logits else 0.0,
            "decision_agreement": agree / n_dec if n_dec else 1.0, "decisions": n_dec,
            "messages_with_a_changed_decision": msgs_differ}


def core_hours_per_million(messages_per_second, threads):
    """CPU cost of one worker at full load: threads × seconds per message, scaled to 10^6 messages."""
    return threads / messages_per_second * 1e6 / 3600


def target_status(p95_ms, target_ms):
    return "met" if p95_ms < target_ms else "not_met"


def sample(gold, per_language):
    """First `per_language` EN and TR messages of the split in split order (deterministic)."""
    out = []
    for lang in ("en", "tr"):
        out += [g for g in gold if g["language"] == lang][:per_language]
    return out


def record_path(cid):
    return os.path.join(RESULTS, cid, "serving.json")


def load_record(cid):
    with open(record_path(cid), encoding="utf-8") as f:
        return json.load(f)


# ---- process measurements -----------------------------------------------------------------------------------

def rss_mb(pid="self"):
    """VmRSS and VmHWM (peak) of a process in MiB, from /proc (Linux)."""
    out = {}
    with open(f"/proc/{pid}/status", encoding="ascii") as f:
        for line in f:
            if line.startswith(("VmRSS:", "VmHWM:")):
                k, v = line.split(":", 1)
                out[k] = round(int(v.split()[0]) / 1024, 1)
    return {"rss_mb": out["VmRSS"], "peak_rss_mb": out["VmHWM"]}


def _loadavg():
    with open("/proc/loadavg", encoding="ascii") as f:
        return [float(x) for x in f.read().split()[:3]]


def _cpu_model():
    try:
        with open("/proc/cpuinfo", encoding="utf-8") as f:
            for line in f:
                if line.startswith("model name"):
                    return line.split(":", 1)[1].strip()
    except OSError:
        pass
    return platform.processor()


# ---- runtime (model side; only in the bake-off venv) --------------------------------------------------------

def onnx_paths(cid):
    d = os.path.join(ONNX_ROOT, cid)
    return {"fp32": os.path.join(d, "encoder.fp32.onnx"), "int8": os.path.join(d, "encoder.int8.onnx")}


def _set_threads(threads):
    import torch
    torch.set_num_threads(threads)
    torch.manual_seed(0)


def _load_classifier(cid):
    from .bakeoff import Gliner2
    from .fetch import fetch
    return Gliner2(fetch(cid))


def export(cid, threads=THREADS):
    """Export the gliner2 encoder to ONNX (FP32) and quantize it (dynamic INT8 weights) under .onnx/<cid>/."""
    import torch
    from onnxruntime.quantization import QuantType, quantize_dynamic

    _set_threads(threads)
    paths = onnx_paths(cid)
    os.makedirs(os.path.dirname(paths["fp32"]), exist_ok=True)
    enc = _load_classifier(cid).model.scorer.model.encoder.eval()

    class Encoder(torch.nn.Module):
        def __init__(self, e):
            super().__init__()
            self.e = e

        def forward(self, input_ids, attention_mask):
            return self.e(input_ids=input_ids, attention_mask=attention_mask).last_hidden_state

    ids = torch.randint(5, 1000, (1, 300))
    batch, seq = torch.export.Dim("batch", max=64), torch.export.Dim("seq", min=2, max=4096)
    t0 = time.perf_counter()
    torch.onnx.export(Encoder(enc).eval(), (ids, torch.ones_like(ids)), paths["fp32"], dynamo=True,
                      input_names=["input_ids", "attention_mask"], output_names=["last_hidden_state"],
                      dynamic_shapes={"input_ids": {0: batch, 1: seq}, "attention_mask": {0: batch, 1: seq}},
                      opset_version=18, external_data=True)
    t1 = time.perf_counter()
    quantize_dynamic(paths["fp32"], paths["int8"], weight_type=QuantType.QInt8)
    t2 = time.perf_counter()
    info = {"export_seconds": round(t1 - t0, 1), "quantize_seconds": round(t2 - t1, 1),
            "fp32_mb": round(_onnx_size(paths["fp32"]) / 2**20, 1), "int8_mb": round(_onnx_size(paths["int8"]) / 2**20, 1),
            "exporter": "torch.onnx dynamo, opset 18", "quantization": "onnxruntime quantize_dynamic, QInt8 weights"}
    with open(_export_info_path(cid), "w", encoding="utf-8") as f:
        json.dump(info, f, indent=1, sort_keys=True)
    return info


def _export_info_path(cid):
    return os.path.join(ONNX_ROOT, cid, "export.json")


def cached_export_info(cid):
    """The export record saved next to already exported models (None when the models or their record are missing),
    so a re-run that reuses .onnx/<cid>/ still records the ONNX sizes and export timings."""
    if not all(os.path.exists(p) for p in onnx_paths(cid).values()) or not os.path.exists(_export_info_path(cid)):
        return None
    with open(_export_info_path(cid), encoding="utf-8") as f:
        return json.load(f)


def refresh_static(cid, threads=THREADS):
    """Re-export the encoder (timed) and re-time preprocessing, merged into an existing serving record. Both are
    independent of the runtime modes, so the measured modes stay as recorded."""
    rec = load_record(cid)
    rec["export"] = export(cid, threads)
    rec["preprocess"] = preprocess_latency()
    with open(record_path(cid), "w", encoding="utf-8") as f:
        json.dump(rec, f, indent=1, sort_keys=True)
        f.write("\n")
    return rec


def _onnx_size(path):
    total = os.path.getsize(path)
    data = path + ".data"
    return total + (os.path.getsize(data) if os.path.exists(data) else 0)


class Runtime:
    """One loaded runtime: gliner2 processor + heads, with the encoder in torch or in ONNX Runtime."""

    def __init__(self, cid, mode, threads):
        _set_threads(threads)
        t0 = time.perf_counter()
        self.adapter = _load_classifier(cid)
        self.clf = self.adapter.model
        self.timings = {"model_load_s": time.perf_counter() - t0}
        self.rss_after_model = rss_mb()
        if mode.startswith("ort-"):
            import numpy as np
            import onnxruntime as ort
            import torch
            model = self.clf.scorer.model
            model.encoder = None  # the torch encoder weights are not used in this mode
            import gc
            gc.collect()
            so = ort.SessionOptions()
            so.intra_op_num_threads = threads
            so.inter_op_num_threads = 1
            t1 = time.perf_counter()
            sess = ort.InferenceSession(onnx_paths(cid)[mode.split("-", 1)[1]], so,
                                        providers=["CPUExecutionProvider"])
            self.timings["session_create_s"] = time.perf_counter() - t1

            def encode_tokens(batch, hidden_states=None):
                out = sess.run(None, {"input_ids": batch.input_ids.numpy().astype(np.int64),
                                      "attention_mask": batch.attention_mask.numpy().astype(np.int64)})[0]
                return torch.from_numpy(out)

            model.encode_tokens = encode_tokens
            self.ort_version = ort.__version__
        self.boxes = self._box_schema()

    def _box_schema(self):
        from gliner2.classification.schema import ClassificationSchema
        s = ClassificationSchema()
        s.multi("boxes", dict(BOX_LABELS), instruction="Which of the user's boxes does this email belong in?")
        return s

    def score(self, texts, schema=None):
        """Per text: {"logits": {task: {label: logit}}, "probs": {task: {label: p}}} (binary tasks: yes/no)."""
        out = []
        for sc in self.clf.batch_score(texts, schema or self.adapter.schema):
            logits = {t: dict(v) for t, v in sc.tasks.items()}
            probs = {t: {label: sc.probability(t, label) for label in v} for t, v in logits.items()}
            out.append({"logits": logits, "probs": probs})
        return out

    def seq_len(self, text, schema=None):
        compiled = self.clf.compile_schema(schema or self.adapter.schema)
        batch = self.clf.scorer.processor.collate_fn_inference(
            [(text, compiled.build())], max_len=None,
            architecture=getattr(self.clf.scorer.model, "architecture", "span"))
        return int(batch.input_ids.shape[1])


def _timed(fn, items):
    lat = []
    for x in items:
        t = time.perf_counter()
        fn(x)
        lat.append(time.perf_counter() - t)
    return lat


def worker(cid, mode, threads, out_path):
    """One fresh process per mode: load, cold first call, warm batch-1 latency, throughput, scores for parity."""
    from . import splits as S
    from .state import serialize
    t_start = time.perf_counter()
    gold = S.load_split("test", "evaluate")
    fixed = sample(gold, SAMPLE_PER_LANGUAGE["fixed"])
    texts = {g["id"]: serialize(g) for g in fixed}
    ids = list(texts)
    box_ids = [g["id"] for g in sample(gold, SAMPLE_PER_LANGUAGE["boxes"])]
    rss_start = rss_mb()
    rt = Runtime(cid, mode, threads)
    t_first = time.perf_counter()
    rt.score([texts[ids[0]]])
    first_s = time.perf_counter() - t_first
    ready_s = time.perf_counter() - t_start
    for i in range(WARMUP):
        rt.score([texts[ids[i + 1]]])
    scores = {}

    def one(mid):
        scores[mid] = rt.score([texts[mid]])[0]

    fixed_lat = _timed(one, ids)
    box_lat = _timed(lambda mid: rt.score([texts[mid]], rt.boxes), box_ids)
    rss_batch1 = rss_mb()
    t = time.perf_counter()
    for i in range(0, len(ids), THROUGHPUT_BATCH):
        rt.score([texts[m] for m in ids[i:i + THROUGHPUT_BATCH]])
    tput = len(ids) / (time.perf_counter() - t)
    res = {
        "mode": mode, "threads": threads, "messages": len(ids), "box_messages": len(box_ids),
        "process_ready_s": round(ready_s, 2), "first_call_s": round(first_s, 3),
        "timings": {k: round(v, 2) for k, v in rt.timings.items()},
        "rss_start": rss_start, "rss_after_model": rt.rss_after_model, "rss_after_batch1": rss_batch1,
        "rss_end": rss_mb(),
        "fixed": latency_summary(fixed_lat), "boxes": latency_summary(box_lat),
        "throughput_batch": THROUGHPUT_BATCH, "throughput_msgs_per_s": round(tput, 3),
        "tokens_fixed": [rt.seq_len(texts[m]) for m in ids],
        "tokens_boxes": [rt.seq_len(texts[m], rt.boxes) for m in box_ids],
        "tokens_schema_only_fixed": rt.seq_len(""), "tokens_schema_only_boxes": rt.seq_len("", rt.boxes),
        "scores": scores,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(res, f)


# ---- sidecar ------------------------------------------------------------------------------------------------

def sidecar(cid, threads, port):
    """gliner2 model-serving sidecar: POST /score {"text", "schema": "fixed"|"boxes"} → {"logits", "probs"}."""
    from http.server import BaseHTTPRequestHandler, HTTPServer
    rt = Runtime(cid, "torch", threads)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass

        def do_GET(self):
            body = json.dumps(rss_mb()).encode()
            self._send(200, body)

        def do_POST(self):
            req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            res = rt.score([req["text"]], rt.boxes if req.get("schema") == "boxes" else None)[0]
            self._send(200, json.dumps(res).encode())

        def _send(self, code, body):
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    srv = HTTPServer(("127.0.0.1", port), Handler)
    print(json.dumps({"port": srv.server_address[1]}), flush=True)
    srv.serve_forever()


def bench_sidecar(cid, threads, py):
    import http.client
    from . import splits as S
    from .state import serialize
    gold = S.load_split("test", "evaluate")
    fixed = sample(gold, SAMPLE_PER_LANGUAGE["fixed"])
    texts = {g["id"]: serialize(g) for g in fixed}
    ids = list(texts)
    box_ids = [g["id"] for g in sample(gold, SAMPLE_PER_LANGUAGE["boxes"])]
    t0 = time.perf_counter()
    proc = subprocess.Popen([py, "-m", "g06.serving", "sidecar", cid, "--threads", str(threads), "--port", "0"],
                            cwd=HERE, stdout=subprocess.PIPE, text=True)
    try:
        port = json.loads(proc.stdout.readline())["port"]
        listening_s = time.perf_counter() - t0
        conn = http.client.HTTPConnection("127.0.0.1", port)

        def call(text, schema="fixed"):
            conn.request("POST", "/score", json.dumps({"text": text, "schema": schema}),
                         {"Content-Type": "application/json"})
            return json.loads(conn.getresponse().read())

        call(texts[ids[0]])
        ready_s = time.perf_counter() - t0
        for i in range(WARMUP):
            call(texts[ids[i + 1]])
        scores = {}

        def one(mid):
            scores[mid] = call(texts[mid])

        fixed_lat = _timed(one, ids)
        box_lat = _timed(lambda mid: call(texts[mid], "boxes"), box_ids)
        rss = rss_mb(proc.pid)
        return {"mode": "sidecar", "threads": threads, "messages": len(ids), "box_messages": len(box_ids),
                "process_ready_s": round(ready_s, 2), "listening_s": round(listening_s, 2),
                "rss_end": rss, "fixed": latency_summary(fixed_lat), "boxes": latency_summary(box_lat),
                "transport": "HTTP/1.1 keep-alive on 127.0.0.1, JSON", "scores": scores}
    finally:
        proc.terminate()
        proc.wait(timeout=30)


# ---- orchestration ------------------------------------------------------------------------------------------

def preprocess_latency():
    from . import splits as S
    from .state import serialize
    gold = S.load_split("test", "evaluate")
    lat = []
    for _ in range(5):
        for g in gold:
            t = time.perf_counter()
            serialize(g)
            lat.append(time.perf_counter() - t)
    return latency_summary(lat, digits=4)


def _versions():
    import importlib.metadata as md
    v = {}
    for pkg in ("torch", "transformers", "gliner2", "onnxruntime", "onnx", "onnxscript"):
        try:
            v[pkg] = md.version(pkg)
        except md.PackageNotFoundError:
            v[pkg] = None
    return v


def bench(cid, threads=THREADS, modes=MODES):
    if cid not in SERVING_CANDIDATES:
        raise ValueError(f"{cid} is not a gliner2 serving candidate")
    from .candidates import by_id
    py = sys.executable
    load_before = _loadavg()
    info = {}
    if any(m.startswith("ort-") for m in modes):
        info["export"] = cached_export_info(cid) or export(cid, threads)
    runs = {}
    tmp = os.path.join(os.environ.get("TMPDIR") or "/tmp", f"g06-serving-{cid}")
    os.makedirs(tmp, exist_ok=True)
    for mode in modes:
        print(f"{cid}: {mode}", file=sys.stderr, flush=True)
        if mode == "sidecar":
            runs[mode] = bench_sidecar(cid, threads, py)
            continue
        out = os.path.join(tmp, f"{mode}.json")
        subprocess.run([py, "-m", "g06.serving", "worker", cid, mode, "--threads", str(threads), "--out", out],
                       cwd=HERE, check=True)
        with open(out, encoding="utf-8") as f:
            runs[mode] = json.load(f)
    ref = runs["torch"]["scores"]
    for mode, r in runs.items():
        if mode != "torch":
            r["parity_vs_torch"] = parity(ref, r["scores"])
    tok = runs["torch"]
    c = by_id(cid)
    record = {
        "bench": BENCH_VERSION, "candidate": cid, "repo": c["repo"], "revision": c["revision"],
        "weights_sha256": c["weights"], "split": "test", "sample": "first %d EN + %d TR test messages (fixed), "
        "first %d EN + %d TR (boxes)" % (SAMPLE_PER_LANGUAGE["fixed"], SAMPLE_PER_LANGUAGE["fixed"],
                                          SAMPLE_PER_LANGUAGE["boxes"], SAMPLE_PER_LANGUAGE["boxes"]),
        "box_set": BOX_SET_VERSION, "box_labels": len(BOX_LABELS), "threads": threads, "warmup": WARMUP,
        "machine": {"cpu": _cpu_model(), "logical_cpus": os.cpu_count(), "gpu": None,
                    "note": "shared Ubuntu dev machine under other projects' load; not the reference server (M12)",
                    "loadavg_before": load_before, "loadavg_after": _loadavg()},
        "runtime": _versions(), "python": platform.python_version(), "date": dt.date.today().isoformat(),
        "tokens": {"fixed_mean": round(sum(tok["tokens_fixed"]) / len(tok["tokens_fixed"]), 1),
                   "fixed_p95": percentile(tok["tokens_fixed"], 95),
                   "fixed_schema_only": tok["tokens_schema_only_fixed"],
                   "boxes_mean": round(sum(tok["tokens_boxes"]) / len(tok["tokens_boxes"]), 1),
                   "boxes_schema_only": tok["tokens_schema_only_boxes"]},
        "preprocess": preprocess_latency(),
        "gpu": "NOT RUN: no GPU on the dev machine; pending M12 (reference server / hosting)",
        **info,
        "modes": {m: {k: v for k, v in r.items() if k not in ("scores", "tokens_fixed", "tokens_boxes",
                                                              "tokens_schema_only_fixed", "tokens_schema_only_boxes")}
                  for m, r in runs.items()},
    }
    if "ort-int8" in record["modes"]:
        agree = record["modes"]["ort-int8"]["parity_vs_torch"]["decision_agreement"]
        record["int8_verdict"] = "within_bar" if agree >= PARITY_INT8_MIN_DECISION_AGREEMENT else "below_bar"
    for m, r in record["modes"].items():
        if "throughput_msgs_per_s" in r:
            r["core_hours_per_million"] = round(core_hours_per_million(r["throughput_msgs_per_s"], threads), 1)
    os.makedirs(os.path.dirname(record_path(cid)), exist_ok=True)
    with open(record_path(cid), "w", encoding="utf-8") as f:
        json.dump(record, f, indent=1, sort_keys=True)
        f.write("\n")
    return record


# ---- docs table ---------------------------------------------------------------------------------------------

def serving_markdown(cids=SERVING_CANDIDATES):
    rows = [load_record(c) for c in cids if os.path.exists(record_path(c))]
    lines = ["| Candidate | Runtime | Fixed set p50 / p95 ms | Boxes p50 / p95 ms | Batch-8 msg/s | "
             "Core-h / 1M msgs | Cold start s (ready / first call) | RSS MiB after batch-1 (current / peak) | Parity vs torch |",
             "|---|---|---|---|---:|---:|---|---|---|"]
    for r in rows:
        for mode in MODES:
            m = r["modes"].get(mode)
            if m is None:
                continue
            tput = m.get("throughput_msgs_per_s")
            cost = m.get("core_hours_per_million")
            first = m.get("first_call_s")
            cold = f"{m['process_ready_s']:.1f}" + (f" / {first:.2f}" if first is not None else "")
            if "session_create_s" in m.get("timings", {}):
                cold += f" (session {m['timings']['session_create_s']:.1f})"
            rss = m.get("rss_after_batch1", m["rss_end"])
            if mode == "torch":
                par = "reference"
            else:
                p = m["parity_vs_torch"]
                par = (f"max abs Δlogit {p['max_abs_logit_diff']:.1e}, decisions "
                       f"{p['decision_agreement'] * 100:.1f} % ({p['messages_with_a_changed_decision']}/{p['messages']} msgs differ)")
            lines.append(
                f"| {r['candidate']} | {mode} | {m['fixed']['p50_ms']:.0f} / {m['fixed']['p95_ms']:.0f} | "
                f"{m['boxes']['p50_ms']:.0f} / {m['boxes']['p95_ms']:.0f} | "
                f"{'–' if tput is None else f'{tput:.2f}'} | {'–' if cost is None else f'{cost:.0f}'} | {cold} | "
                f"{rss['rss_mb']:.0f} / {rss['peak_rss_mb']:.0f} | {par} |")
    lines += ["", "| Candidate | Tokens per message, fixed set (mean / p95 / schema only) | Boxes (mean / schema only) | "
              "Preprocessing p50 / p95 ms | ONNX FP32 / INT8 MiB | [TARGET] fixed < 50 / boxes < 150 / preprocessing < 5 ms (best runtime) |",
              "|---|---|---|---|---|---|"]
    for r in rows:
        t, pre = r["tokens"], r["preprocess"]
        best_fixed = min(m["fixed"]["p95_ms"] for m in r["modes"].values())
        best_boxes = min(m["boxes"]["p95_ms"] for m in r["modes"].values())
        exp = r.get("export", {})
        sizes = f"{exp['fp32_mb']:.0f} / {exp['int8_mb']:.0f}" if exp else "–"
        lines.append(
            f"| {r['candidate']} | {t['fixed_mean']:.0f} / {t['fixed_p95']} / {t['fixed_schema_only']} | "
            f"{t['boxes_mean']:.0f} / {t['boxes_schema_only']} | {pre['p50_ms']:.3f} / {pre['p95_ms']:.3f} | {sizes} | "
            f"{target_status(best_fixed, LATENCY_TARGETS_MS['fixed'])} ({best_fixed:.0f}) / "
            f"{target_status(best_boxes, LATENCY_TARGETS_MS['boxes'])} ({best_boxes:.0f}) / "
            f"{target_status(pre['p95_ms'], LATENCY_TARGETS_MS['preprocess'])} ({pre['p95_ms']:.3f}) |")
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(prog="python -m g06.serving")
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("bench")
    b.add_argument("cids", nargs="*", default=list(SERVING_CANDIDATES))
    b.add_argument("--threads", type=int, default=THREADS)
    b.add_argument("--modes", default=",".join(MODES))
    w = sub.add_parser("worker")
    w.add_argument("cid")
    w.add_argument("mode", choices=[m for m in MODES if m != "sidecar"])
    w.add_argument("--threads", type=int, default=THREADS)
    w.add_argument("--out", required=True)
    s = sub.add_parser("sidecar")
    s.add_argument("cid")
    s.add_argument("--threads", type=int, default=THREADS)
    s.add_argument("--port", type=int, default=0)
    sub.add_parser("report")
    r = sub.add_parser("refresh-static")
    r.add_argument("cids", nargs="+")
    a = ap.parse_args(argv)
    if a.cmd == "bench":
        for cid in a.cids:
            rec = bench(cid, a.threads, tuple(a.modes.split(",")))
            print(json.dumps({k: rec[k] for k in ("candidate", "tokens", "preprocess")}, indent=1))
        print(serving_markdown())
    elif a.cmd == "worker":
        worker(a.cid, a.mode, a.threads, a.out)
    elif a.cmd == "sidecar":
        sidecar(a.cid, a.threads, a.port)
    elif a.cmd == "refresh-static":
        for cid in a.cids:
            refresh_static(cid)
        print(serving_markdown())
    else:
        print(serving_markdown())


if __name__ == "__main__":
    main()
