// SPDX-License-Identifier: AGPL-3.0-only
//! Scoped UIDVALIDITY re-map of one folder and review of its pending optimistic actions (ADR-0006,
//! `.claude/rules/sync-send.md`). Pure: the caller supplies the old epoch's keys with their evidence, the
//! new epoch's [`Fingerprint`]s (from [`crate::DeltaOutcome::UidValidityChanged`]) and the pending actions.
//!
//! A message is mapped only on unambiguous evidence: Gmail's `X-GM-MSGID` (stable across epochs), else the
//! triple `(Message-ID, RFC822.SIZE, INTERNALDATE)` when it occurs exactly once on both sides (Message-ID
//! alone is not unique). Everything else is a tombstone (old) or a new message (new). A pending action on a
//! mapped key is re-targeted (actions are desired state, so replaying on the new key is safe); one on an
//! unmapped key goes to review, never silently to another message. Other folders are untouched.

use std::collections::BTreeMap;

use domain::id::{FolderId, MailboxAccountId, OperationId};
use domain::mail::Timestamp;
use domain::provider::ImapKey;

use crate::delta::Fingerprint;

/// One message of the old epoch with the evidence the backend stored for it.
#[derive(Clone, PartialEq, Eq)]
pub struct RemapCandidate {
    /// The stale key (`gm_msgid` included on Gmail).
    pub key: ImapKey,
    /// The stored `Message-ID` value.
    pub message_id: Option<Vec<u8>>,
    /// Stored size.
    pub size: u64,
    /// Stored receive time.
    pub received_at: Timestamp,
}

impl std::fmt::Debug for RemapCandidate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RemapCandidate")
            .field("key", &self.key)
            .field(
                "message_id",
                &self.message_id.as_ref().map(|_| "<redacted>"),
            )
            .finish_non_exhaustive()
    }
}

/// A pending optimistic action (outbox entry) and the key it targets.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct PendingAction {
    /// The operation id.
    pub operation: OperationId,
    /// Its target key.
    pub target: ImapKey,
}

/// What to commit for the re-map, in one transaction with the new cursor.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RemapPlan {
    /// `(old key, new key)`: the ToWhom message keeps its id and gets the new provider key.
    pub mapped: Vec<(ImapKey, ImapKey)>,
    /// Old keys without a match: tombstones.
    pub vanished: Vec<ImapKey>,
    /// New-epoch messages without a match: new messages.
    pub added: Vec<ImapKey>,
    /// Pending actions moved to the mapped key.
    pub retarget: Vec<(OperationId, ImapKey)>,
    /// Pending actions whose target has no unambiguous match: the user reviews them (conflict).
    pub review: Vec<OperationId>,
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Evidence {
    Gm(u64),
    Triple(Vec<u8>, u64, i64),
}

fn evidence(gm: Option<u64>, mid: &Option<Vec<u8>>, size: u64, at: Timestamp) -> Option<Evidence> {
    match (gm, mid) {
        (Some(g), _) => Some(Evidence::Gm(g)),
        (None, Some(m)) => Some(Evidence::Triple(m.clone(), size, at.0)),
        (None, None) => None,
    }
}

/// Plans the re-map of `folder` from the old epoch (`old`) to the new one (`new`, read under
/// `new_uidvalidity`). `pending` may hold actions of any folder; only those targeting a stale key of this
/// folder are reviewed.
pub fn plan_remap(
    account: MailboxAccountId,
    folder: FolderId,
    new_uidvalidity: std::num::NonZeroU32,
    old: &[RemapCandidate],
    new: &[Fingerprint],
    pending: &[PendingAction],
) -> RemapPlan {
    let in_scope = |k: &ImapKey| {
        k.account == account && k.folder == folder && k.uidvalidity != new_uidvalidity
    };
    let mut old_by: BTreeMap<Evidence, Vec<&RemapCandidate>> = BTreeMap::new();
    for c in old.iter().filter(|c| in_scope(&c.key)) {
        if let Some(e) = evidence(c.key.gm_msgid, &c.message_id, c.size, c.received_at) {
            old_by.entry(e).or_default().push(c);
        }
    }
    let mut new_by: BTreeMap<Evidence, Vec<&Fingerprint>> = BTreeMap::new();
    for f in new {
        if let Some(e) = evidence(f.gm_msgid, &f.message_id, f.size, f.received_at) {
            new_by.entry(e).or_default().push(f);
        }
    }
    let new_key = |f: &Fingerprint| ImapKey {
        account,
        folder,
        uidvalidity: new_uidvalidity,
        uid: f.uid,
        gm_msgid: f.gm_msgid,
    };

    let mut plan = RemapPlan::default();
    let mut map: BTreeMap<ImapKey, ImapKey> = BTreeMap::new();
    let mut taken = std::collections::BTreeSet::new();
    for (e, olds) in &old_by {
        if let (Some(news), [o]) = (new_by.get(e), olds.as_slice())
            && let [n] = news.as_slice()
        {
            map.insert(o.key, new_key(n));
            taken.insert(n.uid);
        }
    }
    for c in old.iter().filter(|c| in_scope(&c.key)) {
        match map.get(&c.key) {
            Some(n) => plan.mapped.push((c.key, *n)),
            None => plan.vanished.push(c.key),
        }
    }
    plan.added = new
        .iter()
        .filter(|f| !taken.contains(&f.uid))
        .map(new_key)
        .collect();
    for p in pending.iter().filter(|p| in_scope(&p.target)) {
        match map.get(&p.target) {
            Some(n) => plan.retarget.push((p.operation, *n)),
            None => plan.review.push(p.operation),
        }
    }
    plan.mapped.sort();
    plan.vanished.sort();
    plan.added.sort();
    plan
}
