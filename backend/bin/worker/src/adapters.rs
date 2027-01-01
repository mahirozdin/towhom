// SPDX-License-Identifier: AGPL-3.0-only
//! The worker's [`MailboxAdapter`] over the IMAP and JMAP adapters (P8.22; docs/architecture/sync.md "Sync worker
//! wiring").
//!
//! [`provider_imap::ImapAdapter`] and [`provider_jmap::JmapAdapter`] implement the canonical
//! [`ProviderAdapter`]; this module adds the worker's port around them (mailbox enumeration as [`RemoteFolder`]s,
//! the folder map, IDLE / EventSource notices) and [`AnyAdapter`], the one adapter type the production connector
//! returns for either protocol, with the preset's refinement of the reported capabilities (auth methods, sent
//! copy, message bound).

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

use domain::id::{FolderId, OperationId};
use egress::Resolve;
use provider_core::{
    AccountRef, Capabilities, ChangePage, CommandOutcome, DraftMessage, FetchFields,
    MessagePayload, OpaqueCursor, Progress, ProviderAdapter, ProviderCommand, ProviderDraftRef,
    ProviderError, ProviderKey, ProviderQuery, ProviderRef, SearchPage, SnapshotPage,
    SubmissionOutcome,
};
use provider_imap::{ImapAdapter, LoginSource, SpecialUse};
use provider_jmap::JmapAdapter;
use provider_presets::PresetId;
use provider_sync::folders::{FolderMap, FolderRole, RemoteFolder};

use crate::connector::MailboxAdapter;

/// The folder role of an IMAP special use (INBOX by name).
pub fn imap_role(name: &str, special: Option<SpecialUse>) -> Option<FolderRole> {
    if name.eq_ignore_ascii_case("INBOX") {
        return Some(FolderRole::Inbox);
    }
    special.map(|s| match s {
        SpecialUse::All => FolderRole::All,
        SpecialUse::Archive => FolderRole::Archive,
        SpecialUse::Drafts => FolderRole::Drafts,
        SpecialUse::Flagged => FolderRole::Flagged,
        SpecialUse::Junk => FolderRole::Junk,
        SpecialUse::Sent => FolderRole::Sent,
        SpecialUse::Trash => FolderRole::Trash,
        SpecialUse::Important => FolderRole::Important,
    })
}

/// The IMAP special use of a stored folder role ([`imap_role`] backwards; INBOX has none).
pub fn special_use(role: FolderRole) -> Option<SpecialUse> {
    Some(match role {
        FolderRole::Inbox => return None,
        FolderRole::All => SpecialUse::All,
        FolderRole::Archive => SpecialUse::Archive,
        FolderRole::Drafts => SpecialUse::Drafts,
        FolderRole::Flagged => SpecialUse::Flagged,
        FolderRole::Junk => SpecialUse::Junk,
        FolderRole::Sent => SpecialUse::Sent,
        FolderRole::Trash => SpecialUse::Trash,
        FolderRole::Important => SpecialUse::Important,
    })
}

impl<R: Resolve + 'static, L: LoginSource + 'static> MailboxAdapter for ImapAdapter<R, L> {
    async fn list_folders(&self, account: &AccountRef) -> Result<Vec<RemoteFolder>, ProviderError> {
        Ok(ImapAdapter::list_folders(self, account)
            .await?
            .into_iter()
            .map(|m| RemoteFolder {
                role: imap_role(m.id.as_str(), m.special_use),
                provider_id: m.id,
                name: m.name,
                path: m.path,
                parent: None,
                uidvalidity: None,
            })
            .collect())
    }

    fn use_folder_map(&self, map: &FolderMap) {
        ImapAdapter::use_folder_map(self, map.iter());
    }

    fn use_stored_folders(&self, map: &FolderMap, roles: &BTreeMap<String, FolderRole>) {
        ImapAdapter::use_stored_folders(
            self,
            map.iter().map(|(name, folder)| {
                (name, folder, roles.get(name).copied().and_then(special_use))
            }),
        );
    }

    async fn check_connection(&self) -> Result<(), ProviderError> {
        ImapAdapter::check_connection(self).await
    }

    async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        ImapAdapter::wait_for_change(self, max).await
    }

    fn watch_closely(&self, on: bool) {
        ImapAdapter::watch_closely(self, on);
    }

    fn end_wait(&self) {
        ImapAdapter::end_wait(self);
    }

    fn commanding(&self) -> bool {
        ImapAdapter::commanding(self)
    }

    fn throttled_until(&self) -> Option<Instant> {
        ImapAdapter::throttled_until(self)
    }

    fn progress(&self) -> Progress {
        ImapAdapter::progress(self)
    }
}

impl<R: Resolve + 'static> MailboxAdapter for JmapAdapter<R> {
    async fn list_folders(&self, account: &AccountRef) -> Result<Vec<RemoteFolder>, ProviderError> {
        Ok(JmapAdapter::list_folders(self, account)
            .await?
            .into_iter()
            .map(|m| RemoteFolder {
                role: m.role.as_deref().and_then(FolderRole::parse),
                provider_id: m.id,
                name: m.name,
                path: m.path,
                parent: m.parent,
                uidvalidity: None,
            })
            .collect())
    }

    fn use_folder_map(&self, map: &FolderMap) {
        JmapAdapter::use_folder_map(self, map.iter());
    }

    fn use_stored_folders(&self, map: &FolderMap, roles: &BTreeMap<String, FolderRole>) {
        JmapAdapter::use_stored_folders(
            self,
            map.iter(),
            roles.iter().map(|(id, role)| (role.code(), id.as_str())),
        );
    }

    async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        JmapAdapter::wait_for_change(self, max).await
    }

    fn progress(&self) -> Progress {
        self.client().progress()
    }
}

/// The adapter of one production account: IMAP + SMTP or JMAP.
#[derive(Debug)]
pub enum Protocol<R: Resolve, L> {
    /// IMAP + SMTP submission.
    Imap(Box<ImapAdapter<R, L>>),
    /// JMAP.
    Jmap(Box<JmapAdapter<R>>),
}

/// An account's adapter with its preset (the preset refines the reported capabilities).
#[derive(Debug)]
pub struct AnyAdapter<R: Resolve, L> {
    /// The protocol adapter.
    pub inner: Protocol<R, L>,
    /// The account's preset.
    pub preset: Option<PresetId>,
}

macro_rules! delegate {
    ($self:ident, $a:ident => $call:expr) => {
        match &$self.inner {
            Protocol::Imap($a) => $call.await,
            Protocol::Jmap($a) => $call.await,
        }
    };
}

impl<R: Resolve + 'static, L: LoginSource + 'static> ProviderAdapter for AnyAdapter<R, L> {
    async fn capabilities(&self, account: &AccountRef) -> provider_core::Result<Capabilities> {
        let caps = delegate!(self, a => a.capabilities(account))?;
        Ok(match self.preset {
            Some(p) => p.preset().refine(caps),
            None => caps,
        })
    }

    async fn bootstrap(
        &self,
        account: &AccountRef,
        page: Option<OpaqueCursor>,
    ) -> provider_core::Result<SnapshotPage> {
        delegate!(self, a => a.bootstrap(account, page))
    }

    async fn changes(
        &self,
        account: &AccountRef,
        cursor: OpaqueCursor,
    ) -> provider_core::Result<ChangePage> {
        delegate!(self, a => a.changes(account, cursor))
    }

    async fn fetch_message(
        &self,
        message: &ProviderRef,
        fields: FetchFields,
    ) -> provider_core::Result<MessagePayload> {
        delegate!(self, a => a.fetch_message(message, fields))
    }

    async fn fetch_headers(
        &self,
        messages: &[ProviderRef],
    ) -> provider_core::Result<Vec<Option<MessagePayload>>> {
        delegate!(self, a => a.fetch_headers(messages))
    }

    async fn search(
        &self,
        account: &AccountRef,
        query: ProviderQuery,
    ) -> provider_core::Result<SearchPage> {
        delegate!(self, a => a.search(account, query))
    }

    async fn apply(&self, command: &ProviderCommand) -> provider_core::Result<CommandOutcome> {
        delegate!(self, a => a.apply(command))
    }

    async fn save_draft(
        &self,
        account: &AccountRef,
        draft: &DraftMessage,
        replaces: Option<&ProviderKey>,
    ) -> provider_core::Result<ProviderKey> {
        delegate!(self, a => a.save_draft(account, draft, replaces))
    }

    async fn submit(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
    ) -> provider_core::Result<SubmissionOutcome> {
        delegate!(self, a => a.submit(draft, key))
    }

    async fn submit_telling(
        &self,
        draft: &ProviderDraftRef,
        key: OperationId,
        accepted: &(dyn Fn() + Send + Sync),
    ) -> provider_core::Result<SubmissionOutcome> {
        delegate!(self, a => a.submit_telling(draft, key, accepted))
    }

    async fn message_limit(&self, account: &AccountRef) -> provider_core::Result<Option<u64>> {
        delegate!(self, a => a.message_limit(account))
    }

    async fn outgoing_message_id(
        &self,
        account: &AccountRef,
        operation: OperationId,
        draft_headers: &[u8],
        draft_id: &str,
    ) -> provider_core::Result<String> {
        delegate!(self, a => a.outgoing_message_id(account, operation, draft_headers, draft_id))
    }

    async fn remove_draft(
        &self,
        draft: &ProviderDraftRef,
        message_id: &str,
    ) -> provider_core::Result<()> {
        delegate!(self, a => a.remove_draft(draft, message_id))
    }

    async fn file_sent_copy(
        &self,
        draft: &ProviderDraftRef,
        operation: OperationId,
    ) -> provider_core::Result<()> {
        delegate!(self, a => a.file_sent_copy(draft, operation))
    }

    async fn find_by_message_id(
        &self,
        account: &AccountRef,
        folder: FolderId,
        message_id: &str,
    ) -> provider_core::Result<Vec<ProviderKey>> {
        delegate!(self, a => a.find_by_message_id(account, folder, message_id))
    }

    async fn sender_identities(
        &self,
        account: &AccountRef,
    ) -> provider_core::Result<Vec<provider_core::SenderIdentity>> {
        delegate!(self, a => a.sender_identities(account))
    }

    async fn submit_sender_check(
        &self,
        account: &AccountRef,
        message: &DraftMessage,
    ) -> provider_core::Result<()> {
        delegate!(self, a => a.submit_sender_check(account, message))
    }
}

impl<R: Resolve + 'static, L: LoginSource + 'static> MailboxAdapter for AnyAdapter<R, L> {
    fn preset_key(&self) -> &'static str {
        self.preset.map_or("other", PresetId::key)
    }

    fn progress(&self) -> Progress {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::progress(a.as_ref()),
            Protocol::Jmap(a) => MailboxAdapter::progress(a.as_ref()),
        }
    }

    async fn list_folders(&self, account: &AccountRef) -> Result<Vec<RemoteFolder>, ProviderError> {
        delegate!(self, a => MailboxAdapter::list_folders(a.as_ref(), account))
    }

    fn use_folder_map(&self, map: &FolderMap) {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::use_folder_map(a.as_ref(), map),
            Protocol::Jmap(a) => MailboxAdapter::use_folder_map(a.as_ref(), map),
        }
    }

    fn use_stored_folders(&self, map: &FolderMap, roles: &BTreeMap<String, FolderRole>) {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::use_stored_folders(a.as_ref(), map, roles),
            Protocol::Jmap(a) => MailboxAdapter::use_stored_folders(a.as_ref(), map, roles),
        }
    }

    async fn check_connection(&self) -> Result<(), ProviderError> {
        delegate!(self, a => MailboxAdapter::check_connection(a.as_ref()))
    }

    async fn wait_for_change(&self, max: Duration) -> Result<bool, ProviderError> {
        delegate!(self, a => MailboxAdapter::wait_for_change(a.as_ref(), max))
    }

    fn watch_closely(&self, on: bool) {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::watch_closely(a.as_ref(), on),
            Protocol::Jmap(a) => MailboxAdapter::watch_closely(a.as_ref(), on),
        }
    }

    fn end_wait(&self) {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::end_wait(a.as_ref()),
            Protocol::Jmap(a) => MailboxAdapter::end_wait(a.as_ref()),
        }
    }

    fn commanding(&self) -> bool {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::commanding(a.as_ref()),
            Protocol::Jmap(a) => MailboxAdapter::commanding(a.as_ref()),
        }
    }

    fn throttled_until(&self) -> Option<Instant> {
        match &self.inner {
            Protocol::Imap(a) => MailboxAdapter::throttled_until(a.as_ref()),
            Protocol::Jmap(a) => MailboxAdapter::throttled_until(a.as_ref()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn imap_roles_follow_special_use_and_the_inbox_name() {
        assert_eq!(imap_role("INBOX", None), Some(FolderRole::Inbox));
        assert_eq!(
            imap_role("inbox", Some(SpecialUse::Sent)),
            Some(FolderRole::Inbox)
        );
        assert_eq!(
            imap_role("Sent", Some(SpecialUse::Sent)),
            Some(FolderRole::Sent)
        );
        assert_eq!(
            imap_role("[Gmail]/All Mail", Some(SpecialUse::All)),
            Some(FolderRole::All)
        );
        assert_eq!(imap_role("Projects", None), None);
        // A stored role finds the special use it came from (P20.06).
        for special in [
            SpecialUse::All,
            SpecialUse::Archive,
            SpecialUse::Drafts,
            SpecialUse::Flagged,
            SpecialUse::Junk,
            SpecialUse::Sent,
            SpecialUse::Trash,
            SpecialUse::Important,
        ] {
            let role = imap_role("x", Some(special)).expect("role");
            assert_eq!(special_use(role), Some(special));
        }
        assert_eq!(special_use(FolderRole::Inbox), None);
    }

    #[test]
    fn jmap_roles_are_the_stored_role_codes() {
        for role in [
            "inbox",
            "sent",
            "drafts",
            "trash",
            "junk",
            "archive",
            "all",
            "flagged",
            "important",
        ] {
            assert_eq!(FolderRole::parse(role).map(FolderRole::code), Some(role));
        }
        assert_eq!(FolderRole::parse("subscribed"), None);
    }
}
