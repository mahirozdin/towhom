-- SPDX-License-Identifier: AGPL-3.0-only
-- P8.25 — servers the user names for a per-server preset (Stalwart, Thundermail, Other; blueprint §7.2,
-- ADR-0009, docs/architecture/sync.md "Production connector"). `servers_enc` holds
-- `provider_presets::ManualSettings::to_stored` text (hosts, ports, TLS mode or the JMAP session URL; never a
-- credential, I-10), field-encrypted like `email_enc` because a private server name identifies its owner. NULL for
-- presets with fixed endpoints and for a well-known per-server preset that uses the address domain.
ALTER TABLE mailbox_accounts
    ADD COLUMN servers_enc bytea CHECK (towhom_is_field_ciphertext(servers_enc));
