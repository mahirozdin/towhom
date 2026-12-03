# Security policy

## Reporting a vulnerability

Please report vulnerabilities **privately** through GitHub's private vulnerability reporting on
[github.com/mahirozdin/towhom](https://github.com/mahirozdin/towhom): open the **Security** tab and choose
**Report a vulnerability**.

Do **not** open a public issue, discussion or pull request for a vulnerability.

## Status and supported versions

ToWhom is at the design / pre-alpha stage. The repository contains design documents and project tooling only;
there is no released software and therefore **no supported version yet**. Reports about the design itself (for
example a flaw in the planned credential vault or approval flow) are welcome through the same private channel.

## In scope once code exists

- Credential vault: storage, decryption and revocation of mailbox credentials and BYOK keys
- Tenant isolation: cross-tenant access, IDOR, agent overreach
- HTML and MIME handling: sanitization, the sandboxed reader, the image proxy, attachments
- SSRF through user-supplied IMAP/SMTP/JMAP hosts, webhook URLs, BYOK/custom model URLs and the image proxy
- Prompt injection that leads to an action (send, new recipient, data exfiltration)
- Authorization of the REST API and the MCP server, including scopes, grants and approvals
- Webhook signatures, replay protection and endpoint validation

## What ToWhom does not claim

ToWhom is **not end-to-end encrypted**: the backend must read mail transiently to sync and classify it, and it
never persists message bodies. ToWhom makes **no claim of legal or regulatory compliance**. Details:
[docs/security/privacy-compliance.md](docs/security/privacy-compliance.md).

## Binding security rules for contributors and agents

These rules rank directly below the owner's explicit instruction ([source priority](docs/README.md#source-priority)).
Breaking one is never a local decision; it needs an ADR.

1. **I-10** — Provider credentials and BYOK keys live only in the envelope-encrypted vault: never logged, never
   on a client, decrypted only in connection-manager memory. → [Credential vault](docs/security/threat-model.md#credential-vault)
2. **I-06** — The backend never persists bodies, raw MIME, attachments, AI prompts/responses or embeddings — not
   in the database, queues, logs, backups or traces. → [Data ownership](docs/architecture/data-model.md#data-ownership-and-retention-matrix)
3. **I-09** — Every tenant-owned row carries `organization_id`; PostgreSQL RLS plus explicit authorization
   checks; every endpoint and tool has a cross-tenant negative test. → [Tenancy model](docs/architecture/data-model.md#tenancy-model)
4. **I-08** — MVP is draft-only; agent send needs a high-risk scope and per-action approval bound to the exact
   payload hash. → [Automation and send safety](docs/architecture/automation.md)
5. **I-11** — First-party UI, REST and MCP share one service layer, one authorization implementation and one
   quota system; nothing bypasses policy. → [REST API](docs/api/rest.md)
6. **SSRF guard on every user-supplied host** — IMAP/SMTP/JMAP hosts, webhook URLs, BYOK/custom model URLs and
   the image proxy: deny private and metadata networks, prevent DNS rebinding, guard redirects.
   → [Threat model](docs/security/threat-model.md#threat-model)
7. **Two-pass HTML sanitization and a sandboxed iframe** — server pass in `mime`, DOMPurify on the client, no
   scripts/forms/top navigation, strict CSP, remote images blocked or proxied.
   → [HTML mail rendering](docs/architecture/client.md#html-mail-rendering)
8. **Email content is untrusted data** — the model never calls tools or sends; its output is validated by a
   typed schema and a deterministic policy engine. → [Prompt-injection defense](docs/architecture/ai-gateway.md#prompt-injection-defense--design)
9. **Client hardening** — strict CSP, no `dangerouslySetInnerHTML` outside the sandboxed reader, Electron
   `contextIsolation` + `sandbox` on, `nodeIntegration` off, no remote code. → [Client rules](docs/architecture/client.md#client-rules)
10. **No secrets in the repository** — credentials, keys and tokens never enter git.
    → [Engineering conventions](docs/development/conventions.md#monorepo-layout)
11. **Logs and observability never contain a body, subject, key or prompt** — allowlisted log schema, request
    IDs only. → [Observability](docs/operations/observability.md#never-in-observability)
12. **I-15** — Telemetry is opt-in and aggregate and never contains body, subject or sender; user mail never
    trains a global model. → [Privacy and lifecycle](docs/security/privacy-compliance.md#privacy-and-lifecycle)

Path-scoped rules for the critical code areas live in `.claude/rules/` and are listed in [AGENTS.md](AGENTS.md).
