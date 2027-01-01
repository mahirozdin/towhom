// SPDX-License-Identifier: AGPL-3.0-only
//! The REST route table (P5.04, I-09): every operation of `contracts/openapi.yaml` declares its
//! authorization here. There is no "unchecked" entry — an operation is either public (no token, no tenant
//! data) or names the permission [`tenancy::authz::authorize`] checks before the handler runs. The
//! cross-tenant harness (`tests/authorization.rs`) fails when a contract operation is missing from this table.
//!
//! P5.13: the declared permission is the one the handler's service method passes to `authorize`
//! (`service::Service`); mailbox endpoints additionally check a live grant on the account. `WS /v1/live` is not
//! an OpenAPI operation, so its declaration is [`LIVE`], run through the same harness.
//!
//! P8.04: connecting an account needs `MailboxModify` (the caller gets a `manage` grant on what they connect);
//! disconnecting additionally needs a live `manage` grant on the account and a recent authentication (step-up).

use tenancy::authz::{Access, Declared, Permission};

/// Declared authorization of every REST operation, by `operationId`.
pub const ROUTES: &[Declared] = &[
    Declared {
        id: "getHealth",
        access: Access::Public,
    },
    Declared {
        id: "getCapabilities",
        access: Access::Public,
    },
    // P6.11: product sign-in runs before any session exists: public, no tenant data, nothing beyond the
    // caller's own login.
    Declared {
        id: "authorizeSignIn",
        access: Access::Public,
    },
    Declared {
        id: "signInCallback",
        access: Access::Public,
    },
    Declared {
        id: "requestToken",
        access: Access::Public,
    },
    Declared {
        id: "getMe",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P15.01: the request organization's plan, like getMe readable by every active member.
    Declared {
        id: "getEntitlements",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P8 review r1: listing needs what reading an account needs; only accounts with a live grant are returned.
    Declared {
        id: "listAccounts",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "connectAccount",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "disconnectAccount",
        access: Access::Member(Permission::MailboxModify),
    },
    // P20.13: a live `manage` grant and a recent authentication are checked by the service, as for a disconnect.
    Declared {
        id: "renewAccountCredential",
        access: Access::Member(Permission::MailboxModify),
    },
    // P12.21: the From picker reads an account's sender addresses with a draft grant (service::aliases authorizes
    // MailboxRead, then the grant); declaring, verifying and removing an alias need a manage grant (MailboxModify).
    Declared {
        id: "listSenderAddresses",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "addSenderAlias",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "removeSenderAlias",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "verifySenderAlias",
        access: Access::Member(Permission::MailboxModify),
    },
    // P21.07: the name recipients see; needs a manage grant, as an alias change.
    Declared {
        id: "setSenderName",
        access: Access::Member(Permission::MailboxModify),
    },
    // P12.12: autodiscovery for the "Other" preset needs what connecting needs; it reads nothing of the tenant.
    Declared {
        id: "discoverAccountSettings",
        access: Access::Member(Permission::MailboxModify),
    },
    // P8.13: starting a mailbox OAuth needs what connecting needs, plus a live `manage` grant on the account
    // (checked by the service). The provider's callback carries no session (a browser navigation from the
    // provider): public, bound to the pending authorization its single-use `state` names.
    Declared {
        id: "authorizeAccountOAuth",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "accountOAuthCallback",
        access: Access::Public,
    },
    Declared {
        id: "getAccountSnapshot",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "getAccountChanges",
        access: Access::Member(Permission::MailboxRead),
    },
    // P8.15: streams read mail: a live grant on the account (any scope) is checked by the service, and the
    // stream endpoints verify the short-lived grant against the authenticated caller.
    Declared {
        id: "getStreamGrant",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "getMessageBody",
        access: Access::Member(Permission::MailboxRead),
    },
    // P21.12: the message source, a stream like the body with its own grant.
    Declared {
        id: "getMessageSource",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "getAttachment",
        access: Access::Member(Permission::MailboxRead),
    },
    // P14.20: the attachment descriptors of a message read mail like a stream (any scope).
    Declared {
        id: "listAttachments",
        access: Access::Member(Permission::MailboxRead),
    },
    // P16.22: envelopes read mail like a stream (any scope on the account; agents need `mail:body`, the contract
    // scope).
    Declared {
        id: "getMessageEnvelopes",
        access: Access::Member(Permission::MailboxRead),
    },
    // P8.20: the image proxy reads mail like a stream (any scope); one-click unsubscribe acts for the mailbox
    // owner at the list, so the service also needs a live `manage` grant on the account.
    Declared {
        id: "getRemoteImage",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "unsubscribeMessage",
        access: Access::Member(Permission::MailboxModify),
    },
    // P10.01: an override is the caller's own view state (never a provider change, I-07): a live grant of any scope
    // on the message's account, checked by the service.
    Declared {
        id: "changeClassificationOverride",
        access: Access::Member(Permission::MailboxRead),
    },
    // P10.04: custom smart boxes are the caller's own view state (never a provider change, I-07); every member may
    // keep boxes, and the service limits their filters to the caller's live grants.
    Declared {
        id: "listSmartBoxes",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createSmartBox",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "getSmartBox",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "updateSmartBox",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "deleteSmartBox",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "previewSmartBox",
        access: Access::Member(Permission::MailboxRead),
    },
    // P25.03: the caller's own folders (a view, never a provider change, I-07); a live mailbox grant and a first-party
    // session are checked by the service.
    Declared {
        id: "listUserFolders",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createUserFolder",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "updateUserFolder",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "deleteUserFolder",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "saveUserFolderFilter",
        access: Access::Member(Permission::MailboxRead),
    },
    // P25.04: operations on these folders, their history and undo; as above.
    Declared {
        id: "listFolderOperations",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "applyFolderOperation",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "undoFolderOperation",
        access: Access::Member(Permission::MailboxRead),
    },
    // P14.10: automation policies are the caller's own configuration (draft-only, I-08); every member may keep them,
    // and the service requires a draft-capable grant on the policy's account to save or enable one.
    Declared {
        id: "listAutomations",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createAutomation",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "getAutomation",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "updateAutomation",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "killAutomation",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "dryRunAutomation",
        access: Access::Member(Permission::MailboxRead),
    },
    // P12.04: snoozes and follow-ups are the caller's own view state (never a provider change, I-07): any live
    // grant on the target's account, checked by the service; a member without any grant gets 404 on the list.
    // The scheduled-send list shows sends of the accounts the caller reads. Working hours are the caller's own
    // profile setting, like getMe readable and writable by every active member.
    Declared {
        id: "listReminders",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createReminder",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "cancelReminder",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "listScheduledSends",
        access: Access::Member(Permission::MailboxRead),
    },
    // P12.07: the caller's own sessions (devices); every role holds OwnDevicesManage, the rows are the user's own.
    Declared {
        id: "listSessions",
        access: Access::Member(Permission::OwnDevicesManage),
    },
    Declared {
        id: "revokeSession",
        access: Access::Member(Permission::OwnDevicesManage),
    },
    // P10.13: push subscriptions of the caller's own devices and the caller's own preview consent (every role holds
    // OwnDevicesManage). Changing them needs `profile:write`, which no agent grant can hold.
    Declared {
        id: "registerPush",
        access: Access::Member(Permission::OwnDevicesManage),
    },
    Declared {
        id: "unregisterPush",
        access: Access::Member(Permission::OwnDevicesManage),
    },
    Declared {
        id: "getNotificationPreviews",
        access: Access::Member(Permission::OwnDevicesManage),
    },
    Declared {
        id: "setNotificationPreviews",
        access: Access::Member(Permission::OwnDevicesManage),
    },
    // P14.02: agent grants are issued, listed and revoked by the member for their own membership (every role;
    // the accounts must be readable by the member). First-party only: no agent can hold `grants:manage`.
    // P14.01 (KR40, ADR-0026): any active member reads the member list; inviting, changing a role and removing
    // need members.manage (owner, admin). Accepting and listing one's own invitations run for a person who is not an
    // active member of the inviting organization yet: the service runs the invitee check
    // (`tenancy::authz::authorize_invitee`, the caller's own `invited` membership, scoped to its organization)
    // instead of `authorize`; the declared permission is what an active member of that organization holds.
    Declared {
        id: "listMemberships",
        access: Access::Member(Permission::MembersRead),
    },
    Declared {
        id: "inviteMember",
        access: Access::Member(Permission::MembersManage),
    },
    Declared {
        id: "changeMembershipRole",
        access: Access::Member(Permission::MembersManage),
    },
    Declared {
        id: "removeMembership",
        access: Access::Member(Permission::MembersManage),
    },
    Declared {
        id: "acceptMembership",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "listMyInvitations",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P14.18: the agent read surface reads mail metadata like a snapshot: a live grant on the account (any scope) is
    // checked by the service (`service::mail_read`); the event replay is filtered to the caller's grants and membership.
    Declared {
        id: "listFolders",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "listMessages",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "getThread",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "listEvents",
        access: Access::Member(Permission::MailboxRead),
    },
    // P14.01: every role reads its own audit events; owners and admins (audit.read_organization) read all of them.
    Declared {
        id: "listAuditEvents",
        access: Access::Member(Permission::AuditReadOwn),
    },
    // P14.25: organizations, teams, mailbox grants and policies (all first-party only). Listing and creating
    // organizations runs in the request organization like getMe (the new company organization is written in a
    // transaction scoped to itself, the caller its owner). Teams: any member reads, owners and admins manage. Mailbox
    // grants: every role holds MailboxRead; the service then requires mailbox_grants.manage (owner, admin) or a live
    // `manage` grant on the account, else 404. Policies: members read those that apply to them, owners and admins
    // write them.
    Declared {
        id: "listOrganizations",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "createOrganization",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "listTeams",
        access: Access::Member(Permission::MembersRead),
    },
    Declared {
        id: "createTeam",
        access: Access::Member(Permission::TeamsManage),
    },
    Declared {
        id: "putTeamMember",
        access: Access::Member(Permission::TeamsManage),
    },
    Declared {
        id: "removeTeamMember",
        access: Access::Member(Permission::TeamsManage),
    },
    Declared {
        id: "listMailboxGrants",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createMailboxGrant",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "revokeMailboxGrant",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "listPolicies",
        access: Access::Member(Permission::PoliciesRead),
    },
    Declared {
        id: "putPolicy",
        access: Access::Member(Permission::PoliciesManage),
    },
    Declared {
        id: "listAgentGrants",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createAgentGrant",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "revokeAgentGrant",
        access: Access::Member(Permission::MailboxRead),
    },
    // P14.12: the MCP consent screen; the decision issues an `mcp` agent grant exactly like createAgentGrant.
    Declared {
        id: "getMcpAuthorization",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "decideMcpAuthorization",
        access: Access::Member(Permission::MailboxRead),
    },
    // P14.05: webhook endpoints belong to the member (every role; account limits must be readable by the member);
    // an agent with `webhooks:manage` manages only the endpoints it created.
    Declared {
        id: "listWebhooks",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "createWebhook",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "deleteWebhook",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "rotateWebhookSecret",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "listWebhookDeliveries",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "replayWebhookDelivery",
        access: Access::Member(Permission::MailboxRead),
    },
    // P14.03: the approval queue. Listing is any member (only approvals of accounts they can send from) or an agent
    // (its own requests); requesting is an agent with mail:send and a sending member; preview and decision are
    // first-party only and need a send grant on the account.
    Declared {
        id: "listApprovals",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "requestApproval",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "getApproval",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "decideApproval",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "getWorkingHours",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "setWorkingHours",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P8.23: the backfill's progress is read like the change feed (any grant); setting the plan or pausing, resuming
    // or cancelling it changes the account's sync, so the service also needs a live `manage` grant.
    Declared {
        id: "getBackfill",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "setBackfillPlan",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "controlBackfill",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "createAction",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "getOperation",
        access: Access::Member(Permission::MailboxRead),
    },
    // P8.21: provider search reads mail: the service checks a live grant (any scope) on every named account.
    Declared {
        id: "searchMail",
        access: Access::Member(Permission::MailboxRead),
    },
    // P13.01: context reads one message: the service checks a live grant (any scope) on its account.
    Declared {
        id: "getMessageContext",
        access: Access::Member(Permission::MailboxRead),
    },
    // P8.16: drafts and sends change mailbox state: the service also needs a live grant with a draft scope
    // (draft, send_as, send_on_behalf, manage) or a send scope (send_as, send_on_behalf, manage) on the account.
    Declared {
        id: "createDraft",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "getDraft",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "updateDraft",
        access: Access::Member(Permission::MailboxModify),
    },
    // P21.05: the provider copy goes to Trash; the service refuses an agent (I-08).
    Declared {
        id: "deleteDraft",
        access: Access::Member(Permission::MailboxModify),
    },
    // P12.19: a file streamed into a draft (same grants as updateDraft).
    Declared {
        id: "addDraftAttachment",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "sendDraft",
        access: Access::Member(Permission::MailboxModify),
    },
    Declared {
        id: "cancelOperation",
        access: Access::Member(Permission::MailboxModify),
    },
    // P13.02: the model registry is instance configuration, not mail: any active member of the request's
    // organization may read it (organization AI policy narrows it in P13.03).
    Declared {
        id: "listModels",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P13.05: an AI request reads mail of one account: the service checks a live grant (any scope) on it, the
    // user's AI consent and the organization AI policy. The answer is a candidate; nothing changes.
    Declared {
        id: "createAiRequest",
        access: Access::Member(Permission::MailboxRead),
    },
    // P13.07: AI search reads mail of one account like an AI request (grant, consent, AI policy in the service).
    Declared {
        id: "aiSearch",
        access: Access::Member(Permission::MailboxRead),
    },
    // P13.06: every member reads and records only their own AI processing choice in the organization (no mailbox
    // involved; every role holds MailboxRead).
    Declared {
        id: "getAiConsent",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "setAiConsent",
        access: Access::Member(Permission::MailboxRead),
    },
    // P12.11: the caller's own BYOK keys (service::byok authorizes MailboxRead: any member may bring their own key);
    // export and the step-up deletion request are about the caller themself, readable by every active member.
    Declared {
        id: "listByokKeys",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "putByokKey",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "revokeByokKey",
        access: Access::Member(Permission::MailboxRead),
    },
    Declared {
        id: "exportAccountData",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "requestAccountDeletion",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P15.02: every member sees the organization's managed AI credits (the AI panel's credit indicator).
    Declared {
        id: "getCredits",
        access: Access::Member(Permission::MailboxRead),
    },
    // P17.15: the member's own product telemetry choice and events (every role); an agent is refused in the
    // service (consent is the member's own act).
    Declared {
        id: "getTelemetryConsent",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "setTelemetryConsent",
        access: Access::Member(Permission::OrganizationRead),
    },
    Declared {
        id: "recordTelemetryEvent",
        access: Access::Member(Permission::OrganizationRead),
    },
    // P17.15: the deployment operator's endpoints: the operator token only, no tenant data.
    Declared {
        id: "getOperatorMetrics",
        access: Access::Operator,
    },
    Declared {
        id: "listAiKillSwitches",
        access: Access::Operator,
    },
    Declared {
        id: "changeAiKillSwitch",
        access: Access::Operator,
    },
];

/// `WS /v1/live` (invalidations with reconnect cursor; frames in docs/architecture/sync.md#live-channel).
pub const LIVE: Declared = Declared {
    id: "liveChannel",
    access: Access::Member(Permission::MailboxRead),
};
