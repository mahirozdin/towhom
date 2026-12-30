// SPDX-License-Identifier: AGPL-3.0-only
//! Organization memberships, invitations and the audit trail over the REST surface (P14.01; blueprint §13.2,
//! owner decision KR40, ADR-0010, ADR-0026; I-09, I-11).
//!
//! * **Members** (`GET /v1/memberships`, any active member): every membership of the request organization that is
//!   not removed, product IDs only (never an address or a name).
//! * **Invite** (`POST /v1/memberships`, owner or admin): by product user ID (the invitee copies it from
//!   `GET /v1/me`); the membership starts `invited` and grants nothing — `tenancy::authz::authorize` admits only
//!   `active` memberships. Idempotent by state (the same person with the same role answers the open invitation); a
//!   removed member can be invited again. The schema keeps a personal organization at its single owner
//!   (`400`; the service never branches on the organization kind).
//! * **Accept** (`POST /v1/memberships/{id}/accept`, the invitee): [`tenancy::authz::authorize_invitee`] finds the
//!   caller's own invitation and locks it in a transaction scoped to the inviting organization; it becomes `active`.
//!   `X-Organization-Id` may be absent or name that organization; any other is `404`.
//! * **Role change and removal** (owner or admin): `admin` / `member` only; the owner's membership is never changed
//!   or removed here (`403`, ownership transfer is not part of the MVP API). Removal sets `removed` (never a
//!   tombstone, so the person can be invited again); the membership is refused from the next request on. The
//!   removal also revokes the member's account grants, team memberships and agent grants and deletes their webhook
//!   endpoints (P14.21), so a re-invited member starts with nothing.
//! * **Audit trail** (`GET /v1/audit`): owners and admins read the organization's events, members only their own
//!   (actor = the caller); newest first with an opaque page token. Metadata only (I-06).
//!
//! Every change is audited (`membership.invite`, `.accept`, `.role_change`, `.remove`). All of it is first-party
//! only: an agent token is refused (`403`, none of these scopes is grantable).

use base64::Engine;
use domain::id::{MembershipId, Uuid};
use storage::audit::{self, AuditEvent, AuditOutcome};
use tenancy::authz::{OrgRole, Permission};

use crate::agents::current_agent;
use crate::{Caller, MembershipSummary, Service, ServiceError, new_id, now_ms};

/// Most memberships one list answers.
pub const MAX_LISTED_MEMBERSHIPS: i64 = 500;
/// Default and largest audit page.
pub const DEFAULT_AUDIT_PAGE: i64 = 50;
/// Largest audit page.
pub const MAX_AUDIT_PAGE: i64 = 200;

/// A stored membership status.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MembershipStatus {
    /// Waiting for the invitee; grants nothing.
    Invited,
    /// A member.
    Active,
    /// Suspended by the organization.
    Suspended,
    /// Removed (answered only by a removal).
    Removed,
}

impl MembershipStatus {
    /// The stored and wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Invited => "invited",
            Self::Active => "active",
            Self::Suspended => "suspended",
            Self::Removed => "removed",
        }
    }

    fn parse(s: &str) -> Option<Self> {
        [Self::Invited, Self::Active, Self::Suspended, Self::Removed]
            .into_iter()
            .find(|v| v.as_str() == s)
    }
}

/// One membership as listed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MembershipView {
    /// The membership.
    pub id: Uuid,
    /// The member's product user ID.
    pub user: Uuid,
    /// The role.
    pub role: OrgRole,
    /// The status.
    pub status: MembershipStatus,
    /// Who invited it, when it was invited.
    pub invited_by: Option<Uuid>,
    /// Creation time (Unix ms).
    pub created_at_ms: i64,
    /// Optimistic revision.
    pub revision: i64,
}

/// One open invitation of the caller.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct InvitationView {
    /// The invited membership.
    pub membership: Uuid,
    /// The inviting organization.
    pub organization: Uuid,
    /// Its display name.
    pub organization_name: String,
    /// The offered role.
    pub role: OrgRole,
    /// When the invitation was made (Unix ms).
    pub invited_at_ms: i64,
}

/// One audit event as listed (metadata only).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditEventView {
    /// The event.
    pub id: Uuid,
    /// `user`, `agent`, `automation` or `system`.
    pub actor_type: String,
    /// The actor; `None` for the system.
    pub actor_id: Option<Uuid>,
    /// The action code.
    pub action: String,
    /// `<kind>:<uuid>`.
    pub target: Option<String>,
    /// `allowed`, `denied`, `succeeded` or `failed`.
    pub outcome: String,
    /// The policy version.
    pub policy_version: Option<i64>,
    /// The approval reference.
    pub approval: Option<Uuid>,
    /// The request ID.
    pub request_id: Option<String>,
    /// When (Unix ms).
    pub at_ms: i64,
}

/// One page of the audit trail.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AuditPage {
    /// The events, newest first.
    pub events: Vec<AuditEventView>,
    /// The opaque token of the next (older) page; `None` on the last page.
    pub next_page_token: Option<String>,
}

macro_rules! membership_columns {
    () => {
        "id::text, user_id::text, role, status, invited_by_membership_id::text,
         (extract(epoch FROM created_at) * 1000)::int8, revision"
    };
}

type MembershipRow = (String, String, String, String, Option<String>, i64, i64);

fn membership_view(r: MembershipRow) -> Result<MembershipView, ServiceError> {
    let bad = || ServiceError::Internal("unreadable_membership");
    Ok(MembershipView {
        id: r.0.parse().map_err(|_| bad())?,
        user: r.1.parse().map_err(|_| bad())?,
        role: OrgRole::parse(&r.2).ok_or_else(bad)?,
        status: MembershipStatus::parse(&r.3).ok_or_else(bad)?,
        invited_by: r.4.map(|v| v.parse().map_err(|_| bad())).transpose()?,
        created_at_ms: r.5,
        revision: r.6,
    })
}

fn audit_err(_: audit::AuditError) -> ServiceError {
    ServiceError::Internal("audit")
}

fn first_party_only() -> Result<(), ServiceError> {
    if current_agent().is_some() {
        Err(ServiceError::ScopeRequired)
    } else {
        Ok(())
    }
}

fn assignable(role: OrgRole) -> Result<(), ServiceError> {
    if role == OrgRole::Owner {
        Err(ServiceError::BadRequest("role must be admin or member"))
    } else {
        Ok(())
    }
}

fn encode_page_token(at_us: i64, id: Uuid) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(format!("{at_us}:{id}"))
}

fn decode_page_token(token: &str) -> Result<(i64, Uuid), ServiceError> {
    let bad = || ServiceError::BadRequest("malformed page_token");
    let raw = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(token)
        .map_err(|_| bad())?;
    let text = String::from_utf8(raw).map_err(|_| bad())?;
    let (at, id) = text.split_once(':').ok_or_else(bad)?;
    Ok((
        at.parse().map_err(|_| bad())?,
        id.parse().map_err(|_| bad())?,
    ))
}

impl Service {
    async fn record_membership_event(
        &self,
        tx: &mut sqlx::PgConnection,
        organization: domain::id::OrganizationId,
        caller: &Caller,
        action: &str,
        membership: Uuid,
        request_id: Option<&str>,
    ) -> Result<(), ServiceError> {
        let mut event = AuditEvent::new(
            organization,
            crate::agents::audit_actor(caller.user),
            action,
            AuditOutcome::Succeeded,
            now_ms(),
        );
        event.target = Some(("membership", membership));
        event.request_id = request_id;
        audit::record(tx, &event).await.map_err(audit_err)?;
        Ok(())
    }

    /// `GET /v1/memberships`: the request organization's memberships that are not removed, oldest first.
    pub async fn list_memberships(
        &self,
        caller: &Caller,
    ) -> Result<Vec<MembershipView>, ServiceError> {
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MembersRead).await?;
        self.charge(&auth, None)?;
        let rows: Vec<MembershipRow> = sqlx::query_as(concat!(
            "SELECT ",
            membership_columns!(),
            " FROM memberships WHERE status <> 'removed' AND deleted_at IS NULL
              ORDER BY created_at, id LIMIT $1"
        ))
        .bind(MAX_LISTED_MEMBERSHIPS)
        .fetch_all(&mut *auth.tx)
        .await?;
        rows.into_iter().map(membership_view).collect()
    }

    /// `POST /v1/memberships`: invites the product user `user` as `role` (KR40).
    pub async fn invite_member(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        user: Uuid,
        role: OrgRole,
    ) -> Result<MembershipView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        assignable(role)?;
        let mut auth = self.begin(caller, Permission::MembersManage).await?;
        self.charge(&auth, None)?;
        let organization = auth.context.organization;
        let inviter = auth.context.membership;
        let existing: Option<MembershipRow> = sqlx::query_as(concat!(
            "SELECT ",
            membership_columns!(),
            " FROM memberships WHERE user_id = $1::uuid FOR UPDATE"
        ))
        .bind(user.to_string())
        .fetch_optional(&mut *auth.tx)
        .await?;
        let row: MembershipRow = match existing.map(membership_view).transpose()? {
            Some(m) if m.status == MembershipStatus::Invited && m.role == role => return Ok(m),
            Some(m) if m.status == MembershipStatus::Removed => {
                let row: Result<MembershipRow, sqlx::Error> = sqlx::query_as(concat!(
                    "UPDATE memberships SET status = 'invited', role = $2, invited_by_membership_id = $3::uuid
                      WHERE id = $1::uuid AND deleted_at IS NULL RETURNING ",
                    membership_columns!()
                ))
                .bind(m.id.to_string())
                .bind(role.as_str())
                .bind(inviter.to_string())
                .fetch_one(&mut *auth.tx)
                .await;
                row.map_err(|e| match e {
                    sqlx::Error::RowNotFound => ServiceError::Conflict,
                    other => other.into(),
                })?
            }
            Some(_) => return Err(ServiceError::Conflict),
            None => {
                let row: Result<MembershipRow, sqlx::Error> = sqlx::query_as(concat!(
                    "INSERT INTO memberships (id, organization_id, user_id, role, status, invited_by_membership_id)
                     VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'invited', $5::uuid) RETURNING ",
                    membership_columns!()
                ))
                .bind(new_id()?.to_string())
                .bind(organization.to_string())
                .bind(user.to_string())
                .bind(role.as_str())
                .bind(inviter.to_string())
                .fetch_one(&mut *auth.tx)
                .await;
                match row {
                    Ok(r) => r,
                    // The user does not exist (the foreign key is checked without RLS, so an unknown ID is
                    // indistinguishable from one the organization cannot see).
                    Err(sqlx::Error::Database(e)) if e.is_foreign_key_violation() => {
                        return Err(ServiceError::NotFound);
                    }
                    Err(sqlx::Error::Database(e)) if e.is_unique_violation() => {
                        return Err(ServiceError::Conflict);
                    }
                    // The schema keeps a personal organization at its single owner (one code path, D-23: the
                    // service does not branch on the organization kind).
                    Err(sqlx::Error::Database(e)) if e.is_check_violation() => {
                        return Err(ServiceError::BadRequest(
                            "a personal organization has exactly one member",
                        ));
                    }
                    Err(e) => return Err(e.into()),
                }
            }
        };
        let view = membership_view(row)?;
        self.record_membership_event(
            &mut auth.tx,
            organization,
            caller,
            "membership.invite",
            view.id,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// Locks a membership of the request organization for an owner or admin change; the owner's is `403`, a
    /// removed or unknown one `404`.
    async fn lock_managed(
        tx: &mut sqlx::PgConnection,
        membership: Uuid,
    ) -> Result<MembershipView, ServiceError> {
        let row: Option<MembershipRow> = sqlx::query_as(concat!(
            "SELECT ",
            membership_columns!(),
            " FROM memberships WHERE id = $1::uuid AND status <> 'removed' AND deleted_at IS NULL FOR UPDATE"
        ))
        .bind(membership.to_string())
        .fetch_optional(&mut *tx)
        .await?;
        let view = membership_view(row.ok_or(ServiceError::NotFound)?)?;
        if view.role == OrgRole::Owner {
            return Err(ServiceError::ScopeRequired);
        }
        Ok(view)
    }

    /// `PATCH /v1/memberships/{id}`: sets the role of a non-owner membership (desired state).
    pub async fn change_membership_role(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        membership: Uuid,
        role: OrgRole,
    ) -> Result<MembershipView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        assignable(role)?;
        let mut auth = self.begin(caller, Permission::MembersManage).await?;
        self.charge(&auth, None)?;
        let current = Self::lock_managed(&mut auth.tx, membership).await?;
        if current.role == role {
            return Ok(current);
        }
        let row: MembershipRow = sqlx::query_as(concat!(
            "UPDATE memberships SET role = $2 WHERE id = $1::uuid RETURNING ",
            membership_columns!()
        ))
        .bind(membership.to_string())
        .bind(role.as_str())
        .fetch_one(&mut *auth.tx)
        .await?;
        let view = membership_view(row)?;
        let organization = auth.context.organization;
        self.record_membership_event(
            &mut auth.tx,
            organization,
            caller,
            "membership.role_change",
            view.id,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// P14.21: everything a removed membership held goes with the removal, in its transaction, so a re-invite of
    /// the same row restores nothing: live account grants are revoked, team memberships end (team grants reach
    /// accounts too), live agent grants are revoked (their tokens are refused from the next request) and the
    /// member's webhook endpoints — an agent's included — are deleted with their delivery log. The member's own
    /// folders, filters, placements and their history are deleted too (P25.03). Revoked grants stay as history;
    /// nothing at the provider changes.
    pub(crate) async fn revoke_holdings(
        tx: &mut sqlx::PgConnection,
        membership: Uuid,
    ) -> Result<(), ServiceError> {
        let id = membership.to_string();
        for sql in [
            "UPDATE mailbox_grants SET revoked_at = now()
              WHERE grantee_membership_id = $1::uuid AND revoked_at IS NULL",
            "DELETE FROM team_members WHERE membership_id = $1::uuid",
            "DELETE FROM webhook_endpoints WHERE membership_id = $1::uuid",
            "UPDATE agent_grants SET revoked_at = now() WHERE membership_id = $1::uuid AND revoked_at IS NULL",
            "DELETE FROM folder_placements t USING memberships m
              WHERE m.id = $1::uuid AND t.organization_id = m.organization_id AND t.user_id = m.user_id",
            "DELETE FROM folder_operations t USING memberships m
              WHERE m.id = $1::uuid AND t.organization_id = m.organization_id AND t.user_id = m.user_id",
            "DELETE FROM folder_requests t USING memberships m
              WHERE m.id = $1::uuid AND t.organization_id = m.organization_id AND t.user_id = m.user_id",
            "DELETE FROM user_folders t USING memberships m
              WHERE m.id = $1::uuid AND t.organization_id = m.organization_id AND t.user_id = m.user_id",
        ] {
            sqlx::query(sql).bind(&id).execute(&mut *tx).await?;
        }
        Ok(())
    }

    /// `DELETE /v1/memberships/{id}`: removes a non-owner membership or withdraws an invitation.
    pub async fn remove_membership(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        membership: Uuid,
    ) -> Result<MembershipView, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MembersManage).await?;
        self.charge(&auth, None)?;
        Self::lock_managed(&mut auth.tx, membership).await?;
        let row: MembershipRow = sqlx::query_as(concat!(
            "UPDATE memberships SET status = 'removed' WHERE id = $1::uuid RETURNING ",
            membership_columns!()
        ))
        .bind(membership.to_string())
        .fetch_one(&mut *auth.tx)
        .await?;
        Self::revoke_holdings(&mut auth.tx, membership).await?;
        let view = membership_view(row)?;
        let organization = auth.context.organization;
        self.record_membership_event(
            &mut auth.tx,
            organization,
            caller,
            "membership.remove",
            view.id,
            request_id,
        )
        .await?;
        auth.tx.commit().await?;
        Ok(view)
    }

    /// `POST /v1/memberships/{id}/accept`: the invitee accepts their own invitation (a repeat answers it again).
    pub async fn accept_membership(
        &self,
        caller: &Caller,
        key: &str,
        request_id: Option<&str>,
        membership: Uuid,
    ) -> Result<MembershipSummary, ServiceError> {
        crate::actions::validate_key(key)?;
        first_party_only()?;
        self.charge_user(caller)?;
        let mut invitee = tenancy::authz::authorize_invitee(
            &self.pool,
            caller.user,
            MembershipId::from_uuid(membership),
        )
        .await?;
        // A named organization must be the inviting one (an unknown or other one is not_found, like everywhere).
        if caller
            .organization
            .is_some_and(|o| o != invitee.organization)
        {
            return Err(ServiceError::NotFound);
        }
        if invitee.pending {
            sqlx::query("UPDATE memberships SET status = 'active' WHERE id = $1::uuid")
                .bind(membership.to_string())
                .execute(&mut *invitee.tx)
                .await?;
            self.record_membership_event(
                &mut invitee.tx,
                invitee.organization,
                caller,
                "membership.accept",
                membership,
                request_id,
            )
            .await?;
            invitee.tx.commit().await?;
        }
        Ok(MembershipSummary {
            organization: invitee.organization,
            kind: invitee.organization_kind,
            name: invitee.organization_name,
            role: invitee.role,
        })
    }

    /// `GET /v1/me/invitations`: the caller's open invitations across organizations, newest first.
    pub async fn list_my_invitations(
        &self,
        caller: &Caller,
    ) -> Result<Vec<InvitationView>, ServiceError> {
        first_party_only()?;
        self.charge_user(caller)?;
        let mut tx = self.pool.begin().await?;
        sqlx::query("SELECT set_config($1, $2, true)")
            .bind(tenancy::USER_SETTING)
            .bind(caller.user.to_string())
            .execute(&mut *tx)
            .await?;
        let rows: Vec<(String, String, String, String, i64)> = sqlx::query_as(
            "SELECT membership_id::text, organization_id::text, name, role,
                    (extract(epoch FROM invited_at) * 1000)::int8
               FROM towhom_user_invitations()",
        )
        .fetch_all(&mut *tx)
        .await?;
        tx.rollback().await?;
        let bad = || ServiceError::Internal("unreadable_invitation");
        rows.into_iter()
            .map(|(m, o, name, role, at)| {
                Ok(InvitationView {
                    membership: m.parse().map_err(|_| bad())?,
                    organization: o.parse().map_err(|_| bad())?,
                    organization_name: name,
                    role: OrgRole::parse(&role).ok_or_else(bad)?,
                    invited_at_ms: at,
                })
            })
            .collect()
    }

    /// The per-user quota for calls that run before any organization is known (invitations).
    fn charge_user(&self, caller: &Caller) -> Result<(), ServiceError> {
        self.quota
            .check(
                &[billing::quota::Subject::User(caller.user)],
                now_ms() as u64,
            )
            .map_err(|e| ServiceError::RateLimited {
                retry_after_s: e.retry_after_s,
            })
    }

    /// `GET /v1/audit`: the organization's events for owners and admins, the caller's own for members — their own
    /// acts and those of their own agent grants (P14.11: an agent's call is audited as the agent).
    pub async fn list_audit_events(
        &self,
        caller: &Caller,
        page_token: Option<&str>,
        limit: Option<i64>,
    ) -> Result<AuditPage, ServiceError> {
        first_party_only()?;
        let limit = limit.unwrap_or(DEFAULT_AUDIT_PAGE);
        if !(1..=MAX_AUDIT_PAGE).contains(&limit) {
            return Err(ServiceError::BadRequest("limit must be 1-200"));
        }
        let after = page_token.map(decode_page_token).transpose()?;
        let mut auth = self.begin(caller, Permission::AuditReadOwn).await?;
        self.charge(&auth, None)?;
        let everyone = auth.context.role.allows(Permission::AuditReadOrganization);
        type Row = (
            String,
            String,
            Option<String>,
            String,
            Option<String>,
            String,
            Option<i64>,
            Option<String>,
            Option<String>,
            i64,
        );
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT id::text, actor_type, actor_id::text, action, target_ref, outcome, policy_version,
                    approval_ref::text, request_id,
                    ((extract(epoch FROM at) * 1000000)::numeric)::int8
               FROM audit_events
              WHERE ($1 OR (actor_type = 'user' AND actor_id = $2::uuid)
                        OR (actor_type = 'agent' AND actor_id IN (
                                SELECT id FROM agent_grants WHERE membership_id = $6::uuid)))
                AND ($3::int8 IS NULL
                     OR at < timestamptz 'epoch' + $3::int8 * interval '1 microsecond'
                     OR (at = timestamptz 'epoch' + $3::int8 * interval '1 microsecond' AND id < $4::uuid))
              ORDER BY at DESC, id DESC
              LIMIT $5",
        )
        .bind(everyone)
        .bind(caller.user.to_string())
        .bind(after.map(|a| a.0))
        .bind(after.map(|a| a.1.to_string()))
        .bind(limit + 1)
        .bind(auth.context.membership.to_string())
        .fetch_all(&mut *auth.tx)
        .await?;
        let more = rows.len() as i64 > limit;
        let bad = || ServiceError::Internal("unreadable_audit_event");
        let mut events = Vec::new();
        let mut last = None;
        for r in rows.into_iter().take(limit as usize) {
            let id: Uuid = r.0.parse().map_err(|_| bad())?;
            last = Some((r.9, id));
            events.push(AuditEventView {
                id,
                actor_type: r.1,
                actor_id: r.2.map(|v| v.parse().map_err(|_| bad())).transpose()?,
                action: r.3,
                target: r.4,
                outcome: r.5,
                policy_version: r.6,
                approval: r.7.map(|v| v.parse().map_err(|_| bad())).transpose()?,
                request_id: r.8,
                at_ms: r.9.div_euclid(1000),
            });
        }
        Ok(AuditPage {
            events,
            next_page_token: if more {
                last.map(|(at, id)| encode_page_token(at, id))
            } else {
                None
            },
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_tokens_round_trip_and_reject_garbage() {
        let id: Uuid = "01900000-0000-7000-8000-0000000000aa".parse().unwrap();
        let t = encode_page_token(1_765_000_000_123_456, id);
        assert_eq!(decode_page_token(&t), Ok((1_765_000_000_123_456, id)));
        for bad in ["", "!!", "bm90LWEtdG9rZW4", "MTIzOm5vdC1hLXV1aWQ"] {
            assert!(
                matches!(decode_page_token(bad), Err(ServiceError::BadRequest(_))),
                "{bad}"
            );
        }
    }

    #[test]
    fn the_owner_role_is_never_assigned() {
        assert!(assignable(OrgRole::Owner).is_err());
        assert!(assignable(OrgRole::Admin).is_ok());
        assert!(assignable(OrgRole::Member).is_ok());
    }
}
