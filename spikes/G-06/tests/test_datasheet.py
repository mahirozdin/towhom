# SPDX-License-Identifier: AGPL-3.0-only
"""The datasheet's generated composition tables match the corpus (drift check)."""
import os
import re

from g06 import splits as S
from g06.__main__ import stats_markdown
from g06.generate import generate

HERE = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def test_datasheet_stats_match_the_corpus():
    with open(os.path.join(HERE, "DATASHEET.md"), encoding="utf-8") as f:
        text = f.read()
    m = re.search(r"<!-- stats:start -->\n(.*?)\n<!-- stats:end -->", text, re.S)
    assert m, "stats markers missing"
    assert m.group(1).strip() == stats_markdown(S.assign(generate())).strip()


def test_datasheet_names_the_seed_and_generator():
    with open(os.path.join(HERE, "DATASHEET.md"), encoding="utf-8") as f:
        text = f.read()
    lock = S.read_lock()
    assert lock["generator_version"] in text and str(lock["seed"]) in text
