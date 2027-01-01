# P25 — Folders and filters: task specifications

> Last updated: 2027-01-01 — P25.14, P25.13, P25.12, P25.09, P25.08, P25.07, P25.06, P25.05, P25.04, P25.03, P25.02, P25.01, P24.00
> Source: owner-approved plan of 2026-12-29 (stage 2); [ADR-0037](../../adr/0037-user-folders-and-filters.md); [folders](../../product/folders.md); code reading at `5ab2953c` · Owner of: the task specifications P25.01–P25.09, the order and shape of their code, and the measures of the folder list, the filter editor and the folder page

P25 lets a user create a folder, write its filter and open it. The meaning, the [scenarios](../../product/folders.md#scenarios) and the [texts](../../product/folders.md#texts)
are in [folders](../../product/folders.md); what is stored where, why, and all limits are in [ADR-0037](../../adr/0037-user-folders-and-filters.md). This file says how it is
built and does not repeat them.

On the development machine the static mock-ups are in the working tree under .ceo/design/ (git-ignored); this file is binding where they differ.
They hold known mistakes and older wording, so they are not committed. A task that is done in another checkout works from the measures, states and tables here, which are complete without them.

## How to read a task

- `C/` = `apps/client/src/`, `T/` = `apps/client/tests/`, `E/` = `apps/client/e2e/`, `S/` = `backend/crates/service/`, `SA/` = `backend/crates/server-api/`, `D/` =
  `backend/crates/domain/`. Search by function name; P24 (shared boxes, sidebar) moves parts of `MailboxTree.tsx`, `MailWorkspace.tsx` and `C/store/importance.ts` before P25 starts.
- "New" marks a file or function that does not exist. Every other one was found at `5ab2953c`.
- "Real App" is `<App/>` mounted by `T/app-support.tsx` (`openApp`). A test that hands a source to `MailWorkspace` itself does not prove wiring.
- "Case 4b" is a row of the [scenario table](../../product/folders.md#scenarios). S = `ayse@firma.example`, M = `mehmet@firma.example`, as there.
- Each acceptance row is a test, written first and seen red for the reason in "First red". A row marked "guard" already holds and must stay green. **NOT RUN:** this file is a
  specification; no test in it exists or has run.
- `[TARGET]` = not measured. `[PROPOSED]` = a default the implementer may correct with a stated reason. `[DESIGN]` = chosen here, not in the ADR.
- `editor-1#karma` is state `karma` of the mock-up `editor-1`; without `#` it is its first state.
- A split `a`/`b` is one mergeable change per letter, in that order, with its own commit. The task closes with the last letter.

## Shared rules

The [shared rules of P21](../live-mvp/p21-wiring.md#shared-rules) and [of P22](../live-mvp/p22-design.md#shared-rules) stay in force: stable sources, lazy chunk, only tokens, hooks are a
contract, focus, text that can grow, 50 ms, EN + TR. In addition:

1. **The table first.** An expected value comes from [folders](../../product/folders.md), never from the output of the code.
2. **No control without effect.** P25 has no user interface for moving a message, for Primary or for pins. The server and the store know pins (P25.03, P25.05); every control for them, the box "Pin above
   Primary" of the editor included, is [P26.04](p26-primary-strip-drag.md#p2604--pin-button-ninth-pin-order). P25 may be merged alone, but reaches users only together with P26, because "Move a message here" needs it.
3. **An older server.** The server names `user_folders` in its features (`offered_features`, `backend/bin/api/src/root.rs`; `offers`, `C/session/handshake.ts`). Without it the client has
   no "Folders" section and sends no folder request. What a server with folders can do beyond that is in its answer: `GET /v1/user-folders` lists the `fields` of a filter and the
   `changes` of an operation it accepts. The client offers only what is listed, so a field or change that comes later (P27) never reaches a server that would refuse it.
4. **No provider command.** No code of P25 writes to `jobs`, `operation_dedupe`, `priorities` or `user_overrides`, and none calls `enqueueAction` (I-05, I-07).
5. **Private data.** Names, addresses, domains and words of a filter are in no log, metric, error text, change event or URL. Fixtures use `.example` only.
6. **Untrusted text.** A name, address or subject is drawn as React text. It is never put into a pattern, SQL text or style.

## Order

| Order | Task | Depends on | Critical path |
|---|---|---|---|
| 1 | [P25.01](#p2501--contract-and-server-side-meaning) Contract and server-side meaning | — | Contracts |
| 2 | [P25.02](#p2502--the-same-meaning-on-the-client) The same meaning on the client | ⛓P25.01 | — |
| 3 | [P25.03](#p2503--folders-on-the-server) Folders on the server | ⛓P25.01 | Tenancy, contracts |
| 4 | [P25.04](#p2504--operations-history-undo-sync) a, b Operations, history, undo, sync | ⛓P25.03 | Tenancy, contracts |
| 5 | [P25.05](#p2505--folders-in-the-local-store) Folders in the local store | ⛓P25.02, ⛓P25.04 | Sync & send |
| 6 | [P25.06](#p2506--membership-scan-counts) a, b Membership, scan, counts | ⛓P25.05 | Sync & send |
| 7 | [P25.07](#p2507--folders-in-the-sidebar) Folders in the sidebar | ⛓P25.06, ⛓P24 (sidebar) | — |
| 8 | [P25.08](#p2508--filter-editor-with-live-preview) a, b Filter editor with live preview | ⛓P25.07 | — |
| 9 | [P25.09](#p2509--the-folders-page) The folder's page | ⛓P25.08 | — |

P25.02 and P25.03 can run beside each other. Never in parallel: two tasks that change `contracts/openapi.yaml` or `C/store/migrations.ts`. Migration numbers are "the next free one":
at `5ab2953c` the client is at version 23.

## Design notes used by several tasks

### The filter as data

`folder-definition.v1` has three parts, so that "the sender list", "a card" and "Except" are never guessed from a tree.

```json
{
  "version": 1,
  "senders": [{ "kind": "address", "value": "ayse@firma.example" }, { "kind": "domain", "value": "limanenerji.example", "after": "2026-12-29T09:20:00Z" }],
  "cards": [{ "id": "0193d3c2-7a10-7000-8000-00000000c001", "rows": [
    { "field": "from", "any": [{ "kind": "domain", "value": "bulutbayi.example" }] },
    { "field": "subject", "any": ["fatura", "makbuz"] }] }],
  "except": { "senders": [], "rows": [{ "id": "0193d3c2-7a10-7000-8000-00000000c002", "field": "subject", "any": ["güvenlik uyarısı"] }] }
}
```

- **Fields of a row:** `from` and `to_cc` (address or domain), `subject` (texts), `has_attachment` (`is`: true or false), `size` (`larger_than`, bytes), `account` (IDs). A row holds each value once.
- **A card with only a `from` row is not a card.** The editor and the parser turn it into `senders`; a definition that has one is refused (`sender_only_card`). So a permanent move always finds the list.
- **Dates** (`after`, included; `before`, not included; whole seconds, UTC) stand on a sender entry, a card or an Except entry. The comparison uses `received_at` cut to whole seconds, because the
  client keeps no more (`receivedAtFromMs`, `C/store/syncApply.ts`).
- **"Also apply to earlier mail" off [DESIGN]:** a new entry or card gets `after` = T. A changed card is split: the old one ends at T, the new one starts at T. Both count for the limit of 16.
- **Limits:** the numbers of the ADR, in `x-towhom-limits` of the schema, mirrored as constants and compared by a drift test, as in `D/tests/smart_box.rs`. The 500 senders are `senders` and
  `except.senders` together; "Except" holds at most 8 rows, as a card [DESIGN].
- **One value at two times [DESIGN, P25.01]:** "only new mail" ends an entry at T and may start the same value at T, in the same list or in the other one. So a value may stand twice when the times do not
  overlap; at overlapping times it is refused (`duplicate_value`, `value_in_both`). *Add* and *Close* work on these times and join entries that touch. A `from` row under "Except" is refused like a card with only `from` rows.

### Evaluation

One pure function on each side: `evaluate(definition, facts)` → `in` or `out`, with the entry that decided.

1. Facts are `from`, `to_cc`, `subject`, `has_attachment`, `size`, `account`, `received_at`. A fact is a value, **unknown** (no envelope yet, or attachments not read yet), or known and empty
   (no sender in the header).
2. A row, card and list answer yes, no or unknown (three-valued: no beats unknown in "and", yes beats unknown in "or"). Only yes counts. If "Except" answers unknown, the message is out.
3. Known and empty is no match and no exception: a message without a sender passes "Except: from `firma.example`".
4. **Sender against sender:** an address beats a domain, in both directions. **[PROPOSED]** Between two domains the longer one wins, so `mail.firma.example` in the list is in although
   `firma.example` is under "Except". "Except" with any other field wins over everything.
5. Paused at P: a message with `received_at` ≥ P is out.
6. Domain match: equal, or ends with `.` + domain, after both sides became lower-case ASCII (IDNA). Subject match: `foldText` of both sides, then "contains".
7. The answer says nothing about Spam, Trash, Sent or placements; those belong to the query (P25.06).

### Operations

Changes of an operation, in the order they apply: `place(messages, folder | primary)`, `add(folder, sender, after?)`, `close(folder, sender, at?, release[])`, `create(folder)`, `delete(folder)`,
`edit(folder, removed[], added[])`, `pause(folder, at)`, `resume(folder)`, `pin(folder)`. *Place*, *Add* and *Close* are defined in the
[ADR](../../adr/0037-user-folders-and-filters.md#placement-and-operations). `release` holds the messages whose placement in the source goes.

- `edit` is what `PUT …/filter` becomes: the server compares the new definition with the current one and stores **the difference by entry**. That is why undoing an older operation keeps later edits.
- **State = start + operations not undone, in order.** The start is kept in the same rows: `user_folders.base_definition_enc` and `folder_placements.base_*`. When an operation leaves the history, it
  is applied to the start. No table of its own.
- A change that finds nothing to do (its folder was undone or deleted) is skipped during a replay, never an error.
- `pin` with 8 pins in use changes nothing and is reported; it never refuses the operation ([ADR](../../adr/0037-user-folders-and-filters.md#placement-and-operations)).

---

### P25.01 — Contract and server-side meaning

**Why.** Every device computes membership by itself and the server applies operations. If two sides read one definition differently, a message is in a folder on the laptop and not on the
phone. The scenario table becomes one file both sides run.

**Scope**

- New `contracts/folder-schema/folder-definition.v1.schema.json`, modelled on `contracts/box-schema/box-definition.v1.schema.json`.
- New `contracts/folder-schema/public-mail-domains.v1.json`: the [public domains](../../product/folders.md#public-mail-domains) and the shared endings no suggestion may use (`com.tr`, `co.uk`, …), each list with its
  origin. The endings come from the Public Suffix List (MPL-2.0, license note), cut to those with more than one label [PROPOSED]. The server reads it with `include_str!`.
- New `contracts/folder-schema/examples/`, three files:

  | File | Holds |
  |---|---|
  | `definitions.v1.json` | Definition text → accepted (with its canonical form) or the error code; name pairs → same or different |
  | `matches.v1.json` | Definition, facts → in or out, and the deciding entry |
  | `scenarios.v1.json` | Folders, messages and pins before; the operations; where every message is after them (each folder, Primary, All Inbox), for new mail, and after Undo. Case names are the numbers of the table, 1a to 12c |

- New `D/src/folder.rs`: `FolderDefinition::parse` with a strict bounded reader. Reuse the reader and `TenantScope` of `D/src/smart_box.rs`; move the shared part into a private module instead of
  copying it. Error codes follow `BoxErrorKind::code`. An unknown key or field is refused here (the client keeps it, P25.02).
- In the same module `evaluate`, `apply` (the reducer) and `name_key`. They are pure: no database, no clock.
- `name_key` [DESIGN]: NFC, `İ`/`I`/`ı` → `i`, lower case, spaces trimmed and joined. Accents stay, so "Ödeme" and "Odeme" are two names; P24 joins provider folders by the same rule, except that U+0085 is a space only here (P25.12).
- New direct dependencies of `domain`: `idna` and `unicode-normalization`. Both are already in `backend/Cargo.lock` through other crates; license note and `NOTICE` per
  [doc-protocol](../doc-protocol.md).

**Out of scope.** Endpoints and tables (P25.03). The fields Newsletter and Gmail tab (P27): they get an additive entry in the schema then.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Every case of `scenarios.v1.json`, 1a–12c, also with an unpinned target and earlier mail off | Exactly the columns "x and earlier mail", "New mail" and "Undo returns" |
| 2 | Domain `firma.example`; from `a@firma.example`, `a@mail.firma.example`, `a@benimfirma.example`, `A@FIRMA.example ` | in, in, out, in |
| 3 | Domain `bücher.example`; from `a@xn--bcher-kva.example`, and the other way round | in, in |
| 4 | Subject "fatura"; subjects "FATURANIZ HAZIR", "e-Fatura", "FATURA" in decomposed form, "" and unknown | in, in, in, out, out |
| 5 | Subject "ışık"; subjects "IŞIK", "Isik", "İŞIK" | in, in, in |
| 6 | Only "Has attachment: no"; attachments unknown | out |
| 7 | List has `firma.example`, "Except" has an attachment row; attachments unknown | out |
| 8 | Sender missing in the header; "Except: from `firma.example`", card with subject "fatura", subject "Fatura" | in (known and empty) |
| 9 | S in the list, `firma.example` under "Except"; and S under "Except", the domain in the list | S in; S out, M in |
| 10 | S in the list, "Except: subject güvenlik"; mail of S with that subject | out |
| 11 | Close(S) on: S in the list · the domain · a card without a From row · a card whose From is `other.example` | Entry removed · "Except S" · "Except S" · nothing |
| 12 | Close of the domain; the list has the domain, S, `mail.firma.example` and `limanenerji.example` | Only the last one stays |
| 13 | T = 09:20:00; mail at 09:19:59.9, 09:20:00.0, 09:20:00.7 | `before` / `after` / `after`: no gap, no overlap |
| 14 | Undo in every order of two and of three operations on the same sender | The state as if the undone ones never happened |
| 15 | Refused: `com` as domain, an empty card, an empty row, a value twice in one row, S in both lists, a key twice, `regex`, 501 senders, 17 cards, 9 rows, 51 values, 65 KiB, an account that was not granted; the domains `1.2`, `firma.example:443`, `firma.example/x`, `firma%2Eexample`, `a@firma.example`, `a_b.example` | One code each; the path has keys and indices only, never a value. An unknown and a foreign account give the same code |
| 16 | Names "Faturalar" / "FATURALAR ", "İş" / "ış", "İş" / "is", "Ödeme" / "Odeme" | same, same, different, different |
| 17 | 10,000 mutated texts with fixed seeds | No panic; whatever is accepted comes back unchanged |

**First red.** `D/tests/folder_definition.rs` (new) does not compile without `domain::folder`; then stub the functions so that each group fails for its own reason. For row 1 write
`scenarios.v1.json` from the table before `apply` exists.
**Gates.** `npm run verify:task -- contracts backend/crates/domain`; [contracts rule](../../../.claude/rules/contracts.md); `lockfiles:check`, `license:audit`.
**Docs.** [data model](../../architecture/data-model.md) (link to the schema), [conventions](../conventions.md) (layout of `contracts/`), `NOTICE`.
**Risk.** The example file repeats an error of its author on both sides. A second person or model checks it row by row against the table before the commit.

---

### P25.02 — The same meaning on the client

⛓P25.01

**Why.** The client is the side that decides what the user sees.

**Scope**

- New `C/store/folderFilter.ts` (runs in the store Worker; no DOM, no I/O): `parseDefinition`, `evaluate`, `apply`, `diffDefinition`, `mergeDefinition` (three-way: base, mine, theirs),
  `nameKey`, `validateDefinition` (codes as on the server).
- **As built:** three files. `folderFilter.ts` reads and evaluates; `C/store/folderOperations.ts` has `apply`, `replay`, `undo`, `diffDefinition`, `mergeDefinition`; `C/store/mailDomains.ts` has
  `registrableDomain`, because its list is large. `nameKey` stands beside the function by which P24 joins provider folders (`C/store/folderGroups.ts`) and differs from it only in U+0085 (P25.12).
- `foldText` comes from `C/store/searchText.ts`. `C/i18n/match.ts` has another function of the same name; do not use it. An address of a header goes through `parseMailbox` (`C/reader/sender.ts`)
  unless it is bare, because that cuts `o'brien@…` short. Not through `normalizeAddress` (`C/store/attachments.ts`): it lets values through that the server refuses. A domain is checked **before** IDNA, by the same rule on both sides:
  only letters and marks of any script, ASCII digits, `-` and `.`; at least two labels, none empty; the last label is no number (digits, or `0x` with hexadecimal digits). The same is checked again **after** the mapping, because a mark can vanish (`firma.` + U+FE0F) and `1.0x2` becomes an IPv4 address. Only then `new URL('http://' + domain).hostname`; a value that throws is refused. Without the
  check `URL` accepts too much: `1.2` becomes `1.0.0.2`, and a port, a path or a user name is dropped silently (tried in Node on 2026-12-29). A label `xn--…` must also be what its own text gives, because Node lets a broken one through.
- **A definition from a newer app:** an unknown key or field is kept as it came, its row answers unknown, and `editable` is false. [DESIGN] An unknown key of a card or sender entry makes that
  part unknown; one of the filter itself or of "Except" the whole filter, so that nothing comes in that a newer version may keep out.
- `takesSender(definition, address)`: can this filter still take mail of this address, also through a card with more rows? *Close* asks it here; the move panel and the sender menu ask it in P26 and P27, for one folder or all.
- `registrableDomain(host)`: the last label plus the shared ending, from the list of P25.01; nothing for an ending alone. The suggestions of P25.07 and the domain choice of P26.07 use it.
- Subject terms and domains are folded once per definition, not once per message.

**Out of scope.** Tables, scan and screens. The `evaluate` answer carries the deciding entry, but "Why here?" is P27.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | The three example files of P25.01 | The same results as the server, case for case; a file with a case nobody ran fails the test |
| 2 | Definition with an unknown row in one card and `ayse@firma.example` in the list | S in; the card catches nothing; `editable` false; written back it is byte for byte the same |
| 3 | Unknown row under "Except" | Every message out |
| 4 | Merge: here "+ `a.example`", there "+ `b.example`" | Both, no question |
| 5 | Merge: here card 1 gets "makbuz", there card 1 is deleted | Conflict on card 1, both versions named |
| 6 | Merge: both added the same address, also with other dates [DESIGN] | One entry with the dates joined, as after two moves; no question |
| 7 | Subject of 10,000 characters, 16 cards of 8 rows, 1,000 messages | Under 100 ms in Node [TARGET]; recorded, no verdict |
| 8 | `registrableDomain` of `mail.firma.example`, `a.b.firma.com.tr`, `firma.co.uk`, `com.tr`, `example` | `firma.example`, `firma.com.tr`, `firma.co.uk`, nothing, nothing |

**First red.** `T/folder-filter.test.ts` (new) reads the example files with `fs`; without the module every case fails.
**Gates.** K1; `invariants:check` (I-02: no model). `verify:task -- contracts` must also run this file, so that a changed example cannot pass on one side only: extend
`infra/scripts/affected.py` with its test.
**Docs.** [client](../../architecture/client.md) (new section "Folders", grown by P25.05 and P25.06); [verification](../verification.md) if `affected.py` changes.
**Risk.** Unicode versions differ between browser and Rust. Row 1 keeps letters of Turkish, German and Greek and one emoji in the example file.

---

### P25.03 — Folders on the server

⛓P25.01

**Why.** A folder has to be the same on every device, readable by nobody else, and limited where two devices meet.

**Scope**

- Migration `backend/migrations/<next>_user_folders.{up,down}.sql` with the four tables of the ADR. This task uses the first and the last; one migration keeps the upgrade test simple.

  | Table | Columns beside `id`, `organization_id`, `user_id`, `revision`, times |
  |---|---|
  | `user_folders` | `folder_id` (made by the client), `name_enc`, `icon`, `color` (0–6), `definition_enc`, `base_definition_enc`, `paused_at`, `position`, `pin_position`, `pinned_by` (operation), `notify` (default false), `deleted_at`; unique per user and `folder_id` |
  | `folder_placements` | `mailbox_account_id`, `message_id`, `place` (`folder`, `primary`, `none`), `folder_id`, `base_place`, `base_folder_id`; unique per user and message; what happens to it when the message is gone: P25.04 |
  | `folder_operations` | `seq` (per user), `key_hash`, `request_digest`, `payload_enc`, `undone_at`; unique per user and key |
  | `folder_requests` | `key_hash`, `request_digest`, as `override_requests` (migration `20261213000001`); unique per user and key |

  `(organization_id, user_id)` references `memberships`, composite keys include the tenant, RLS is forced as in `20261209000003_remaining_schema.up.sql`, grants go to `towhom_app`, and each table gets
  a seed under `backend/crates/storage/tests/seeds/`.
- **At most 8 pins, also without the application:** `CHECK (pin_position BETWEEN 1 AND 8)` and a deferrable `UNIQUE (organization_id, user_id, pin_position)`.
- **One writer per user:** every write takes a transaction advisory lock on (organization, user) first. So `seq`, the limits and "name in use" need no retry. Names are compared by decrypting the at most 200
  names under that lock; no hash of a name is stored.
- Encryption with `FieldContext::new("user_folders.name_enc", id)` and so on (`backend/crates/storage/src/field.rs`), as `S/src/aliases.rs` does.
- New `S/src/user_folders.rs` on the shared service layer (`Service::begin`, `Permission::MailboxRead`, `charge`; `granted_accounts` and `some_grant` of `S/src/smart_boxes.rs` become shared).
- `contracts/openapi.yaml`, tag `folders`, new scopes `folders:read` and `folders:write`. They are **not** in `AGENT_SCOPES` (`backend/crates/tenancy/src/scopes.rs`): first party only.

  | Endpoint | Does | Special answers |
  |---|---|---|
  | `GET /v1/user-folders` | Folders of the caller in order, with definition, revision, limits, `history_days`, `fields` and `changes` (shared rule 3) | |
  | `POST /v1/user-folders` | Creates; `folder_id`, name, icon, color, definition, pin | `409 id_in_use` for an ID this user already gave to a folder, also a deleted one; `422 name_in_use`, `too_many_folders`, definition codes. With 8 pins in use it creates unpinned and says so |
  | `PATCH /v1/user-folders/{folder_id}` | Name, icon, color, `position`, `notify`, pin (`pinned`, `pin_position`, `replaces`) | `422 too_many_pins` with 8 pins and no `replaces` |
  | `PUT /v1/user-folders/{folder_id}/filter` | Saves the definition; needs `If-Match` | `409 conflict` for a stale revision, `400` without the header |
  | `DELETE /v1/user-folders/{folder_id}` | Deletes the folder, never a message | |

  All writes need `Idempotency-Key`. Create, save and delete keep it in their operation row. `PATCH` is no operation, so its key and digest go into `folder_requests` in the same transaction; a repeat answers the folder as it is now and
  **does not apply the old value again**, because another device may have written a newer one. The key is looked up before `If-Match`, so a repeat after a lost answer is no conflict. Rows older than the history go with its sweep (P25.04). A foreign, deleted or unknown folder is `404`. The parameter `IfMatch` exists in the contract and is used here for the first time. The definition travels as a JSON text,
  as boxes do. `MAX_BODY` (`SA/src/http.rs`) is 64 KiB for the whole body, so these routes get their own limit (160 KiB [PROPOSED]: escaped quotes double).
- `pinned` with `replaces` swaps in one transaction. Reordering sends one folder and its new place; the server moves the others.
- **Privacy:** `export_account`, `revoke_holdings` (`S/src/memberships.rs`: every removal of a member, account deletion included) and `ORGANIZATION_ROWS` (`S/src/privacy.rs`) get the four tables; `folder_requests` is erased, not exported. The export holds names, filters and the history in plain text, placements as IDs.

- **As built:** migration `20261229020000_user_folders`. `user_folders` also has `base_paused_at`, because a pause that leaves the history has to stay in the start. `request_digest` is keyed. A code
  (`name_in_use`, `id_in_use`, `stale_revision`, `too_many_pins`, …) is the `message` of `422 invalid_policy` or `409 conflict`, as for boxes. [DESIGN] Also: `invalid_name`; `not_pinned` for
  `pin_position` of a folder without a pin; a save that changes nothing is no operation. The payload of an operation is written and read by `changes_to_json` and `changes_from_json` (`D/src/folder/payload.rs`).

**Out of scope.** `POST /v1/folder-operations`, history and events (P25.04): until then create, save and delete write their operation row, but nobody can read or undo it. Screens. A plan limit: a folder
is no custom box.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Create, list, rename, recolor, reorder, save filter, delete | The list shows each result; the same key again gives the same answer and one row; the same key with other content `409` |
| 2 | Member 2 of the same shared mailbox; a member of another tenant; a user without any mailbox | `404` on every endpoint with an ID, an empty or `404` list; no difference between foreign and unknown (E17) |
| 3 | An agent token with every grantable scope, REST and MCP | `403 scope_required` on all five endpoints; no MCP tool names a folder |
| 4 | Eight pins, then a ninth; with `replaces` | `422 too_many_pins`; the swap keeps the place in the order |
| 5 | Seven pins; two devices pin different folders at the same moment, 50 rounds | Exactly one succeeds each round; never 9 |
| 6 | Two devices create "Faturalar" and "FATURALAR" at the same moment | One folder, one `422 name_in_use` |
| 7 | Save with a stale revision after another device saved, and after it only renamed | `409` both times; the stored filter is unchanged |
| 8 | A filter that names an account whose grant ended later | The folder stays readable; the row matches nothing; a new save with it is refused |
| 9 | A filter of 64 KiB full of quotes; one byte more | Accepted; refused with `too_large`, not with a broken connection |
| 10 | Name "", 80 and 81 characters, emoji, a right-to-left mark, only spaces | `422`, accepted, `422`, accepted, drawn as text, `422` |
| 11 | Dump of the four tables and of the logs after rows 1–10 | No name, address or subject word in plain text |
| 12 | Export; then account deletion; then a member leaves a team | Folders in the export; no row left; only the member's rows gone |
| 13 | Fresh database and upgrade from the previous migration, then down and up | All pass; the no-body schema scan (`backend/crates/storage/tests/no_body_schema.rs`) stays green |
| 14 | Provider state and `priorities` before and after rows 1–10 | Unchanged (guard of E09) |
| 15 | Create with an ID: the same key again; another key with the same ID; the ID of a deleted folder; an ID that another user or tenant uses | One folder; `409 id_in_use`; `409 id_in_use`; created, nothing said about the other |
| 16 | `PATCH` name "A" with key 1, its answer is lost; another device sets "B"; key 1 again | The name stays "B"; the answer shows "B" |
| 17 | Two rows with one `pin_position` for one user, written in SQL past the service; position 9 | Refused by the database at commit; refused |

**First red.** `SA/tests/user_folders.rs` (rows 2, 3), `S/tests/user_folders.rs` (1, 4–10), `S/tests/user_folders_privacy.rs` (11, 12), all new. For row 5 count before the
insert **without** the advisory lock and without the unique constraint first, and see two folders on one place; with the lock alone the row would be green from the start. Row 17 is the proof of the constraint. The operation table of `SA/tests/http.rs` fails by itself until the new operations are listed.
**Gates.** [Tenancy rule](../../../.claude/rules/tenancy.md) (cross-tenant negatives, fresh and upgrade), [contracts rule](../../../.claude/rules/contracts.md) (`contracts:check`), `arch:check`,
`security:check`.
**Docs.** [REST](../../api/rest.md), [data model](../../architecture/data-model.md), [privacy](../../security/privacy-compliance.md), [threat model](../../security/threat-model.md) (a filter holds
addresses).
**Risk.** The advisory lock and the feed locks of P25.04 can wait for each other. Order everywhere: user lock first, then accounts sorted by ID.

---

### P25.04 — Operations, history, undo, sync

⛓P25.03

**Why.** One gesture must be whole or absent, and its undo must not erase what another device did since.

**Split:** **a** operations, history, undo · **b** events and snapshot.

**Scope**

- **a.** New `S/src/folder_operations.rs`: read the current state, `domain::folder::apply`, write the difference, append the operation; one transaction, under the user lock.

  | Endpoint | Does |
  |---|---|
  | `POST /v1/folder-operations` | Changes `place`, `add`, `close`, `pause`, `resume`, `pin`. Answers the operation, the folders it changed and the placements it wrote |
  | `GET /v1/folder-operations?folder_id=&cursor=` | The history of one folder, newest first, 50 per page: kind, entries, number of messages, time, undone or not |
  | `POST /v1/folder-operations/{operation_id}/undo` | Takes it out of the list and answers the new state |

- **a.** At most 1,000 message IDs per operation [PROPOSED]. A message in `place` or `release` that is deleted, unknown or in no mailbox
  the caller can read now is **skipped** and named in `skipped`, always without a reason (E17). The rest counts, also `add` and `close` of a permanent move whose only message is gone. `404 folder_not_found` when the folder is gone,
  `404 messages_not_found` when nothing is left to do. `release` also skips a message whose placement is no longer in the source.
- **a.** A deleted message keeps its row (`deleted_at`, `backend/crates/provider-sync/src/pg.rs`), so no foreign key removes its placement. Every read of placements joins live messages only: counts, delete, undo, export, snapshot. The sync worker does not touch
  placements and takes no user lock. The sweep below removes placements of messages deleted longer ago than the history. If the row comes back before that, its placement counts again.
- **a.** T: a time in the future is replaced by the server's, once per operation, so both filters get the same T.
- **a.** Undo of a deletion [DESIGN]: with the name in use meanwhile, the folder comes back as "{name} (2)"; with 8 pins in use it comes back unpinned, as every pin inside an operation; over 200 folders it is refused with
  `too_many_folders`. Undo of an operation that set a pin removes the pin only while `pinned_by` still names that operation; the pin button clears it.
- **a.** A tombstone is never revived (row conventions), and `folder_id` is unique also for deleted folders. So the undo of a deletion removes the tombstone and inserts the folder again under a new row `id`,
  encrypted for it, in one transaction; the foreign keys of `folder_placements` are checked at commit. `GET /v1/user-folders` then lists the accepted `changes` (empty since P25.03).
- **a.** History: `TOWHOM_FOLDER_HISTORY_DAYS`, default 90. The next write of the user folds what is older into the start. A sweep for users who write no more runs beside `erase_until`
  (`backend/bin/api/src/privacy.rs`).
- **b.** Two change kinds on the account feed (`storage::changes::append`), content-free, with `user_id` in the payload, as `PRIORITY_CHANGED` (`backend/crates/decision-engine/src/announce.rs`):

  | Kind | Payload | What the page adds for the caller |
  |---|---|---|
  | `placements.updated` | `message_id` list, at most 256 (`MAX_PAYLOAD_IDS`); more messages are more events | The current place of these messages |
  | `user_folders.updated` | — ; one per granted account, because the feed belongs to an account | Nothing; the client reads the list again |

  Never name them `folder.*` or `message.*`: shipped clients answer an unknown `folder.*` with a full resync (`applyChange`, `C/store/syncApply.ts`).
- **b.** `Service::changes` leaves both kinds out for another member **and for an agent** (it can hold `sync:read`). `Service::snapshot` adds `placement` to `MessageMeta` for the user's own session only.
  No webhook event.

- **As built:** migration `20261230010000_folder_history` (who is due for the sweep). `DELETE /v1/user-folders/{folder_id}` answers its `operation_id`, for the undo in the notice; those of a creation and a saved filter are in the history.
  An answer writes a place as `placement`: a folder ID or `primary`, absent = nowhere. An undo needs an `Idempotency-Key` too and answers all folders. [DESIGN] At most 100 changes per operation; a history entry holds `kind`,
  `changes` (JSON text without message IDs) and `message_count`; the history of a deleted folder is `404`. `create` is no change of `POST /v1/folder-operations`; P27 needs it for the Gmail tabs.
- **Row 11b needed a change in the sync store.** On Gmail a move by another program into or out of Trash changes the canonical key, and until now the row was replaced. It keeps the row now ([ADR-0031](../../adr/0031-gmail-one-message-one-row.md)).
  A new UIDVALIDITY gives new rows on every account, so the placement is lost there and the filters decide.

**Out of scope.** Provider moves, `/v1/actions`, any user interface. Undo of a rename or of the order: plain settings.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | The server run of `scenarios.v1.json` through the endpoints, 1a–12c | The state in the database equals the file; 12b is refused by the client only, so here the placement is stored and counts later |
| 2 | Permanent move A → B; the connection breaks after each statement in turn | Everything or nothing; the retry with the same key ends it |
| 3 | Case 9: A → B for S, then one message B → C, then the first undone | As in the table; C keeps its message, filters of other senders stay |
| 4 | S: A → B, then A → C; undo the first, then the second; and the other way round | Both orders end with S in A only |
| 5 | A → B for S; S is edited in B's editor to start on 1 December; the first undone | The edited entry stays in B |
| 6 | Undo twice, also from two devices at once | One undo; the second answer is the same state |
| 7 | Case 10a, 10c, 10d with two sessions at the same moment | Both entries; the last placement; the operation refused whole with `404 folder_not_found` |
| 8 | Case 4d with 300 placements of S in A and 5 in C | The 300 go, the 5 stay; undo brings back exactly the 300 |
| 9 | Delete a folder with 40 placements, create one of the same name, undo the deletion | "{name} (2)" with filter and 40 placements |
| 10 | An operation older than 90 days, then a newer one on the same message, then the newer one undone | The message is where the old one put it; the old one can no longer be undone (`404`) |
| 11 | A move at the provider (ADR-0031) and a new UIDVALIDITY after a placement | The placement stays with the message row in the first; in the second as the row does, stated in the test |
| 11b | Plain IMAP: a placed message is moved to Trash and back by another mail program; the same on Gmail; a move of ToWhom without `COPYUID` | New row, no placement, the filters decide; the placement stays; as the first |
| 12 | Session 2 of the same user reads the feed; member 2 of the shared mailbox; an agent | The placement; nothing; nothing. The same for the snapshot |
| 13 | A client of the previous release reads a page with both kinds | It ignores them and does not resync (guard) |
| 14 | Mutation spy of `S/tests/provider_immutability.rs` over every operation | No provider command, no decision row |
| 15 | 1,000 operations in the history, then one undo | ≤ 500 ms [TARGET], recorded |
| 16 | 5 messages to B: one deleted meanwhile, one of a mailbox whose grant ended, one ID of another tenant | 2 placed; `skipped` holds the 3, with no difference between them |
| 17 | A permanent move whose only message is deleted; a single move of it | The filter changes; `404 messages_not_found` |
| 18 | A placed message gets `deleted_at`; then delete of its folder, undo, export; then the row lives again | It is in no number and no export; its placement counts again |
| 19 | 7 pins; a permanent move with `pin` waits while another device pins the eighth; then it is sent, and undone | Applied, answer says "not pinned", 8 pins; the undo leaves all 8 pins alone |

**First red.** `S/tests/folder_operations.rs` (new) for 1–11 and 14: build the "restore the old definition" undo first and see rows 3 and 5 fail; that is the mistake the ADR excludes. Rows 12 and 13:
`S/tests/folder_sync.rs` (new) and `T/sync-engine.test.ts`.
**Gates.** Tenancy and contracts rules; cross-tenant negatives for the three endpoints in `SA/tests/user_folders.rs`; `cargo test -p events`.
**Docs.** [REST](../../api/rest.md), [sync](../../architecture/sync.md) (two kinds, snapshot field), [data model](../../architecture/data-model.md) (retention),
[deployment](../../self-hosting/deployment.md) and `.env.example`, E09 in the [acceptance matrix](../../quality/acceptance-matrix.md).
**Risk.** A replay reads the whole history of a user. Row 15 is the watch; the way out is a newer start, not another meaning.

---

### P25.05 — Folders in the local store

⛓P25.02, ⛓P25.04

**Why.** A folder opens offline, and what the user does offline is kept.

**Scope**

- Client migration (next version). New tables, all in `DATA_TABLES`; `folder_placements` also in `MESSAGE_CHILDREN` (`C/store/syncApply.ts`), or `rekeyStaleTx` leaves it pointing at another message:

  | Table | Columns |
  |---|---|
  | `user_folders` | `folder_id`, `body` (sealed: name, definition), `icon`, `color`, `position`, `pin_position`, `paused_at`, `notify`, `revision` |
  | `folder_placements` | `message` (key, cascades), `folder_id` (null = Primary); index `(folder_id, message)` |
  | `pending_folder_ops` | `seq`, `op_key`, `op` (sealed; for a saved filter the new definition **and the one the user started from**), `conflict`, `attempts`, `not_before`. `op` is an operation or a plain setting of a folder; a later setting replaces a waiting one of the same folder and kind |

- `LocalStore` and `STORE_METHODS` (`C/store/host.ts`): `applyUserFolders`, `listUserFolders`, `enqueueFolderOp`, `listFolderOps`, `settleFolderOp`. What the user sees is the server state plus the queue, through
  `apply` of P25.02. The two tables hold **what the user sees**, because the list of P25.06 reads them in SQL; the last known server state stands beside it (`server_*` columns), and every write computes the seen
  state again in the same transaction. An operation names messages by their ID; one that is not on the device yet waits in the operation.
- `applyChangePageTx` and `applySnapshotPageTx` write placements; `ChangePageResult` says that folders changed, and the session reads the list again. The snapshot writes them for its account only.
- New `C/sync/userFolders.ts`: `createUserFolderSource(api, …)`, like `createSmartBoxSource`, and `FolderOpDispatcher`. The queue belongs to the user, not to a mailbox, so it runs from `C/app/mailRuntimes.ts` (start,
  `online`, after an enqueue), one operation at a time, in order. Retry and waiting as in `outcomeOfError` (`C/sync/outbox.ts`), but `409` and `404` mean something else here, so the mapping is
  its own. After a refusal the operation goes, and with it later ones that name a folder whose creation was refused; others stay.
- **`409` on a saved filter** is not a refusal. The dispatcher takes the revision for `If-Match` from the server's last answer, also after its own rename, save or move. On `409` it reads the folder, runs
  `mergeDefinition(started from, mine, server's)` and sends the result with a new key, at most three times in one run, then later. A real conflict (case 10b) sets `conflict`: the edit stays sealed on the device, the server's filter counts, the operations behind it
  go on, and the editor asks when it is opened (P25.08b). It ends only with the user's answer or the deletion of the folder.
- This is the only queue for folders; P26.05 adds the held move and the undo to it.
- `mailArea.tsx` builds the source in its `useMemo`; `SignedInMail` passes it on; the capability gets its probe in `T/app-workspace-capabilities.test.tsx` when P25.07 shows it.

- **As built:** migration 25; `pending_folder_ops` also has `pause_until`, as `pending_actions`; `folder_placements` has `placed` (only rows with 1 count, for the lists of P25.06 too) and `user_folders`
  has `shown`. The server's folder is one sealed column, `server_body`. The upgrade asks every mailbox for one snapshot, because an older app ignored the places in the feed. `claimFolderOp`
  gives the dispatcher the next operation and merges a saved filter with the server's **before** the first try: the list may have brought a newer revision meanwhile, and a full filter with that revision would
  erase the other device's entry without a `409`. A later setting replaces a waiting one unless the result would differ without the older one. [DESIGN] What cannot count on this device is refused by
  `enqueueFolderOp` at once. The queue counts as unsent work at sign-out. `createUserFolderSource` takes the store, because the screen never asks the server itself; `SignedInMail` takes `folders`, and P25.07 hands it to
  the workspace. What became of an operation is `FolderOpResult` (`onFolderResult` of the runtimes), for the notice of P25.07 and P26.

**Out of scope.** Which message matches (P25.06). The notice after a refused move (P26); here the refusal is a result the interface can read.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | The store of version 23 with mail, upgraded | Mail unchanged; three empty tables; an older build refuses the newer store as today |
| 2 | Offline: create "Faturalar", save its filter, delete another folder; close the app; open it online | All three are sent in that order, once each; the list is the same before and after |
| 3 | The answer is lost after the server stored it | The retry has the same key; one folder |
| 4 | Case 10d: an offline operation on a folder deleted elsewhere | Refused as a whole; the local state is that of the server; the next operation still leaves |
| 5 | Case 10a on two stores and one fake server | Both end with both entries |
| 6 | `placements.updated` names a message that is not on this device | Ignored without a resync. The feed gives the changes of one account in commit order and the server places only live messages, so its `message.created` always came first: the message was deleted since |
| 7 | A resync by snapshot while two operations wait | Server placements replaced, the queue kept and applied on top |
| 8 | A row is re-keyed (`rekeyStaleTx`) after a placement | The placement points at the same message |
| 9 | One mailbox is disconnected; sign-out; "public computer" | Its placements go, folders stay; everything goes; nothing on disk |
| 10 | The SQLite file searched for the folder's name and the addresses of its filter | Not found in plain text |
| 11 | Server without `user_folders` | No folder request, no section |
| 12 | Offline: rename, then save the filter; online | Both arrive; the second carries the revision after the first |
| 13 | Offline: two saves of one filter; a permanent move into the folder, then a save | All changes are in the filter, nothing is asked |
| 14 | Offline save; meanwhile another device renamed the folder, added another entry, or changed the same entry | Merged; merged; `conflict`: the edit is still there after a restart, the server's filter counts, a later move is sent |
| 15 | Offline: create a folder and move into it; the creation is refused for its name | Both are taken back, one result with one reason |

**First red.** `T/folder-store.test.ts` and `T/folder-sync.test.ts` (new). Row 8 is red until the table is in `MESSAGE_CHILDREN`: write it first.
**Gates.** [Sync rule](../../../.claude/rules/sync-send.md): `T/network-boundary.test.ts`; `T/local-store-migrations.test.ts`; `bundle:check`.
**Docs.** [client](../../architecture/client.md), [sync](../../architecture/sync.md), client tables in the [data model](../../architecture/data-model.md).
**Risk.** Two sources of truth for a moment. Rule: the server's answer replaces the server part, never the queue.

---

### P25.06 — Membership, scan, counts

⛓P25.05

**Why.** Speed was measured with trial tables: the obvious query takes 125 ms at p95 for a folder of 50,000 messages, the index walk 6.7 ms; without a pause a list request waited for the whole scan
([ADR-0037](../../adr/0037-user-folders-and-filters.md#where-membership-is-computed)). On a new device, folders fill for minutes and must not look empty.

**Split:** **a** membership table, walk, scan · **b** batch write, progress, counts, storage request, measurement.

**Scope**

- **a.** Migration: `folder_matches (folder_id, message)` as key, index `(message)`, in `DATA_TABLES` and `MESSAGE_CHILDREN`; `folder_scans` (folder, next position, done); `folder_dirty` (message). It holds the plain
  result of the filter, whatever the placement or location, so coming back from Trash needs no scan.
- **a.** `LocalStore.listUserFolder({ folderId, accountId?, limit, before })`: walk `(folder_id, message)` from the end and stop at the page size. No `id IN (…)`, no `EXISTS` as the entry. Two walks are merged:
  matches without a placement, and placements in this folder. A message ID is time order (`timeKey`), but within one second the pager orders by `message_id`: read the last second whole, sort, cut.
  Rows with `key_stale = 1` have their own partial index and are merged in; normally there are none.
- **a.** Scope, one SQL piece beside `IN_SENT` in `C/store/importance.ts`, overlay included: not in a folder of role `junk` or `trash`, and in an inbox, or in some folder but none of role `sent` or `drafts`.
  Gmail's All Mail also holds sent mail; this rule keeps it out. Active accounts only; Screener as in All Inbox.
- **a. Snoozed mail.** Today only the page hides it, after loading (`hiddenBySnooze` in `rem.visible`, `MailWorkspace.tsx`), so a count would include it. The IDs of the live snoozes, messages and threads, go into the folder list and `userFolderCounts` as one
  argument, as `screenerSince` does; both use the same clause. They are on the device already, also offline (`KeptReminders`). A new, ended or undone snooze reads both again. No table. The number of All Inbox stays as it is.
- **a.** Tested when an envelope is written; when `received_at`, `size` or the attachment fact changes (mark `folder_dirty` in the page's transaction, test in the next chunk); and when a definition changes.
- **a.** New `C/sync/folderScan.ts`: `FolderScanner` calls `store.call('scanFolderChunk', 500)`, then waits `setTimeout(0)`, newest first, pinned folders first. Every chunk replaces the matches of its own range, so an open folder
  never flashes empty. The position is stored; after a restart it goes on.
- **a.** `MessagePager` (`C/store/mailbox.ts`) gets a third query, `{ userFolder: … }`. `leavesShown` (`C/features/mail/mailActions.ts`, P24.05) learns folders: archive and a move to an ordinary provider folder keep the row, Spam and delete remove it.
- **b.** `putEnvelopes(items[])`: seal outside the transaction, then up to 50 envelopes in one, with one `pruneCorrespondents` and the matches of these messages. `EnvelopeFiller.ask` uses it. An envelope the store refuses is
  skipped alone, as today.
- **b.** `folderScanProgress()`: `done`, `total`, `complete` per folder. Done = tested, or marked as never coming (`ENVELOPE_MISSING`, `preview_unavailable`). A folder whose filter asks for attachments waits for the
  second envelope step and has its own `done`. Not complete while an account is in its snapshot.
- **b.** `userFolderCounts()`: unread per folder from the same scope and tables as the list, in one statement. While a fill or scan runs, `MailWorkspace` reads all sidebar counts at most every 2 s; after an action at once, and never
  before the row has left.
- **b.** `askToKeepStorage` in `C/app/mailArea.tsx`: calls `requestPersistentStorage()` once per profile, when the user creates the first folder or first opens one, never on a public computer. Today no production code calls it
  (`T/app-health.test.tsx` keeps it out of the health dialog: guard).
- **b. Senders of pinned folders first (measure 6), as a trial:** `POST /v1/search` with `from`, its IDs into `first` of `listMissingEnvelopes`. Measure on a live mailbox with and without. No gain → remove the code in this task and
  strike the row in [ADR-0032](../../adr/0032-envelopes-two-steps-and-user-work-first.md). `complete: false` is never "all found".

- **As built:** migration 26; the SQL is in `C/store/folderMembers.ts`. Filters that stand at the same message are scanned together (at most 20), so many folders on a new device cost one walk. `folder_dirty` is written
  by a trigger, whoever changes a message. `scanFolderChunk` answers `more`, `scanned`, `changed`; the screen hears of a scan at most every 2 s. `folder_scans` has a row for every folder with a filter.
- **Moved to P25.07:** `MailWorkspace` has no list of a folder before that task, so what the screen does with this part (rows 10, 14, 15 and 16 on the screen) is in the scope of
  [P25.07](#p2507--folders-in-the-sidebar) and its rows 14–18. Here these rows are proven in the store, in `CountReads`, in `leavesShown` and at the source that the app hands to the mail screen.
- **Senders of pinned folders first: not built, not measured.** The live measurement is NOT RUN; it waits as MV-15 of [TODO](../../../TODO.md), and until then the row in
  [ADR-0032](../../adr/0032-envelopes-two-steps-and-user-work-first.md#envelopes-in-two-steps) is open: neither confirmed nor struck.

**Out of scope.** The list of Primary and its count (P26). A faster path for filters with senders only: the chunked scan is inside its budget.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | The matches of `matches.v1.json` through a real store: envelopes written one by one, then the same mail written before the filter | The same members both ways |
| 2 | A message without an envelope; the envelope arrives | In no folder and in All Inbox; then in the folder without a reload |
| 3 | A match in inbox, archive, Spam, Trash; one only in Sent; one sent to oneself; Gmail All Mail with a sent copy; a pending move to Trash | in, in, out, out, out, in, out, out at once |
| 4 | Two folders match one message; it is placed in the second by hand | In both; then only in the second |
| 5 | 3 messages in one second, page size 2; the same message in two provider folders | Every message once, in the order of All Inbox |
| 6 | A list request during a scan of 100,000 | Answered after at most one chunk (fake timer); ≤ 100 ms p95 in the bench |
| 7 | The app closes in the middle of a scan | It goes on from the stored place; the result equals an uninterrupted one |
| 8 | The filter changes during its own scan | The old scan ends, no row of the old definition stays |
| 9 | 50 envelopes, the 20th refused | 49 stored, one transaction, one clean-up; the refused one is not asked for again |
| 10 | Counts during a fill of 10 s | At most 6 reads; one after its end; the number says "at least" until then |
| 11 | 20,000 messages, 6,400 with an envelope, no hit yet | `done` 6,400, `total` 20,000, not complete; never "empty" |
| 12 | Paused at P; mail before and after P; resumed | Before: in, after: out; then both |
| 13 | Unread in folder and list, with an archived unread message and one in two folders | The count equals the unread rows of the list; the message counts in both |
| 14 | First folder on a normal device, second folder, public computer | One request; none; none |
| 15 | Archive, delete, Spam, move to a provider folder on an open folder's row | stays, leaves, leaves, stays |
| 16 | An unread message in the folder is snoozed; its whole thread is; the snooze ends; Undo; app started offline while it runs | Not in the list and not in the number, a page of 50 stays full; the same for every message of the thread; back in both, without a reload; hidden from the start |

**Performance** (100,000 messages; extend `E/harness/perf.tsx` and `E/perf-support.ts` as P22.03 did for `starred`):

| What | Goal, p95 | Kind |
|---|---:|---|
| First page of a folder of 50,000, of 50 and of 0 messages | 50 ms | [TARGET] with a verdict; the first run becomes a baseline of the `list` gate |
| List request while the scan runs | 100 ms | [TARGET] with a verdict |
| One filter over 100,000 messages in the background | 20 s | [TARGET], recorded |
| All counts | 300 ms | [TARGET], recorded |
| `list` and `frame` | the present baseline | Gate, unchanged |

**With a verdict:** `E/perf-gate.ts` only fails on a regression, so a first run at 90 ms would pass. Here a p95 over the number keeps the task open until it is fixed or the owner has accepted the measured number; a baseline over it is not recorded
before that. The numbers are for the machine of the bench, without slowing. Between 50 and 100 ms the ADR keeps option A, but the task is still not done.

Then, at the end of the phase, a new device on a live mailbox: time until the first page of each folder, 90 days and all messages are scanned. Compare with the
[thresholds](../../adr/0037-user-folders-and-filters.md#option-b-the-server-computes-membership) and ask the owner when one is passed. A real phone and Safari are MV-09 and MV-10 of [TODO](../../../TODO.md): fill time and first page of a folder with a test
mailbox of 20,000 messages. **They can be run when this task is done, and the owner is asked for them then**, before more is built on the client side; an open answer does not stop P26, a passed threshold is asked at once. Firefox is measured in P27.09. Until then NOT RUN.

**First red.** `T/folder-scan.test.ts` (new) for 2, 6–12: build one long transaction first and see row 6 fail. `T/folder-list.test.ts` (new) for 1, 3–5, 13, 16 (red first with a count that ignores the snooze). `T/envelopes.test.ts` for 9. `T/app-folders.test.tsx` (new) for 14, 15.
**Gates.** Sync rule; `perf:check`; `playwright.perf.config.ts`. A baseline is recorded again only with a stated reason.
**Docs.** [client](../../architecture/client.md) (storage sentence becomes true), [client-perf](../../benchmarks/client-perf.md), ADR-0032 row, MV-09 and MV-10 with what is known.
**Risk.** The measured pause was inside the Worker, this one goes over the page; a hidden tab may slow timers. Measure row 6 again with this code and record the hidden-tab time.

---

### P25.07 — Folders in the sidebar

⛓P25.06, ⛓P24 (sidebar)

**Why.** The first thing the owner asked for: a "+" that makes a folder.

**Scope**

- `C/features/mail/MailboxTree.tsx`: `MailboxSelection` gets `{ kind: 'user-folder'; folderId }`; `buildMailboxTree` takes the folders; section `data-section="folders"` in the room [P24](p24-shared-boxes.md#sidebar) left for it, before the folders of the accounts. `data-kind="user-folder"`,
  `data-user-folder`; the hidden badge says "Folder", so a screen reader tells it from a provider folder. `data-folder-id` stays for provider folders.
- New `C/features/folders/FolderList.tsx`, `FolderNameForm.tsx`, `suggest.ts`; CSS in `C/design/css/sidebar.ts`, phone rules in `narrow.ts`. New icons (Lucide): `funnel`, `circlePause`,
  `history`, `pencil`, `atSign`, `weight`, `type`.
- **Row:** open with a click; a "…" menu on hover, on focus and always on a phone, with Edit filter / Add filter, Rename, Icon and color, Move earlier, Move later, Delete folder. The same menu serves the folder's page (P25.09).
  "Move earlier" and "Move later" change the order in the sidebar; they are not offered on the first and the last.
- **Create:** "+" opens the editor of P25.08. Until that task lands it opens a small dialog with name, icon and color, which makes a folder without a filter.
- **Color** is one of the six account colors or none, and paints only the icon; the name always stands beside it. **Icon [PROPOSED]:** twelve shapes that exist in `C/design/icons/`, folder first.
- **Suggestion** (`suggest.ts`, used by P25.08): from the senders on this device, only a domain whose first label **is** the typed name (`nameKey`, spaces out): "Firma" → `firma.example`, also when all mail comes from
  `mail.firma.example`. Never a second company of the same owner, a public domain or a shared ending. The user adds more. With no such domain only "Subject contains" and "Folder without a filter" are offered.
- **Delete** asks with the number of messages, then shows a notice with Undo. If the deleted folder is open, the start view opens.
- **The list and the numbers, connected (from P25.06):** `MailWorkspace` opens a folder with the pager's `{ userFolder }` and calls `opened()` of the source; names the list `{ userFolder }` to `leavesShown`; reads
  `userFolderCounts` and `folderScanProgress` in the read of `CountReads`; and gives the messages and threads of `hiddenBySnooze` as `snoozed` to the list and to the number, and reads both again when a snooze is new, ended or undone.
  Until a folder's progress is `complete`, its count says "at least" (sidebar: tooltip and screen reader text), and its empty list does not say that it is empty. The full progress line is P25.09.

**Design.** States `strip-1` (sidebar only, without the pins), `folder#menu`, `phone#kutular`. Sizes are for comfortable density.

| Part | Measure and color |
|---|---|
| Heading "Folders" with "+" | 12 px, 600, line 28 px, `textMuted`; 16 px above; "+" 32 × 32 px |
| Row | At least 34 px high, corner 10 px, 12 px inside; icon 18 px, gap 12 px; the row ground covers name, count and menu button together |
| Hover / open folder | `text` at 6 % / `bg` with 600 |
| Count | 12 px, `textMuted`, tabular figures; hidden at 0, "99+" above 99 |
| "…" | 32 px wide, 34 px high |
| Folder color, light / dark | 1 `#2F66AC`/`#7FAEE6` · 2 `#B4552D`/`#E08A62` · 3 `#7A4FB5`/`#B18CE6` · 4 `#8A6A12`/`#D3AE52` · 5 `#A33D6B`/`#E58BB3` · 6 `#2B7A78`/`#6FC2BF` (`ACCOUNT_COLORS`) |
| Phone | Every row and button 44 px or more |

- **As built:** "Edit filter / Add filter" and the suggestions came with the editor (P25.08). `suggest.ts` takes
  `LocalStore.listSenders()` and whether all headers are here. The icon `at` is `atSign`, its name in Lucide, which the check of the licences goes by. [DESIGN] **Undo of a deletion** needed an operation of the
  queue: `undelete`, which `enqueueFolderOp` answers to a deletion ([sync](../../architecture/sync.md#the-queue-of-the-client-p2505)); P26.05 builds the undo of a move on it. The dialog counts with `countUserFolder` (read and
  snoozed mail too). `UserFolderView` has `filtered`; `SignedInMail` calls the source `userFolders`.

**Out of scope.** Pins, dragging, the strip, Primary, the row text "Folder: {folder}" (P26), the bell (P27).

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Real App: "+", "Faturalar", Create | `POST /v1/user-folders` once; the row appears at once and is open; the focus is on the list heading |
| 2 | Names "", " faturalar", 81 characters | Refused in the form with the text of the table, the typed text stays |
| 3 | Offline create, rename and delete | Shown at once, sent later; a refusal brings the old state back and says why |
| 4 | Another device adds, renames and deletes the open folder | The sidebar follows; the start view opens; no error |
| 5 | "Firma" with mail of `a@firma.example` (3), `b@mail.firma.example` (2), `c@firmaplus.example` (4) | One suggestion: `firma.example`, 5 messages |
| 6 | "Posta" with mail of a public domain of that name; "Com" | No domain suggestion |
| 7 | Headers still arriving | The suggestion says "at least 5 messages" |
| 8 | Delete with 128 messages, Undo | The dialog has the folder's name and 128; no message request; folder, filter and place in the order are back |
| 9 | Order changed on this device and on another one at the same time | The last write wins on both; no folder is lost or stands twice |
| 10 | Folders that another device pinned | They stand in the order of the sidebar; no text about pins anywhere |
| 11 | Only keyboard: create, open the row menu, move later twice, delete | Possible; the focus is never on `<body>` |
| 12 | 200 folders, a name of 80 characters, a text size of 150 %, 390 px | The sidebar scrolls as one; names are cut, with the whole name in the tooltip; no overflow |
| 13 | A provider folder of the same name | Two rows, told apart by section and by the screen reader's text |
| 14 | Real App, headers still arriving, a folder with a filter | Its count grows, read at most every 2 s together with the others, and says "at least"; after the end it is exact and says so no more |
| 15 | Real App: a folder is open and nothing matched yet, the fill runs; then it ends | Never "empty" while the progress is not complete; then the empty text |
| 16 | Real App: archive, delete, Spam and a move to a provider folder on a row of the open folder | stays, leaves, leaves, stays |
| 17 | Real App: an unread message of the open folder is snoozed, then its whole thread; Undo; the snooze ends; started offline while it runs | Gone from the list and from the count, a page stays full; back in both without a reload; hidden from the start |
| 18 | Real App: a folder made on another device is opened first; again; on a public computer | One request to keep the storage; none; none |

**First red.** `T/app-folder-sidebar.test.tsx` (new) rows 1–4, 8, 13–18 through `openApp`; `T/folder-suggest.test.ts` (new) rows 5–7; `T/folder-list-ui.test.tsx` (new) 9–12; `T/folder-sync.test.ts` 9 on two devices and the undo of 8. The capability test fails until the probe exists.
**Gates.** `i18n:check`, `T/css-classes.test.ts`, `T/accessibility-audit.test.tsx`; Playwright `E/workspace-support.ts` and `E/a11y.spec.ts` (sidebar with folders, menu; EN and TR, light and dark); new visual states `folders` at
1440 and 390 in `E/design-visual.spec.ts`; `bundle:check`.
**Docs.** [ux](../../product/ux.md) UX-02; [client](../../architecture/client.md).
**Risk.** P24 changes the same component. Start only from its merged state.

---

### P25.08 — Filter editor with live preview

⛓P25.07

**Why.** "And", "or" and "except" without signs or brackets, and no filter that takes away mail the user did not expect.

**Split:** **a** the editor as a dialog · **b** live preview, conflict, phone.

**Scope**

- **a.** New `C/features/folders/FilterEditor.tsx` (one component, two frames: dialog here, in place in P25.09), `FilterCards.tsx`, `FilterSentence.tsx`, `ValueInput.tsx`, `filterDraft.ts` (reducer of the unsaved state), CSS
  `C/design/css/folders.ts`. Its frame is `Dialog` (`C/design/controls/Dialog.tsx`), a lazy chunk of the mail area.
- **a.** The sentence is built from typed parts (words, values), never from a joined string, so a value is always plain text. Turkish endings stay on "adresi", "klasörü".
- **a.** `Enter`, comma or leaving the field turns text into a value; `Backspace` in an empty field removes the last one, as in `RecipientField.tsx`. Pasted lists are split. A display name is dropped: `Ayşe <ayse@firma.example>` →
  the address. `@firma.example` and `https://firma.example/x` → the domain.
- **a.** A bin button on **every row and every card, on the phone too**, with a name such as "Remove the condition Subject". Removing the last row removes the card. The filter may end empty; the folder then keeps what was moved by hand.
- **a.** Closing with unsaved changes asks. Save sends `PUT …/filter` with the revision; name, icon and color go with `PATCH` only when they changed.
- **b.** `LocalStore.previewFolderChunk(definition, folder, before)` → matches, comes in, goes out, in Spam or Trash, placed by hand, with the deciding entry. The page asks chunk by chunk, newest first, 150 ms after the last
  change, and drops the run at the next change. The first rows appear with the first chunk.
- **b.** The numbers obey one rule: after = now + in − out. `now` is the count of the same moment. Until all is scanned, each number **and the button** say "at least".
- **b.** "Don't let in" adds the sender's address to "Except" of the draft; on a message that came by its address in the list it removes that address.
- **b.** `409`: read the folder again, `mergeDefinition`; without a conflict save again silently (at most three times), else show "Changed elsewhere" at the entry with its two buttons (case 10b). A save that waits with `conflict` in the queue (P25.05) opens the editor in the same state;
  until then the folder's filter line says that a change waits.

**Design.** States `editor-1`, `#filtresiz`, `#alan`, `#karma`, `#sil`; `phone#filtre`.

| Part | Measure and color |
|---|---|
| Dialog | 1,072 × 744 px at most, 16 px from the window edge, centered over the area right of the sidebar from 1280 px; corner 20 px; `surfaceRaised`, scrim as `Dialog`. Two columns: filter, 440 px preview. Foot across both, 12 × 24 px inside, line `border` |
| Filter column | 18 px top, 24 px sides; title 17 px 600; icon button 60 px wide beside the name field (40 px high, 15 px 600) |
| Suggestions | Under the name, 68 px indented; rows of 52 px, 14 px 500 with a 12 px second line; chosen: `selected`, icon and check `accentText`, count 600 |
| Heading and sentence | Funnel 16 px, "What comes here" 15 px 600; sentence 13 px `textMuted`, values 600 `text`; `aria-live="polite"` |
| Card | Line `border`, corner 12 px, 6 × 8 px inside; field button 100 × 40 px, 600; "and" between rows 12 px 600 `textMuted` |
| Value | 32 px high, corner 8 px, `selected`; its remove button 28 × 32 px; "or" between values `textMuted` |
| "or else" | Centered 12 px 600 between two lines |
| Except | Card on `surface`, values on `current` |
| Add buttons | 32 px, 14 px 500, `accentText`, with a plus: "+ or", "+ and condition", "+ or else group", "+ except" |
| Field menu | 412 px; rows of 36 px with a hint at the end; the sentence about the text of messages as its last line |
| Box at the lower end | "Also apply to earlier mail", 20 px box, second line 12 px `textMuted`. "Pin above Primary" joins it in P26.04 with the same measures |
| Preview | Ground `surface`; number 20 px 600, scope 13 px; three filter buttons 32 px; rows with a 28 px avatar, name and address, subject 13 px, reason 12 px |
| Comes in / goes out | Mark 18 px on the avatar with plus (`success`) or minus (`danger`), a text with the reason, and for out a struck subject. Never color alone |
| "Don't let in" | 32 px secondary button at the end of the row; visible on hover, on focus anywhere in the row, and always without hover |
| Foot | New: the sentence where folders live. Existing: Pause filter, Delete folder (`danger`). Right: Cancel, Save |
| Under 960 px | One column, the preview below; the foot sticks |
| Phone | Full screen on `app`, cards `bg` with corner 16 px; head 52 px with a close button; every target 44 px; foot: the count with its scope over one 48 px button |

**Where the mock-ups are wrong:** they suggest two companies for one name (rule of P25.07); the phone has no bin for rows and cards; "Don't let in" shows only on hover; the scope is missing in one place on the phone; the sign before "except" is a minus. This file and the
[texts](../../product/folders.md#folder-and-editor) win.

- **As built:** both parts landed in one commit, because the editor replaces the dialog of "+", which every folder uses. [DESIGN] **A filter without conditions shows one empty "From" row**; it can be saved. [DESIGN] **Cards stand before the sender
  list**, as in the example of [the filter](../../product/folders.md#the-filter). [DESIGN] **"Earlier mail" off** leaves the filter as it was before T in every way: what is removed ends at T, as *Close* does; an entry that had ended goes for good. The preview
  counts an unsaved contradiction (one value on both sides) as "Except", so that it does not empty the folder. "Folder without a filter" is chosen until the user picks a suggestion. Texts of the rows "Unsaved", "Kept edit", "Deleted while editing",
  "Remove buttons" and "{count} more messages", first listed under P25.09, are used here and stand in [folders](../../product/folders.md#folder-and-editor). The line that a change waits stands over the list until P25.09 has the filter line. "Pause filter" and "Delete folder" are in the foot; on a phone they stand under the filter.

**Out of scope.** Moving, pins (P26), "Why here?", "Search to folder", Newsletter and Gmail tab.

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Name "Firma", first suggestion, Create, all by keyboard | At most four actions after "+"; body has `senders` with the domain; the folder opens with its mail |
| 2 | The example of [the filter](../../product/folders.md#the-filter) built by hand | The definition, the sentence in both languages and the preview agree with the example files |
| 3 | A From row, then "+ and condition", then the From row alone again | List → card → list; no `sender_only_card` leaves the client |
| 4 | "FATURA" when a mail says "Faturanız" | Found; the value is shown as typed |
| 5 | Values "", "com", "a@", an emoji, 300 characters, one twice, 40 pasted at once | Empty is dropped, "com" and "a@" refused at the field, the rest as the limits say; one entry per value |
| 6 | A public domain typed | Accepted with the hint that it takes mail from everyone there |
| 7 | S in the list and under "Except" | Save is refused at both values with the text of the table |
| 8 | 500 senders, one more | The text "Filter full"; what was typed stays |
| 9 | Existing folder of 128: 5 in, 2 out | "131 messages in the folder after saving, 128 now", "All accounts, all mail", button "Save: 5 in, 2 out"; after saving the list has 131 |
| 10 | Two matches in Spam, three placed by hand elsewhere | Both named apart, not in the number |
| 11 | Mail without a sender, without a subject, duplicate rows of one message in two provider folders | Drawn with the texts of the list; counted once |
| 12 | Headers still arriving, 42 found | "at least 42" in head and button; it grows without moving the focus or the scrolled place |
| 13 | Six changes in one second on 100,000 messages | One finished run, no stale number; typing never waits over 50 ms |
| 14 | "Don't let in" by `Tab` and `Enter`, and on a phone | The address is under "Except", the row turns to "goes out", the focus stays in the list |
| 15 | Earlier mail off; new filter; changed card | Only new mail; the old card ends at T, the new one starts at T; the sentence says "since {date}" |
| 16 | Case 10b: another entry, the same entry, three refusals in a row; the same entry after an offline save and a restart | Merged silently; question at the entry; then an error with Try again, nothing lost; the line of the folder says it, and the editor opens with the kept edit and the question |
| 17 | Offline save; `Esc` with changes; the folder deleted elsewhere while open | Saved later; the question; a notice and Create as new folder |
| 18 | A filter from a newer app | Sentence and preview as far as known, no editing, the text of the table |
| 19 | 1440, 1024, 800, 390 px, EN and TR, text 150 %, light and dark | No overflow, the foot always in view, axe clean, focus stays in the dialog and returns to its opener |
| 20 | 390 px, by touch: remove one condition of a card, then a whole "or else" group | Each has its bin button, 44 × 44 px and named; the card keeps its other rows, then the group is gone; sentence, preview and saved definition follow |

**First red.** `T/filter-draft.test.ts` (3, 5, 7, 8, 15), `T/filter-sentence.test.ts` (2, both languages), `T/folder-preview.test.ts` (9–13), `T/app-filter-editor.test.tsx` (1, 14, 16–18), all new; `E/folders.spec.ts` (new) row 19 in four browsers, row 20 with touch events.
**Gates.** `i18n:check`, `bundle:check` (chunk of its own), axe, new visual states `folder-new`, `folder-editor` at 1440 and 390, light and dark.
**Docs.** [folders](../../product/folders.md) (status, texts below), [ux](../../product/ux.md), [client](../../architecture/client.md).
**Risk.** The largest screen of the phase. **a** is useful alone: it saves without a preview only for a folder without mail in it; for all others **b** comes in the same release.

---

### P25.09 — The folder's page

⛓P25.08

**Why.** The owner wants to change a filter from the folder itself, not from Settings, and to see what changed it.

**Scope**

- New `C/features/folders/FolderHead.tsx`, `FilterLine.tsx`, `FolderChanges.tsx`; used by `MailWorkspace.tsx` when a user folder is selected. `data-selection="user-folder:<id>"`. The account filter works here as in All Inbox.
- **Filter line** under the title: the sentence, then "Edit", as **one button that looks like one** (ground, hover, focus ring). Without a filter it says so and has "Add filter", **also when the folder is not empty**.
- **Edit in place:** the line becomes the editor in the list pane; the list below shows the result, with "Comes in" / "Goes out" as badges and the three filter buttons. "Widen" moves the same unsaved state into the dialog and back; nothing is
  asked, nothing is lost.
- **States** of [the table](../../product/folders.md#states): empty without a filter, empty and scanned, still scanning (never "empty"), partly scanned ("at least", with the scanned part), paused, public computer, newer app, offline.
- **Changes:** a dialog (sheet on a phone) from the folder's menu, 50 per page, newest first: what, when, how many messages, Undo. An undone one stays in the list, marked. After an undo the notice of case 9 counts what stayed. Offline it says that
  the list needs a connection. When the folder changes while the list is open, the newest pages are read until they meet a change that was already shown (P25.13): nothing is skipped, and what was loaded stays.
  A page that comes after one that failed ends that failure, so the next one can be asked for (P25.14); a failed reading of the newest ones stays said until they are read.
- **Pause / Resume** from the menu, the editor's foot and the line.
- Row text "Also in {folder}" for a message in more than one folder (at most two names, then "+{n}"), and "Moved by hand". `StoredMessage` gets the folder IDs from the walk's own query, no second read per row.

**Design.** States `folder`, `folder#duzenle`, `#bos`, `#menu`, `#durdu`; `phone#klasor`; delete dialog `editor-1#sil`.

| Part | Measure and color |
|---|---|
| Title | Folder icon 20 px in its color, 8 px gap, name 20 px 600, cut with a tooltip |
| Filter line | 12 px from the pane edges, at least 36 px high, 8 × 10 px inside, corner 10 px, `surface`; 13 px, values 600, "Edit" 600 `accentText`; hover `current` |
| Paused | The same line on `warningSoft` with the pause icon in `warning` and "Resume" |
| In place | Same margins, 14 px inside, corner 12 px, `surface`; label column 76 px; values and buttons 32 px; foot over a line `border`, buttons 36 px. "Widen" 32 px top right |
| New value in the draft | `selected` with a line `accentText`; others `bg` with `borderStrong` |
| Rows of the preview | Comes in: ground `selected`, badge `accent` on `onAccent`. Goes out: text `textMuted`, badge `current`. The row height does not change |
| Empty | `StateView`: folder icon in its color, title, text, primary button "Add filter", then the sentence where folders live, 12 px |
| Menu | Icon, text, second line 12 px `textMuted`; Delete in `danger` with "Your messages are not deleted" |
| Delete dialog | 448 px, `role="alertdialog"`, focus on Cancel; Delete is an outlined `danger` button |
| Phone | Line at least 44 px with the sentence, the count and its scope below; "Edit" opens the full-screen editor, never the editor in place |

**Texts.** They stand in [folders](../../product/folders.md#folder-page-strip-and-row).

- **As built:** [DESIGN] **"Shrink"** is the way back from the dialog to the page. [DESIGN] **Undo of "Folder created"** asks as a deletion does and has the deletion's own Undo, because the folder goes. [DESIGN] **An undo goes through the queue**, so a lost answer never
  undoes twice; a press right before the connection goes is sent later and told by a notice. A change of a filter that is undone counts only the messages that stay: how many follow the filter is not known at that moment. [DESIGN] **The label column is 92 px**, not 76: "Gönderen"
  does not fit beside its arrow. The foot of the editor in place sticks to the lower edge. A row of the preview opens its message in the reader. The menu of the sidebar opens the editor as a dialog, also over the page. The count and its scope stand in the line on a phone only.

**Out of scope.** The bell and "Why here?" (P27), dragging and the text about it, the strip (P26).

**Acceptance**

| # | Input | Expected |
|---|---|---|
| 1 | Open a folder, press the line, add `bulutbayi.example`, except subject "haftalık özet", Save | One `PUT`; no way through Settings; the list shows what the preview promised |
| 2 | A value typed in place, then "Widen", then back | The same draft in both, the focus on the same field |
| 3 | A folder without a filter with 3 messages placed by hand | List of 3 with "Moved by hand" and "Add filter" in the line |
| 4 | Filter without a hit: scan at 6,400 of 20,000; then done | "Still scanning: 6,400 of 20,000 messages"; then "No message matches this filter yet." |
| 5 | Pause; mail comes; Resume | The line; the new mail is not here; then it is |
| 6 | Changes after creating, two edits, a permanent move of another device, a pause | Five entries, newest first; undoing the second leaves the later ones as in case 9 |
| 7 | Undo while another device undoes the same; undo of a pruned entry | One undo, no error; the text that it can't be undone |
| 8 | Delete from the menu, `Esc`; then delete, Undo | Nothing; folder, filter, place and messages are back |
| 9 | A message in three folders; a sender name of 300 characters; no sender; a subject with `<b>` | "Also in A, B" and "+1" by eye and in the row's accessible name; the row keeps its height; plain text |
| 10 | Public computer; newer filter; offline | The three texts; nothing that can only fail is offered |
| 11 | Archive the open message; delete the next; two devices | The row stays; it leaves and the next opens; the other device follows |
| 12 | Account filter on a folder over two accounts | The list narrows; the number in the sidebar does not |
| 13 | Everything by keyboard and by screen reader, EN and TR; 1440, 1024, 390 px; compact; 150 % text | Reachable, named, no overflow; changes are announced once, politely |
| 14 | Real server and two browsers: create in one, edit in the other, delete in the first | Both agree without a reload |

**First red.** `T/app-folder-page.test.tsx` (new) rows 1–12; `E/folders.spec.ts` 13; `E/selfhost.spec.ts` gets row 14 as a step.
**Gates.** `i18n:check`; `css-classes`; axe on each state; visual states `folder`, `folder-edit`, `folder-empty`, `folder-paused` at 1440 and 390, light and dark; `list` and `frame` of the bench against their baseline; at the phase end K2, `verify:smoke` and the
live measurement of P25.06.
**Docs.** [folders](../../product/folders.md) (status "built", new texts), [ux](../../product/ux.md), [client](../../architecture/client.md), E09 and E17 rows of the [acceptance matrix](../../quality/acceptance-matrix.md), `TODO.md`.
**Risk.** The editor in place shares the list pane with the list: under 320 px of height left for rows, the pane scrolls as a whole instead of hiding the foot.
