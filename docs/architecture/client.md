# Client architecture — one codebase, six surfaces

> Last updated: 2027-01-01 — P26.26, P26.25, P26.23, P26.21, P26.19, P26.18, P26.17, P26.16, P26.15, P26.14, P26.13, P26.12, P26.09, P26.08, P26.07, P26.06, P26.04, P26.03, P26.02, P26.01, P25.09, P25.08, P25.07, P25.06, P25.05, P25.02, P24.07, P24.04, P24.03, P24.01, P23.17, P22.43, P22.41, P22.37, P22.35, P22.32, P22.31, P22.30, P22.29, P22.25, P22.19, P22.17, P22.13, P22.12, P22.08, P22.07, P22.06, P22.04, P22.03, P22.02, P22.01, P21.18, P21.14, P20.18, P21.12, P21.10, P21.09, P21.03, P21.08, P21.05
> Source: blueprint §6.1–§6.6 · Owner of: ToWhom's single TypeScript/React client, its shells, surface matrix, client rules, local storage/offline, HTML mail rendering and notifications.

Related: [system overview](overview.md) · [sync](sync.md) · [data model (client SQLite schema)](data-model.md) · [threat model](../security/threat-model.md) · [performance budget](../benchmarks/performance-budget.md)

## Principle

**Status: [DECISION]** — ADR: [ADR-0001 Single client codebase: React/TypeScript, Electron and Capacitor shells](../adr/0001-single-client-codebase.md) · Invariant **I-01**

There is exactly one client codebase. Every feature, screen, state machine and test is written once in TypeScript/React. The three shells contain configuration, packaging and thin adapters only. Any hand-written native code (Swift, Kotlin, Java, C#, C++) requires an owner-approved ADR; the default answer is no.

Whether one build meets the mobile scroll and start-up budgets on every shell is Feasibility gate [G-01](../reference/implementation-plan.md).

```mermaid
flowchart LR
  subgraph APP[apps/client - single TypeScript/React codebase]
    UI[UI: screens, design system,<br/>command palette, shortcuts]
    Q[Query + state layer]
    SE[Sync engine: snapshot, delta,<br/>outbox, optimistic projection]
    RD[Reader: sandboxed iframe + sanitizer]
    CP[Composer]
    LS{{LocalStore interface}}
    PA{{PlatformAdapter interface}}
  end
  UI --> Q --> SE
  Q --> LS
  SE --> LS
  UI --> PA
  LS --> SQL[(SQLite WASM + FTS5<br/>Worker + OPFS)]
  PA --> W[Web adapter: Service Worker,<br/>Web Push, WebCrypto, File System Access]
  PA --> E[Electron adapter: safeStorage, tray,<br/>auto-update, OS notifications, deep links]
  PA --> M[Capacitor adapter: APNs/FCM, Keychain/Keystore,<br/>share sheet, biometrics, haptics]
  SE <-->|HTTPS + WSS| API[Backend /v1]
```

<sub>Blueprint §6.1</sub>

## Surface matrix

| Surface | Shell | Local DB | Secret storage | Push / wake | Update channel |
|---|---|---|---|---|---|
| Web | Browser, installable PWA | SQLite WASM on OPFS | Non-extractable WebCrypto key in IndexedDB | Web Push (VAPID) + WebSocket | Service worker versioned assets |
| macOS / Windows / Linux | Electron (bundled, not remote-loaded) | Same WASM path (default) | Electron `safeStorage` (Keychain / DPAPI / libsecret) | WebSocket + OS notifications; background tray process | Signed auto-update with rollback |
| iOS / Android | Capacitor | Same WASM path if Feasibility gate [G-02](../reference/implementation-plan.md) passes; otherwise a maintained native SQLite plugin behind `LocalStore` | Keychain / Keystore plugin | APNs / FCM plugin | App Store / Play staged rollout |

The mobile shell choice (Capacitor) and the local store on mobile web views remain tracked [open items](../reference/open-items.md) until gates G-01/G-09 and G-02 close.

<sub>Blueprint §6.2</sub>

## Client rules

**Status: [DESIGN]**

- **No inference on the client.** No embeddings, no classifiers, no local LLM, no WASM models. (Invariant **I-02**.)
- **No provider connections from the client.** All provider traffic goes through the backend. (Invariant **I-03**.)
  **Implementation (P6.03):** `apps/client/src/sync/network.ts` is the only network layer: `resolveBackend` binds the
  client to one backend (default the same-origin `/api` prefix, or `VITE_TOWHOM_BACKEND`; HTTPS only, plain HTTP only
  on loopback), `createBackendClient` wires the generated client (I-16) through a fetch that rejects any URL outside
  the backend origin and prefix with `NetworkBoundaryError` before the request is made, and `openBackendSocket` opens
  the live channel over WSS from a backend path only. The client lint rejects `fetch`, `WebSocket`, `EventSource`,
  `XMLHttpRequest`, `WebTransport` and `navigator.sendBeacon` outside `src/sync`.
- The UI thread never parses MIME, scans the database or decodes large JSON. Database access, sync application and search run in Workers; the UI receives paged DTOs and change streams.
- Feature code (`src/features/**`) never touches the network or a database: no `fetch`/WebSocket/IndexedDB/Web
  Storage, no HTTP or local-database package, no value import of the sync engine (`src/sync`) or the generated API
  client (`src/generated`, types only). It reads and writes through the query/state layer (`src/store`).
  Enforced by `npm run arch:check` ARCH-FEATURE (I-11, P4.11).
- `LocalStore` and `PlatformAdapter` are the only places where surface differences may exist. Feature code may not branch on platform except through capability flags exposed by these interfaces. (Invariant **I-01**.)
  **Implementation (P6.02):** `apps/client/src/platform/` — `PlatformAdapter` (`adapter.ts`) exposes frozen capability
  flags (`serviceWorker`, `webPush`, `nativePush`, `notifications`, `secureKeyStorage`, `fileSystemAccess`,
  `persistentStorage`, `shareSheet`, `biometrics`, `haptics`, `tray`, `autoUpdate`, `deepLinks`), each true only when
  the surface really offers it, plus the surface services (service worker, push subscription, notifications, the
  `KeyStore` for LocalStore, save/open files, persistent storage + quota). The web adapter (`web.ts`) is the default
  from `platform()`, which picks the Electron adapter (`electron.ts`, P6.08) when the shell's bridge is present and the
  Capacitor adapter (`capacitor.ts`, P6.09) inside the native iOS/Android shell (`installPlatform()` overrides). Without IndexedDB or
  WebCrypto keys stay in memory (cache rebuilt next session); without File System Access files save via a download
  link and open via a file input. The client lint (`eslint.config.js`) rejects, outside `src/platform` and
  `src/store`, user-agent/platform sniffing, shell globals (`Capacitor`, `electron`) and packages, `in` probes on
  `navigator`/`window`, and direct Service Worker/Push/Notification/File System Access use.
- **Sign-in and server address (P6.06):** `apps/client/src/session/` — `serverAddress.ts` parses the address
  control (empty = the build's official backend; a bare host means HTTPS; plain HTTP only on loopback; no
  credentials, query or fragment) and remembers a custom address in local storage (blocked or tampered storage reads
  as official); `connect.ts` binds the network layer to it and runs `handshake.ts` (`GET /v1/capabilities`: a TLS or
  network failure = unreachable, a non-capabilities answer = not ToWhom, no shared API minor = incompatible; a custom
  server is never shown as official; on the web the sign-in screen asks the page's own server the same when it opens, only to
  name it: nothing is kept, P22.37), and only a verified address is remembered — by the latest remembering check
  only: per store object (P6.13) and across tabs on one origin via a shared check token in the same storage
  (`towhom.serverAddress.check`, freed when its check ends; P6.16). `signIn.ts` is the client OIDC leg:
  PKCE S256 + 256-bit `state`, `PlatformAdapter.openSystemBrowser` to the backend's `/v1/auth/authorize` (web: the
  page navigates, redirect URI `<origin>/auth/callback` from `authRedirectUri()`), a single-use 10-minute pending
  login in per-tab storage, callback checked for exact redirect URI and constant-time `state` before the code is
  redeemed with the verifier; `SessionTokens` keeps the access token in memory and refreshes single-flight 30 s before expiry (the refresh token is also stored sealed, P20.03 below).
  Only a definite refusal (400, 401) ends the session: `onSignedOut(end)` says why (`SessionEnd`, P20.02); after any other failure (no answer within 15 s, 403, 429, 5xx, a
  malformed answer) session, tokens and store stay and the refresh is retried with the same token and
  `Idempotency-Key` after 1 s doubling to 60 s [PROPOSED] with jitter, never before `Retry-After`, at once on `online`
  (P20.01, [ADR-0029](../adr/0029-product-session-persists-sealed.md)). Callers get the access token while it is valid;
  without one `sync/network.ts` sends nothing and rejects with `SessionUnavailableError`. A resource's
  `401 unauthorized` renews the token and replays the same request once; `step_up_required` is never replayed. The screen is `src/features/signin/SignInScreen.tsx` (no password field; EN/TR).
  P6.11: the authorize URL comes from the generated `authorizeSignInUrl`, and the production `TokenEndpoint` is
  `src/session/tokenEndpoint.ts` (`POST /v1/auth/token` on the generated client, a fresh `Idempotency-Key` per code
  exchange and the caller's key per refresh, the
  answer's shape checked) over the backend endpoints ([REST → product sign-in](../api/rest.md#product-sign-in)); the screen is
  mounted by the app shell (`src/app/AppShell.tsx`, P6.07), which shows it until a session exists.
  P6 review r1: the shipped app completes it — the authorize request carries `PlatformAdapter.devicePlatform()` and a
  stable device ID (`src/session/productSession.ts`), `PlatformAdapter.onAuthCallback` delivers the redirect once
  (web: the page loaded on `/auth/callback`, the code removed from the address bar at once), the server the pending
  login was started against is verified again (its stored address; a pending login without one by its `instanceId`,
  P6.14 — never the address setting another tab may have changed; that `instanceId` being the official REST base
  maps to the official address unless the saved address is that same URL entered as a custom one, which stays
  custom, P6.17; the saved address only when neither exists) and
  the code redeemed; signed in, `SignedInView` shows one screen at a time ([ux](../product/ux.md#screens-and-acceptance-criteria)).
- **Screens of the signed-in app (P22.02):** `SignedInView` chooses onboarding, mail or settings; `startMailRuntimes` tells it
  how many mailboxes there are (`onAccounts`: at once when the store holds some, else after the server's account list
  answered, also when the store cannot open). `SignedInMail` keeps the workspace behind another screen in React's
  `<Activity mode="hidden">`: its state stays, its effects end. What must not live through that is closed before
  (`MailWorkspace` `leaveTo`); what can still be undone is kept above it (`features/shell/useMailNotices.ts`). A hidden composer would give its draft free (`OpenDrafts.own`), the runtime would save it and
  move its revision on, and the composer would go on from the old one. Test: `apps/client/tests/app-shell-screens.test.tsx`.
  The network layer never follows a redirect (`redirect: 'error'`), so a 307/308 cannot carry a token elsewhere.
- **Back (P22.30, [ux](../product/ux.md#back)):** `src/design/back.ts` ties what is open to the history of the page. A component says
  `useBack(open, close)`; `startBack` (`main.tsx`) keeps one entry for each. What closes in the app takes its entry along, what
  takes the place of another thing takes its entry over, and what refuses to close gets it back by a step forward: Chromium's Back
  skips an entry that was added without a press since. `useBack` uses insertion effects, because those of a screen behind
  `<Activity>` stay. After a reload the page steps back over the entries of before. The shells add nothing to it: Electron maps the
  keys to its history (`policy.cjs` `historyStep`), and Capacitor's App plugin goes back in the web view as long as nobody
  listens to `backButton`, so the client must not.
- **Basic mail screen (P6.07):** `src/features/mail/` — `InboxList` renders only the visible window
  (`virtualList.ts`: viewport + 5 rows overscan, 64 px rows) of a cursor-paged list from the query/state layer
  (`src/store/mailbox.ts` `MessagePager`: keyset pages of `StoredMessage` DTOs from the store Worker, newest first,
  de-duplicated, single-flight; the next page loads within 10 rows of the end). The list reports its rendered rows
  (`onVisible`), and the runtimes fetch their headers and previews first, the headers of new mail even beside a running preview request (P23.17); a row without headers yet is a skeleton (P22.32); a pending preview shows nothing, and an open message takes
  its attachments over when they arrive (P20.08, [sync](sync.md#message-envelopes-p1622)). `MessageReader` opens from the local
  cache; an uncached body shows a skeleton and is fetched through the backend `BodySource`, then cached sealed
  with its HTML ([Local storage and offline](#local-storage-and-offline)). A refresh keeps the loaded rows until it has read as many, and at
  least down to the last one, and replaces them in one step; an error keeps them; `InboxList` holds the first visible
  row at its place (`anchoredScrollTop`), and a list at the very top stays there (P21.08). The production body source is the scoped body
  stream (engine P8.08; endpoints and the production `createBodySource` in `src/sync/streams.ts`, P8.15: grant, then body, inline `cid:` PNG/JPEG/GIF/WebP as data: URLs); a refused stream (`not_found`, `too_large`, `provider_unavailable`) reports "not available". `Composer` is the plain composer with
  the offline pending send ([sync](sync.md#drafts)); rich compose is P12.01.
- **Important + Unified Inbox (P11.01, UX-01):** `src/features/mail/ImportantInbox.tsx` (header with the view
  buttons, unread/review counters and the mailbox filter; `WhyImportant` explanation; the rows reuse `InboxList` with
  a mailbox label, the review state and a per-row "Why important?" control). The views are read-only store queries
  (`src/store/importance.ts`: `listAccounts`, `listInbox`, `inboxCounts`; `MessagePager` takes `{ inbox }`): active
  mailboxes only, provider-inbox locations only (optimistic moves included), keyset-paged across mailboxes.
  `applyClassifications` stores the backend model's results (decision + reason codes, validated as codes; an older
  revision never replaces a newer one); sync delivers those results and the user's Screener choices with every
  snapshot and `priority.updated` change ([classification in sync](sync.md#classification-in-sync-p1010), P10.10), with the
  user's categories for the Smart boxes; `boxCounts` gives every tree count from one read ([box groups](../product/smart-boxes.md#as-built-p1011), P10.11).
  No inference on the client (I-02); nothing here writes provider state (I-07).
- **Folders and layouts (P11.02, UX-02):** `src/features/mail/MailWorkspace.tsx` (sidebar + list + reader in one
  tree; `layout.ts` picks three/two/one panes from the width at 1024/640 px and follows window resizes),
  `MailboxTree.tsx` (combined boxes, Focus, the merged rows of provider folders, one row per mailbox, `buildMailboxTree`), lists that are not made of
  received mail with rows of their own (`EntryRow.tsx`: drafts, unsent mail, `features/reminders/ReminderLists.tsx`), `src/design/css/`
  (added by `installStyles()`, see [Appearance](#appearance); tokens + logical properties only). Store:
  `listMailboxFolders` (`src/store/mailboxes.ts`: active mailboxes' folders with provider names, roles and unread/total
  counts on the optimistic projection, `sortFolders`) and the views of `listInbox`: `all` (every provider-inbox message), `starred` and `sent` over all mailboxes
  (`src/store/importance.ts`, P22.03).
  `archive`, `junk` and `trash` (P24.01) span all mailboxes too. Spam and Trash are every folder of the role. Archive has one rule
  per mailbox ([S2](../development/folders/p24-shared-boxes.md#decisions)): its folder of role `archive`, or for Gmail All Mail without inbox, Sent, Drafts, Spam and Trash
  (`allMailFolders` in `src/store/outboxApply.ts` says which mailboxes); any other mailbox adds nothing. The Screener filters none of the three. `boxCounts` has their
  unread mail over all mailboxes, whatever account it is asked for. A list of Archive looks at the next 5,000 messages first and reads the set of
  all archived mail only when they do not fill the page ([bench](../benchmarks/client-perf.md#setup)).
  `groupFolders` (`src/store/folderGroups.ts`, P24.03) makes one row of the provider folders of several mailboxes that have the same role or the same whole path
  ([merge key](../development/folders/p24-shared-boxes.md#merge-key)): at most one folder per mailbox, and a folder whose path is not known stands alone. `listMessages` and
  `MessagePager` take such a row as `{ folders }`: the page of each mailbox, of these the newest; no folder is an empty page. A folder with at most 2,000 messages
  is then read as a set, because a walk that finds little reads the whole mailbox. The Move menu (P24.04) and the sidebar (P24.07: `MailboxSelection` of kind `group`, `data-selection="group:<key>"`) use the rows.
  Read-only: selecting a view or folder never writes provider state (I-07). The app shell does not mount the workspace
  yet (it still shows the per-account `MailScreen` until a session exists, P6.11).
- **Search (P11.07, UX-05):** `MailWorkspace` with `search` on: `MailSearch.tsx` (form, filters, coverage line),
  `mailSearch.ts` (class `MailSearch`: `LocalStore.searchMail` first, then a `ServerSearchSource` — `POST /v1/search`,
  production `createServerSearchSource` in `sync/search.ts` (P8.21), `unavailableServerSearch` without a backend — only for the mailboxes `mailboxComplete` says the device cannot answer;
  server hits are untrusted: only asked mailboxes, deduplicated against local hits, capped, newest first). Store side:
  `store/search.ts` (`checkSearchQuery`, hashed-token FTS5 MATCH per column, metadata WHERE, coverage per mailbox) and
  `LocalStore.searchMail` (in the Worker). A newer search ends the older one; after an action or
  a store refresh this device is read again. `InboxList` `rowBadge` marks server rows.
- **Reminder requests (P21.18):** `useReminders` asks for reminders, scheduled sends and working hours once when the mail area
  opens (`features/reminders/reminderLoads.ts`, one load at a time), then after the user's own change there and after a
  [hint](sync.md#message-envelopes-p1622) that concerns them: a send that moved, a mailbox that came or went, the connection
  being back, new mail while a follow-up waits. Any other list refresh asks at most once per five minutes (30 s after a
  failed load), so a change made on another device can show that much later. The answer to a new snooze or follow-up is shown before
  the lists are read again, an answer of the lists that was asked for before it is dropped, and the end of a snooze asks for them (P22.37).
  `KeptReminders` seals the live reminders in the local store: what the lists say, and at once the answer to a new, undone or
  ended one, on top of what an earlier session kept (P22.41).
- **Search in the shipped app (P21.03):** `mailArea.tsx` hands over the server search and `createEnvelopeReader`
  (`sync/envelopes.ts`). The server is asked once per submitted search and mailbox; a refresh keeps its answer and a
  request on its way, and repeats only a failed one. `LocalStore.matchHeld` says which hits the device holds: those are
  ordinary rows, filtered by their state here. The others are `StoredMessage.remoteOnly`: the body comes through the
  backend and is not kept (`putBody` answers `false`), the headers are read once and held in memory, and actions,
  snooze, selection and the unsubscribe offer are left out until the message arrives by sync.
- **Attachments and contacts (P11.08, UX-11):** `src/features/mail/AttachmentExplorer.tsx` (explorer: name words,
  kind, mailbox), `ContactsExplorer.tsx` (correspondents → history with roles, keyset-paged, + the files they sent),
  `Attachments.tsx` (`AttachmentItem`: preview / save / open message; `AttachmentList` in `MessageCard`, inline parts
  excluded), `attachmentFiles.ts` (`AttachmentSource` — the backend stream, default `unavailableAttachmentSource`;
  production `createAttachmentSource` in `src/sync/streams.ts`, P8.15; `buildPreview`: `previewKind` + signature sniff (PNG/JPEG/GIF/WebP) + size bounds, text without NUL
  bytes; `previewDocument` = `readerDocument` under `READER_CSP` in an iframe with `READER_SANDBOX`; `downloadSaver`
  saves an `application/octet-stream` Blob under `saveName`). Pure rules: `src/store/attachments.ts`
  (`displayFilename`, `attachmentKind` — executables first —, `previewKind`, `checkAttachments`, `normalizeAddress`).
  Store: `LocalStore.listAttachments` / `listContacts` / `contactHistory` over the v6 tables (data-model); `recipientBook`
  (P21.12) lists the same people for the composer's suggestions, who are matched there by the start of a word. Bytes are
  never cached by these views; no "open" action exists (mime-reader rule: never auto-open executables).
  `MailWorkspace` passes `attachmentFiles` and `remoteContent` to the reader; `mailArea.tsx` builds both over the
  session's client and `surface.saveFile` (P21.04). `saveFile` on the web falls back to a download link when the browser
  refuses the save dialog (it opens after the bytes arrived); only the user's own cancel is `cancelled`.
- **Optimistic actions (P11.06):** `MailWorkspace` with `actions` on (`src/features/mail/mailActions.ts` logic,
  `MailActions.tsx` action bar, notice and mark-read setting): a selection checkbox per row (`InboxList` `selection`)
  and an action bar on the selection or the open message — Archive, Delete (to the provider Trash), Star, Read/Unread,
  Move (`ActionRequest.targets`: one folder per mailbox, P24.04; `moveTargets` builds the menu over `groupFolders`). An optimistic layer over the pager hides the rows or flips the flags in the
  same event (the reader closes and the notice appears in a transition), then `runBatch` commits per mailbox in chunks
  of ≤ 100 (`MAX_ACTION_MESSAGES`) through `enqueueAction`; a chunk the store refuses is retried message by message, so
  the notice names exactly how many did not change and why (gone, no folder in that mailbox, not saved). The layer entries go once
  the pager re-read the store's projection. Undo goes through `undoAction` ([sync](sync.md#client-outbox-p605)); one pressed before
  the action is saved waits for it (`useMailNotices.ts`, P22.12) and runs before the outbox is told to send. A save
  or an undo waits for every earlier unfinished one that shares a message (`inTurn`, P22.13). A snooze or a follow-up is the
  last action there too (`remind`, P22.17); its undo is a request to the server (`Reminders.tsx`). `movedBy` drops the messages
  an archive, a delete or a move would leave where they are. The
  mark-read preference (`mail.markRead` setting: at once — default, after 3 s, never) applies on open; bodies open
  cache-first (P6.07). `onQueued` lets the mail runtime flush. Proof: `apps/client/tests/mail-actions.test.ts`,
  `apps/client/e2e/actions-support.ts` in Chromium, Firefox, WebKit (`actions.spec.ts`) and the Electron shell
  (`actions-electron.spec.ts`), in `verify:smoke` (≤ 50 ms from click to DOM change measured in the page, each action on
  its first and only attempt in the page; an over-budget action fails only when a fresh second run of the scenario is
  over budget too: [second opinion](../benchmarks/client-perf.md#gate)).
- Electron: `contextIsolation` on, `sandbox` on, `nodeIntegration` off, strict IPC allowlist, no remote code, navigation locked to the app origin.
  **Implementation (P6.08):** [`apps/shell-electron`](../../apps/shell-electron/README.md) — `policy.cjs` (window
  flags incl. no Node in workers/subframes and no `<webview>`; the client build served from its directory through the
  privileged `app://towhom` protocol, traversal and other hosts refused; main-frame navigation locked to that origin;
  new windows and webviews denied; permissions only notifications, persistent storage, clipboard write and file
  pickers, only for the app origin), `ipc.cjs` (seven invoke channels with fixed argument shapes, accepted only from
  the app's top frame), `preload.cjs` (`window.towhomShell`: named functions only, no `ipcRenderer` or generic invoke),
  `keyVault.cjs` (the ADR-0002 key wrap: 64 bytes of key material made in the main process, wrapped with
  `safeStorage`, `<userData>/local-keys/<profile>.key` 0600; `basic_text`/`unknown`/unavailable = no OS protection, the
  vault refuses). Client side `src/platform/electron.ts`: no service worker or Web Push, `deepLinks` (sign-in redirect
  `towhom://auth/callback`, delivered by the shell), sign-in and mail links to the OS browser/handler, and
  `ShellKeyStore` (imports the material as non-extractable WebCrypto keys and zeroes it; the IndexedDB baseline when the
  OS offers no protection, reported by `protection()`). Tray and auto-update stay false until packaging (P16.07).
- Capacitor: the app bundle is shipped inside the binary (no remote loading); only maintained official/community plugins; WebView navigation locked.
  **Implementation (P6.09):** [`apps/shell-capacitor`](../../apps/shell-capacitor/README.md) — `capacitor.config.json`
  (webDir = the client build, no `server.url`, `allowNavigation: []` so every other URL leaves the WebView, no
  cleartext/mixed content/release web debugging, `CapacitorHttp`/`CapacitorCookies` off so requests keep the page CSP
  and the one network layer), `policy.cjs` (those rules + the plugin allowlist with exact pins: `@capacitor/app`,
  `@capacitor/browser`, `@capacitor/push-notifications`, community `capacitor-secure-storage-plugin`),
  `nativePatch.cjs` (the `towhom://auth/callback` deep link, Android no backup/no cleartext, Gradle 9.8.2) and
  `scripts/native.cjs` (generates `android/`/`ios/` at run time, gitignored, never committed). Client side
  `src/platform/capacitor.ts`: chosen when the native bridge's `Capacitor` global reports iOS/Android; plugins by
  their registered names through `@capacitor/core` loaded on demand (not in the web path); `MobileKeyStore` makes the
  64-byte ADR-0002 material in the page, stores it in the Keychain/Keystore item `towhom.local-keys.<profile>`,
  imports it non-extractable and zeroes it (IndexedDB baseline without the plugin, reported by `protection()`);
  `subscribePush` returns the APNs/FCM device token as `{endpoint: 'apns:device'|'fcm:device', keys: {token,
  platform}}`; sign-in and web links open in SFSafariViewController/Custom Tabs, `mailto` stays in the app; the
  sign-in redirect `towhom://auth/callback` arrives as a URL open (launch URL once, then live). No service worker, Web
  Push or local notifications. Push credentials stay with the operator (M07/M08).
- Web: strict Content Security Policy (P6.03: `apps/client/src/sync/csp.ts`, injected as the first `<head>` element by `vite.config.ts`; `connect-src` = `'self'` plus `TOWHOM_BACKEND_ORIGIN` over HTTPS + WSS when the build targets another origin; the dev server alone adds `'unsafe-inline'` scripts for React Refresh). `connect-src` must allow the configured backend origin; when a custom server address is used, the official web app connects cross-origin (backend CORS allowlist, see [official apps with a custom server address](../self-hosting/deployment.md)) or the user opens the web client served by their own backend. A browser page cannot widen its own policy, so today only the second way works: `admitBackend` of the web adapter answers `elsewhere` for an origin the policy does not name, nothing is sent, and the screen says to open that server's own address (P22.19). Desktop: the Electron shell adds exactly the chosen server origin to `connect-src` of the page it serves (`apps/shell-electron/src/serverOrigin.cjs`, one reload; P16 review r1). Mobile (P16.21): the mobile build (`TOWHOM_SURFACE=mobile`) has no static meta; its first `<head>` element, the boot script `/csp-boot.js` (`cspBootScript`), writes the same policy plus the remembered and the checked server origin from localStorage/sessionStorage (`admitBackend`/`rememberBackend` of the Capacitor adapter; one reload); `native.cjs` refuses any other build.
- Shortcuts, command palette, focus management and list virtualization are implemented once and must hit the frame budget on every surface ([performance budget](../benchmarks/performance-budget.md)).

<sub>Blueprint §6.3</sub>

## Appearance

**Status: [IMPLEMENTED] (P22.01)**

- **Record.** `src/design/appearance.ts` keeps the user's choices in one `localStorage` record, `towhom.appearance` =
  `{ v: 1, theme, density, textScale, locale }`. A value that cannot be used is left out on its own; a record of another
  version is not read. It holds no personal data and stays after a sign-out; in a public-computer session a choice is
  applied but not written (`saveAppearance(null, …)`). A stored language wins over the browser's. Changing it neither
  closes the store nor restarts the mail runtimes. Settings changes it (P22.07, `AppearanceSettings.tsx`); its storage comes
  from `mailArea.tsx`, null on a public computer.
- **First paint.** The page CSP allows no inline script and the module script runs after the first paint, so the Vite
  plugin `appearanceBoot` puts `/appearance-boot.js` (a classic script, `src/design/boot.ts`) and a small `<style
  data-first-paint>` at the end of `<head>`; the policy stays its first element. The script is an emitted file, so the
  app-shell precache has it for an offline start; the dev server answers the path itself.
- **Styles.** `src/design/css/entry.ts` is in the entry, `css/mail.ts` comes with the mail area's chunk; `installStyles()`
  adds each once. `css/narrow.ts` is the last of them: the rules of a phone need no more weight than what they change.
  `apps/client/tests/css-classes.test.ts` fails on a class without a rule that is not a listed hook, and on an inline colour. The onboarding screens are a chunk of their own (entry budget). `css/auth.ts` has the screens before a session.
- **Languages.** Only the English texts are in the entry; Turkish is a chunk (P22.06, entry budget). `main.tsx` waits for
  the language in use before the first render, `useLoadedLocale` for one chosen later; until it is here the app is in
  English. The app-shell precache has the chunk for an offline start. The service worker cannot load a chunk and has
  both languages in it (`src/i18n/all.ts`, also for the tests).
- **Row height.** `rowHeight()` gives the list its row height from density, text size and the browser's font size. When it changes,
  the first visible message stays at the top; while the next page is still to come, `InboxList` keeps room below the loaded
  rows for that (P22.25), and measures it again when the pane gets another height (P22.29).

## Local storage and offline

ADR: [ADR-0002 Local store: SQLite WASM/OPFS, FTS tokenizer, encryption per surface](../adr/0002-local-store.md) (Accepted — G-02 pass on web, Electron, Android; iOS pending MV-01)

- SQLite WASM with FTS5 in a dedicated Worker. Web uses the OPFS-backed VFS; the app asks the browser once per profile to keep the storage, when the user makes the first folder or opens one (P25.06; never on a public computer), and shows actual quota. Browsers can evict storage: the cache is always rebuildable from the backend, and the UI states this.
- **Offline cache scope** is user-controlled: 7 / 30 / 90 / 365 days or full, per mailbox. Default is conservative on web and mobile **[PROPOSED: 30 days web/mobile, 90 days desktop]** (tracked in [open items](../reference/open-items.md)). Narrowing the scope purges local data only.
- Bodies and attachments are encrypted at rest with a key held in the surface's secret storage. On web this protects against casual disk access, not against a compromised browser profile; the UI says so. The FTS index holds only keyed hashes of tokens and the Turkish/CJK tokenizer runs in TypeScript on every surface (decided from gate G-02 in ADR-0002).
- Changing the server address creates a separate encrypted local profile namespaced by backend instance ID. Data from one instance is never sent to another.
  **Implementation (P6.06):** the instance ID of a profile is the canonical absolute REST base of the verified server
  (`apps/client/src/session/handshake.ts` `ServerIdentity.instanceId`, e.g. `https://mail.example.org`), so every
  distinct server address opens its own store and key pair.
- **Body cache (P21.08, [ADR-0034](../adr/0034-client-caches-sanitized-html.md)):** `body_cache` holds a body's text (the only source for
  search and reply quoting), its kind and, for HTML mail, the HTML as the backend returned it plus the descriptors of its
  inline parts, each sealed on its own (`src/store/bodyCache.ts`, `putBody` / `getBody`). Images are never kept: an open from the
  cache asks for the `cid:` parts again (`BodySource.inline`) and leaves remote images blocked. HTML over
  `MAX_CACHED_HTML_BYTES` = 512 KiB [PROPOSED] keeps only its text: such a message shows its text at once, is fetched
  again online, and says that it is the simplified version when that fails. A row from before (unknown kind) is fetched
  once more. The bounded header fields are kept with text and HTML alike (P21.12), with the authentication result
  the backend vouches for (`checks`, P21.14; a copy from before it asks once when Details opens); the raw source
  (`BodySource.source`) is asked for on a click and never kept. Measured on 2026-12-25 (UTF-8 bytes of `tests/html-corpus/`, 13 synthetic messages): the 11 HTML messages inside the size
  bound have 217 to 2,381 bytes, the over-limit one 2,703,360. The corpus therefore sets no lower bound for real
  mail; 512 KiB leaves room for one embedded `data:` image of the largest allowed size (256 KiB) and has to be checked against real mailboxes.
- **Implementation (P11.09):** `src/store/offlineScope.ts` (`OFFLINE_SCOPES`, `defaultOfflineScope(capabilities)` —
  `tray` = desktop → 90 days, else 30 —, `scopeCutoff`, `isNarrower`). The scope governs the **local copies** of a
  mailbox's messages — cached bodies, attachment bytes and the body words in the search index — of messages received
  within the window; metadata of every synced message stays, so older mail is still listed and found by sender/subject
  and opens online. `LocalStore`: `setOfflineScopeDefault` (the surface default, reserved setting `_offline_default`;
  a store whose surface never stated one keeps everything, as before), `listOfflineScopes`, `previewOfflineScope`,
  `setOfflineScope` (one transaction: the choice + purge of older copies, search text rewritten without the body; no
  outbox action), `enforceOfflineScopes` (the window moves: run by `MailRuntime` after each successful run);
  `putBody` does not keep a body outside the scope (returns false). The app shell states the surface default when it
  opens the profile (TODO P6.11 wiring). Storage status comes from `PlatformAdapter.storageStatus()`, which only reads
  it (P21.02); `requestPersistentStorage()` asks the browser to keep the storage; only `askToKeepStorage` in `src/app/mailArea.tsx` calls it.
- **Sync health (P11.09, UX-13):** `MailRuntime` classifies a failed run (`classifySyncError`: no response → offline,
  5xx/429/retryable → server unavailable, 401/403 → signed out, else error), exposes `health` + `subscribe`, and
  records each run per mailbox (`LocalStore.recordSyncResult` → v7 `sync_health`; the last success survives failed
  runs and restarts). `src/features/mail/syncHealth.ts` (`buildSyncHealth`: level, stalest last sync, waiting /
  retrying / confirming / queued sends, rolled-back actions, per-mailbox issue from `connection_state`) and
  `SyncHealth.tsx` (`SyncHealthProvider` with `SyncFoot` and `SyncProblem`, P22.03; `MailWorkspace` `health` prop) — behaviour in [UX](../product/ux.md).
- **Session record and start (P20.03, [ADR-0029](../adr/0029-product-session-persists-sealed.md)):**
  `src/session/sessionRecord.ts` keeps one row per backend instance in the IndexedDB database `towhom-session`, sealed
  with AES-GCM and bound to the instance: refresh token, its expiry, the pending `Idempotency-Key`, the server identity and
  the organization ID; never the access token. Its key has its own name in the surface's `KeyStore` (`sessionKeyName`), so
  it is replaced independently of the mail profile's. No record and no key exist for a "public computer" sign-in or
  without `secureKeyStorage`. `SessionTokens` writes key and token before it uses them; a write that fails or takes over
  3 s leaves the session in memory. The start in `App.tsx`: become the active tab → redeem a sign-in callback, if any →
  else read the record of the configured server only → else the sign-in form; `StartScreen` is neutral until then. A
  restored session opens its organization's store and runs the cached accounts without the network
  (`startMailRuntimes({ organizationId })`); handshake, refresh and `GET /v1/me` follow, and another organization in the
  answer closes that profile and opens the named one. An unreadable record or a lost key ends at the sign-in form and
  leaves the mail store alone; a key store that fails offers "Try again". A failed callback leaves the session and shows
  the error as a notice. A restored session starts behind the app lock when one is set. Tests:
  `apps/client/tests/session-record.test.tsx`, `apps/client/e2e/session.spec.ts`, `apps/client/e2e/offline.spec.ts`.
- **One active tab (P20.03):** `src/platform/activeTab.ts` (`PlatformAdapter.activeTab`, null without Web Locks: a
  single window) holds one exclusive Web Lock per origin for the life of the page; only its holder reads the record,
  refreshes and opens the store. A new tab waits 500 ms for it (a reload), then shows "Use here", which asks the holder over
  a `BroadcastChannel`. The holder saves the open composers as local drafts (`src/composer/openDrafts.ts`; an address still
  being typed stays as typed, P21.05) and, since they stay writable meanwhile, saves again until no change is unsaved; it closes them
  in the same turn, before it waits for anything else (P20-R2-1). It then closes the store and its OPFS files (`releasablePool`), then lets go. When a composer could not be saved it answers `kept` and
  goes on, and the asking tab says so instead of taking the lock; the same when saving takes longer than 10 s (the asking
  tab withdraws, and the holder goes on; when the save ended just before that message arrived, the holder has closed for
  nobody and opens the mail again, with the text in its draft, unless another tab holds the lock by then, P20.16). An asking
  tab that is closed, reloaded or crashes says nothing (no `pagehide` listener): the holder saves, closes and lets go, hears
  no `held` for 1 s [PROPOSED], asks for the lock again and opens the mail (P20.22). Only an asking app that unmounts in a
  living page (`ActiveTab.stop`) withdraws; a holder that is still saving then just goes on. A session without a record (public computer, no secure key storage)
  exists only in the holder's page: it stays there unseen, a public computer's in-memory store open, until a tab that got
  the lock says `held`; only then is it dropped. Once everything is saved the holder says `closing`. Without any answer in 3 s,
  or 10 s after `closing`, the lock is taken (`steal`) [PROPOSED times]. A mailbox-connect redirect never takes over: it hands its
  URL to the active tab. Tests: `apps/client/tests/session-tabs.test.tsx`, `session-tabs-late-typing.test.tsx`,
  `apps/client/e2e/session.spec.ts`.
- **What a session's end does to the local store (P20.02, [ADR-0029](../adr/0029-product-session-persists-sealed.md);
  `wipesStore` in `src/session/signIn.ts`, applied by `App.tsx`):** `user` (Sign out, server switch, this device in the
  device list), `revoked` (`401 session_revoked`) and `account_deleted` wipe it; `expired`, `lockout` (app lock screen)
  and `replaced` (another sign-in finished meanwhile) only close it, so the same user's profile opens again with its
  drafts and queue. Before a `user` end the open composers are saved (P21.05), then `unsentWork` (`src/app/mailRuntimes.ts`) counts drafts, queued sends and actions
  the backend has not accepted; any, or a count that fails or takes over 3 s, opens `SignOutQuestion`. The rule that a
  sign-out with an unknown organization wipes every profile of the server does not apply to `revoked`. `wipeDevice` is the
  sign-in screen's "Remove data from this device". The session record is
  deleted at every end except `replaced`, where the new session writes its own (P20.03). Tests:
  `apps/client/tests/app-mail-runtimes.test.tsx`.
- **A wipe is finished (P20.18):** a wiping end first marks its profile in `src/store/knownProfiles.ts` (`markWipe`: with an
  unknown organization every profile of the server, none for `revoked`), then removes the session record; only a finished
  wipe drops the entry. A mark that is left (failed wipe, closed page, runtimes module never loaded) is finished by
  `finishWipes` at the next start, once the tab holds the lock and before a store opens, and `startMailRuntimes` wipes a
  marked profile before it opens it. While that fails, that profile's mail does not open. `MailRuntimes.closed` says
  whether the wipe worked; until then the sign-in screen does not say "removed". `expired`, `lockout` and `replaced` never
  mark; a public computer has no entry. Tests: `apps/client/tests/app-mail-runtimes.test.tsx`.
- **The mailbox list follows the server by itself (P20.05):** `App.tsx` kicks the mail runtimes (`MailRuntimes.kick`) when
  onboarding connected a mailbox (`onConnected`, step 3 → 4), when Settings changed the store, and, through `MailArea` and
  `SignedInMail`, when the workspace's composer queues a Send (`onHeld` at the start of the undo delay, `onQueued` at its
  end). Rules: [sync](sync.md#client-outbox-p605). Test: `apps/client/tests/app-signed-in-mail.test.tsx`.
- Sign-out default: delete the local cache. "Keep locked offline archive" is a separate explicit option.
- **Implementation (P6.01):** `apps/client/src/store/` — `LocalStore` (`localStore.ts`) runs in the store Worker (`worker.ts`, opfs-sahpool VFS) behind a request/response protocol (`host.ts` ↔ `client.ts`); one database file and one key pair per profile (`profile.ts`: opaque `p-<hash>` of instance + organization; a database bound to another profile is refused); migrations in `PRAGMA user_version`, one transaction per step, a newer database is refused and rebuilt (`migrations.ts`). Purge = one transaction, then crypto-erase by key rotation; lost or mismatched keys wipe the cache on open. "Public computer" = in-memory database + memory keys; the OPFS pool is installed on the first persistent open only, so this mode also opens where OPFS sync access handles are unavailable (Playwright WebKit on Linux; P11.06). A failed install (another same-origin tab holds the pool) is retried on the next persistent open: the Worker forgets the rejection (`lazy.ts`, P8 review r1) and `store/opfsPool.ts` passes SQLite's `forceReinitIfPreviouslyFailed` so the library does not return its cached rejection either, plus `preserveOnInitFailure` so the failed attempt never deletes the pool the other tab uses (P8.37; test `apps/client/tests/store-opfs-reinit.test.ts`). Since P6.08 the Worker's persistent key store is the surface's `PlatformAdapter.keyStore()` on the page, reached over the Worker channel (`keyChannel.ts`; keys travel as non-extractable `CryptoKey`s), and a key store whose material is made outside the page implements `KeyStore.create` (Electron `safeStorage`; mobile Keychain/Keystore since P6.09).
- **Device security (P12.07):** `apps/client/src/features/security/` — Settings (P22.02) lists the member's devices (`GET /v1/sessions`) with a sign-out per device (`DELETE /v1/sessions/{id}`; this device's = `current`, also called by the app's sign-out before the tokens are dropped). The optional app lock keeps only a salted PBKDF2-SHA-256 hash (600 000 iterations) per server in `localStorage`, never the passcode; after the chosen idle time (1/5/15/60 min, default 5) `AppLockGate` (`AppLockGate.tsx`, in the entry bundle; the panel is not) unmounts the signed-in content behind a passcode screen, and five wrong passcodes, or its sign-out, end the session and keep the local store (P20.02); the wrong tries are counted in `localStorage` before each check, so a reload gives no new ones, and the right passcode, a change of the lock or a new sign-in clears them (P20.03). `AppLockStore.state()` tells `off`, `on` and `unreadable` apart (P20.18): with a record that cannot be read a restored session stays on the lock screen, which then offers only the sign-out (data kept), and the panel can replace the record or turn the lock off. It guards an unattended open app and is not encryption. "Public computer" is a sign-in screen choice carried through the redirect in session storage: the sign-in uses a one-off device ID that is never stored, no app lock is offered, and the session's store opens only through `openSessionStore(client, profile, { publicComputer })` (`src/store/client.ts`): in memory with memory keys for a public computer. The app shell starts and opens the store in P12.13 ([ADR-0022](../adr/0022-public-computer-store-open-with-app-shell-store.md)); the server address setting itself is still remembered.
- **Approval queue (P14.03, UX-16):** `apps/client/src/features/approvals/` — Settings (P22.02) lists the agent requests (`GET /v1/approvals`) with their state; "Review" loads the exact preview (`GET /v1/approvals/{id}`: from, to, cc, subject and the plain-text body shown as text — never rendered, no image or link) and "Approve" sends the payload hash of that preview (`POST /v1/approvals/{id}/decide`); a draft that changed after the request (409) cannot be approved, only denied. `useWaitingApprovals` counts what waits for the badges (P22.07). Nothing is stored on the device.

<sub>Blueprint §6.4</sub>

## Folders

ADR: [ADR-0037 A folder is a definition plus a filter that lives in ToWhom](../adr/0037-user-folders-and-filters.md) · meaning: [folders](../product/folders.md).
**Built so far: the meaning (P25.02), the store and the queue (P25.05), what is in a folder (P25.06), folders in the sidebar (P25.07), the editor of a filter (P25.08), a folder's page (P25.09).** Moving by hand is P26.

- **`src/store/folderFilter.ts`** reads a definition of [`folder-definition.v1`](../../contracts/folder-schema/folder-definition.v1.schema.json), says whether it lets a
  message in and by which entry (`evaluate` over `mailFacts`), and whether it can take a sender (`takesSender`). `parseDefinition` reads what the server stored;
  `validateDefinition` gives the code and path with which the server would refuse it.
- **`src/store/folderOperations.ts`** has `apply`, `replay` and `undo` for operations, `diffDefinition`, and the three-way `mergeDefinition`: a card, an "Except" row or a sender
  with all its times is one thing; only a thing both sides changed differently is a conflict, and the result then holds the other side's version.
- **`src/store/userFolders.ts`** (P25.05) holds what the user sees: the server's state with the queue of the user's own operations on top. `LocalStore` keeps both in one
  transaction per write (`applyUserFolders`, `listUserFolders`, `enqueueFolderOp`, `listFolderOps`, `claimFolderOp`, `settleFolderOp`), so a folder opens and changes offline. An operation that
  cannot count on what this device knows (a name in use, a folder that is gone) is refused at once and queued nowhere.
- **`src/sync/userFolders.ts`**: `createUserFolderSource` is what a screen gets (`mailArea.tsx` → `SignedInMail` `folders`); `FolderOpDispatcher` sends the queue and reads the list. One per open
  profile, run by `src/app/mailRuntimes.ts`; without `user_folders` in the features of the server it asks nothing and tells the store (`setFoldersKept`): the folders stay on the device, and Primary has all of the inbox. Rules: [sync](sync.md#the-queue-of-the-client-p2505).
- **What waits is unsent work:** a sign-out and the closing of a public computer's page ask first, and an offline sign-out keeps the profile of another server that holds some.
- **`src/store/mailDomains.ts`** answers `registrableDomain`, `isPublicMailDomain` and `isSharedEnding`. It is a module of its own because its list has 95 KB.
- **Both sides run the same example files** (`contracts/folder-schema/examples/`): `apps/client/tests/folder-filter.test.ts` and `backend/crates/domain/tests/folder_definition.rs`.
  `verify:task -- contracts` runs both.
- **`src/store/folderMembers.ts`** (P25.06) says which mail is in a folder. `folder_matches` holds the plain result of every filter, whatever the place or the provider folder of a
  message, so mail that comes back from Trash needs no scan. A message is tested when its envelope is stored (`putEnvelopes`, up to 50 in one transaction), and again in the next step of
  the scan when its time or size changed (`folder_dirty`, written by a trigger). Without an envelope it is in no folder.
- **The list** (`listUserFolder`, `MessagePager` with `{ userFolder }`) walks `(folder_id, message)` from its end and stops at the page: what matches and was put nowhere, merged with what the user
  put there. **The number** (`userFolderCounts`) uses the same clause (`IN_USER_FOLDER` in `importance.ts`): never Spam or Trash, nothing that is only in Sent or Drafts, the Screener as in All
  Inbox, active mailboxes only. The store does not know the live snoozes: the caller hands them in as `snoozed`.
- **Primary (P26.01)** is the view `primary` of `listInbox`: `IN_PRIMARY` in `importance.ts` beside the conditions of All Inbox, one constant for the list and for `boxCounts().primaryUnread`. A placement whose folder is not there counts as none
  (`PLACE_COUNTS`), for Primary and for the folders alike, so a message is never in neither. A page of Primary says with one more read which folders have its messages (`foldersOfPage`); `InboxRow` names the first unpinned one. The list is read again when a
  pin or a folder comes or goes, and when a snooze changes.
- **The scan** (`src/sync/folderScan.ts`, one per open profile, run by `mailRuntimes.ts`) begins when a filter changed: 500 messages a step, the newest first, pinned folders first, then
  `setTimeout(0)`, so a list waits for one step at most. Each step replaces the matches of its own part; its place is in the store (`folder_scans`), so a restart goes on from there. A browser gives the timer
  of a hidden tab one turn a second, so a scan is slow there and ends when the tab is back ([measured](../benchmarks/client-perf.md#the-users-own-folders-p2506)).
- **`folderScanProgress`** says how much of the mail each filter has seen. Until it is `complete`, a number reads "at least" and an empty folder is not called empty. It is not while a mailbox takes its
  snapshot; a filter that asks for attachments waits for the second envelope step.
- **On the screen (P25.07):** `src/features/folders/`. `useOwnFolders` holds the list, the numbers and the dialogs for `MailWorkspace`: the list is read again right after a change, both together with the other
  numbers (`CountReads`). `FolderList` is the section of the sidebar, `FolderNameForm.tsx` has the dialogs, `suggest.ts` finds the company a name stands for (`LocalStore.listSenders`). The
  pager reads what the live snoozes hide with every page, and list and number are read again when that changes. `refusals.ts` puts a refusal into words; `FolderResults` (`src/sync/hints.ts`) carries the
  dispatcher's results from the runtimes to the notice.
- **The filter editor (P25.08)** is a chunk of its own with its styles, fetched once the folders are on screen, so it also opens offline. `filterDraft.ts` holds the unsaved filter as cards of rows and turns it into a definition
  (`definitionOf`): a card with only senders is the list, and with "earlier mail" off the filter stays as it was before T. `FilterSentence.tsx` builds the sentence from parts, so a value is always plain text. `LocalStore.previewFolderChunk`
  tests 500 messages a step, the newest first, against the new and the present filter and writes nothing; `folderPreview.ts` runs it 150 ms after the last change, drops a run at the next change, and shows no number of an older filter
  ([measured](../benchmarks/client-perf.md#the-preview-of-a-filter-p2508)). When only mail arrived, the same filter is asked again behind what is shown. `UserFolderSource.save` says what became of the saved filter in the next moments.
- **Until the chunk is there (P26.12):** the editor and `FolderChanges` are a `lazyPart` (`lazyPart.tsx`), not `React.lazy` in a `Suspense`: that waits once even for a chunk that is loaded, and meanwhile nothing had the focus, so a letter was a command on mail.
  A loaded part is drawn in the turn of the press. For a late one `OpeningPart`, which is in the chunk of the mail, stands in the same frame (dialog or place) with the focus. For a new folder it has the name field; the editor takes over the text and the caret, but not while
  an input method is in the middle of a letter. When the chunk fails, it says so with "Try again" and keeps the name. `opening()` of `useOwnFolders` is true from the press until the loaded part has the focus (`OpeningPart` does not count); `MailWorkspace` then runs no single-key command.
- **What is typed (P26.13):** each open field keeps its text and a `take()` in the map of `TypedContext`, by its row. Save asks the rows of the draft, in their order, to take theirs; a row that was removed or asks for something else leaves its text in the map, so the map alone says nothing.
  The same text counts as an unsaved change, and keeps an answer to a question from making the conditions anew. `showRefusal` scrolls the reason and the field into view; a `ResizeObserver` does it again when the keyboard or a higher foot takes the room.
- **The page of a folder (P25.09):** `FilterLine.tsx` stands under the title, `FolderHead.tsx` has the icon and the menu (`folderMenu.ts`, one for page and sidebar). `useOwnFolders` holds the one editor there can be, also while it stands in the list
  pane: it is drawn into an element of the line with a portal, so "Widen" changes only its frame and the unsaved filter, the half-typed value and the focus stay. What the user opens meanwhile (another list, another editor) waits until the question about unsaved
  changes is answered. `userFolderPage` says of every row which folders have the message and whether it was put there by hand (`StoredMessage.userFolders`), from the walk itself.
- **The line of the filter (P26.16):** `lineParts(words, definition, step)` in `FilterSentence.tsx` is pure and leaves out one whole part more at each step; `lineSteps` says how many there are. `FilterLine.tsx` looks for the first step with three lines by halves, so 500 senders are
  about nine measures, in an unseen element of the same width beside the line, and draws it: in a layout effect when filter or language change, and, without React, when the pane has another width (`ResizeObserver`) or the root another text size (`MutationObserver`). No frame shows a line that is too long.
- **Room for a menu (P26.17):** `design/controls/room.ts` puts every `Menu` on its own side of the button, on the other one when it fits only there or has more room there, and limits its height to that room, so it scrolls in itself. `SearchMenu` uses it too, at most 32rem high: there the field stays and the options scroll (P26.18). It asks the layout which elements
  cut the menu off (the window, the scrolling part of a dialog), before the first frame, on scroll and on resize; a sheet of a phone is left alone. Inside `[data-menu-room]` (the filter in place) the menu is `position: fixed` and that element is its room.
- **Changes (P25.09):** `FolderChanges.tsx` reads `GET /v1/folder-operations` a page at a time through `UserFolderSource.history` and keeps nothing; `changeText.ts` puts an operation into words from the side of one folder. Its Undo is an entry of the queue
  ([sync](sync.md#the-queue-of-the-client-p2505)). The dialog says what came of it; when it is closed by then, a notice does.
- **The strip (P26.03):** `FolderStrip.tsx` is in the first row of the grid of `MailWorkspace` (`css/workspace.ts`; that row has no height without it), over list and reader, so the list still counts from its own top. Every item stays in the document
  and is `hidden` while it does not fit; all are measured in one step before the screen is drawn, and `stripFit.ts` says which ones go. It is `memo`: an action on mail does not draw it, the numbers follow with the others.
  **Pins (P26.04):** `usePins.tsx` holds the presses in one line, so quick ones end as the last; each is a plain setting in the queue of folders. A refusal for want of a place, here or later from the server, opens `PinSwap.tsx` once the list has all
  eight; every other one is a notice. The number of the notice is `countFolderInPrimary`: Primary's own clause over what the filter matches, without what the user placed.
  Undo of a deleted folder gives the pin its number again, at most the end (P26.19): the store queues the place right behind the undo, in one write ([sync](sync.md#the-queue-of-the-client-p2505)). `useOwnFolders` tells that the folder is back, and once
  more when only the server knew that all places are taken; a name the server gave goes into the notice that stands there.
  **A move by hand (P26.06):** `folderMoves.ts` has the rules (what moves, what is off and why, which rows leave), `useFolderMoves.ts` the held move, its Undo and the panel (`MoveQuestion.tsx`). `moveToFolder` in `MailWorkspace` hides the rows in
  the urgent update as `act` does. `mailSpots` of the store says in which lists the messages are: read when the menu opens, and again right before the move, so the panel can say what else they left.
  **The lasting answer (P26.07):** `moveChoices.ts` is pure: what can be chosen, the changes of an answer and the sentence that tells it; `MoveAnswers.tsx` draws it. `decide` in `useFolderMoves` completes the held move with those changes, so it is one operation
  and one Undo; when another operation let the move go first (`not_held`), the answer is a second one and the Undo takes back both. The numbers are `senderMail` of the store: it finds a sender through the correspondents, so only the envelopes of the three examples
  are opened, unless the target has a row under "Except". Asked one read at a time, after the panel is drawn; the button reads once more for the messages that lie in the source by hand.
  That answer also has `inPrimary` (P26.15): how many earlier messages Primary will show beside a target that is not pinned, a forecast from the matches the store has, because the scan of the changed filters runs later. `showsInPrimary` says whether new mail does: not when a pinned folder that stays takes all of the sender.
  **New mail waits for its headers (P26.21):** a message without headers matches no filter yet, so the store counts it to Primary. `heldRows.ts` keeps such a row out of the list and of the number, at most 1 s after the screen first saw it, on a timer of its own.
  It holds only what comes in above the rows shown, in a mailbox that is past its first sync, and only while a pinned filter could take it (`couldTake`).
  **One number for the rows (P26.23, P26.25, P26.26):** list and count are two reads, and each can know of mail the other does not. `boxCounts` names the newest mail of Primary one by one from the read that counted it (`arrivals`: what is unread or has no headers, as far
  down as the 1,000 newest of these, however much newer mail lies outside Primary; when they are fewer, they are the number too, without a second walk). So far down the number of Primary is the unread rows the list shows; from the count comes what the list does not reach: deeper mail, pages not read yet, the other mailboxes under an account filter. So it is never ahead of a row nor behind one,
  for any number of arrivals and whichever is read first (`PrimaryHold.number`). When the list is further behind than the count names, the number stays until the list is read.
  What the user does with a row (archive, move, read, snooze) changes the number in the same step as the row, before either read: `MailWorkspace` takes the difference between the rows that were read and the rows as shown.
  The headers of held rows are asked for first (`onVisible`), and while a row waits the numbers are read at once. A new-mail notification does not look at this: it follows the place of the message in the store.
  **Dragging (P26.08):** `features/commands/gestures.ts` is the one recogniser (click, swipe, drag), `useGestures.ts` its handlers on a list; the list captures the pointer, so neither the frame of the reader nor a row that leaves the virtual list ends a drag.
  `dragStore.ts` holds what is dragged and what lies under the pointer outside React; targets, dragged rows and the card (`DragCard.tsx`) read it with `useSyncExternalStore`, and one animation frame per move finds the target, scrolls the sidebar and places the card, so the
  mail screen, the tree and the reader do not render. `dropTargets.ts` is pure: which target takes these messages, why not, what kind it is (`kindOf`, from which the card has its sentence) and the action it is. The drop calls `moveToFolder` or `act` as the menu does.
  **On a phone (P26.09):** the recogniser also knows a long press; `useGestures.ts` has its clock and stops the click and the context menu after it. `PhoneSelection.tsx` is the head and the bar of ticked rows; both bars take what they offer from `useBulkActions`. `MoveSheet.tsx` is drawn by the workspace, not by
  the button, over the same options (`useMoveOptions`, `SearchList`). `MoveQuestion` gets `sheet`; what was chosen in it is kept by the workspace per move, because the panel changes its pane. Rows get one stable callback that opens or ticks.
  `nav.pinned2` to `nav.pinned9` are commands of the shortcut list only on a server that keeps folders (`absentCommands`).
- **The numbers of the sidebar** are read at once after anything the user did, and at most every 2 s while a fill or a scan runs (`features/mail/countReads.ts`).
- **A definition of a newer version** is kept byte for byte and is not `editable`. What is not known makes the smallest part around it unknown: a value its row, a row
  its card, a key of an entry that entry, a key of the filter itself or of "Except" the whole filter. Unknown lets nothing in; under "Except" it lets nothing through.
- **Where the engine matters:** the mapping of an international domain is that of the engine's `URL`. A label `xn--…` is checked here again, because Node accepts broken ones.
  Compared once with the server on 499,054 generated inputs (2026-12-29, Node 24.21): equal but for characters that Unicode 16 does not assign and for
  domains that mix writing directions against RFC 5893, which Node accepts and the server refuses. Browsers: NOT RUN.

## HTML mail rendering

**Status: [DESIGN]** — Feasibility gate [G-03](../reference/implementation-plan.md) passed for the client pass (iOS pending MV-01; [G-03 reader](../benchmarks/g03-reader.md)) · ADR: [ADR-0003 HTML reader sandbox, two-pass sanitization, image proxy](../adr/0003-html-reader-sandbox.md)

1. Backend `mime` module sanitizes and canonicalizes HTML (first pass) and rewrites remote resource URLs to inert placeholders.
2. Client sanitizes again with DOMPurify (defense in depth) and renders inside an `iframe` with `sandbox` (no scripts, no forms, no top navigation, no popups) and a restrictive CSP.
3. Remote images are blocked by default. When the user allows them, they load through a **backend image proxy** (hides the user's IP and user agent, strips cookies, enforces size/type limits, no persistent cache of mail-derived content — invariant **I-06**).
4. Quoted history is collapsed and rendered separately from the editable composer area so very large quoted threads never degrade typing performance — for reply, reply-all and forward: with 863 KB of history inside the editor both G-04 candidates missed the 30 ms typing budget ([G-04 composer](../benchmarks/g04-composer.md); composer library: Lexical, [ADR-0004](../adr/0004-composer-library.md)).
5. Bounded HTML size, bounded nesting, fuzzed sanitizer, golden corpus of real-world newsletters and transactional mail with visual regression tests on all six surfaces. The bounds run before the sanitizer and send over-limit mail to the simplified text mode; links are inert in the frame (`target="_blank"`, no `allow-popups`) and open only through the host ([ADR-0003](../adr/0003-html-reader-sandbox.md) verdict).

**Implementation (P6.07):** `apps/client/src/reader/` carries the G-03 pipeline into the client: `policy.ts`
(URL policy, CSS scrubber, 2 MiB / depth-128 bounds, simplified text mode), `sanitize.ts` (DOMPurify 3.5.0 with the
policy hooks; remote resources removed and counted, `cid:` resolved only to small raster `data:` images),
`frame.ts` (srcdoc document with the reader CSP as the first element, `no-referrer`) and `ReaderFrame.tsx` (the only
component that renders mail: `<iframe sandbox="allow-same-origin" srcdoc>`, no `dangerouslySetInnerHTML`). A click
on a frame link opens only http(s)/mailto through `PlatformAdapter.openExternalLink` (web: a new context with
`noopener,noreferrer`; the app page never navigates); in the reader a `mailto:` link opens the composer instead, with the bounded
to, cc, subject and body that `reader/mailto.ts` takes from it and no other field (P22.35). A key pressed inside the frame is dispatched again on the frame element, so shortcuts
work there (P21.10); mail has no scripts to send one. Remote images stay blocked until the user loads them (P11.04).

**Theme of text messages (P22.04):** a `text` body (also the simplified copy, the quoted part, the source and a text file) takes
the colours, contrast and text size of the app: `readerDocument(html, theme?)` writes `{ fontPx, lineHeight, color, background }` into
the frame's own style, only when both numbers are in range and both colours are `#RRGGBB`, else nothing; `reader/theme.ts` follows the
app and the operating system. An HTML body never gets it: its document does not change by a byte with the look of the app, and the
host puts a white ground with `color-scheme: light` behind it in both themes. Sandbox, CSP and sanitizer are the same for all
(`apps/client/tests/reader.test.tsx`, `apps/client/e2e/reader-pane.spec.ts`).

**Size and links (P22.31):** `reader/fit.ts` sizes the frame from the host: on load, and whenever the width of the frame changes
(a `ResizeObserver` in `ReaderFrame.tsx`), the frame becomes as high as its message, and what scrolls around it keeps its place. An
HTML message wider than the frame gets a `zoom` on its root element, at least 0.5; what is still wider scrolls sideways. The document,
CSP and sandbox stay byte for byte the same. When only the scrollbar beside the message leaves, nothing is measured again: height and
width would change each other without end. A mail whose styles use the height of the window (`vh` and its kind) is measured from
150 px, the height a browser gives a frame, never from none: its text would shrink with the frame. The frame follows such a mail while
it comes to rest, else keeps its first height and scrolls. In a `text` body `policy.ts` (`textToHtml`) makes at most 1000 http(s) and mail addresses
links, each part escaped by itself and the whole sanitized; the source of a message and a simplified copy have none, and each
paragraph takes the direction of its own text. An apostrophe inside the name of a mail address belongs to it (`o'neil@…`); where
the name cannot be told whole (`o’neil@…`) there is no link, never one to the rest of it (P22.43) (`apps/client/tests/reader-links.test.ts`, `apps/client/e2e/reader-fit.spec.ts`).

**From the cache (P21.08):** cached HTML is as untrusted as fetched HTML. It is the output of the server pass, and every render
runs the bounds, the client pass and the sandboxed frame again; the output of the client pass is never stored.

**Server pass (P7.02):** `mime::sanitize_html` runs the same URL/CSS policy and bounds on the backend before the
client sees the HTML; a remote image arrives as `<img data-towhom-remote="n">` (no `src`) indexing the remote URL list
the image proxy will use, and tracking pixels are already gone. Detail: [providers](providers.md#server-html-pass-and-text-extraction).

**Reader UX (P11.03):** quoted history is split before the sanitizer (`reader/quotes.ts`: an inert `DOMParser` parse,
skipped over 2 MiB) and each part goes through the full client pass into its own sandboxed frame; the source view is
a `text` body in the same frame. Header values, addresses and snippets render only as React text. `listThread`
(local store) bounds a thread view to its newest 200 messages of one account.

**Remote images and unsubscribe (P11.04):** `reader/remote.ts` reads the server placeholders, loads them on user
action through `RemoteImageSource` (indices only, 4 in parallel, at most 100 per message), sniffs the bytes and
builds bounded `data:` URLs; the sanitizer (`remote` option) fills only `<img data-towhom-remote>` placeholders with
such URLs and counts the rest as blocked. `reader/unsubscribe.ts` decides the RFC 8058 offer; `UnsubscribeSource`
sends the message ID only. Production sources (P8.20): `sync/remoteContent.ts` (`createRemoteImageSource`,
`createUnsubscribeSource`; a 409 is "not available").

<sub>Blueprint §6.5</sub>

## Notifications

Push delivery and the self-hosted relay are Feasibility gate [G-07](../reference/implementation-plan.md); see [ADR-0013](../adr/0013-self-hosted-push-relay-custom-server.md).

Web Push, APNs and FCM carry an opaque event ID and notification type by default. Sender and subject on the lock screen are opt-in. A notification is a wake-up hint; the client always reconciles by delta on open. Delivery is never guaranteed (force-quit, focus modes, OS limits).

**Backend delivery (P10.08, `events::push`, `service::push`).** A device registers its subscription for its
platform's only channel (web → Web Push, iOS → APNs, Android → FCM; desktop shells use the tray WebSocket); it is
stored only as a field envelope bound to the device row (two concurrent first registrations of one device
converge on one row: the later one reseals for the winner's row ID and replaces the subscription, P10.16). After a classification commit the backend sends one wake-up
per member whose own decision is `important` and who still holds a grant, to every live device of that member, with
no client online (E07): `{"v":1,"e":<22-char base64url random ID>,"t":"mail"}` — the same `e` on every device of the
user, at most once per user and message (`push_events`). With the user's `notification_previews` consent, unless an enabled
`notification_previews` policy that applies to the user (organization-wide, their membership or one of their teams;
P14.31) is not `{"allowed": true}`, the sender
(display name, else address) and subject, control characters removed and cut to 100 / 200 characters, are added
(`"p":{"f","s"}`; APNs: `aps.alert` title/body). Envelopes: Web Push = that JSON (encrypted per RFC 8291 by the
sender); APNs = `{"aps":{"content-available":1},"towhom":{…}}`; FCM = data-only `{"data":{…strings},"android":
{"priority":"high"}}`. `gone` answers drop the subscription; failures are not retried. Real senders: Web Push (P16.05
sender, built by the worker from the instance's VAPID identity, P10.13); APNs/FCM wait for M07/M08.

**New mail while the app is open (P21.09, [ADR-0030](../adr/0030-start-view-without-decision-model.md),
`src/app/newMail.ts`).** On a server without the `classification` feature new mail is announced by a local
notification, by the place of the message (P26.02); with the feature this path is off and only `important` mail is announced, by push.

- **Which messages:** `applyChangePageTx` returns the messages a change inserted that are unread, no draft and in a folder
  with the inbox role, and were received after the mailbox's first complete snapshot on this device
  (`sync_cursors.notify_since`, device clock). So the first snapshot, history backfill, a resync and a repeated change
  announce nothing; a reset keeps the point. Mail that arrived while the app was closed is announced when it is read from
  the change feed after the start.
- **Where it is decides ([folders](../product/folders.md#notifications)):** the store says it with the clauses of the lists (`mailPlace`): in Primary → announced; only in folders of
  the user → when the switch of one of them is on; in neither (it waits in the Screener) → announced. A filter needs the headers, so they are waited for, at most 5 s together with the text below. What
  is not known then, or cannot be read, counts as Primary. Without a filter nothing is waited for.
- **How many:** one per message (tag = message ID), however many folders have it; more than three from one run become one "{count} new messages"
  [PROPOSED], which does not count the silent ones. None while the window has the focus and the list on screen holds the message: All Inbox, Primary or the folder, with its account filter
  (`WorkspaceArrivals.showing`), when the message came or when it would be shown.
- **Text:** "New mail". Sender and subject (control characters removed, cut to 100 / 200) only when
  `GET /v1/me/notification-previews` says both `granted` and `allowed_by_policy`; the headers are then waited for at most
  5 s [PROPOSED], else the text stays opaque.
- **Switch and permission:** the profile setting `notify.new_mail`, off until the user turns it on in Settings or
  onboarding; it goes with a sign-out. Only that click asks for the permission: a new message uses
  `PlatformAdapter.notify({ background: true })`, which never asks.
- **The question in the shell (P22.02):** `NewMailHost.ask` reports new messages on every server, before the check above; the first
  snapshot reports none. `MailArea` offers the question where the surface can notify and this app or the server's push would
  announce mail; its button runs what onboarding runs, the push registration included. The profile setting `notify.asked`
  keeps that it was answered. Text: [ux](../product/ux.md#notices).
- **Click:** brings the window forward and opens the message; a summary opens Primary. Where the browser shows
  notifications only through a service worker (Chrome on Android) the click brings the app forward without opening the
  message. The Capacitor shell has no local notifications, so it offers no switch.
- **Tests:** `apps/client/tests/{app-notify,platform-web,primary-view}.test.ts(x)`.

**Push wake-up on the client (P10.13, `src/sync/push.ts`, `src/sw.ts`).** Turning notifications on is a user action
in context — the question after the first new message or the Settings switch, which shows the browser's own subscription
(`PlatformAdapter.pushSubscribed`, P22.07) — and only then does the browser
ask for permission: the app registers the service worker (`/sw.js`), subscribes with the server's
`push.vapid_public_key` and sends the subscription to `PUT /v1/devices/{device_id}/push` in the session's
organization (a refused permission registers nothing; a backend refusal also drops the browser subscription; a
public-computer session never subscribes). The service worker decodes each push (exactly the version-1 shape,
anything else ignored), shows one notification — sender and subject only when the payload carries `p`, otherwise the
opaque EN/TR "important mail" text, tagged with the event ID — and posts the wake-up to every open page; the page's
mail runtimes run one delta pass of every account per new event ID (repeats are ignored). The preview choice is
`createNotificationPreviewSource` (`GET`/`PUT /v1/me/notification-previews`), the production source for Settings
(ADR-0020 slice). The same worker is the web app-shell cache (P16.12): it stores only the hashed build files, never
mail data or an API response ([distribution](../self-hosting/distribution.md#web)).

<sub>Blueprint §6.6</sub>
