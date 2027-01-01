# Privacy and compliance

> Last updated: 2026-12-30 — P25.04, P25.03, P17.03, P12.11, P10.08
> Source: blueprint §14.4–14.5 · Owner of: provider/platform compliance stance, privacy policy content, consent, encryption claims, no-training and telemetry rules

## Provider and platform compliance

- **[DECISION] No external legal opinion is commissioned.** Provider terms, data-protection law (GDPR/KVKK)
  and AI-vendor terms are handled by the owner; residual risk is **[RISK-ACCEPTED]**
  ([risk register](../reference/risks.md); owner decision D-12 in the [decision log](../reference/decisions.md)).
  This blueprint makes no claim of legal compliance. ToWhom's documentation therefore makes no compliance
  claims either.
- ToWhom does not use Google's REST APIs or a verified Google OAuth client in MVP
  ([provider authentication](../architecture/providers.md)); Gmail access is IMAP with app passwords. If the
  optional Google OAuth track is ever started, Google's API user-data policies, verification and annual
  security assessment become hard gates for that track.
- Microsoft: Entra app registration is a gate for Microsoft presets
  ([provider authentication](../architecture/providers.md); gate G-08 in the
  [implementation plan](../reference/implementation-plan.md)).
- App Store and Play policies are enforced by the stores and are therefore real gates: privacy declarations,
  account deletion in-app, purchase rules per region, and for the Capacitor shell the store's
  minimum-functionality expectations for apps built on web views (gate G-09 in the
  [implementation plan](../reference/implementation-plan.md)).

<sub>Blueprint §14.4</sub>

## Privacy and lifecycle

### Privacy policy and consent

- Clear privacy policy covering: provider is the source of truth, transient processing, stored metadata,
  AI vendors and regions, model-provider retention, telemetry, deletion and export.
- Granular, versioned consent for: core sync, AI, BYOK key storage, external agents, notification previews
  (purpose `notification_previews`, recorded append-only, newest wins, default off; P10.08).

### Encryption claims

- Encryption in transit and at rest.
- **Not end-to-end encrypted:** the backend must read mail transiently (it never persists bodies — invariant
  **I-06**). Never advertise E2EE.
- A user who does not trust the managed operator self-hosts ([deployment](../self-hosting/deployment.md)).

### No training, no ads, no data sale

- No training on customer content, no ads, no data sale.
- Telemetry is aggregate and opt-in, without body, subject or sender (invariant **I-15**).
- Managed-AI vendors are used only under no-training terms verified per model and region; for BYOK the UI
  states that the user's own vendor terms apply ([AI Gateway](../architecture/ai-gateway.md)).

### Export and deletion (P12.11)

- Settings offers "Download my data" (`POST /v1/privacy/export`: what ToWhom stores about the member, never a body,
  credential or key) and "Delete my account" (`DELETE /v1/me`, step-up): the screen states the rule first — erased
  within 30 days, billing records kept for their legal period and the security log for its retention period, mail
  untouched at the provider — and the request signs the member out on every device.
- **Own folders (P25.03).** A folder name and a filter are what the user typed: names, addresses, domains and words. They and
  the history of changes are field-encrypted, in no log, event or error text, and visible to nobody else, also not to
  members of the same mailbox or to agents. The export holds them in plain text, and messages placed by hand as IDs; the
  recorded request keys are two hashes and are not exported. The history is kept for 90 days (the operator can change that);
  then a change can no longer be undone and what it said about senders and messages is deleted (P25.04). All four tables are erased with the account, and
  when a member leaves or is removed from a team, that team's rows in the same transaction as the removal; a new invitation
  brings nothing back.
- From the request on the account is pending deletion: no token works and a new sign-in is refused; the erase
  runner (P17.03) completes it within the 30 days. A personal or single-member team organization is erased whole,
  other organizations only lose the membership; the owner of a team that still has other members is refused until
  they remove them (KR44, [ADR-0015](../adr/0015-retention-deletion-backup-region.md)). Erased: memberships,
  sessions, devices, BYOK keys, consent records, per-member metadata and the sign-in identity; kept: billing records
  and the audit trail ([data model](../architecture/data-model.md#retention-defaults)).

Retention numbers and deletion behaviour are owned by the [data model](../architecture/data-model.md).

<sub>Blueprint §14.5</sub>
