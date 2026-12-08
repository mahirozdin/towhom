# SPDX-License-Identifier: AGPL-3.0-only
"""P2.06 zero-shot bake-off runner: candidate × split → predictions JSONL + run record.

Runs only in the bake-off venv (`scripts/bakeoff.sh`: torch CPU, gliner2, laya, jevk5 from
requirements-bakeoff.txt). Every candidate gets the same serialized state (state.py) and the same question set
(questions.py); nothing is tuned. The hold-out stays locked: only `dev` or `test` can be scored here.

The wall time in run.json is incidental throughput on the dev machine, not the P2.07 latency benchmark.
"""
import datetime as dt
import json
import os
import platform
import sys
import time

from . import splits as S
from .candidates import by_id
from .fetch import fetch
from .questions import BINARY_PROMPTS, CHOICE_QUESTIONS, QUESTION_SET_VERSION, to_prediction
from .state import serialize
from .taxonomy import BINARY_TASKS

RESULTS = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "results")
YES_NO = {"yes": "the answer is yes", "no": "the answer is no"}


def predictions_path(cid, split):
    return os.path.join(RESULTS, cid, f"{split}.predictions.jsonl")


def run_path(cid, split):
    return os.path.join(RESULTS, cid, f"{split}.run.json")


# ---- adapters: render the neutral question set in each runtime's schema, return raw scores -----------------

class Gliner2:
    """gliner2 classification engine; every task is one head of a single schema (one forward pass per message).
    Category is a multi-label head (sigmoid per label), the other tasks single-label heads (softmax); the
    engine's per-label probabilities are taken as the scores, before its own decoding."""

    def __init__(self, path):
        from gliner2.classification.engine import Classifier
        from gliner2.classification.schema import ClassificationSchema
        self.model = Classifier.from_pretrained(path)
        self.schema = ClassificationSchema()
        for task, q in CHOICE_QUESTIONS.items():
            add = self.schema.multi if q["multi_label"] else self.schema.single
            add(task, dict(q["labels"]), instruction=q["prompt"])
        for task in BINARY_TASKS:
            self.schema.single(task, dict(YES_NO), instruction=BINARY_PROMPTS[task])

    def score(self, texts):
        out = []
        for res in self.model.batch_classify(texts, self.schema):
            raw = {task: dict(res.probabilities(task)) for task in CHOICE_QUESTIONS}
            for task in BINARY_TASKS:
                raw[task] = res.probabilities(task)["yes"]
            out.append(raw)
        return out


class Laya:
    """laya classic encoder (`vegaml=False`). Laya has no multi-label question type, so the multi-label
    category question becomes one yes/no (`noul`) question per label; choice tasks are `choice` questions."""

    def __init__(self, path):
        import laya
        self.agent = laya.load(path, vegaml=False, device="cpu")
        self.q = {}
        for label, desc in CHOICE_QUESTIONS["category"]["labels"].items():
            self.q[f"category.{label}"] = {"type": "noul", "instructions": f"Is this email about {desc}?"}
        for task in ("sender_type", "importance", "urgency"):
            q = CHOICE_QUESTIONS[task]
            self.q[task] = {"type": "choice", "instructions": q["prompt"], "criteria": dict(q["labels"])}
        for task in BINARY_TASKS:
            self.q[task] = {"type": "noul", "instructions": BINARY_PROMPTS[task]}

    def score(self, texts):
        out = []
        for res in self.agent.predict_batch(texts, self.q):
            ans = res["answers"]
            raw = {"category": {k.split(".", 1)[1]: ans[k]["noul"] for k in self.q if k.startswith("category.")}}
            for task in ("sender_type", "importance", "urgency"):
                raw[task] = dict(ans[task]["probabilities"])
            for task in BINARY_TASKS:
                raw[task] = ans[task]["noul"]
            out.append(raw)
        return out


class JevK5Lite:
    """jevk5 JevK5Lite: one encoder pass over every head's label markers. Label names only (the runtime takes
    no descriptions or prompts), so task names carry the question."""

    def __init__(self, path):
        from jevk5 import JevK5Lite as Model
        self.model = Model.from_pretrained(path, threads=int(os.environ.get("G06_THREADS") or os.cpu_count()))
        self.heads = {
            "email category": {"labels": list(CHOICE_QUESTIONS["category"]["labels"]), "multi_label": True},
            "sender type": list(CHOICE_QUESTIONS["sender_type"]["labels"]),
            "importance": list(CHOICE_QUESTIONS["importance"]["labels"]),
            "urgency": list(CHOICE_QUESTIONS["urgency"]["labels"]),
        }
        self.binary = {task: BINARY_PROMPTS[task] for task in BINARY_TASKS}
        for task, prompt in self.binary.items():
            self.heads[prompt] = ["yes", "no"]

    def score(self, texts):
        out = []
        for text in texts:
            res = self.model.classify(text, self.heads)
            raw = {"category": dict(res["email category"]["probabilities"]),
                   "sender_type": dict(res["sender type"]["probabilities"]),
                   "importance": dict(res["importance"]["probabilities"]),
                   "urgency": dict(res["urgency"]["probabilities"])}
            for task, prompt in self.binary.items():
                raw[task] = res[prompt]["probabilities"]["yes"]
            out.append(raw)
        return out


ADAPTERS = {"gliner25-multi-decide": Gliner2, "gliner25-decide": Gliner2, "laya-multilingual": Laya,
            "laya": Laya, "jevk5-lite": JevK5Lite}


def _versions():
    import importlib.metadata as md
    v = {}
    for pkg in ("torch", "transformers", "gliner2", "laya", "jevk5"):
        try:
            v[pkg] = md.version(pkg)
        except md.PackageNotFoundError:
            v[pkg] = None
    return v


def run(cid, split="test", batch=8):
    if split not in ("dev", "test"):
        raise ValueError("the bake-off scores dev or test only; the hold-out is for the final report (P2.08)")
    c = by_id(cid)
    path = fetch(cid)
    gold = S.load_split(split, "evaluate")
    import torch
    torch.manual_seed(0)
    if os.environ.get("G06_THREADS"):  # several candidates side by side on one machine
        torch.set_num_threads(int(os.environ["G06_THREADS"]))
    model = ADAPTERS[cid](path)
    texts = [serialize(r) for r in gold]
    preds, t0 = [], time.perf_counter()
    for i in range(0, len(texts), batch):
        for r, raw in zip(gold[i:i + batch], model.score(texts[i:i + batch])):
            preds.append(to_prediction(r["id"], raw))
        print(f"{cid}: {len(preds)}/{len(gold)}", file=sys.stderr, flush=True)
    wall = time.perf_counter() - t0
    os.makedirs(os.path.dirname(predictions_path(cid, split)), exist_ok=True)
    with open(predictions_path(cid, split), "w", encoding="utf-8") as f:
        for p in preds:
            f.write(json.dumps(round_scores(p), sort_keys=True, ensure_ascii=False) + "\n")
    record = {
        "candidate": cid, "repo": c["repo"], "revision": c["revision"], "weights_sha256": c["weights"],
        "split": split, "messages": len(gold), "question_set": QUESTION_SET_VERSION,
        "corpus": S.read_lock()["generator_version"], "mode": "zero-shot, no tuning",
        "runtime": _versions(), "python": platform.python_version(), "machine": platform.machine(),
        "cpu_threads": torch.get_num_threads(), "device": "cpu", "dtype": "float32",
        "wall_seconds": round(wall, 1), "seconds_per_message": round(wall / len(gold), 3),
        "throughput_note": "incidental, batch of %d on the Ubuntu dev machine; not the P2.07 latency benchmark" % batch,
        "date": dt.date.today().isoformat(),
    }
    with open(run_path(cid, split), "w", encoding="utf-8") as f:
        json.dump(record, f, indent=1, sort_keys=True)
        f.write("\n")
    return record


def round_scores(p):
    out = {}
    for k, v in p.items():
        if isinstance(v, dict):
            out[k] = {l: round(s, 6) for l, s in v.items()}
        elif isinstance(v, float):
            out[k] = round(v, 6)
        else:
            out[k] = v
    return out


if __name__ == "__main__":
    for cid in sys.argv[1:]:
        print(json.dumps(run(cid), indent=1))
