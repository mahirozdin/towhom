# SPDX-License-Identifier: AGPL-3.0-only
"""Taxonomy v1 as zero-shot questions, and model outputs → evaluator prediction records.

One neutral question set is given to every candidate (same label names, descriptions and prompts), so the
bake-off compares models, not prompt engineering. Nothing here is tuned on dev or test: the descriptions are
written from docs/product/smart-boxes.md and the taxonomy, before any candidate ran. Each runtime adapter in
bakeoff.py renders this set in its own schema format and hands back raw scores; `to_prediction` turns them into
the evaluator's record. No decision logic lives here: the evaluator applies its fixed 0.5 / arg-max rules.
"""
from .taxonomy import BINARY_TASKS, CATEGORIES, IMPORTANCE, SENDER_TYPES, SINGLE_LABEL_TASKS, URGENCY

QUESTION_SET_VERSION = "g06-questions-1"

CATEGORY_LABELS = {
    "personal": "private mail between friends or family",
    "business": "work mail between colleagues, clients or partners",
    "finance": "invoices, payments, bank statements, taxes or money",
    "security": "account security: sign-ins, passwords, verification codes, security alerts",
    "incident": "an outage, incident or system failure that needs attention",
    "receipt": "an order confirmation, receipt, shipping or delivery notice",
    "promotion": "advertising, a sale, a discount or a marketing offer",
    "newsletter": "a newsletter, digest or regular content subscription",
    "social": "notifications from a social network or community",
    "support": "a customer support ticket or help request",
    "legal": "contracts, legal notices, terms or compliance",
}
SENDER_TYPE_LABELS = {
    "human": "written personally by a person",
    "automated": "sent automatically by a system or a bulk mailing",
    "mixed": "an automated message that carries a person's own text",
    "unknown": "the sender cannot be told",
}
IMPORTANCE_LABELS = {
    "important": "the recipient should see this soon: it needs an action, a reply or carries critical news",
    "not_important": "routine or promotional mail that can wait or be skipped",
    "needs_review": "unclear whether it matters; the recipient should decide",
}
URGENCY_LABELS = {
    "low": "no time pressure",
    "normal": "should be handled in the usual course of days",
    "high": "time-critical: today or very soon",
}
BINARY_PROMPTS = {
    "action_required": "Does the recipient need to do something?",
    "reply_expected": "Does the sender expect a reply?",
    "deadline_present": "Does the message mention a deadline or due date?",
    "marketing": "Is this marketing or promotional mail?",
    "transactional": "Is this a transactional message about an order, account or payment?",
    "security_event": "Is this about an account security event?",
    "phishing_suspected": "Is this likely a phishing or scam attempt?",
}

# Choice / multi-label questions in taxonomy order. Binary tasks are yes/no questions.
CHOICE_QUESTIONS = {
    "category": {"labels": CATEGORY_LABELS, "multi_label": True,
                 "prompt": "Which categories describe this email? Several can apply."},
    "sender_type": {"labels": SENDER_TYPE_LABELS, "multi_label": False, "prompt": "Who sent this email?"},
    "importance": {"labels": IMPORTANCE_LABELS, "multi_label": False,
                   "prompt": "Should this email be shown as important?"},
    "urgency": {"labels": URGENCY_LABELS, "multi_label": False, "prompt": "How urgent is this email?"},
}

assert tuple(CATEGORY_LABELS) == CATEGORIES and tuple(SENDER_TYPE_LABELS) == SENDER_TYPES
assert tuple(IMPORTANCE_LABELS) == IMPORTANCE and tuple(URGENCY_LABELS) == URGENCY
assert tuple(BINARY_PROMPTS) == BINARY_TASKS


def _score(x):
    x = float(x)
    if x != x:  # NaN
        raise ValueError("NaN score")
    return min(1.0, max(0.0, x))


def to_prediction(msg_id, raw):
    """raw: {"category": {label: score}, "sender_type"|"importance"|"urgency": {label: score},
    binary task: P(yes)} → evaluator record. Missing labels score 0; unknown labels or tasks are an error,
    so an adapter that renamed a label fails loudly instead of silently scoring 0."""
    known = set(CHOICE_QUESTIONS) | set(BINARY_TASKS)
    extra = set(raw) - known
    if extra:
        raise ValueError(f"unknown task(s) {sorted(extra)}")
    pred = {"id": msg_id}
    for task, q in CHOICE_QUESTIONS.items():
        scores = raw.get(task) or {}
        bad = set(scores) - set(q["labels"])
        if bad:
            raise ValueError(f"{task}: unknown label(s) {sorted(bad)}")
        pred[task] = {label: _score(scores.get(label, 0.0)) for label in q["labels"]}
    for task in BINARY_TASKS:
        if task not in raw:
            raise ValueError(f"missing binary task {task}")
        pred[task] = _score(raw[task])
    assert set(SINGLE_LABEL_TASKS) <= set(pred)
    return pred
