# SPDX-License-Identifier: AGPL-3.0-only
"""P2.06 license and provenance audit of the blueprint §10.2 candidates (data, checked by tests).

Facts come from each model's Hugging Face card and repository metadata at the pinned revision, read on
2026-12-08 (model cards are third-party claims: recorded as `card_claims`, never as our measurements). The
policy columns apply ADR-0008 (open weights, redistribution rights compatible with AGPL-3.0-only, documented
provenance), ADR-0014 (permissive licenses only) and invariant I-05 (one small decision model, no LLM).

`bakeoff` says whether the candidate is scored zero-shot in this task; a candidate that is not scored carries
the reason. `weights` pins the SHA-256 of every weight file the bake-off loads (checked after download).
"""
AUDIT_DATE = "2026-12-08"
PERMISSIVE = ("Apache-2.0", "MIT", "BSD-3-Clause")

# Blueprint §10.2 rows; every row must be covered by at least one candidate below.
BLUEPRINT_ROWS = ("gliner2.5-multi-decide", "gliner2.5-decide", "laya-jev-style", "own-fine-tune")

CANDIDATES = [
    {
        "id": "gliner25-multi-decide",
        "row": "gliner2.5-multi-decide",
        "repo": "fastino/GLiNER2.5-multi-Decide",
        "revision": "36e46e4c94b7307e8bd59b23b6dfa36519a23269",
        "weights_license": "Apache-2.0",
        "license_evidence": "card metadata `license: apache-2.0` and Details section; no LICENSE file in the repo",
        "base": [("fastino/gliner2.5-multi-v1", "Apache-2.0"), ("mDeBERTa-v3-base encoder", "MIT")],
        "architecture": "encoder",
        "params": "287M (card)",
        "languages": "multilingual (card: `multilingual`, `en`; no per-language list or Turkish result)",
        "training_data": "not published (card names no dataset; paper arXiv:2507.18546 describes GLiNER2, not this fine-tune)",
        "data_flags": ["training data undisclosed"],
        "runtime": ("gliner2", "2.2.0", "Apache-2.0"),
        "i05": "decision encoder, label-conditioned scoring, no generated tokens",
        "verdict": "eligible",
        "bakeoff": "zero-shot",
        "weights": {"model.safetensors": "9efe0f88c99f2aa794452e9559dc60e98d60d9fa2bf1b60cf2710411b6da5b4e"},
        "card_claims": "56.7 % exact match on fastino/fast-decisions (English suite, Fastino's own benchmark)",
    },
    {
        "id": "gliner25-decide",
        "row": "gliner2.5-decide",
        "repo": "fastino/GLiNER2.5-Decide",
        "revision": "9d1bfb848cd16d93ee56ccbc59cd92bf0f284d90",
        "weights_license": "Apache-2.0",
        "license_evidence": "card metadata `license: apache-2.0` and Details section; no LICENSE file in the repo",
        "base": [("fastino/gliner2-large-v1", "Apache-2.0"), ("DeBERTa-v3-large encoder", "MIT")],
        "architecture": "encoder",
        "params": "340M (card)",
        "languages": "English only (card)",
        "training_data": "not published",
        "data_flags": ["training data undisclosed", "English only by design"],
        "runtime": ("gliner2", "2.2.0", "Apache-2.0"),
        "i05": "decision encoder, label-conditioned scoring, no generated tokens",
        "verdict": "eligible",
        "bakeoff": "zero-shot",
        "weights": {"model.safetensors": "40a5a23ff860dc3dff426cecd1048cacdd29c648c96db209dad818e9686dc997"},
        "card_claims": "60.2 % exact match on fastino/fast-decisions (English suite, Fastino's own benchmark)",
    },
    {
        "id": "laya-multilingual",
        "row": "laya-jev-style",
        "repo": "convaiinnovations/laya-multilingual",
        "revision": "d271d5625fc09acfb6e28398584275fdbec9134f",
        "weights_license": "Apache-2.0",
        "license_evidence": "card metadata and Licence note (`weights and the laya package are Apache 2.0`)",
        "base": [("mmBERT-base encoder (jhu-clsp/mmBERT-base)", "MIT")],
        "architecture": "encoder",
        "params": "322M (card)",
        "languages": "51 listed, Turkish included (card)",
        "training_data": "not published (card describes the RLCD objective, not the data)",
        "data_flags": ["training data undisclosed", "ships uncalibrated (card)"],
        "runtime": ("laya", "0.5.13", "Apache-2.0"),
        "i05": "classic encoder checkpoint only (`vegaml=False`); laya's default 0.5 engine reads with a frozen LLM and is excluded",
        "verdict": "eligible",
        "bakeoff": "zero-shot",
        "weights": {"model.safetensors": "9d628fd971b700382ac6f65920a86f149777b2e748e0c955fb3b19695aa8f204"},
        "card_claims": "MASSIVE 51-language intent macro accuracy 0.366, Turkish 0.437 (card)",
    },
    {
        "id": "laya",
        "row": "laya-jev-style",
        "repo": "convaiinnovations/laya",
        "revision": "ed6524f5ce8961e6b8dbd25004fa9b8ac8e80ec5",
        "weights_license": "Apache-2.0",
        "license_evidence": "card metadata and Licence note",
        "base": [("ModernBERT-large encoder", "Apache-2.0")],
        "architecture": "encoder",
        "params": "421M (card)",
        "languages": "English (card: collapses outside English while staying confident)",
        "training_data": "not published",
        "data_flags": ["training data undisclosed", "English only", "ships over-confident (card)"],
        "runtime": ("laya", "0.5.13", "Apache-2.0"),
        "i05": "classic encoder checkpoint only (`vegaml=False`)",
        "verdict": "eligible",
        "bakeoff": "not run: English-only checkpoint of the Laya family (scored through laya-multilingual, the "
                   "one that can meet the Turkish gate); its run on the shared CPU (22 question sequences per "
                   "message, 421M) projected to about 4 h, so it is deferred to the P2.08 re-run",
        "weights": {"model.safetensors": "891102d372688fc2a094dac56a384bc537b87c63f21f9f3dac0be2b7cbc8d86c"},
        "card_claims": "typed-decisions 0.766 routed (card)",
    },
    {
        "id": "jevk5-lite",
        "row": "laya-jev-style",
        "repo": "alibiserikbay/JevK5-Lite",
        "revision": "315ee211f828a899161477c534cea23e84ba3568",
        "weights_license": "Apache-2.0",
        "license_evidence": "card metadata and NOTICE file; base microsoft/deberta-v3-large is MIT",
        "base": [("microsoft/deberta-v3-large", "MIT")],
        "architecture": "encoder",
        "params": "437M (card)",
        "languages": "English only (card)",
        "training_data": "published: 189,026 public train-split rows + 20,822 synthetic documents written by GPT-6 Luna (card)",
        "data_flags": [
            "share-alike training data (DBpedia-14 CC BY-SA 3.0, Schema-Guided Dialogue CC BY-SA 4.0, Bitext CDLA-Sharing 1.0)",
            "synthetic data generated through OpenAI's API, subject to OpenAI's terms (card)",
            "English only", "preview (card)",
        ],
        "runtime": ("jevk5", "0.3.3", "Apache-2.0"),
        "i05": "decision encoder, one pass over label markers, no generated tokens",
        "verdict": "eligible_with_flags",
        "bakeoff": "zero-shot",
        "weights": {"model.safetensors": "152b56535b93874f3404ce421c86c88e0e064b4f321a7e41c709357843f714de",
                    "scorer.safetensors": "1ca3c4f5f2e88b87a9951055f567fd9e64258e027d0ecd5d9b375e49399ee98d"},
        "card_claims": "better calibrated than GLiNER2.5-Decide on six single-label public sets (card)",
    },
    {
        "id": "jevk5",
        "row": "laya-jev-style",
        "repo": "alibiserikbay/JevK5",
        "revision": "c4f7fdb3aeab5582336406e78d3bef11bf98833d",
        "weights_license": "Apache-2.0",
        "license_evidence": "card metadata; base Qwen/Qwen3.5-4B",
        "base": [("Qwen/Qwen3.5-4B", "Apache-2.0")],
        "architecture": "decoder-llm",
        "params": "4B (Qwen3.5-4B + merged LoRA)",
        "languages": "English (card)",
        "training_data": "published: teacher questions from Qwen3.6-27B and GPT-6 Luna + 30,052 public train-split items (card)",
        "data_flags": ["teacher outputs from a closed model (GPT-6 Luna)"],
        "runtime": ("jevk5", "0.3.3", "Apache-2.0"),
        "i05": "a 4B decoder language model read out as option probabilities: an LLM, not a small decision model",
        "verdict": "excluded",
        "bakeoff": "not run: excluded by I-05 / blueprint §10.1 (no LLM in the classification path); "
                   "the JevK5-2B and -9B variants share the decoder base and the same exclusion",
        "weights": {},
        "card_claims": "",
    },
    {
        "id": "mmbert-base",
        "row": "own-fine-tune",
        "repo": "jhu-clsp/mmBERT-base",
        "revision": "c5955035435e2bf121cde7f3c8863ef52ff35d82",
        "weights_license": "MIT",
        "license_evidence": "card metadata `license: mit`; paper arXiv:2509.06888 documents the pre-training data",
        "base": [],
        "architecture": "encoder",
        "params": "307M (card)",
        "languages": "1,800+ pre-training languages, Turkish included",
        "training_data": "published pre-training mixture (paper)",
        "data_flags": [],
        "runtime": ("transformers", "5.27.0", "Apache-2.0"),
        "i05": "plain encoder; needs a fine-tuned classification head",
        "verdict": "eligible",
        "bakeoff": "not run: a base encoder has no zero-shot head; the fine-tune dry run is P2.08 (pending M15)",
        "weights": {},
        "card_claims": "",
    },
]


def by_id(cid):
    for c in CANDIDATES:
        if c["id"] == cid:
            return c
    raise KeyError(cid)


def benchmarked():
    return [c for c in CANDIDATES if c["bakeoff"] == "zero-shot"]
