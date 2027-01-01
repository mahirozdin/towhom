# ADR-0038: Gmail's inbox tabs are a read-only fact from the provider

- **Status:** Accepted
- **Date:** 2026-12-29
- **Sources:** owner approval 2026-12-29 (KR46, KR51, [decisions](../reference/decisions.md#owner-decisions-after-the-blueprint)); read-only
  measurement on the owner's Gmail account 2026-12-29; ADR-0008, ADR-0009, ADR-0019, ADR-0031, ADR-0032,
  [ADR-0037](0037-user-folders-and-filters.md)
- **Invariants:** I-04, I-05, I-06, I-07, I-08

## Context

- Gmail sorts an inbox into Primary, Promotions, Social, Updates and Forums. Users know the result, and it can fill folders on the first day
  without a filter written by hand.
- The tab is not in the IMAP folder list. [`X-GM-RAW`](https://developers.google.com/workspace/gmail/imap/imap-extensions) searches as the web
  interface does, and [`category:`](https://support.google.com/mail/answer/7190?hl=en) is one of its operators. This is IMAP, not the Gmail API (I-04).

**Measured on 2026-12-29** on one account, read-only (`EXAMINE` and `UID SEARCH`), counts only, no subject, sender or body read:

| Question | Result |
|---|---|
| Do the five searches answer? | Yes, all five |
| Messages in the inbox | 1,635 |
| primary / updates / promotions / social / forums | 1,379 / 1,322 / 25 / 15 / 0 |
| In more than one tab | 1,106, all of them in primary **and** updates |
| In no tab | 0 |
| Primary after the special tabs are taken out | 273 |
| Five searches together, `SINCE` yesterday / 365 days / without a bound | 1.09 s / 2.3 s / 2.3 s (sum of medians, 2 rounds) |
| Does a changed tab change `MODSEQ`? | NOT RUN |

The tabs do **not** partition the inbox. One account proves neither the numbers nor the times for another.

## Decision

- **[DECISION] The tab is stored as a fact of the provider,** one optional code per message (`promotions`, `social`, `updates`, `forums`, `primary`;
  empty = unknown), and synced as metadata of the message. It is no content (I-06) and belongs to the mailbox, not to a user.
- **[DECISION] ToWhom never classifies with it (I-05).** No code guesses or corrects a tab. It gives no importance or category, is no input of the decision
  model, and does not fill the Smart boxes. The only consumer is the filter field "Gmail tab" (ADR-0037).
- **[DECISION] Nothing is written at the provider (I-07).** The inbox is opened with `EXAMINE`. Moving a message in ToWhom does not change its tab at Gmail,
  and the screen does not say it does.
- **[DECISION] The special tab wins.** A message in primary and in a special tab gets the special one. Two special tabs were not seen together; then
  the first of promotions, social, updates, forums counts **[DESIGN]**. So a round always runs the four special searches; a hit in
  primary alone ends nothing.
- **[DECISION] A round is whole or absent.** If one of the five searches fails or its answer is cut, nothing of the round is written and the old values
  stay. A message that no search returned is unknown, not Primary. Unknown is no match, so the message stays visible in Primary (ADR-0037).

### Rounds

Only the inbox is searched: `category:primary` finds nothing else, and in All Mail sent and archived mail would count as well. Searches are bounded by date
(`SINCE`), not by UID, and `SINCE` starts one day early because of time zones.

| When | Bound |
|---|---|
| First read | 365 days; then older mail in date slices of at most 80,000 messages, so an answer stays under 1 MiB |
| The delta brought new inbox mail | From the oldest message without a tab. No new mail, no round |
| Every 15 minutes while the app is open | 30 days |
| The existing 6-hour reconcile | The whole inbox, in the same slices |

- The last two rows exist because a changed tab may not be reported. If `MODSEQ` is later proven to report it, the change starts the
  round and the 15-minute row goes; that is an amendment of this table. The 15 minutes and 30 days are **[PROPOSED]**.
- A round is background work of ADR-0032: it yields to the user after every search, and throttling pauses it.
- The search answers inbox UIDs. The stored row is found through `X-GM-MSGID` (ADR-0031); an inbox UID is never taken for a row key.
- An archived message keeps its last known tab. Mail archived before the mailbox was connected has none.

### Ready folders

Promotions, Social and Updates are **offered** as ready folders, each an ordinary folder whose filter is "Gmail tab is …"; it can be edited, pinned and
deleted. Forums is a value of the filter field without an offer. Nothing is created without the user's click. A tab without mail is not offered; an account whose four special tabs are all empty gets no
offer and is asked again once a day. Independent of that first offer, the form for a new folder always lists the tabs with mail that have no folder yet, one press each,
so a user who already has folders is not left out. With other accounts the folder still works and says that only Gmail fills it. Texts: [folders](../product/folders.md#texts).

## Alternatives

- **Gmail REST API** — rejected: I-04.
- **Guess the tab from headers** — rejected: that is a hand-written classifier (I-05).
- **Primary = whatever the four special searches did not return** — rejected: mail the search does not know yet would be filed as Primary.
- **Trust `category:primary` over the special tab** — rejected: on the measured account 1,106 of 1,322 updates would stay in Primary.
- **Search All Mail** — rejected: primary finds only inbox mail there, and the mailbox is much larger.
- **Hold new mail back until its tab is known** — rejected: a message that changes its place is better than one that is not there.
- **A UID range as bound** — not chosen: it was not faster (1.13 s for the last 200), and new mail is known by date.

## Consequences

- New mail can stand in Primary for a moment and then leave it for a pinned tab folder.
- A tab changed at Gmail shows after up to 15 minutes; for mail older than 30 days, or with the app closed, after up to 6 hours.
- Accounts with tabs turned off, another interface language, an inbox above 250,000 messages (Google offers no tabs there) and how soon Google indexes new
  mail: unknown. Such an account shows no offer or an unknown tab, never a wrong statement.
- If Google changes the operator, rounds fail, old values stay and new mail has no tab. Folders and filters on other fields do not depend on this.
- When the task lands, update [providers](../architecture/providers.md), [data model](../architecture/data-model.md) and [sync](../architecture/sync.md).

## Enforcement

All rows are tests to be added in P27, red first; none exists yet.

| Rule | Test |
|---|---|
| Overlap primary + updates gives updates; no hit gives unknown; one failed or cut search writes nothing | `backend/crates/provider-imap/tests/gmail_tabs.rs` against a scripted server |
| Only `EXAMINE` and `UID SEARCH` are sent; every search but the reconcile's has a `SINCE`; inbox UID → stored row | the same file |
| Rounds run as in the table, survive a restart and never hold up a user action | `backend/bin/worker/tests/wiring.rs` |
| No decision, category or importance changes when a tab arrives (E09, E11) | `backend/crates/service/tests/gmail_tabs.rs`; `arch:check` ARCH-DECISION; `invariants:check` INV-PROVIDER |
| The offer: only tabs with mail, never without a click, absent without Gmail | `apps/client/tests/app-folder-offer.test.tsx` |
| Does a changed tab reach `MODSEQ`? | Live measurement, open until run |
