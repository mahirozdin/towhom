// SPDX-License-Identifier: AGPL-3.0-only
//! Device security (P12.07; threat model "device theft / shared browser"): the caller's own signed-in sessions,
//! listed and revoked over `auth::session`. `GET /v1/sessions` and `DELETE /v1/sessions/{session_id}` reach them
//! only through these methods (I-11).
//!
//! A session is the user's, not an organization's: the request organization is still authorized (step 2,
//! [`Permission::OwnDevicesManage`], held by every role) and charged like any call, but the rows read and changed
//! are the caller's own (`auth::session` runs them in a user-scoped transaction), so another user's session is
//! never visible — revoking it is `404` exactly like an unknown one. Revoking protects the account, so it needs no
//! step-up. Nothing returned names a token, an address or a location.

use domain::id::Uuid;
use tenancy::authz::Permission;

use crate::{Caller, Service, ServiceError, now_s};

/// The session a request was made with: its caller and the session its token belongs to.
#[derive(Clone, Debug)]
pub struct SessionCaller {
    /// The caller (user, request organization, last authentication).
    pub caller: Caller,
    /// The session of the presented access token.
    pub session: Uuid,
}

/// One live session as listed to its user.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SessionView {
    /// The session.
    pub session: Uuid,
    /// The installation ID the device reported at sign-in.
    pub device_id: String,
    /// The platform the device reported at sign-in.
    pub platform: String,
    /// Last identity-provider authentication (Unix seconds); the session's creation when the provider named no time.
    pub authenticated_at_s: i64,
    /// Last token refresh (Unix seconds); `None` before the first.
    pub last_used_at_s: Option<i64>,
    /// Absolute expiry (Unix seconds).
    pub expires_at_s: i64,
    /// The session of the requesting token.
    pub current: bool,
}

/// Which session `DELETE /v1/sessions/{session_id}` names.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SessionTarget {
    /// The requesting session (`current`).
    Current,
    /// A session by ID.
    Id(Uuid),
}

impl SessionTarget {
    /// Parses the path segment: `current` or a UUID; anything else is `404` (like an unknown session).
    pub fn parse(raw: &str) -> Result<Self, ServiceError> {
        if raw == "current" {
            return Ok(Self::Current);
        }
        raw.parse::<Uuid>()
            .map(Self::Id)
            .map_err(|_| ServiceError::NotFound)
    }
}

/// The answer to a revoke.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SessionRevoked {
    /// The revoked session.
    pub session: Uuid,
    /// It was the requesting session (this device is signed out).
    pub current: bool,
}

fn internal(_: auth::session::SessionError) -> ServiceError {
    ServiceError::Internal("session")
}

impl Service {
    /// Resolves a bearer access token to its user, last authentication and session (401 like
    /// [`Service::authenticate`]).
    pub async fn authenticate_with_session(
        &self,
        access_token: &str,
        organization: Option<domain::id::OrganizationId>,
    ) -> Result<SessionCaller, ServiceError> {
        match auth::session::authenticate(&self.pool, access_token, now_s()).await {
            Ok(ctx) => Ok(SessionCaller {
                caller: Caller {
                    user: ctx.user,
                    organization,
                    authenticated_at_s: Some(ctx.authenticated_at),
                },
                session: ctx.session,
            }),
            Err(auth::session::SessionError::Unauthenticated) => Err(ServiceError::Unauthorized),
            Err(_) => Err(ServiceError::Internal("authentication")),
        }
    }

    /// `GET /v1/sessions`: the caller's live sessions, newest first, the requesting one marked `current`.
    pub async fn list_sessions(
        &self,
        who: &SessionCaller,
    ) -> Result<Vec<SessionView>, ServiceError> {
        let auth = self
            .begin(&who.caller, Permission::OwnDevicesManage)
            .await?;
        self.charge(&auth, None)?;
        drop(auth);
        let rows = auth::session::list_sessions(&self.pool, who.caller.user, now_s())
            .await
            .map_err(internal)?;
        Ok(rows
            .into_iter()
            .map(|s| SessionView {
                current: s.session == who.session,
                session: s.session,
                device_id: s.device_id,
                platform: s.platform,
                authenticated_at_s: s.authenticated_at,
                last_used_at_s: s.last_used_at,
                expires_at_s: s.expires_at,
            })
            .collect())
    }

    /// `DELETE /v1/sessions/{session_id}`: revokes one of the caller's sessions and every token of it. `404` for
    /// another user's, an unknown or an already revoked session.
    pub async fn revoke_session(
        &self,
        who: &SessionCaller,
        key: &str,
        target: SessionTarget,
    ) -> Result<SessionRevoked, ServiceError> {
        crate::actions::validate_key(key)?;
        let auth = self
            .begin(&who.caller, Permission::OwnDevicesManage)
            .await?;
        self.charge(&auth, None)?;
        drop(auth);
        let session = match target {
            SessionTarget::Current => who.session,
            SessionTarget::Id(id) => id,
        };
        let current = session == who.session;
        let revoked =
            auth::session::revoke_session(&self.pool, who.caller.user, session, current, now_s())
                .await
                .map_err(internal)?;
        if !revoked {
            return Err(ServiceError::NotFound);
        }
        Ok(SessionRevoked { session, current })
    }
}
