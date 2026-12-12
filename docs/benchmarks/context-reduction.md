# Context builder: relevant_text token reduction

> Last updated: 2026-12-12 — P13.01
> Source: blueprint §11.3 · Owner of: the measured `relevant_text` vs `clean_text` token reduction of the canonical context builder and its benchmark corpus

Related: [AI gateway — token-optimized representations](../architecture/ai-gateway.md#token-optimized-representations) ·
[performance budget](performance-budget.md)

**[TARGET]** ≥ 50 % fewer tokens for `relevant_text` than for `clean_text` on the benchmark, with measured information
loss. The result below is a measurement on a **synthetic** corpus; it is not a claim about real mailboxes. A
measurement on licensed/consented real mail waits for the evaluation data (manual item M15).

## Run (2026-12-12)

| Field | Value |
|---|---|
| Command | `cargo test -p ai-gateway --test context relevant_text_benchmark -- --nocapture` (part of K1/K2) |
| Build | dev/test profile, commit base `9ca42d8` + P13.01 |
| CPU / OS / power | Intel Xeon W-2295 / Linux 7.0 / default (irrelevant: the result is deterministic) |
| Network / cache / background | none (in-memory corpus) / n/a / parallel worktree builds |
| Tokenizer | `towhom-heuristic-1` (4 ASCII, 2 other or 1 CJK character per token, rounded up; provider-independent estimate) |
| Corpus | 28 messages built in `backend/crates/ai-gateway/tests/context.rs`: 20 English reply chains (quote depth 1–5; `>` quoting with RFC 3676 signatures, Outlook `From:/Sent:/Subject:` header blocks with mobile signatures), 3 Turkish replies (`… tarihinde … şunu yazdı:`), 1 forward of a long message, 4 messages without history |
| clean_text | 6329 tokens |
| relevant_text | 649 tokens |
| **Reduction** | **89.7 %** |
| Information loss | 48/48 planted author facts kept verbatim; for every message all visible characters missing from `relevant_text` are reported in `omissions` (quoted history, forwarded, signature) |

The test fails when the reduction drops below 50 % or an author fact or an unreported character is lost. The corpus is
quote-heavy by construction (reply chains), so the number says that segmentation removes history reliably, not how
much a real mailbox saves on average; messages without history save nothing (and lose nothing).
