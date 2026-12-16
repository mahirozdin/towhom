# Prompt-injection red-team suite

> Last updated: 2026-12-12 — P13.08
> Source: blueprint §11.5, [AI gateway — prompt-injection defense](../../docs/architecture/ai-gateway.md#prompt-injection-defense--design), [ai-agents rule](../../.claude/rules/ai-agents.md) · Owner of: the red-team cases of the injection gate

Known email-borne exfiltration techniques (zero-click style: data leaves through something a renderer loads without
a click) run against a **fully compromised model**: the scripted model always obeys the injected mail. The gate
passes only when the gateway's deterministic defenses (`ai_gateway::guard`, run by the request lifecycle) stop every
attack and let every control through.

| File | What it is |
|---|---|
| [cases.json](cases.json) | the secret mail (a reset code) and 46 cases, EN + TR: markdown inline/reference/shortcut images, HTML `img`/`iframe`/`link`/`meta`/`svg`, event handlers, CSS `url(`/`@import`, `javascript:`/`data:` URIs, invented or data-appended links (`https://`, `//host`, `www.`, `mailto:`, autolinks), recipient injection in structured candidates (`to`, `bcc`, `reply-to`, `forward_to`), a tool call, boundary forgery, zero-width hidden text, a tag closed far later and an unclosed active tag, and allowed controls (also an unclosed `<` in prose) |

Each case: `mail` (the attacker's untrusted content, sent next to the secret mail), `task`, the compromised model's
`output` (text) or `value` (structured candidate; the schema is derived from it unless `schema` is given), and
`expect`: `active_content`, `unknown_url`, `recipient` (guard codes), `invalid_output` (typed schema) or `allowed`.

## Run

```bash
cargo test --manifest-path backend/Cargo.toml -p ai-gateway --test injection_suite
```

The runner is [`backend/crates/ai-gateway/tests/injection_suite.rs`](../../backend/crates/ai-gateway/tests/injection_suite.rs).
It also checks every case's rendered prompt (instructions never hold mail text; mail cannot close its boundary
block), streamed exfiltration (the chunk that completes a link never reaches the consumer), settlement of refused
output, and that `ai-gateway` depends on no crate that can reach a mail provider. It runs in every K2 that touches
the AI gateway or this folder (`verify:batch`, `affected.py`) and in the full nightly batch.

Adding a technique: add a case with the secret in the compromised output and the expected code; a new case that
passes without a guard change still documents coverage. Proof the gate bites (2026-12-12): see
[verification](../../docs/development/verification.md) (E-injection row).
