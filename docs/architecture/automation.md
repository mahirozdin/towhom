# Automation and Send Safety

> Last updated: 2026-12-13 — P14.10
> Source: blueprint §12.1–12.3 · Owner of: draft-only MVP rule, post-MVP auto-send policy shape and execution order, send guardrails, automation audit

Related: [AI Gateway](ai-gateway.md) · [REST API](../api/rest.md) · [MCP server](../api/mcp.md) · [webhooks](../api/webhooks.md) · [ADR-0011 API contracts, scopes, approvals](../adr/0011-api-contracts-scopes-approvals.md)

## Decisions

- **[DECISION] MVP is draft-only.** Internal AI never sends, deletes, moves or archives on its own in MVP. (**I-08**; owner decision D-16, see [decisions](../reference/decisions.md).)
- **[DECISION] Post-MVP auto-send** is limited to a fixed template sent to allowlisted recipients under a deterministic policy, explicitly enabled per policy by the user (or by organization policy).
- The product is not a general-purpose agent. Every automation is email-scoped, user-defined and revocable.
- External agents acting through MCP/REST can create drafts within their grant. Sending, new recipients and destructive changes require a high-risk scope **and** per-action user approval in the Approval queue (UX-16, see [UX](../product/ux.md)) in MVP. (**I-08**; agents act only through ToWhom's own [MCP](../api/mcp.md)/[REST](../api/rest.md), **I-11**.)

| Capability | MVP | Post-MVP |
|---|---|---|
| Internal AI creates drafts | Yes | Yes |
| Internal AI sends / deletes / moves / archives on its own | Never | Only policy-bound auto-send (fixed template, allowlisted recipients) |
| External agent creates drafts within its grant | Yes | Yes |
| External agent sends, adds new recipients, makes destructive changes | High-risk scope **and** per-action approval (UX-16) | Not specified beyond the MVP rule; changing it requires an ADR |

<sub>Blueprint §12.1</sub>

## Policy shape and execution order (post-MVP auto-send)

The blueprint's auto-send shape below is post-MVP. The MVP subset is implemented (P14.10, [implementation](#implementation-p1410)): policies are managed through `/v1/automations` ([REST API](../api/rest.md#automation-policies)) with the draft-only v1 schema [`contracts/policy-schema/automation-policy.v1.schema.json`](../../contracts/policy-schema/automation-policy.v1.schema.json), where the send fields (`max_sends_per_*`) are not accepted and `send_mode` must be `draft_only`.

```json
{
  "policy_id": "pol_01",
  "enabled": true,
  "account_id": "acc_01",
  "trigger": {"type": "message.classified", "box": "support"},
  "conditions": {"sender_allowlist": ["example.org"], "exclude_bulk": true, "exclude_auto_submitted": true},
  "allowed_actions": ["draft", "reply_with_template"],
  "template_id": "tpl_ack_01",
  "send_mode": "auto_if_policy_passes",
  "max_sends_per_day": 10,
  "max_sends_per_thread": 1,
  "allow_new_recipients": false,
  "allow_attachments": false,
  "approval_required_for": ["payment", "legal_commitment", "credential", "sensitive_personal_data", "unknown_sender"],
  "expires_at": "2027-12-01T00:00:00Z",
  "budget_units_per_day": 1000
}
```

Execution order:

Trigger → scope/consent/organization policy → dedupe → fetch → classification → context → draft (template fill) → deterministic policy validator → approval if required → provider draft → submit → reconcile → audit.

- An approval token is bound to the exact draft hash, account, recipients, action and expiry; any change invalidates it. Implemented for agent sends in P14.03 ([approval queue](../api/rest.md#approval-queue)).
- Revocation and budget are re-checked immediately before sending.
- Dry-run preview and test mail are available before a policy is enabled.
- Every policy has a version, expiry, pause and kill switch.

Classification in this chain is the [decision engine](decision-engine.md) (no LLM, **I-05**); context comes from the [canonical context builder](ai-gateway.md); the trigger event type matches [webhook events](../api/webhooks.md).

<sub>Blueprint §12.2</sub>

## Guardrails

- Recipient allowlist, From/Reply-To validation, no new CC/BCC, no mailing lists unless explicitly allowed, external-domain and forwarding guard.
- Human confirmation for payment instructions, account changes, passwords/OTPs, legal or financial commitments, sensitive personal data, contracts and confidential attachments. Uncertain risk classification fails closed.
- Loop protection (RFC 3834): `Auto-Submitted`, list headers, own sender, bounces/DSNs, already-replied threads, rate budget; automated-to-automated replies off by default. No bulk unsolicited sending. Provider abuse limits always override app limits.
- Audit: actor, policy revision, source message IDs, model ID, outcome, approval reference, timestamp; never prompt or body (**I-06**). Revoking a grant blocks new work immediately; a sent email cannot be recalled.

Acceptance: E15 "Draft-only safety" in the [acceptance matrix](../quality/acceptance-matrix.md).

<sub>Blueprint §12.3</sub>

## Implementation (P14.10)

`service::automations` (REST: [automation policies](../api/rest.md#automation-policies)). Draft-only: nothing here sends, creates a provider draft or changes provider state; executing a policy on live triggers and auto-send are post-MVP (P19.03).

- **Definition (v1):** strict JSON (unknown or duplicate keys refused, at most 16 KiB), stored canonically with defaults filled. Saving refuses with `422 invalid_policy` and a code: `send_mode_not_allowed` (any send mode but `draft_only`, **I-08**), `new_recipients_not_allowed`, `attachments_not_allowed`, `loop_protection_required` (`exclude_auto_submitted` cannot be turned off), `guardrail_weakened` (`approval_required_for` must keep every category: payment, account change, credential, legal commitment, contract, sensitive personal data, confidential attachment, unknown sender), `sender_allowlist_required` / `invalid_sender` (exact addresses or exact domains, no wildcards), `expiry_in_past` / `expiry_too_far` (expiry required, at most 366 days ahead — an engineering bound), `template_required` / `template_unexpected`, `invalid_trigger` / `unknown_category` (taxonomy v1 categories), `limit_out_of_range`, `account_not_granted` (no draft-capable grant; same as unknown, **I-09**), `schema_violation`. `exclude_bulk: false` is the explicit opt-in for newsletter, promotion and social mail.
- **Version, expiry, pause, kill switch:** the server-owned `revision` (+1 on every change) is the policy version; a change names it (stale → `409`). A new definition returns the policy to `draft`; `enabled` re-checks the grant; past `expires_at` it reads `expired` and cannot be enabled until renewed; the kill switch sets `revoked` for good and cancels unfinished `automation_runs`. Every change is audited with actor, policy revision and request ID, never the definition.
- **Dry run (deterministic validator):** over the newest 200 live, non-draft messages of the account, oldest first; the first rule that blocks wins: trigger category is not the top category (`trigger_mismatch`), no current classification for a classified trigger (`unclassified`), answered (`already_replied`), no sender, own address (`own_sender`), not allowlisted, sender type automated or mixed (`automated_sender`) or unknown / unclassified / stale (`uncertain_sender`, fail closed), bulk category with `exclude_bulk`, finance / legal / security top category or `security_alert` / `phishing_suspected` (`needs_human`), then `max_drafts_per_thread` and `max_drafts_per_day` (UTC day) in arrival order. Header-level checks (`Auto-Submitted`, list headers, DSNs) need the raw headers and belong to execution (P19.03); the dry run uses the decision engine's sender type and categories. Output: IDs, times, codes and counts only (**I-06**); `would_send` is always 0.
- **Not yet:** test mail (it is a send; post-MVP with auto-send), trigger execution and run records (P19.03), organization-owned policies (`owner_scope`).
- Tests: `backend/crates/server-api/tests/automations.rs`, the automation cases of `backend/crates/server-api/tests/http.rs`, unit tests in `service::automations`.
