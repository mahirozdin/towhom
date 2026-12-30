// SPDX-License-Identifier: AGPL-3.0-only
//! A user's own folders (P25.03; ADR-0037, docs/product/folders.md; I-05, I-06, I-07, I-09, I-11).
//!
//! `/v1/user-folders` keeps the folders of the caller in the request organization: name, icon, color, filter, order and
//! pins. A folder is a view: nothing here reaches a provider, a job or a decision table, and the server does not know
//! which message is in one (the client computes that). First party only: an agent answers `scope_required`.
//!
//! * **Owner.** Every statement names the organization and the user, on top of row-level security. Another member's,
//!   another tenant's, a deleted and an unknown folder are the same `404`. A member without a live mailbox grant gets
//!   `404` everywhere, as for boxes.
//! * **One writer per user.** A write takes the user's advisory lock before it reads, so the limits, the order, the
//!   pins and "name in use" hold without a retry. P25.04: user lock first, then accounts by ID.
//! * **Repeats.** Creating, saving the filter and deleting are operations of the history and keep their
//!   `Idempotency-Key` in its row; other changes keep it in `folder_requests`. The key is looked up first: a repeat
//!   answers the folder as it is now and applies nothing, another request under the key is a conflict.
//! * **Secrets.** Names, filters and the history are field-encrypted; names are compared after decryption. `Debug`
//!   shows none of them, and errors carry codes only.

use std::fmt;

use domain::folder::{
    Change, Folder, FolderDefinition, FolderState, MAX_FOLDERS, MAX_PINNED, Operation, TenantScope,
    apply, changes_from_json, changes_to_json, folder_name, name_key,
};
use domain::id::{MailboxAccountId, MessageId, OperationId, UserFolderId, Uuid};
use sha2::{Digest, Sha256};
use storage::field::{FieldContext, FieldKeyring, HashPurpose};
use tenancy::authz::{AuthContext, Authorized, Permission};

use crate::aliases::first_party_only;
use crate::smart_boxes::some_grant;
use crate::{Caller, Service, ServiceError, new_id};

/// Days an operation can be undone (ADR-0037 [PROPOSED]).
pub const HISTORY_DAYS: u32 = 90;
/// The icon of a folder that names none.
pub const DEFAULT_ICON: &str = "folder";
/// Colors: 0 is none, the others are the account colors.
pub const MAX_COLOR: i64 = 6;

const NAME: &str = "user_folders.name_enc";
const DEFINITION: &str = "user_folders.definition_enc";
const PAYLOAD: &str = "folder_operations.payload_enc";

/// One folder of the caller.
#[derive(Clone, PartialEq, Eq)]
pub struct FolderView {
    /// Its ID, made by the client.
    pub folder: UserFolderId,
    /// Display name.
    pub name: String,
    /// Name of the icon.
    pub icon: String,
    /// 0 (none) to [`MAX_COLOR`].
    pub color: i64,
    /// The filter, canonical JSON (contracts/folder-schema).
    pub definition: String,
    /// The filter counts only mail received before this (Unix ms).
    pub paused_at_ms: Option<i64>,
    /// Place in the list, from 1.
    pub position: i64,
    /// Place among the pinned folders, from 1; `None`: not pinned.
    pub pin_position: Option<i64>,
    /// Notification switch.
    pub notify: bool,
    /// For `If-Match`.
    pub revision: i64,
}

impl fmt::Debug for FolderView {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("FolderView")
            .field("folder", &self.folder)
            .field("position", &self.position)
            .field("pin_position", &self.pin_position)
            .field("revision", &self.revision)
            .finish_non_exhaustive()
    }
}

/// `POST /v1/user-folders`.
#[derive(Clone)]
pub struct NewFolder {
    /// The ID the client made.
    pub folder: UserFolderId,
    /// Display name.
    pub name: String,
    /// Icon; `None`: [`DEFAULT_ICON`].
    pub icon: Option<String>,
    /// Color; `None`: 0.
    pub color: Option<i64>,
    /// Filter; `None`: the empty one.
    pub definition: Option<String>,
    /// Pin it when a place is free.
    pub pinned: bool,
}

/// `PATCH /v1/user-folders/{folder_id}`: only what is given changes.
#[derive(Clone, Default)]
pub struct FolderUpdate {
    /// New name.
    pub name: Option<String>,
    /// New icon.
    pub icon: Option<String>,
    /// New color.
    pub color: Option<i64>,
    /// New place in the list, from 1; a larger number than there are folders is the end.
    pub position: Option<i64>,
    /// Notification switch.
    pub notify: Option<bool>,
    /// Pin or unpin.
    pub pinned: Option<bool>,
    /// New place among the pinned folders, from 1.
    pub pin_position: Option<i64>,
    /// With `pinned: true`: the pinned folder that gives its place.
    pub replaces: Option<UserFolderId>,
}

/// A folder in the account export, deleted ones included while they are kept.
#[derive(Clone, PartialEq, Eq)]
pub struct ExportedFolder {
    /// The folder.
    pub view: FolderView,
    /// When it was made (Unix ms).
    pub created_at_ms: i64,
    /// When it was deleted (Unix ms).
    pub deleted_at_ms: Option<i64>,
}

/// One operation of the history in the account export.
#[derive(Clone, PartialEq, Eq)]
pub struct ExportedOperation {
    /// Its ID.
    pub operation: OperationId,
    /// When (Unix ms).
    pub applied_at_ms: i64,
    /// When it was undone (Unix ms).
    pub undone_at_ms: Option<i64>,
    /// Its changes as JSON text.
    pub changes: String,
}

/// What the account export holds of the caller's folders (P25.03).
#[derive(Clone, Default, PartialEq, Eq)]
pub struct FoldersExport {
    /// The folders.
    pub folders: Vec<ExportedFolder>,
    /// Where the caller put a message: a folder, or Primary (`None`).
    pub placements: Vec<(MessageId, Option<UserFolderId>)>,
    /// The history, oldest first.
    pub operations: Vec<ExportedOperation>,
}

impl fmt::Debug for FoldersExport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "FoldersExport({} folders, {} placements, {} operations)",
            self.folders.len(),
            self.placements.len(),
            self.operations.len()
        )
    }
}

fn unreadable<E>(_: E) -> ServiceError {
    ServiceError::Internal("unreadable_folder")
}

fn invalid(code: &'static str) -> ServiceError {
    ServiceError::InvalidFolder(code)
}

fn checked_name(text: &str) -> Result<String, ServiceError> {
    folder_name(text).ok_or(invalid("invalid_name"))
}

fn checked_icon(text: &str) -> Result<&str, ServiceError> {
    let ok = text.len() <= 32
        && text.starts_with(|c: char| c.is_ascii_alphabetic())
        && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-');
    if ok {
        Ok(text)
    } else {
        Err(ServiceError::BadRequest("icon is not an icon name"))
    }
}

fn checked_color(color: i64) -> Result<i64, ServiceError> {
    if (0..=MAX_COLOR).contains(&color) {
        Ok(color)
    } else {
        Err(ServiceError::BadRequest("color must be 0 to 6"))
    }
}

/// A 1-based place as an index into a list of `len`, at most its end.
fn index(place: i64, len: usize) -> Result<usize, ServiceError> {
    let place = usize::try_from(place)
        .ok()
        .filter(|p| *p > 0)
        .ok_or(ServiceError::BadRequest("a position starts at 1"))?;
    Ok((place - 1).min(len))
}

/// Moves `item` to the place `at` of the list that holds it.
fn move_to<T: PartialEq + Copy>(list: &mut Vec<T>, item: T, at: i64) -> Result<(), ServiceError> {
    list.retain(|i| *i != item);
    list.insert(index(at, list.len())?, item);
    Ok(())
}

/// A request in unambiguous bytes: its kind and fields, each with its length; an absent field has its own mark.
fn request(kind: &str, folder: UserFolderId, fields: &[Option<&str>]) -> Vec<u8> {
    let mut out = Vec::new();
    for field in [Some(kind), Some(&folder.to_string())].iter().chain(fields) {
        match field {
            None => out.push(0),
            Some(text) => {
                out.push(1);
                out.extend_from_slice(&(text.len() as u64).to_be_bytes());
                out.extend_from_slice(text.as_bytes());
            }
        }
    }
    out
}

/// A live folder as the writer needs it: everything but the filter.
struct Row {
    id: Uuid,
    folder: UserFolderId,
    name: String,
    icon: String,
    color: i16,
    notify: bool,
    position: i32,
    pin: Option<i16>,
    pinned_by: Option<String>,
}

/// One request of the caller on their folders, in a transaction.
struct Owner {
    auth: Authorized,
    keys: FieldKeyring,
    accounts: Vec<MailboxAccountId>,
}

type StoredFolder = (
    String,
    String,
    Vec<u8>,
    String,
    i16,
    Vec<u8>,
    Option<i64>,
    i32,
    Option<i16>,
    bool,
    i64,
    i64,
    Option<i64>,
);

impl Owner {
    fn ids(&self) -> (String, String) {
        ids(&self.auth.context)
    }

    /// Waits until no other write on this user's folders runs; held until the end of the transaction. The membership
    /// is read again under a row lock: a removal that ran meanwhile deleted the folders, and this write must not
    /// leave a new one behind; a later removal waits for this write. (`FOR KEY SHARE` would answer the old row.)
    async fn lock(&mut self) -> Result<(), ServiceError> {
        let (organization, user) = self.ids();
        sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
            .bind(format!("towhom-folders:{organization}:{user}"))
            .execute(&mut *self.auth.tx)
            .await?;
        sqlx::query(
            "SELECT 1 FROM memberships
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND status = 'active' AND deleted_at IS NULL
                FOR SHARE",
        )
        .bind(organization)
        .bind(user)
        .fetch_optional(&mut *self.auth.tx)
        .await?
        .ok_or(ServiceError::NotFound)?;
        Ok(())
    }

    fn text(&self, column: &str, id: Uuid, enc: &[u8]) -> Result<String, ServiceError> {
        decrypt(&self.keys, column, id, enc)
    }

    fn sealed(&self, column: &str, id: Uuid, text: &str) -> Result<Vec<u8>, ServiceError> {
        self.keys
            .encrypt(&FieldContext::new(column, id), text.as_bytes())
            .map_err(|_| ServiceError::Internal("field_encrypt"))
    }

    /// Whether this request was applied before under `key`; another request under the key is a conflict.
    async fn repeated(&mut self, key: &str, request: &[u8]) -> Result<bool, ServiceError> {
        let (organization, user) = self.ids();
        let earlier: Option<Vec<u8>> = sqlx::query_scalar(
            "SELECT request_digest FROM folder_operations
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND key_hash = $3
             UNION ALL
             SELECT request_digest FROM folder_requests
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND key_hash = $3",
        )
        .bind(organization)
        .bind(user)
        .bind(Sha256::digest(key.as_bytes()).to_vec())
        .fetch_optional(&mut *self.auth.tx)
        .await?;
        let Some(earlier) = earlier else {
            return Ok(false);
        };
        // The key of the digest may have been rotated since.
        let same = (1..=self.keys.current_version()).rev().any(|version| {
            self.keys
                .digest_with(version, HashPurpose::FolderRequest, request)
                .is_some_and(|h| h.digest.as_slice() == earlier)
        });
        if same {
            Ok(true)
        } else {
            Err(ServiceError::Conflict)
        }
    }

    /// Keeps the key of a change that is no operation.
    async fn keep_request(&mut self, key: &str, request: &[u8]) -> Result<(), ServiceError> {
        let (organization, user) = self.ids();
        sqlx::query(
            "INSERT INTO folder_requests (id, organization_id, user_id, key_hash, request_digest)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)",
        )
        .bind(new_id()?.to_string())
        .bind(organization)
        .bind(user)
        .bind(Sha256::digest(key.as_bytes()).to_vec())
        .bind(self.digest(request))
        .execute(&mut *self.auth.tx)
        .await?;
        Ok(())
    }

    fn digest(&self, request: &[u8]) -> Vec<u8> {
        let hash = self.keys.digest(HashPurpose::FolderRequest, request);
        hash.digest.to_vec()
    }

    /// Appends an operation to the user's history.
    async fn append(
        &mut self,
        id: Uuid,
        key: &str,
        request: &[u8],
        changes: &[Change],
    ) -> Result<(), ServiceError> {
        let (organization, user) = self.ids();
        let payload = self.sealed(PAYLOAD, id, &changes_to_json(changes))?;
        sqlx::query(
            "INSERT INTO folder_operations (id, organization_id, user_id, seq, key_hash, request_digest, payload_enc)
             SELECT $1::uuid, $2::uuid, $3::uuid, coalesce(max(seq), 0) + 1, $4, $5, $6
               FROM folder_operations WHERE organization_id = $2::uuid AND user_id = $3::uuid",
        )
        .bind(id.to_string())
        .bind(organization)
        .bind(user)
        .bind(Sha256::digest(key.as_bytes()).to_vec())
        .bind(self.digest(request))
        .bind(payload)
        .execute(&mut *self.auth.tx)
        .await?;
        Ok(())
    }

    /// The live folders in the user's order, without their filters.
    async fn rows(&mut self) -> Result<Vec<Row>, ServiceError> {
        let (organization, user) = self.ids();
        type Stored = (
            String,
            String,
            Vec<u8>,
            String,
            i16,
            bool,
            i32,
            Option<i16>,
            Option<String>,
        );
        let rows: Vec<Stored> = sqlx::query_as(
            "SELECT id::text, folder_id::text, name_enc, icon, color, notify, position, pin_position, pinned_by::text
               FROM user_folders
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND deleted_at IS NULL
              ORDER BY position, id",
        )
        .bind(organization)
        .bind(user)
        .fetch_all(&mut *self.auth.tx)
        .await?;
        rows.into_iter()
            .map(
                |(id, folder, name, icon, color, notify, position, pin, pinned_by)| {
                    let id = id.parse().map_err(unreadable)?;
                    Ok(Row {
                        id,
                        folder: folder.parse().map_err(unreadable)?,
                        name: self.text(NAME, id, &name)?,
                        icon,
                        color,
                        notify,
                        position,
                        pin,
                        pinned_by,
                    })
                },
            )
            .collect()
    }

    /// The folder as it is now, else `404`.
    async fn view(&mut self, folder: UserFolderId) -> Result<FolderView, ServiceError> {
        let mut found = stored(&mut self.auth, &self.keys, Some(folder), false).await?;
        found.pop().map(|f| f.view).ok_or(ServiceError::NotFound)
    }

    /// Writes the order and the pins of every folder but `except` where they changed, so that no other folder gets a
    /// new revision.
    async fn write_order(
        &mut self,
        rows: &[Row],
        order: &[UserFolderId],
        pins: &[UserFolderId],
        except: Option<UserFolderId>,
    ) -> Result<(), ServiceError> {
        let changed: Vec<_> = rows
            .iter()
            .filter(|r| Some(r.folder) != except)
            .map(|r| (r, place(order, r.folder), place(pins, r.folder)))
            .filter(|(r, position, pin)| {
                position.is_some_and(|p| p != r.position) || pin.map(|p| p as i16) != r.pin
            })
            .collect();
        for (row, position, pin) in changed {
            sqlx::query(
                "UPDATE user_folders SET position = $2, pin_position = $3,
                        pinned_by = CASE WHEN $3::smallint IS NULL THEN NULL ELSE pinned_by END
                  WHERE id = $1::uuid",
            )
            .bind(row.id.to_string())
            .bind(position.unwrap_or(row.position))
            .bind(pin.map(|p| p as i16))
            .execute(&mut *self.auth.tx)
            .await?;
        }
        Ok(())
    }

    fn scope(&self) -> TenantScope {
        TenantScope::new(
            self.auth.context.organization,
            self.accounts.iter().copied(),
        )
    }

    fn definition(&self, text: &str) -> Result<FolderDefinition, ServiceError> {
        FolderDefinition::parse(text, &self.scope()).map_err(|e| invalid(e.kind().code()))
    }
}

/// The 1-based place in the list. Lists are at most [`MAX_FOLDERS`] long.
fn place(list: &[UserFolderId], folder: UserFolderId) -> Option<i32> {
    list.iter().position(|f| *f == folder).map(|i| i as i32 + 1)
}

fn pinned(rows: &[Row]) -> Vec<UserFolderId> {
    let mut pins: Vec<_> = rows
        .iter()
        .filter_map(|r| r.pin.map(|p| (p, r.folder)))
        .collect();
    pins.sort_unstable();
    pins.into_iter().map(|(_, f)| f).collect()
}

fn name_in_use(rows: &[Row], name: &str, except: Option<UserFolderId>) -> bool {
    let key = name_key(name);
    rows.iter()
        .any(|r| Some(r.folder) != except && name_key(&r.name) == key)
}

fn ids(context: &AuthContext) -> (String, String) {
    (context.organization.to_string(), context.user.to_string())
}

fn decrypt(
    keys: &FieldKeyring,
    column: &str,
    id: Uuid,
    enc: &[u8],
) -> Result<String, ServiceError> {
    let plain = keys
        .decrypt(&FieldContext::new(column, id), enc)
        .map_err(|_| ServiceError::Internal("field_decrypt"))?;
    String::from_utf8(plain.to_vec()).map_err(|_| ServiceError::Internal("field_decrypt"))
}

/// The caller's folders in their order (`only` one of them), with the deleted ones last when asked for.
async fn stored(
    auth: &mut Authorized,
    keys: &FieldKeyring,
    only: Option<UserFolderId>,
    deleted: bool,
) -> Result<Vec<ExportedFolder>, ServiceError> {
    let (organization, user) = ids(&auth.context);
    let rows: Vec<StoredFolder> = sqlx::query_as(
        "SELECT id::text, folder_id::text, name_enc, icon, color, definition_enc,
                (extract(epoch FROM paused_at) * 1000)::bigint, position, pin_position, notify, revision,
                (extract(epoch FROM created_at) * 1000)::bigint, (extract(epoch FROM deleted_at) * 1000)::bigint
           FROM user_folders
          WHERE organization_id = $1::uuid AND user_id = $2::uuid
            AND ($3::uuid IS NULL OR folder_id = $3::uuid) AND ($4 OR deleted_at IS NULL)
          ORDER BY deleted_at NULLS FIRST, position, id",
    )
    .bind(organization)
    .bind(user)
    .bind(only.map(|f| f.to_string()))
    .bind(deleted)
    .fetch_all(&mut *auth.tx)
    .await?;
    rows.into_iter()
        .map(
            |(
                id,
                folder,
                name,
                icon,
                color,
                definition,
                paused_at_ms,
                position,
                pin,
                notify,
                revision,
                created_at_ms,
                deleted_at_ms,
            )| {
                let id = id.parse().map_err(unreadable)?;
                Ok(ExportedFolder {
                    view: FolderView {
                        folder: folder.parse().map_err(unreadable)?,
                        name: decrypt(keys, NAME, id, &name)?,
                        icon,
                        color: i64::from(color),
                        definition: decrypt(keys, DEFINITION, id, &definition)?,
                        paused_at_ms,
                        position: i64::from(position),
                        pin_position: pin.map(i64::from),
                        notify,
                        revision,
                    },
                    created_at_ms,
                    deleted_at_ms,
                })
            },
        )
        .collect()
}

impl Service {
    /// Whether this deployment can keep folders: their names and filters need the field keys.
    pub fn offers_folders(&self) -> bool {
        self.accounts.is_some()
    }

    async fn folder_owner(&self, caller: &Caller) -> Result<Owner, ServiceError> {
        first_party_only()?;
        let mut auth = self.begin(caller, Permission::MailboxRead).await?;
        self.charge(&auth, None)?;
        let accounts = some_grant(&mut auth.tx, auth.context.membership).await?;
        let keys = self.accounts_config()?.keyring(auth.context.organization)?;
        Ok(Owner {
            auth,
            keys,
            accounts,
        })
    }

    /// `GET /v1/user-folders`: the caller's folders in their order.
    pub async fn list_user_folders(
        &self,
        caller: &Caller,
    ) -> Result<Vec<FolderView>, ServiceError> {
        let mut owner = self.folder_owner(caller).await?;
        let found = stored(&mut owner.auth, &owner.keys, None, false).await?;
        Ok(found.into_iter().map(|f| f.view).collect())
    }

    /// `POST /v1/user-folders` with `Idempotency-Key: key`. A pin that finds no free place is left out: the folder
    /// comes back without a pin position.
    pub async fn create_user_folder(
        &self,
        caller: &Caller,
        key: &str,
        new: &NewFolder,
    ) -> Result<FolderView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut owner = self.folder_owner(caller).await?;
        let request = request(
            "create",
            new.folder,
            &[
                Some(&new.name),
                new.icon.as_deref(),
                new.color.map(|c| c.to_string()).as_deref(),
                new.definition.as_deref(),
                Some(if new.pinned { "pinned" } else { "" }),
            ],
        );
        owner.lock().await?;
        if owner.repeated(key, &request).await? {
            return owner.view(new.folder).await;
        }
        let (organization, user) = owner.ids();
        // Also the ID of a deleted folder: an undo may bring that one back.
        let used: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM user_folders
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND folder_id = $3::uuid)",
        )
        .bind(&organization)
        .bind(&user)
        .bind(new.folder.to_string())
        .fetch_one(&mut *owner.auth.tx)
        .await?;
        if used {
            return Err(ServiceError::FolderConflict("id_in_use"));
        }
        let name = checked_name(&new.name)?;
        let icon = checked_icon(new.icon.as_deref().unwrap_or(DEFAULT_ICON))?;
        let color = checked_color(new.color.unwrap_or(0))?;
        let definition = match &new.definition {
            Some(text) => owner.definition(text)?,
            None => FolderDefinition::empty(),
        };
        let rows = owner.rows().await?;
        if rows.len() >= MAX_FOLDERS {
            return Err(invalid("too_many_folders"));
        }
        if name_in_use(&rows, &name, None) {
            return Err(invalid("name_in_use"));
        }
        let (id, operation) = (new_id()?, new_id()?);
        let pins = pinned(&rows).len();
        let pin = (new.pinned && pins < MAX_PINNED).then_some(pins as i16 + 1);
        sqlx::query(
            "INSERT INTO user_folders (id, organization_id, user_id, folder_id, name_enc, icon, color, definition_enc,
                                       position, pin_position, pinned_by)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, $10, $11::uuid)",
        )
        .bind(id.to_string())
        .bind(organization)
        .bind(user)
        .bind(new.folder.to_string())
        .bind(owner.sealed(NAME, id, &name)?)
        .bind(icon)
        .bind(color as i16)
        .bind(owner.sealed(DEFINITION, id, &definition.to_canonical_json())?)
        .bind(rows.len() as i32 + 1)
        .bind(pin)
        .bind(pin.map(|_| operation.to_string()))
        .execute(&mut *owner.auth.tx)
        .await?;
        let mut changes = vec![Change::Create {
            folder: new.folder,
            definition,
        }];
        if pin.is_some() {
            changes.push(Change::Pin { folder: new.folder });
        }
        owner.append(operation, key, &request, &changes).await?;
        let view = owner.view(new.folder).await?;
        owner.auth.tx.commit().await?;
        Ok(view)
    }

    /// `PATCH /v1/user-folders/{folder_id}` with `Idempotency-Key: key`: plain settings, the last write wins.
    pub async fn update_user_folder(
        &self,
        caller: &Caller,
        folder: UserFolderId,
        key: &str,
        update: &FolderUpdate,
    ) -> Result<FolderView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut owner = self.folder_owner(caller).await?;
        let number = |n: Option<i64>| n.map(|n| n.to_string());
        let switch = |b: Option<bool>| b.map(|b| b.to_string());
        let request = request(
            "update",
            folder,
            &[
                update.name.as_deref(),
                update.icon.as_deref(),
                number(update.color).as_deref(),
                number(update.position).as_deref(),
                switch(update.notify).as_deref(),
                switch(update.pinned).as_deref(),
                number(update.pin_position).as_deref(),
                update.replaces.map(|f| f.to_string()).as_deref(),
            ],
        );
        owner.lock().await?;
        if owner.repeated(key, &request).await? {
            return owner.view(folder).await;
        }
        let rows = owner.rows().await?;
        let row = rows
            .iter()
            .find(|r| r.folder == folder)
            .ok_or(ServiceError::NotFound)?;
        let name = update.name.as_deref().map(checked_name).transpose()?;
        if name
            .as_deref()
            .is_some_and(|n| name_in_use(&rows, n, Some(folder)))
        {
            return Err(invalid("name_in_use"));
        }
        let name = name.filter(|n| *n != row.name);
        let icon = match &update.icon {
            Some(icon) => checked_icon(icon)?,
            None => &row.icon,
        };
        let color = match update.color {
            Some(color) => checked_color(color)? as i16,
            None => row.color,
        };
        let notify = update.notify.unwrap_or(row.notify);
        let mut order: Vec<_> = rows.iter().map(|r| r.folder).collect();
        if let Some(at) = update.position {
            move_to(&mut order, folder, at)?;
        }
        let mut pins = pinned(&rows);
        change_pins(&mut pins, &rows, folder, update)?;
        // The pin button takes the pin away from the operation that set it.
        let pinned_by = row
            .pinned_by
            .clone()
            .filter(|_| update.pinned.is_none() && pins.contains(&folder));
        let position = place(&order, folder).unwrap_or(row.position);
        let pin = place(&pins, folder).map(|p| p as i16);
        let same = name.is_none()
            && (icon, color, notify) == (row.icon.as_str(), row.color, row.notify)
            && (position, pin, &pinned_by) == (row.position, row.pin, &row.pinned_by);
        if !same {
            let name = name.map(|n| owner.sealed(NAME, row.id, &n)).transpose()?;
            sqlx::query(
                "UPDATE user_folders SET name_enc = coalesce($2, name_enc), icon = $3, color = $4, notify = $5,
                        position = $6, pin_position = $7, pinned_by = $8::uuid
                  WHERE id = $1::uuid",
            )
            .bind(row.id.to_string())
            .bind(name)
            .bind(icon)
            .bind(color)
            .bind(notify)
            .bind(position)
            .bind(pin)
            .bind(pinned_by)
            .execute(&mut *owner.auth.tx)
            .await?;
        }
        owner
            .write_order(&rows, &order, &pins, Some(folder))
            .await?;
        owner.keep_request(key, &request).await?;
        let view = owner.view(folder).await?;
        owner.auth.tx.commit().await?;
        Ok(view)
    }

    /// `PUT /v1/user-folders/{folder_id}/filter` with `Idempotency-Key: key` and `If-Match: revision`. The history
    /// gets the entries that differ, never the whole filter, so that undoing an older operation keeps later edits.
    pub async fn save_user_folder_filter(
        &self,
        caller: &Caller,
        folder: UserFolderId,
        key: &str,
        revision: i64,
        definition: &str,
    ) -> Result<FolderView, ServiceError> {
        crate::actions::validate_key(key)?;
        let mut owner = self.folder_owner(caller).await?;
        let request = request("filter", folder, &[Some(definition)]);
        owner.lock().await?;
        if owner.repeated(key, &request).await? {
            return owner.view(folder).await;
        }
        let (organization, user) = owner.ids();
        let found: Option<(String, Vec<u8>, i64)> = sqlx::query_as(
            "SELECT id::text, definition_enc, revision FROM user_folders
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND folder_id = $3::uuid
                AND deleted_at IS NULL",
        )
        .bind(organization)
        .bind(user)
        .bind(folder.to_string())
        .fetch_optional(&mut *owner.auth.tx)
        .await?;
        let (id, current, stored_revision) = found.ok_or(ServiceError::NotFound)?;
        if stored_revision != revision {
            return Err(ServiceError::FolderConflict("stale_revision"));
        }
        let id: Uuid = id.parse().map_err(unreadable)?;
        let new = owner.definition(definition)?;
        let current = FolderDefinition::parse_stored(&owner.text(DEFINITION, id, &current)?)
            .map_err(unreadable)?;
        let (removed, added) = current.difference(&new);
        if removed.is_empty() && added.is_empty() {
            owner.keep_request(key, &request).await?;
        } else {
            let operation = Operation {
                id: OperationId::from_uuid(new_id()?),
                changes: vec![Change::Edit {
                    folder,
                    removed,
                    added,
                }],
            };
            let mut state = FolderState::default();
            state.folders.insert(
                folder,
                Folder {
                    definition: current,
                    paused_at: None,
                },
            );
            let applied = apply(&state, &operation).map_err(|r| invalid(r.code()))?;
            let after = applied
                .state
                .folders
                .get(&folder)
                .ok_or(ServiceError::Internal("folder_operation"))?;
            sqlx::query("UPDATE user_folders SET definition_enc = $2 WHERE id = $1::uuid")
                .bind(id.to_string())
                .bind(owner.sealed(DEFINITION, id, &after.definition.to_canonical_json())?)
                .execute(&mut *owner.auth.tx)
                .await?;
            owner
                .append(operation.id.uuid(), key, &request, &operation.changes)
                .await?;
        }
        let view = owner.view(folder).await?;
        owner.auth.tx.commit().await?;
        Ok(view)
    }

    /// `DELETE /v1/user-folders/{folder_id}` with `Idempotency-Key: key`: the folder and the placements in it go,
    /// never a message.
    pub async fn delete_user_folder(
        &self,
        caller: &Caller,
        folder: UserFolderId,
        key: &str,
    ) -> Result<(), ServiceError> {
        crate::actions::validate_key(key)?;
        let mut owner = self.folder_owner(caller).await?;
        let request = request("delete", folder, &[]);
        owner.lock().await?;
        if owner.repeated(key, &request).await? {
            return Ok(());
        }
        let mut rows = owner.rows().await?;
        let at = rows
            .iter()
            .position(|r| r.folder == folder)
            .ok_or(ServiceError::NotFound)?;
        let gone = rows.remove(at);
        let (organization, user) = owner.ids();
        sqlx::query(
            "UPDATE user_folders SET deleted_at = now(), pin_position = NULL, pinned_by = NULL WHERE id = $1::uuid",
        )
        .bind(gone.id.to_string())
        .execute(&mut *owner.auth.tx)
        .await?;
        sqlx::query(
            "UPDATE folder_placements SET place = 'none', folder_id = NULL
              WHERE organization_id = $1::uuid AND user_id = $2::uuid AND folder_id = $3::uuid",
        )
        .bind(organization)
        .bind(user)
        .bind(folder.to_string())
        .execute(&mut *owner.auth.tx)
        .await?;
        let order: Vec<_> = rows.iter().map(|r| r.folder).collect();
        owner
            .write_order(&rows, &order, &pinned(&rows), None)
            .await?;
        let change = Change::Delete {
            folder,
            pinned: gone.pin.is_some(),
        };
        owner.append(new_id()?, key, &request, &[change]).await?;
        owner.auth.tx.commit().await?;
        Ok(())
    }

    /// The caller's folders, placements of live messages and history, for the account export. Needs no mailbox grant.
    pub(crate) async fn export_folders(
        &self,
        auth: &mut Authorized,
    ) -> Result<FoldersExport, ServiceError> {
        let (organization, user) = ids(&auth.context);
        // A deployment without field keys never stored a folder.
        if !self.offers_folders() {
            return Ok(FoldersExport::default());
        }
        let keys = self.accounts_config()?.keyring(auth.context.organization)?;
        let folders = stored(auth, &keys, None, true).await?;
        let placements: Vec<(String, Option<String>)> = sqlx::query_as(
            "SELECT p.message_id::text, p.folder_id::text
               FROM folder_placements p
               JOIN messages m ON m.id = p.message_id AND m.deleted_at IS NULL
              WHERE p.organization_id = $1::uuid AND p.user_id = $2::uuid AND p.place <> 'none'
              ORDER BY p.message_id",
        )
        .bind(&organization)
        .bind(&user)
        .fetch_all(&mut *auth.tx)
        .await?;
        let operations: Vec<(String, Vec<u8>, i64, Option<i64>)> = sqlx::query_as(
            "SELECT id::text, payload_enc, (extract(epoch FROM created_at) * 1000)::bigint,
                    (extract(epoch FROM undone_at) * 1000)::bigint
               FROM folder_operations
              WHERE organization_id = $1::uuid AND user_id = $2::uuid
              ORDER BY seq",
        )
        .bind(organization)
        .bind(user)
        .fetch_all(&mut *auth.tx)
        .await?;
        Ok(FoldersExport {
            folders,
            placements: placements
                .into_iter()
                .map(|(message, folder)| {
                    Ok((
                        message.parse().map_err(unreadable)?,
                        folder.map(|f| f.parse()).transpose().map_err(unreadable)?,
                    ))
                })
                .collect::<Result<_, ServiceError>>()?,
            operations: operations
                .into_iter()
                .map(|(id, payload, applied_at_ms, undone_at_ms)| {
                    let id: Uuid = id.parse().map_err(unreadable)?;
                    let changes = decrypt(&keys, PAYLOAD, id, &payload)?;
                    changes_from_json(&changes).map_err(unreadable)?;
                    Ok(ExportedOperation {
                        operation: OperationId::from_uuid(id),
                        applied_at_ms,
                        undone_at_ms,
                        changes,
                    })
                })
                .collect::<Result<_, ServiceError>>()?,
        })
    }
}

/// Pins, unpins or moves the pin of `folder`. At most [`MAX_PINNED`]; `replaces` gives its place to the folder.
fn change_pins(
    pins: &mut Vec<UserFolderId>,
    rows: &[Row],
    folder: UserFolderId,
    update: &FolderUpdate,
) -> Result<(), ServiceError> {
    let is_pinned = pins.contains(&folder);
    if update.replaces.is_some() && (update.pinned != Some(true) || update.pin_position.is_some()) {
        return Err(ServiceError::BadRequest(
            "replaces goes with pinned true and without pin_position",
        ));
    }
    match update.pinned {
        Some(false) if update.pin_position.is_some() => {
            return Err(ServiceError::BadRequest(
                "pin_position needs a pinned folder",
            ));
        }
        Some(false) => pins.retain(|p| *p != folder),
        Some(true) if !is_pinned => {
            let other = match update.replaces {
                Some(other) if !rows.iter().any(|r| r.folder == other) => {
                    return Err(ServiceError::NotFound);
                }
                other => other.and_then(|o| pins.iter().position(|p| *p == o)),
            };
            match other {
                Some(at) => pins[at] = folder,
                None if pins.len() >= MAX_PINNED => return Err(invalid("too_many_pins")),
                None => pins.push(folder),
            }
        }
        // Pinned already, perhaps by another device: nobody has to give a place.
        Some(true) => {}
        None if update.pin_position.is_some() && !is_pinned => return Err(invalid("not_pinned")),
        None => {}
    }
    if let Some(at) = update.pin_position {
        move_to(pins, folder, at)?;
    }
    Ok(())
}
