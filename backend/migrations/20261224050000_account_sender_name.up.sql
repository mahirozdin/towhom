-- SPDX-License-Identifier: AGPL-3.0-only
-- P21.07 — the name recipients see for mail from an account (ADR-0027, docs/architecture/data-model.md). Personal data,
-- so field-encrypted like `email_enc` (context `mailbox_accounts.sender_name_enc` + row id). NULL = no name: `From` is
-- the bare address. It goes with the account row.
ALTER TABLE mailbox_accounts
    ADD COLUMN sender_name_enc bytea CHECK (towhom_is_field_ciphertext(sender_name_enc));
