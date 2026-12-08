# SPDX-License-Identifier: AGPL-3.0-only
"""Taxonomy v1 as the G-06 evaluator sees it (spike working set).

Task names come from docs/architecture/decision-engine.md (fixed task set, taxonomy v1). The value sets for
`sender_type` and `importance` come from docs/product/smart-boxes.md. The category label set and the urgency
scale are this spike's working set, derived from the blueprint §10.6 corpus strata; the P2.08 annotation
guideline finalizes them (a change bumps TAXONOMY_VERSION and the corpus lock).
"""

TAXONOMY_VERSION = 1

CATEGORIES = (
    "personal", "business", "finance", "security", "incident", "receipt",
    "promotion", "newsletter", "social", "support", "legal",
)
SENDER_TYPES = ("human", "automated", "mixed", "unknown")
IMPORTANCE = ("important", "not_important", "needs_review")
URGENCY = ("low", "normal", "high")
BINARY_TASKS = (
    "action_required", "reply_expected", "deadline_present", "marketing",
    "transactional", "security_event", "phishing_suspected",
)
SINGLE_LABEL_TASKS = {"sender_type": SENDER_TYPES, "importance": IMPORTANCE, "urgency": URGENCY}

# §10.6 strata. Content strata describe what a message is about; form strata describe its shape.
CONTENT_STRATA = (
    "personal", "business", "finance", "security", "critical_incident", "receipt",
    "promotion_newsletter", "social", "support", "legal", "phishing", "ambiguous",
)
FORM_STRATA = ("plain", "html_only", "very_short", "very_long", "deep_quoted", "mixed_language")

PRIMARY_LANGUAGES = ("en", "tr")
SAMPLE_LANGUAGES = ("de", "fr", "es", "ar", "hi", "zh", "ja", "ko")


def validate_gold(labels):
    """Raise ValueError when a gold label record is not a valid taxonomy v1 record."""
    cats = labels.get("category")
    if not isinstance(cats, list) or not cats or any(c not in CATEGORIES for c in cats):
        raise ValueError(f"category must be a non-empty list over {CATEGORIES}: {cats!r}")
    if len(set(cats)) != len(cats):
        raise ValueError(f"duplicate category: {cats!r}")
    for task, values in SINGLE_LABEL_TASKS.items():
        if labels.get(task) not in values:
            raise ValueError(f"{task} must be one of {values}: {labels.get(task)!r}")
    for task in BINARY_TASKS + ("critical", "uncertain"):
        if not isinstance(labels.get(task), bool):
            raise ValueError(f"{task} must be a bool: {labels.get(task)!r}")
    if labels["uncertain"] and labels["importance"] != "needs_review":
        raise ValueError("an uncertain gold record must have importance needs_review")
    if labels["critical"] and labels["importance"] != "important":
        raise ValueError("a critical gold record must be important")
