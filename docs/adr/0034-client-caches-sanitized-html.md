# ADR-0034: The client caches server-sanitized HTML, sealed

- **Status:** Accepted
- **Date:** 2026-12-24
- **Sources:** owner approval 2026-12-24; live run against a real Gmail account 2026-12-24; blueprint §6.4, §6.5;
  amends ADR-0002 (what the body cache holds) and ADR-0003 (where the server pass's output may rest)
- **Invariants:** I-01, I-03, I-06, I-10

## Context

- The first open of an HTML message renders the server-sanitized HTML. `fetchBody` then stores only its simplified text
  (`apps/client/src/store/mailbox.ts`), and `cachedBody` always answers `kind: 'text'`. The second open, online or
  offline, therefore loses tables, links and layout. The live run showed this on real mail.
- ADR-0002 already allows bodies in the local store, encrypted at rest. ADR-0003 requires two passes and the sandboxed
  frame, but does not say whether the output of the first pass may be kept.
- I-06 forbids the **backend** to persist bodies. It does not cover the user's own device, whose cached body text is
  already sealed there.
- The server pass removes a remote image's address and leaves only an index (`data-towhom-remote`), so its HTML
  contains no remote image URL ([sanitizer](../architecture/providers.md)).

## Decision

- **[DECISION] What is stored.** The body cache keeps, per message, the body kind and, for HTML mail, the HTML exactly
  as the backend's `mime` pass returned it, next to the simplified text. The text stays the only source for the search
  index and for quoting in replies. Nothing that did not come from the backend's body stream is ever stored as HTML.
- **[DECISION] Sealed like the text.** The HTML is sealed with the profile's existing key (AES-GCM, bound to its
  message and to its own field, so text and HTML cannot be swapped). Only the kind and the sizes are plain. There is no
  new key and no unsealed copy in OPFS, IndexedDB, the service worker or logs.
- **[DECISION] A cached body is as untrusted as a fetched one.** Every render runs the same path: size and depth
  bounds, the current DOMPurify pass, then the sandboxed frame with the reader CSP. The output of the client pass is
  never stored or reused, so an updated client policy applies to old mail at once.
- **[DECISION] Images are not stored with it.**
  - Images loaded through the proxy and `cid:` parts are never written to the cache. The row may keep the inline part
    descriptors (content ID, part ID, type, size), sealed.
  - Online, `cid:` parts are requested again. Offline, they are missing and the rest of the message renders.
  - A cached open never loads a remote image by itself; "Load images" stays a user action per open (ADR-0003).
  - Small raster `data:` images that are part of the sanitized HTML (at most 256 KiB each) stay in it.
- **[DECISION] Header fields** (proposed here, taken up by P21.12). The bounded header fields of the message are kept in the
  same row, sealed on their own and with the same lifetime, for text and HTML mail alike, so that message details and the
  unsubscribe offer survive a cached open. The raw source is never kept.
- **[DECISION] Size limit.** The reader's 2 MiB HTML bound (`MAX_HTML_BYTES`) is the hard maximum. A lower storage
  limit is chosen from measurements in P21.08 and recorded in the [client architecture](../architecture/client.md);
  no number is claimed here. Above the limit only the text is cached: the message is fetched again online, and offline
  it opens as text with a note that this is the simplified version.
- **[DECISION] Lifetime follows the existing body.** One row, one lifetime: the offline scope (7 / 30 / 90 / 365 days or
  full) decides whether it is kept, and narrowing the scope, removing the message or mailbox, wiping and crypto-erase
  remove the HTML with the text. Storage figures count both. When a sign-out deletes the store is decided by ADR-0002
  and the session decision (ADR-0029), not here.
- **[DECISION] A "public computer" session keeps it in memory only,** like the rest of its store (ADR-0002, ADR-0022).
- **Existing caches.** The schema migration is additive. A row from before it has an unknown kind: it opens as text
  and, when online, is fetched once more and replaced.

## Alternatives

- **Text only (status quo)** — rejected: a newsletter or invoice opens correctly once and never again.
- **Show the text, then fetch the HTML on every open** — rejected: a provider fetch per open, content that jumps, and
  no HTML offline.
- **Store the output of the client pass** — rejected: it freezes the policy of the day it was stored and invites
  skipping the second pass.
- **Store raw MIME or unsanitized HTML on the client** — rejected: it removes the server pass from the path and keeps
  tracking URLs on the device.
- **Cache image bytes too** — rejected: more storage, and a proxied image would outlive the consent of one open.

## Consequences

- The second open shows the same layout, online and offline, without another body request.
- The local store grows by the HTML of the messages opened within the offline scope; the growth is not measured yet.
- At-rest protection is the same as for text: on the web it stops casual disk access, not a compromised browser
  profile (ADR-0002).
- A fix in the **server** sanitizer does not reach HTML that is already cached. The client pass and the sandbox still
  apply. If such a fix matters for stored mail, a client migration drops the HTML column's content; the cache can
  always be rebuilt.
- Remote images are addressed by index. If a server sanitizer change renumbers them, a cached message could load
  another image of the same message; dropping cached HTML as above also resolves this.
- Backend behaviour, contract and I-06 do not change.

## Enforcement

`TODO.md` **P21.08** added the following tests (critical path: [reader rules](../../.claude/rules/mime-reader.md)):
`apps/client/tests/{app-html-reopen,reader,local-store,local-store-migrations}`.

- **Reopen:** open HTML mail, open another message, go back → table and links present, no second body request; the same
  offline and after a restart.
- **Safety:** a hostile payload placed in the cache passes through the client pass and the frame and fires no probe; no
  request to a remote reference; the database file holds no word of the HTML in plain form.
- **Lifetime:** outside the scope nothing is stored; narrowing the scope and wiping remove the HTML; a public-computer
  session writes no file; an over-limit body keeps only its text.
- **Migration:** a store of the previous schema version opens, keeps its text and refetches once online.

Existing tests that stay in force: `apps/client/tests/reader.test.tsx`, `apps/client/tests/local-store.test.ts`,
`apps/client/tests/local-store-migrations.test.ts`, and acceptance tests E04 (cached body opens offline) and E08
(backend persists no content).
