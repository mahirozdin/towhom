# Automation and Send Safety

> Last updated: 2026-12-03 — P0.02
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

Post-MVP only. Policies are managed through `GET/POST /v1/automations` ([REST API](../api/rest.md)); the schema belongs in `contracts/policy-schema/`.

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
