// SPDX-License-Identifier: AGPL-3.0-only
//! An adapter for an account that cannot be opened (revoked credential): every provider call fails, so the send
//! engine can still cancel scheduled sends, which needs no provider call.

use std::future::{Future, ready};

use domain::capability::Capabilities;
use domain::error::ProviderErrorKind;
use domain::id::{FolderId, OperationId};
use provider_core::{
    AccountRef, ChangePage, CommandOutcome, DraftMessage, FetchFields, MessagePayload,
    OpaqueCursor, ProviderAdapter, ProviderCommand, ProviderDraftRef, ProviderError, ProviderKey,
    ProviderQuery, ProviderRef, Result, SearchPage, SnapshotPage, SubmissionOutcome,
};

/// No provider connection.
pub(crate) struct Offline;

fn down<T: Send>() -> impl Future<Output = Result<T>> + Send {
    ready(Err(ProviderError::new(ProviderErrorKind::Unauthorized)))
}

impl ProviderAdapter for Offline {
    fn capabilities(&self, _: &AccountRef) -> impl Future<Output = Result<Capabilities>> + Send {
        down()
    }
    fn bootstrap(
        &self,
        _: &AccountRef,
        _: Option<OpaqueCursor>,
    ) -> impl Future<Output = Result<SnapshotPage>> + Send {
        down()
    }
    fn changes(
        &self,
        _: &AccountRef,
        _: OpaqueCursor,
    ) -> impl Future<Output = Result<ChangePage>> + Send {
        down()
    }
    fn fetch_message(
        &self,
        _: &ProviderRef,
        _: FetchFields,
    ) -> impl Future<Output = Result<MessagePayload>> + Send {
        down()
    }
    fn search(
        &self,
        _: &AccountRef,
        _: ProviderQuery,
    ) -> impl Future<Output = Result<SearchPage>> + Send {
        down()
    }
    fn apply(&self, _: &ProviderCommand) -> impl Future<Output = Result<CommandOutcome>> + Send {
        down()
    }
    fn save_draft(
        &self,
        _: &AccountRef,
        _: &DraftMessage,
        _: Option<&ProviderKey>,
    ) -> impl Future<Output = Result<ProviderKey>> + Send {
        down()
    }
    fn submit(
        &self,
        _: &ProviderDraftRef,
        _: OperationId,
    ) -> impl Future<Output = Result<SubmissionOutcome>> + Send {
        down()
    }
    fn outgoing_message_id(
        &self,
        _: &AccountRef,
        _: OperationId,
        _: &[u8],
        _: &str,
    ) -> impl Future<Output = Result<String>> + Send {
        down()
    }
    fn remove_draft(
        &self,
        _: &ProviderDraftRef,
        _: &str,
    ) -> impl Future<Output = Result<()>> + Send {
        down()
    }
    fn file_sent_copy(
        &self,
        _: &ProviderDraftRef,
        _: OperationId,
    ) -> impl Future<Output = Result<()>> + Send {
        down()
    }
    fn find_by_message_id(
        &self,
        _: &AccountRef,
        _: FolderId,
        _: &str,
    ) -> impl Future<Output = Result<Vec<ProviderKey>>> + Send {
        down()
    }
}
