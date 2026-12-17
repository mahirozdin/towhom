// SPDX-License-Identifier: AGPL-3.0-only
//! `POST /v1/context` (P13.01; blueprint §11.3, docs/architecture/ai-gateway.md#token-optimized-representations).
//!
//! The service step in front of the canonical context builder ([`ai_gateway::context::build`]) that first-party AI,
//! REST and MCP share (I-11). Steps: organization, explicit authorization `MailboxRead`, a live grant on the account
//! (any scope reads), the live message of that account (else `not_found`, like an ungranted or foreign one), the
//! caller's own classification code, the quota; then the database transaction is closed, the stored size is admitted
//! ([`provider_sync::stream::admit_size`], `too_large` before any fetch), the message is fetched transiently through
//! the account's adapter (the stream source) and built in RAM. Nothing is stored, queued, logged or cached (I-06):
//! the context exists only in the response.
//!
//! One message, one account per request: no cross-account context. Without configured streams every call is
//! `provider_unavailable`, like the body stream.
//!
//! An agent needs more than the operation's `mail:context` (P14.14, ADR-0011): each representation also needs its
//! own data scope ([`tenancy::scopes::representation_scope`]: `mail:metadata`, `mail:body` or `mail:raw`), checked
//! first, before any lookup or fetch. AI over mail ([`crate::ai_requests`], [`crate::ai_search`]) checks its body
//! scope itself and reads through [`Service::context_of`], which has no agent check.

use ai_gateway::context::{self, ContextError, Flags, MessageFacts};
use domain::id::{MailboxAccountId, MessageId};
use provider_core::{AccountRef, ProviderRef};
use provider_sync::key::parse_key;
use provider_sync::stream::admit_size;
use tenancy::authz::Permission;
use tenancy::scopes;

pub use ai_gateway::context::{
    ContextLimits, ContextRequest, MessageContext, Participant, Representation,
};

use crate::agents::require_agent_scopes;
use crate::streams::stream_error;
use crate::sync::classifications_of;
use crate::{Caller, Service, ServiceError, require_read};

fn context_error(e: ContextError) -> ServiceError {
    match e {
        ContextError::TokenBudget => ServiceError::BadRequest("max_tokens is out of range"),
        ContextError::RawLimit => ServiceError::BadRequest("max_raw_bytes is out of range"),
        ContextError::Mime(mime::MimeError::TooLarge { .. }) => ServiceError::TooLarge,
        ContextError::Mime(mime::MimeError::NotAMessage) => ServiceError::Internal("unparseable"),
    }
}

impl Service {
    /// `POST /v1/context` / `mail.context.get`: `request`'s representation of one live message of a granted
    /// account. An agent needs `mail:context` and the representation's data scope (module docs).
    pub async fn message_context(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        request: &ContextRequest,
    ) -> Result<MessageContext, ServiceError> {
        let data = scopes::representation_scope(request.representation.as_str())
            .ok_or(ServiceError::Internal("representation_scope"))?;
        require_agent_scopes(&[scopes::CONTEXT_SCOPE, data])?;
        self.context_of(caller, account, message, request).await
    }

    /// The context of one message without the agent scope check: for callers that checked their own scopes (AI over
    /// mail needs `mail:body`, module docs).
    pub(crate) async fn context_of(
        &self,
        caller: &Caller,
        account: MailboxAccountId,
        message: MessageId,
        request: &ContextRequest,
    ) -> Result<MessageContext, ServiceError> {
        let config = self.streams_config()?;
        let limits = ContextLimits::default();
        // Range errors first: a malformed request costs no fetch.
        let budget = request.max_tokens.unwrap_or(limits.default_max_tokens);
        if budget == 0 || budget > limits.max_tokens_cap {
            return Err(context_error(ContextError::TokenBudget));
        }
        let raw_limit = request.max_raw_bytes.unwrap_or(limits.default_raw_bytes);
        if raw_limit == 0 || raw_limit > limits.raw_bytes_cap {
            return Err(context_error(ContextError::RawLimit));
        }

        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        require_read(&mut auth, account).await?;
        let row: Option<(String, i64, String, String, i16)> = sqlx::query_as(
            "SELECT provider_key, size, thread_id::text,
                    to_char(received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), flags
               FROM messages
              WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL",
        )
        .bind(message.to_string())
        .bind(account.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let (key, size, thread, received_at, flags) = row.ok_or(ServiceError::NotFound)?;
        let classification = classifications_of(&mut auth.tx, auth.context.user, &[message])
            .await?
            .remove(&message)
            .map(|c| c.decision);
        self.charge(&auth, Some(account))?;
        let organization = auth.context.organization;
        drop(auth);

        admit_size(u64::try_from(size).unwrap_or(0), &config.limits).map_err(stream_error)?;
        let key = parse_key(account, &key).ok_or(ServiceError::Internal("provider_key"))?;
        let reference = ProviderRef::new(AccountRef::new(organization, account), key);
        let raw = config
            .source
            .open_raw(&reference, &config.limits)
            .await
            .map_err(stream_error)?;
        let facts = MessageFacts {
            message_id: message.to_string(),
            thread_id: thread,
            account_id: account.to_string(),
            received_at,
            // domain::mail::MessageFlags bits: 1 seen, 2 flagged, 4 answered, 8 draft.
            flags: Flags {
                seen: flags & 1 != 0,
                flagged: flags & 2 != 0,
                answered: flags & 4 != 0,
                draft: flags & 8 != 0,
            },
            classification,
        };
        context::build(&raw, &facts, request, &limits).map_err(context_error)
    }
}
