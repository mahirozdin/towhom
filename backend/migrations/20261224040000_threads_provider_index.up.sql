-- SPDX-License-Identifier: AGPL-3.0-only
-- P20.07 — the thread of a message whose provider names it (Gmail `X-GM-THRID`, JMAP `threadId`) is looked up by
-- index. Without it every new message read all threads of its account, so the page commits of a first sync grew with the
-- mailbox until one outlasted the account lease it holds.
-- Index plan: the live thread of one provider thread id, per account.
CREATE INDEX threads_account_provider_idx ON threads (mailbox_account_id, provider_thread_id)
    WHERE provider_thread_id IS NOT NULL AND deleted_at IS NULL;
