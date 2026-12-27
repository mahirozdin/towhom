// SPDX-License-Identifier: AGPL-3.0-only
//! Idempotent mailbox actions and operations (P5.13; blueprint §8.4, §13.2, ADR-0007, ADR-0011, I-06, I-07, I-08).
//!
//! `POST /v1/actions` records a **desired-state** action (`set_read=true`, never a toggle) on messages of one
//! account and returns its operation:
//!
//! * **Idempotency** — the key is unique per account (`operation_dedupe (mailbox_account_id, dedupe_key)`) and is
//!   stored with the SHA-256 digest of the canonical payload. The same key with the same payload replays the first
//!   operation (no second row, no second job); with a different payload it is `409 conflict`. Two concurrent
//!   requests with one key resolve through the unique constraint: one inserts, the other replays or conflicts.
//! * **Accepted ≠ applied** — the operation starts `accepted` with `provider_confirmed = false`; the worker applies
//!   it at the provider (job `mail.action`, enqueued in the same transaction: transactional outbox, ADR-0007) and
//!   reconciles it. The recorded action holds IDs only (I-06).
//! * **Access** — a live `manage` grant on the account; a read-only grantee gets `403 scope_required`, anyone
//!   without a grant `404`. Every message and the destination folder must be live rows of that account (else
//!   `404`, so another account's IDs are never confirmed). An agent (P14.15, I-08) runs read, star and archive
//!   under `mail:modify`; its trash or move needs the high-risk `mail:delete` plus a per-action approval, and as
//!   actions have no approval path it is `403 scope_required` before any lookup, whatever the grant holds.
//! * **Never** touches classification, virtual boxes or snooze (I-07): those are not provider actions.
//!
//! `GET /v1/operations/{id}` reads an operation of an account the caller can read (else `404`). A send (P8.16,
//! [`crate::drafts`]) also shows its §8.5 [`SendInfo`]: `reconciled` (provider confirmed) only once seen in
//! Sent, `unknown_outcome` when the provider may have delivered it, `failed` when cancelled or refused.

use domain::command::SendState;
use domain::id::{FolderId, MailboxAccountId, MessageId, OperationId};
use provider_sync::send::parse_send_state;
use sha2::{Digest, Sha256};
use sqlx::Row;
use storage::jobs::{self, Lane, NewJob};
use tenancy::authz::{Authorized, Permission};
use tenancy::scopes;

use crate::agents::require_agent_scopes;

use crate::{
    Caller, MODIFY_SCOPES, READ_SCOPES, Service, ServiceError, has_grant, new_id, now_ms,
    require_read,
};

/// Most messages one action may name.
pub const MAX_MESSAGES: usize = 100;
/// Further folders of one move (contract `also_folder_ids`).
const MAX_ALSO_FOLDERS: usize = 100;
/// Longest idempotency key (contract `Idempotency-Key`).
pub const MAX_KEY_LEN: usize = 255;
/// Job type of a recorded action.
pub const ACTION_JOB: &str = "mail.action";

/// A desired-state action.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ActionKind {
    /// Set `\Seen` to `value`.
    SetRead,
    /// Set `\Flagged` to `value`.
    SetFlagged,
    /// Move to the archive.
    Archive,
    /// Move to `target_folder`.
    Move,
    /// Move to the trash.
    Trash,
}

impl ActionKind {
    /// The stored and wire code.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::SetRead => "set_read",
            Self::SetFlagged => "set_flagged",
            Self::Archive => "archive",
            Self::Move => "move",
            Self::Trash => "trash",
        }
    }

    /// The scope an agent needs on top of the operation's `mail:modify` (P14.15, I-08): trash and move need the
    /// high-risk [`scopes::DELETE_SCOPE`] (hence a per-action approval); read, star and archive need nothing more.
    pub fn agent_scope(self) -> Option<&'static str> {
        match self {
            Self::Move | Self::Trash => Some(scopes::DELETE_SCOPE),
            Self::SetRead | Self::SetFlagged | Self::Archive => None,
        }
    }
}

/// `POST /v1/actions` body, parsed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ActionRequest {
    /// The account.
    pub account: MailboxAccountId,
    /// What to do.
    pub kind: ActionKind,
    /// 1–100 distinct messages of the account.
    pub messages: Vec<MessageId>,
    /// Desired flag value (`set_read`, `set_flagged` only).
    pub value: Option<bool>,
    /// Destination (`move` only).
    pub target_folder: Option<FolderId>,
    /// The further folders the message is in afterwards (`move` only, P20.26).
    pub also_folders: Vec<FolderId>,
    /// A folder the message is not in afterwards (`move` only, P22.33): the label an undone move had added.
    pub from_folder: Option<FolderId>,
}

impl ActionRequest {
    fn validate(&self) -> Result<(), ServiceError> {
        if self.messages.is_empty() || self.messages.len() > MAX_MESSAGES {
            return Err(ServiceError::BadRequest("message_ids must hold 1-100 IDs"));
        }
        let mut sorted = self.messages.clone();
        sorted.sort();
        sorted.dedup();
        if sorted.len() != self.messages.len() {
            return Err(ServiceError::BadRequest("message_ids must be distinct"));
        }
        let wants_value = matches!(self.kind, ActionKind::SetRead | ActionKind::SetFlagged);
        if wants_value != self.value.is_some() {
            return Err(ServiceError::BadRequest(
                "value is required for set_read and set_flagged and not allowed otherwise",
            ));
        }
        if (self.kind == ActionKind::Move) != self.target_folder.is_some() {
            return Err(ServiceError::BadRequest(
                "target_folder_id is required for move and not allowed otherwise",
            ));
        }
        let mut also = self.also_folders.clone();
        also.extend(self.target_folder);
        also.sort();
        also.dedup();
        if !self.also_folders.is_empty()
            && (self.kind != ActionKind::Move
                || self.also_folders.len() > MAX_ALSO_FOLDERS
                || also.len() != self.also_folders.len() + 1)
        {
            return Err(ServiceError::BadRequest(
                "also_folder_ids holds 1-100 distinct folders besides target_folder_id, for move only",
            ));
        }
        if let Some(from) = self.from_folder
            && (self.kind != ActionKind::Move || also.contains(&from))
        {
            return Err(ServiceError::BadRequest(
                "from_folder_id is a folder besides the other ones, for move only",
            ));
        }
        Ok(())
    }

    /// SHA-256 of the canonical payload: account, kind, value, folder, the sorted message IDs and, when there are any,
    /// the sorted further folders and the folder it leaves (desired state: the order of the IDs does not change the intent).
    pub fn digest(&self) -> [u8; 32] {
        let mut ids: Vec<String> = self.messages.iter().map(ToString::to_string).collect();
        ids.sort();
        let mut canonical = format!(
            "towhom.action.v1\n{}\n{}\n{}\n{}\n{}",
            self.account,
            self.kind.as_str(),
            self.value.map_or("-", |v| if v { "true" } else { "false" }),
            self.target_folder
                .map_or_else(|| "-".to_owned(), |f| f.to_string()),
            ids.join(",")
        );
        // Only then, so that a request recorded before P20.26 keeps its digest.
        if !self.also_folders.is_empty() {
            let mut also: Vec<String> = self.also_folders.iter().map(ToString::to_string).collect();
            also.sort();
            canonical.push('\n');
            canonical.push_str(&also.join(","));
        }
        if let Some(from) = self.from_folder {
            canonical.push_str("\nfrom ");
            canonical.push_str(&from.to_string());
        }
        Sha256::digest(canonical.as_bytes()).into()
    }
}

/// Server-side state of an operation (contract `OperationStatus`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OperationStatus {
    /// Recorded, not yet applied at the provider.
    Accepted,
    /// Applied and reconciled with the provider.
    Reconciled,
    /// Failed.
    Failed,
    /// A send whose submission may or may not have been delivered (never resubmitted; reconciled against Sent).
    UnknownOutcome,
}

/// The send part of an operation (P8.16).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SendInfo {
    /// §8.5 state.
    pub state: SendState,
    /// A scheduled send's chosen time (Unix ms).
    pub send_at_ms: Option<i64>,
    /// Machine code of the last failure, pause or cancel reason.
    pub result_code: Option<String>,
}

/// An operation as returned to the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Operation {
    /// The operation.
    pub id: OperationId,
    /// Its state.
    pub status: OperationStatus,
    /// Whether the provider confirmed it (false until reconciled).
    pub provider_confirmed: bool,
    /// Row revision.
    pub revision: i64,
    /// The send state, for a send.
    pub send: Option<SendInfo>,
}

fn send_operation(
    id: &str,
    send_state: &str,
    revision: i64,
    send_at_ms: Option<i64>,
    result_code: Option<String>,
) -> Result<Operation, ServiceError> {
    let state =
        parse_send_state(send_state).ok_or(ServiceError::Internal("unreadable_send_state"))?;
    let status = match state {
        SendState::SentReconciled => OperationStatus::Reconciled,
        SendState::UnknownOutcome => OperationStatus::UnknownOutcome,
        SendState::Permanent | SendState::Cancelled => OperationStatus::Failed,
        _ => OperationStatus::Accepted,
    };
    Ok(Operation {
        id: id
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_id"))?,
        status,
        provider_confirmed: status == OperationStatus::Reconciled,
        revision,
        send: Some(SendInfo {
            state,
            send_at_ms,
            result_code,
        }),
    })
}

/// Reads operation `id` (RLS-scoped `conn`): its account and the caller's view of it.
pub(crate) async fn load_operation(
    conn: &mut sqlx::PgConnection,
    id: OperationId,
) -> Result<Option<(MailboxAccountId, Operation)>, ServiceError> {
    let Some(row) = sqlx::query(
        "SELECT id::text, mailbox_account_id::text, state, revision, action, send_state,
                (extract(epoch FROM scheduled_for) * 1000)::int8, result_code
           FROM operation_dedupe WHERE id = $1::uuid",
    )
    .bind(id.to_string())
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };
    let account: MailboxAccountId = row
        .get::<&str, _>(1)
        .parse()
        .map_err(|_| ServiceError::Internal("unreadable_id"))?;
    let op = if row.get::<Option<&str>, _>(4) == Some("send") {
        send_operation(
            row.get(0),
            row.get::<Option<&str>, _>(5)
                .ok_or(ServiceError::Internal("unreadable_send_state"))?,
            row.get(3),
            row.get(6),
            row.get(7),
        )?
    } else {
        operation(row.get(0), row.get(2), row.get(3))?
    };
    Ok(Some((account, op)))
}

fn operation(id: &str, state: &str, revision: i64) -> Result<Operation, ServiceError> {
    let status = match state {
        "pending" => OperationStatus::Accepted,
        "applied" => OperationStatus::Reconciled,
        "failed" => OperationStatus::Failed,
        _ => return Err(ServiceError::Internal("unreadable_operation_state")),
    };
    Ok(Operation {
        id: id
            .parse()
            .map_err(|_| ServiceError::Internal("unreadable_id"))?,
        status,
        provider_confirmed: status == OperationStatus::Reconciled,
        revision,
        send: None,
    })
}

/// The operation recorded under `key` for `account`, if its digest matches; `Conflict` if it does not.
async fn existing(
    auth: &mut Authorized,
    account: MailboxAccountId,
    key: &str,
    digest: &[u8; 32],
) -> Result<Option<Operation>, ServiceError> {
    let row = sqlx::query(
        "SELECT id::text, payload_digest, state, revision FROM operation_dedupe
          WHERE mailbox_account_id = $1::uuid AND dedupe_key = $2",
    )
    .bind(account.to_string())
    .bind(key)
    .fetch_optional(&mut *auth.tx)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let stored: Vec<u8> = row.get(1);
    if stored.as_slice() != digest.as_slice() {
        return Err(ServiceError::Conflict);
    }
    Ok(Some(operation(row.get(0), row.get(2), row.get(3))?))
}

/// The folders of `folders` that are still there; `None` without any. One deleted since is left out, so an undo still
/// brings the message back; one the account never had is `NotFound`.
async fn live_also(
    auth: &mut Authorized,
    account: MailboxAccountId,
    folders: &[FolderId],
) -> Result<Option<Vec<String>>, ServiceError> {
    if folders.is_empty() {
        return Ok(None);
    }
    let ids: Vec<String> = folders.iter().map(ToString::to_string).collect();
    let known: Vec<(String, bool)> = sqlx::query_as(
        "SELECT id::text, deleted_at IS NULL FROM folders
          WHERE mailbox_account_id = $1::uuid AND id = ANY($2::uuid[]) ORDER BY id",
    )
    .bind(account.to_string())
    .bind(&ids)
    .fetch_all(&mut *auth.tx)
    .await?;
    if known.len() != ids.len() {
        return Err(ServiceError::NotFound);
    }
    let live: Vec<String> = known.into_iter().filter(|k| k.1).map(|k| k.0).collect();
    Ok((!live.is_empty()).then_some(live))
}

/// An `Idempotency-Key`: 1–255 bytes, no control characters.
pub(crate) fn validate_key(key: &str) -> Result<(), ServiceError> {
    if key.is_empty() || key.len() > MAX_KEY_LEN || key.chars().any(char::is_control) {
        Err(ServiceError::BadRequest(
            "Idempotency-Key must be 1-255 characters",
        ))
    } else {
        Ok(())
    }
}

impl Service {
    /// `POST /v1/actions` with `Idempotency-Key: key`.
    pub async fn submit_action(
        &self,
        caller: &Caller,
        key: &str,
        request: &ActionRequest,
    ) -> Result<Operation, ServiceError> {
        validate_key(key)?;
        request.validate()?;
        // An agent's trash or move needs `mail:delete` plus a per-action approval; actions have no approval path,
        // so it is refused before any lookup or record (P14.15, I-08).
        if let Some(scope) = request.kind.agent_scope() {
            require_agent_scopes(&[scope])?;
        }
        let account = request.account;
        let mut auth = self.begin(caller, Permission::MailboxModify).await?;
        let membership = auth.context.membership;
        if !has_grant(&mut auth.tx, account, membership, MODIFY_SCOPES).await? {
            return Err(
                if has_grant(&mut auth.tx, account, membership, READ_SCOPES).await? {
                    ServiceError::ScopeRequired
                } else {
                    ServiceError::NotFound
                },
            );
        }
        self.charge(&auth, Some(account))?;
        let digest = request.digest();
        if let Some(op) = existing(&mut auth, account, key, &digest).await? {
            return Ok(op);
        }
        let ids: Vec<String> = request.messages.iter().map(ToString::to_string).collect();
        let live: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM messages
              WHERE mailbox_account_id = $1::uuid AND id = ANY($2::uuid[]) AND deleted_at IS NULL",
        )
        .bind(account.to_string())
        .bind(&ids)
        .fetch_one(&mut *auth.tx)
        .await?;
        if live != ids.len() as i64 {
            return Err(ServiceError::NotFound);
        }
        if let Some(folder) = request.target_folder {
            let ok: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT 1 FROM folders
                                 WHERE id = $1::uuid AND mailbox_account_id = $2::uuid AND deleted_at IS NULL)",
            )
            .bind(folder.to_string())
            .bind(account.to_string())
            .fetch_one(&mut *auth.tx)
            .await?;
            if !ok {
                return Err(ServiceError::NotFound);
            }
        }
        let also = live_also(&mut auth, account, &request.also_folders).await?;
        let from = live_also(&mut auth, account, request.from_folder.as_slice()).await?;
        let from = from.and_then(|f| f.into_iter().next());
        let id = new_id()?;
        let inserted = sqlx::query(
            "INSERT INTO operation_dedupe (id, organization_id, mailbox_account_id, dedupe_key, payload_digest,
                                           action, message_ids, desired_value, target_folder_id,
                                           requested_by_membership_id, also_folder_ids, from_folder_id)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::uuid[], $8, $9::uuid, $10::uuid, $11::uuid[], $12::uuid)
             ON CONFLICT ON CONSTRAINT operation_dedupe_key DO NOTHING",
        )
        .bind(id.to_string())
        .bind(auth.context.organization.to_string())
        .bind(account.to_string())
        .bind(key)
        .bind(digest.to_vec())
        .bind(request.kind.as_str())
        .bind(&ids)
        .bind(request.value)
        .bind(request.target_folder.map(|f| f.to_string()))
        .bind(membership.to_string())
        .bind(also)
        .bind(from)
        .execute(&mut *auth.tx)
        .await?;
        if inserted.rows_affected() == 0 {
            // A concurrent request with the same key committed first: replay it or conflict.
            return existing(&mut auth, account, key, &digest)
                .await?
                .ok_or(ServiceError::Internal("idempotency_race"));
        }
        let mut job = NewJob::new(auth.context.organization, ACTION_JOB, Lane::Interactive);
        job.account = Some(account);
        job.ref_id = Some(id);
        jobs::enqueue(&mut auth.tx, &job, now_ms())
            .await
            .map_err(|_| ServiceError::Internal("enqueue"))?;
        auth.tx.commit().await?;
        Ok(Operation {
            id: OperationId::from_uuid(id),
            status: OperationStatus::Accepted,
            provider_confirmed: false,
            revision: 1,
            send: None,
        })
    }

    /// `GET /v1/operations/{operation_id}`.
    pub async fn operation(
        &self,
        caller: &Caller,
        id: OperationId,
    ) -> Result<Operation, ServiceError> {
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        let (account, op) = load_operation(&mut auth.tx, id)
            .await?
            .ok_or(ServiceError::NotFound)?;
        require_read(&mut auth, account).await?;
        self.charge(&auth, Some(account))?;
        Ok(op)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id<T: std::str::FromStr>(s: &str) -> T
    where
        T::Err: std::fmt::Debug,
    {
        s.parse().unwrap()
    }

    fn req(kind: ActionKind) -> ActionRequest {
        ActionRequest {
            account: id("01900000-0000-7000-8000-0000000a0001"),
            kind,
            messages: vec![
                id("01900000-0000-7000-8000-0000000a0006"),
                id("01900000-0000-7000-8000-0000000a0007"),
            ],
            value: None,
            target_folder: None,
            also_folders: Vec::new(),
            from_folder: None,
        }
    }

    #[test]
    fn shape_rules() {
        assert!(req(ActionKind::Archive).validate().is_ok());
        assert!(req(ActionKind::Trash).validate().is_ok());
        assert!(
            req(ActionKind::SetRead).validate().is_err(),
            "value missing"
        );
        let mut r = req(ActionKind::SetRead);
        r.value = Some(true);
        assert!(r.validate().is_ok());
        let mut r = req(ActionKind::Archive);
        r.value = Some(false);
        assert!(r.validate().is_err(), "value not allowed");
        assert!(req(ActionKind::Move).validate().is_err(), "folder missing");
        let mut r = req(ActionKind::Move);
        r.target_folder = Some(id("01900000-0000-7000-8000-0000000a0004"));
        assert!(r.validate().is_ok());
        // P20.26: the further folders of a move are distinct, not its target, at most 100, and only a move has them.
        let folder = |n: usize| id::<FolderId>(&format!("01900000-0000-7000-8000-0000000b{n:04x}"));
        for (kind, also, ok) in [
            (ActionKind::Move, vec![folder(1), folder(2)], true),
            (ActionKind::Move, (1..=100).map(folder).collect(), true),
            (ActionKind::Move, (1..=101).map(folder).collect(), false),
            (ActionKind::Move, vec![folder(1), folder(1)], false),
            (ActionKind::Move, vec![folder(0)], false),
            (ActionKind::Archive, vec![folder(1)], false),
            (ActionKind::Trash, vec![folder(1)], false),
        ] {
            let mut r = req(kind);
            r.target_folder = (kind == ActionKind::Move).then(|| folder(0));
            r.also_folders = also;
            assert_eq!(
                r.validate().is_ok(),
                ok,
                "{kind:?} {:?}",
                r.also_folders.len()
            );
        }
        // P22.33: the folder a move leaves is none of the others, and only a move has it.
        for (kind, from, ok) in [
            (ActionKind::Move, 2, true),
            (ActionKind::Move, 0, false),
            (ActionKind::Move, 1, false),
            (ActionKind::Archive, 2, false),
        ] {
            let mut r = req(kind);
            if kind == ActionKind::Move {
                r.target_folder = Some(folder(0));
                r.also_folders = vec![folder(1)];
            }
            r.from_folder = Some(folder(from));
            assert_eq!(r.validate().is_ok(), ok, "{kind:?} {from}");
        }
        let mut r = req(ActionKind::Archive);
        r.messages.push(r.messages[0]);
        assert!(r.validate().is_err(), "duplicate IDs");
        let mut r = req(ActionKind::Archive);
        r.messages.clear();
        assert!(r.validate().is_err(), "empty");
        let mut r = req(ActionKind::Archive);
        r.messages = (0..101u32)
            .map(|n| id(&format!("01900000-0000-7000-8000-{n:012x}")))
            .collect();
        assert!(r.validate().is_err(), "more than 100");
    }

    #[test]
    fn digest_is_order_insensitive_and_payload_sensitive() {
        let a = req(ActionKind::Archive);
        let mut b = a.clone();
        b.messages.reverse();
        assert_eq!(a.digest(), b.digest());
        assert_ne!(a.digest(), req(ActionKind::Trash).digest());
        let mut on = req(ActionKind::SetRead);
        on.value = Some(true);
        let mut off = on.clone();
        off.value = Some(false);
        assert_ne!(on.digest(), off.digest());
        let mut c = a.clone();
        c.messages.pop();
        assert_ne!(a.digest(), c.digest());

        // P20.26: the further folders of a move are part of the payload, in any order.
        let mut plain = req(ActionKind::Move);
        plain.target_folder = Some(id("01900000-0000-7000-8000-0000000a0004"));
        let mut one = plain.clone();
        one.also_folders = vec![id("01900000-0000-7000-8000-0000000a0005")];
        let mut two = one.clone();
        two.also_folders
            .push(id("01900000-0000-7000-8000-0000000a0003"));
        let mut turned = two.clone();
        turned.also_folders.reverse();
        assert_ne!(plain.digest(), one.digest());
        assert_ne!(one.digest(), two.digest());
        assert_eq!(two.digest(), turned.digest());
        // P22.33: so is the folder it leaves, and it is not one of the further folders.
        let mut leaves = plain.clone();
        leaves.from_folder = Some(id("01900000-0000-7000-8000-0000000a0005"));
        assert_ne!(plain.digest(), leaves.digest());
        assert_ne!(one.digest(), leaves.digest());
    }
}
