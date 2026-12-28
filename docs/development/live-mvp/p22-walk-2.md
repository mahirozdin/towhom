# P22: what the second walk and the third live run found

> Last updated: 2026-12-27 — P22.30–P22.37, P20.31
> Source: four walks of the shipped app over an invented backend at commit 8e3d6024 (Gmail labels, conversations, bad connections, a recheck of the first walk), each repeated by a second reader, and a run on a real Gmail account on the same commit (points `live-*`) · Owner of: the scope of P22.30–P22.37 and P20.31

The first round is in [p22-walk.md](p22-walk.md), the design in [p22-design.md](p22-design.md). The proposed fix is a proposal:
the implementing task checks it in the code and may choose a better one. Each point needs a test that is red before the fix;
where only a real browser can show it, a Playwright case.

## P22.30 — Back closes what is open

- **live-11** (major). The browser's Back with a message open leaves the app.
  - Steps: 390x844 and 1440x900: open a message, press Back. The page before the app opens; there is no `pushState` or `popstate` in the client.
  - Fix: An entry in the history for each thing that opens over another: a message, a folder or view, the search, a settings page, the boxes on a phone, a sheet, a dialog, the composer (Back minimizes it, never discards it). Back closes the last one and never leaves the app while one is open; Forward may open a message again. The address holds no subject, address or message ID that means something outside this device. In the desktop app and on Android the same rule applies to the back key.

## P22.31 — The open message is whole at every width

All in the reader frame. The safety of the frame (sandbox, policy, bytes of the document) stays as it is; the corpus gate runs.

- **thread-1** (major). The end of an open message is cut off when the reading pane gets narrower (rotate the phone, show the sidebar, resize the window).
  - Steps: (a) 1100x900, light, EN: collapse the sidebar, open a text mail of 14 paragraphs, show the sidebar again, scroll to the end. (b) Open the same mail at 844x390, turn to 390x844, scroll to the end. (c) 1440 wide, open a long mail, make the window 1040 wide.
  - Fix: apps/client/src/reader/ReaderFrame.tsx:39-43: move the measuring into a function fit() and call it on load and from a ResizeObserver on the iframe element, only when its width changed (compare the last width, else setting the height loops). Set the height to 0 before measuring, so it also gets lower when the pane gets wider, and keep the scrollTop of .reader-scroll. Disconnect on unmount. The same function solves thread-12 and thread-17.
- **thread-6** (major). Ordinary 600 px newsletters are cut at the right on a phone and a tablet.
  - Steps: 390x844 (dark TR and light EN) and 768x1024 (dark EN). Open 'Yılbaşı koleksiyonu geldi' (fixed 600 px table) or 'Night Release 4.2'.
  - Fix: apps/client/src/reader/ReaderFrame.tsx:39 (in the fit() of thread-1), for kind html only: when documentElement.scrollWidth is greater than clientWidth, set doc.documentElement.style.zoom from the host to clientWidth/scrollWidth, with a lower limit (about 0.5, below that sideways scroll stays), then measure the height. Reset zoom to 1 before each measuring. srcdoc, CSP and sandbox stay the same bytes. Check in Firefox, Safari and the corpus gate; not tried by me.
- **thread-2** (major). Web and mail addresses in plain-text messages are not links.
  - Steps: Any size and language. Open a text/plain message that holds 'https://arikanmimarlik.example/cizimler/kuzey-duvari?surum=4' and 'selin@arikanmimarlik.example' (mail 'Adresler ve bağlantılar').
  - Fix: apps/client/src/reader/policy.ts:158 textToHtml: find http(s):// and mail addresses in the raw text, escape the parts and wrap a match in <a href> only when classifyLinkUrl allows it, without closing punctuation. The output still goes through the sanitizer. Add cases for quotes, <, brackets and a trailing full stop. Keep source view (SourceView uses the same frame) without links or accept them there. The colour is already inherited; the browser underline stays.
- **thread-12** (minor). A wide mail gets a second vertical scrollbar inside the message where scrollbars take space.
  - Steps: 1100x900, dark, TR, Chromium with classic scrollbars (usual on Windows and Linux). Open the newsletter or 'One very long line in HTML'.
  - Fix: apps/client/src/reader/ReaderFrame.tsx:43: after setting the height add the bar's height: height = scrollHeight + (offsetHeight of the iframe - documentElement.clientHeight), measured while the document overflows sideways. With the fit of thread-6 most newsletters no longer have the bar at all.
- **thread-17** (minor). Short HTML replies stand in a box that is about twice as high as their text.
  - Steps: Any size, clearest in dark. Open a short HTML reply of the usual Gmail kind, for example 'Clause 7 looks too strict to me.'
  - Fix: apps/client/src/reader/ReaderFrame.tsx:42: set the height to 0 before measuring for every body, not only for text. The condition was made so that the corpus harness does not change, so run the golden corpus after it; if its images change, make it an option that the app passes and the harness does not.
- **thread-13** (minor). Right-to-left plain text is left aligned with its punctuation on the wrong side.
  - Steps: Seen at 1440 dark EN and 390 dark TR. Open the Arabic text/plain mail 'موعد'.
  - Fix: apps/client/src/reader/policy.ts:159: add 'unicode-bidi: plaintext; text-align: start' to the style of the <pre>, so each paragraph takes its own direction. Check the byte comparisons in the reader tests that hold the old string.

## P22.32 — Lists tell the truth on Gmail

gmail-3 was also seen on the real account.

- **gmail-1** (major). In All Mail or a label, a second click where Archive was deletes the message.
  - Steps: 1440x900, light, TR. Open Tüm Postalar (or a label such as İş/Toplantılar) and open a message that is also in the inbox. Click Archive in the reader bar. The message stays open and stays in the list. About a second later click the same spot again.
  - Fix: apps/client/src/features/mail/MailActions.tsx:116: always render the Archive button when `can`. When !leaves('archive'), add aria-disabled and make onClick a no-op, as the previous/next buttons already do at the end of the same bar. Do the same for Delete at :117, and for BulkBar at :204-205. The shortcuts and act() already ignore the action (movedBy). Test: click Archive in All Mail; the Archive button stays in place with aria-disabled=true and a second click queues nothing.
- **gmail-2** (major). Mail whose headers are still loading is shown as "(unknown sender) (no subject)".
  - Steps: First sync of a Gmail mailbox, any size and language. While older headers are still loading, open Spam, Sent, Drafts, Starred or a label, or scroll down the inbox.
  - Fix: apps/client/src/features/mail/InboxRow.tsx:57-60 and :77: when m.envelope === null, draw two skeleton lines and a neutral avatar (the `avatar-nobody` form of EntryRow.tsx:51) and give a screen reader "loading". Keep the "(no subject)" fallbacks for an envelope that exists but is empty. An ID the backend answered as missing must not stay a skeleton for ever. Then apps/client/src/sync/envelopes.ts:149: pass `visible` to the 'headers' step as well, and let listMissingEnvelopes (store/localStore.ts, `if (step === 'preview')`) take `first` for headers too (envelope IS NULL), filling the rest of the 50 with the newest.
- **gmail-3** (major). Sent lists show your own name on every row instead of the recipient.
  - Steps: Open Gönderilmiş / Sent of the Gmail account. Sizes 1440 and 390, TR and EN. The Sent view at the top of the sidebar uses the same row.
  - Fix: apps/client/src/store/localStore.ts, the row mapping that returns `envelope` (about :1883-1896): for a message in a folder of role sent or drafts, also unseal its `to` participants (already stored by putEnvelope) into a new optional field of StoredMessage. In apps/client/src/features/mail/InboxRow.tsx:57-60 and :77, when the listed folder or view is Sent or Drafts, show "Kime: {names}" / "To: {names}" (key mail.reader.to exists) with the first recipient's avatar, and "No recipient" (mail.drafts.noRecipient) when there is none.
- **gmail-5** (minor). "Move to" on Gmail puts Starred, Important, Drafts and Sent before your labels, and Enter picks Starred.
  - Steps: 1440 TR and 390 EN. In the inbox open a message, press V (or the Move button), look at the list, press Enter.
  - Fix: apps/client/src/features/mail/mailActions.ts:262 (moveTargets): in an account with labels, leave out folders of role 'flagged', 'drafts' and 'sent'. Outside Gmail leave out 'drafts' and 'sent' only when wanted. Keep the agreed order. Putting the user's labels first would change the specification and is the owner's choice.
- **gmail-6** (minor). A draft written in Gmail opens like a received mail and cannot be continued.
  - Steps: 1440 TR and 390 EN. Open the account's Taslaklar / Drafts folder and open a draft that was not written in ToWhom.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1649: when open.flags.draft, or the message is in a folder of role drafts, render one line instead of .reply-actions, for example "This draft was written in another program. Finish it there." (EN and TR). If the draft is one of this device's own (listDrafts), offer to open it in the composer. In MailActions.tsx:84 and :186 set `spam` to null for a draft and leave out follow-up. The reply shortcuts need the same guard.
- **gmail-7** (minor). Archiving a search result makes its row vanish and come back at once.
  - Steps: 1440x900, light, TR. Search "sözleşme taslağı", open the second result (it is in the inbox), press E.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1103-1104: while `searching`, an action takes a row away only if the result no longer fits the search. With query.folderId set, call leavesList with that folder. Without it, only trash and a move to Trash or Spam leave, and only when !query.includeJunkTrash; archive and other moves keep the row and the open message.

## P22.33 — Undo of a move takes the label away again

Decision: the complete fix, not only an honest notice. The undo already names the folders the message had (P20.26). On Gmail the label that the move added is removed with `UID MOVE` from the label folder to All Mail, the same command that archives (ADR-0031). When it cannot be removed the notice says so.

- **gmail-4** (major). Undo of a move to a label says the message is being moved back, but the label stays.
  - Steps: 1440 TR and 390 EN. (a) In All Mail open a message that is not in the inbox, move it to Aile, wait 2 s, press Undo. (b) In the inbox tick 20 messages, move them to Seyahat, press Undo.
  - Fix: Smallest: make the notice truthful. In apps/client/src/features/mail/mailActions.ts:167 (undoBatch), for a compensated `move` in a mailbox with labels, count the messages whose prior.folderIds did not hold request.targetFolderId as still labelled, unless the target is Trash or Spam. In MailActions.tsx:252 say for example "Back in the inbox. The label {folder} stays.", or "Could not be undone. 1 message is in {folder}." when the message was not in the inbox before. Really removing the label needs a source folder in the move contract and in provider-imap move_gmail (adapter.rs): a UID MOVE out of the label folder. That is a separate task on a critical path.

## P22.34 — What waits, what was sent, what failed

- **offline-1** (major). After the connection is back, changes made offline are not sent for up to minutes, while the app says 'Up to date'.
  - Steps: 1440x900, light, TR (also 390x844 TR). Go offline, open 'Kargo depoya ulaştı', archive it. Go online again (browser 'online' event, server answers). Look at the foot of the sidebar and open 'Bağlantı ve eşitleme'.
  - Fix: apps/client/src/sync/runtime.ts:179 (onOnline) and the point in runOnce where a successful run follows a problem (`if (this.problem !== null) this.hint('online')`): make the head actions in RETRY_WAIT due at once, clear OutboxDispatcher.waits (outbox.ts), and run once more. Do the same for Retry now (SyncHealth.tsx retryAll). Add a small store call next to claimNextTx in apps/client/src/store/outboxApply.ts that sets not_before = NULL. A pause from a 429 Retry-After must stay; it shares the code NOT_SENT with 'never left', so it needs its own mark. In SyncHealth.tsx SyncFoot, show mail.health.waitingShort instead of 'Up to date' while view.waiting > 0. Correct the 'Retry now' sentence in docs/product/ux.md:644.
- **offline-2** (major). On a slow line an archived message comes back into the inbox, and stays there if the connection then drops.
  - Steps: 1440x900, light, EN (also TR). The change feed answers 2.5 s after the server read it. While a sync runs ('Syncing…'), open 'Sergi duvarı ölçüleri' and press Archive. Watch the list for 6 s. Repeat and go offline after 3 s. The same with Star.
  - Fix: apps/client/src/store/outboxApply.ts:442 (case 'reconciled' in settleActionTx): do not drop the overlay while the base does not show the desired state. Keep the action ACCEPTED, marked as confirmed, and let reconcileTx drop it once the base shows it. Drop it otherwise only after a later complete feed read plus a short grace time, so another device's later intent still wins. Polling before the feed read in runtime.ts runOnce is not enough alone, because the server commits flag operations before their feed change. Add a test in tests/sync-runtime.test.ts with a stale feed page followed by a reconciled operation.
- **offline-3** (major). Phone: a snooze that fails (offline or server down) says nothing in the open message.
  - Steps: 390x844, light, EN. Open 'Marangoz teklifi geldi', go offline, press the clock and choose 'Tomorrow'.
  - Fix: Tell the failure in the shell notices, which are visible in every pane. In apps/client/src/features/shell/useMailNotices.ts remind(), when count === 0, set a 'failed' reminder notice instead of returning silently, and render it in Notices.tsx ReminderNoticeBar. Minimum: also render {rem.problem} in the reader pane of apps/client/src/features/mail/MailWorkspace.tsx (near :1629) when the list is hidden; today it is only at :1585.
- **offline-7** (minor). Without connection the app keeps saying 'Up to date, just now' for up to 30 seconds.
  - Steps: 1440x900 EN and 390x844 TR. Inbox open and idle. The browser goes offline (navigator.onLine false, 'offline' event). Wait. The same with an open composer.
  - Fix: apps/client/src/features/mail/SyncHealth.tsx, SyncHealthProvider (where `state.level` is built): read the same navigator.onLine store as useOffline() and set level to 'offline' while the browser says there is no connection. SyncFoot, SyncProblem and the hidden status then follow.
- **offline-8** (minor). An open message keeps saying 'needs a connection' after the connection is back.
  - Steps: 1440x900 EN and 390x844 TR. Offline, open 'Contract draft v3' whose text is not on the device. Go online, wait 6 s without touching anything. The same after a 503 minute.
  - Fix: apps/client/src/features/mail/MessageReader.tsx useMessage (retry at :668): when state is error with reason 'offline' or 'unavailable' and the sync health goes from offline or server_unavailable to ok or syncing (useSyncHealth / useOffline), call retry() once.
- **live-10** (major). A change of the network while a message opens leaves "The text is not on this device" with a manual retry, although the app is online again at once.
  - Steps: Open a message and change the network in the same moment (ERR_NETWORK_CHANGED).
  - Fix: Repeat the load by itself once after a short wait, and again when the connection is back; the red text comes only after that. Same place as offline-8.
- **offline-5** (minor). A mail that waits because the mailbox refused the password says 'Sending…' without end.
  - Steps: 390x844 EN and 1440x900 TR. Send a message; the provider refuses the mailbox sign-in. The mailbox becomes 'Sign-in needed' and the server answers the send as still being retried, which is what docs/architecture/sync.md describes: the job goes back unrun and the send keeps its attempts. Wait.
  - Fix: apps/client/src/features/mail/OutgoingBar.tsx:35 phaseOf: read listAccounts beside listDrafts and give a phase 'signIn' when the draft's account is auth_required and the draft is not held. Add the text mail.outgoing.signIn in en.json and tr.json: 'Waits until you sign in to this mailbox again.' / 'Bu posta kutusunda yeniden oturum açılınca gönderilir.' Keep Undo while the draft is still pending_send.
- **offline-4** (minor). After a reload without connection, snoozed mail is back in the inbox and Snoozed is empty.
  - Steps: 1440x900 TR and 390x844 EN. Online: snooze 'Marangoz teklifi geldi' until tomorrow (it leaves the inbox, Snoozed shows 1). Go offline, reload the page. Look at All Inbox, then at Snoozed.
  - Fix: apps/client/src/features/reminders/Reminders.tsx, useReminders read() (after setReminders(r)): save the live reminders in the encrypted local store (setSetting or a small table) and load them before the first server answer as the initial `reminders`. hiddenBySnooze and the Snoozed list then work offline. Wipe them with the profile.
- **offline-6** (minor). The red line about a failed snooze never goes away and contradicts the offline notice above it.
  - Steps: 390x844 EN or 1440x900 TR. Snooze a message offline, go back to the list, go online again, let new mail arrive, archive something, open Snoozed.
  - Fix: apps/client/src/features/reminders/Reminders.tsx: move the failure into the closable notice proposed for offline-3, so the next action replaces it. Otherwise clear `failed` when another action begins and add a dismiss button in ReminderProblem. Name the action and the reason in reminders.actionFailed, for example 'Not snoozed. Snoozing needs a connection.'
- **offline-9** (minor). A message whose text could not be shown is marked as read.
  - Steps: 1440x900 TR (offline) and TR/EN (503), setting 'Mark it as read' (default). Open an unread message whose text is not on the device. Or archive one, so that the next unread message opens by itself, and wait 3 s.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1176-1183: start the mark-read timer only when the reader reports that the body is shown. Pass an onShown callback from MessageReader's 'ready' state and add it to the effect's conditions. A loading or failed body then leaves the message unread.
- **thread-14** (minor). 'Try again' on a message that did not load throws the focus to the list heading.
  - Steps: 1440x900, light, EN. Open the message whose text fails, focus 'Try again', press Enter; the text loads.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:501: in the onClick call onRetry() and then document.getElementById('reader-subject')?.focus(), as line 457 does for unsubscribe. For an expanded thread message focus its own card instead.

The same defects were also reported as recheck-4, thread-15.

## P22.35 — A conversation can be read and answered in place

- **thread-3** (major). After J or K no key scrolls the message, and the reading pane is 36 Tabs away.
  - Steps: 1440x900, light, EN. Load the app, press J until the 500-line mail is open, then press Space, PageDown, ArrowDown, End. Then press Enter. Then press Tab until the reading pane has the focus.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1374 nav.open: when the current row is already the open message, focus .reader-scroll (line 1636) with preventScroll. For J/K (step, :1268): when the focus is not on a row, focus the new .reader-scroll after it is rendered, through a flag read in an effect, because the element is keyed by message. Check that the focus ring of a script focus after a key press is acceptable there.
- **thread-4** (major). An unread message read inside a conversation stays unread, and its row does not show that it is unread.
  - Steps: 1440x900, light, EN, mark as read on open (default). In the 25-message conversation the last two are unread. Open the newest, then click the collapsed row of message 24 in the reading pane, read it and wait 3 s.
  - Fix: (1) apps/client/src/features/mail/MessageReader.tsx:513 CollapsedMessage: show the unread look (bold, dot, hidden word 'unread') when !message.flags.seen. (2) MessageReader.tsx:758: tell the workspace through a new prop onExpandedUnread(message); in MailWorkspace.tsx:1177 handle it with the same preference and delay, act({kind:'set_read', value:true}, [m], true), once per expansion. The thread rows need a re-read after it (see thread-11).
- **thread-5** (major). A message expanded in the middle of a conversation cannot be answered; Reply goes to another person.
  - Steps: 1440x900, light, EN. Open the newest message of 'Contract for the north hall' (from Marcus), 'Show more messages', expand Priya's message with the two files, press Reply.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:97 MessageMenu: add Reply, Reply all, Forward entries, given by an onAnswer(message, mode) prop passed through MessageReader and ThreadMessage (:710); MailWorkspace.tsx:1638 passes onAnswer={answer}, which already takes any StoredMessage. The composer may need its own message as the anchor for 'under'; check that. For the tools effect the menu must also be there while the body is loading, or only when ready as today.
- **thread-8** (minor). The focus is lost when a collapsed message is expanded.
  - Steps: Seen at 1440, 768 and 390. In a conversation focus a collapsed message with Tab and press Enter.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:558-571: wrap onExpand as unfold() does: flushSync(() => onExpand(id)), then focus the li with data-message-id={id} (give it tabIndex -1, and a name through the sender).
- **thread-9** (minor). An expanded message of a conversation cannot be folded again.
  - Steps: Any size. Expand a message of a conversation, then click its head or look in its menu.
  - Fix: apps/client/src/features/mail/MessageReader.tsx: give ThreadMessage/MessageCard an onCollapse that removes the ID from `expanded` (:758) and show it as a button in the head (:402-418) or an entry of MessageMenu (:106). Focus the collapsed row after it. The opened message itself stays open.
- **thread-10** (minor). With a middle message open, 'Show 21 more messages' stands above it and hides messages after it too.
  - Steps: 1440x900 light TR, also 390 and 768. Open message 13 of the 25-message conversation from the list.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:582-588: draw a button at the start of each run of folded messages, with the count of that run (key by its first ID). Each may still open all of them, so unfold() stays; hand it the first ID of the run for the focus.
- **thread-11** (minor). A new reply that arrives while its conversation is open does not appear there.
  - Steps: 1440x900, light, EN. Keep a message of the 5-message conversation open; a sixth message of the same conversation arrives and the list syncs.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:742-751: take a refreshKey prop and add it to the dependencies; MailWorkspace.tsx:1638 passes refreshKey plus metaKey (both exist, :321 and :417). Nothing else resets: bodies hang on the message ID.
- **thread-7** (minor). Clicking a mail address in a message does not start a message in ToWhom.
  - Steps: 1440x900, light, EN. Open the newest message of the 5-message conversation and click the link office@halelegal.example (mailto with a subject).
  - Fix: apps/client/src/reader/ReaderFrame.tsx:48: for classifyLinkUrl === 'mailto' call an onMailto(url) prop when given, before openExternalLink. MailWorkspace.tsx:1638 passes a handler that parses the address, subject, cc and body with URL/URLSearchParams and calls startComposing({ accountId: open.accountId, initial: {...} }). Ignore every other field (attach, bcc). Nothing is sent.
- **thread-18** (minor). The user's own messages change initials and colour when they are opened.
  - Steps: Seen at 1440, 768 and 390, TR and EN. In a conversation compare a collapsed message of your own with the same one expanded.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:526: compute the real name with parseMailbox(message.envelope?.sender ?? '') (name || address) and pass it to <Avatar>; the shown text stays 'You'.

## P22.36 — The composer says the right thing

- **live-8** (major). The name that recipients see is never asked for: the peer got mail from a bare address in two live runs.
  - Steps: Connect Gmail, write, send; look at From at the receiver.
  - Fix: Ask once, without blocking: on the last onboarding step a field "Name shown to recipients", filled with the name of the ToWhom sign-in when there is one, and in the first composer of a mailbox without a name a quiet line under From with the same field. The setting exists (sender addresses).
- **recheck-1** (minor). A minimized reply opens docked under a different message, as if it answered that one.
  - Steps: 1440x900, light, EN. Open 'Contract draft v3' (Marcus Hale), press R, type 'Fine by me.', press Minimize. Click 'Marangoz teklifi geldi' (Emre Koçak). Click the minimized bar to open the draft. The same bar appears when you simply open another message while a reply is open, because that minimizes the reply.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:448: use 'reply' only when the answered message is the open one: compare open?.messageId with compose.reply?.original.messageId ?? compose.draft?.originalMessageId, else 'window'. Computing it in `frame` rather than in untuck also docks it again when the user returns to the original.
- **recheck-3** (minor). Confirming a scheduled message shows a button 'Send', and the chosen time is gone from the screen.
  - Steps: 1440x900 TR or 390x844 EN and TR. From a work address, write to someone outside its domain, choose 'Next week' in the send times, press Schedule.
  - Fix: apps/client/src/features/mail/Composer.tsx:487 and :513: pass schedule?.sendAt to Review (call at :772). When it is set, label the button mail.compose.schedule.send with the calendarClock icon, and show the existing chosen-time text in the review.
- **recheck-5** (minor). Pressing Send in an untouched new message leaves an empty draft behind, also on the server.
  - Steps: 1440x900, light, EN. New message, type nothing, press Send ('Add at least one recipient.'), close the composer, open Drafts.
  - Fix: apps/client/src/features/mail/Composer.tsx onSend, before save(f) (about :1738): when nothing was changed and it is a new draft (changes.current === 0 && draft === undefined), run checkSendable(inputOf(f)) first and on an error call fail(e) and return. Keep the present order for a changed draft, so that an unfinished address is still kept.
- **recheck-8** (minor). Ctrl+B does nothing in a new message or reply, although the Bold button works.
  - Steps: 1440x900, light, EN. Reply to a message, press Ctrl+B, type a word.
  - Fix: apps/client/src/features/mail/Composer.tsx:745: add onKeyDown to the #composer-body textarea: on Ctrl/Cmd+B, I or U without Alt or Shift, when rich is there and the field is not locked, preventDefault and call rich.onFormat({format, start: selectionStart, end: selectionEnd}), as FormatTools.run does at :297.
- **recheck-9** (minor). The composer shows small attachments as '0.0 MB'.
  - Steps: Any width, here 360x740 TR and EN. Attach a 2 kB and a 90 kB file.
  - Fix: apps/client/src/features/mail/Composer.tsx:360: show formatSize(size, locale) from ./formatSize instead of t('mail.compose.attachments.size', ...), and remove that key from en.json:199 and tr.json:199 if it is unused. Keep megabytes() for the limit warnings.
- **recheck-12** (minor). 'Check before sending' breaks a recipient's address in the middle of a word on a phone.
  - Steps: 390x844, light, EN. From a work address, send to marcus.hale@halelegal.example. The same at 640x900 with selin@arikanmimarlik.example.
  - Fix: apps/client/src/design/css/composer.ts:99: make `.composer-review-list li` `display: inline-block; max-inline-size: 100%`, so an address moves whole to the next line and breaks only when it is longer than the line.
- **offline-13** (minor). Scheduled, offline: a red text about 'Reminders … kept on the server' over a mail that is only on this device.
  - Steps: 390x844 TR and 1440x900 EN. Offline, schedule a mail for tomorrow and open Scheduled.
  - Fix: apps/client/src/features/reminders/ReminderLists.tsx:111 and Rows (ListError): for name === 'scheduled' use a new key reminders.scheduled.loadFailed: 'Messages scheduled on the server could not be loaded. Those waiting on this device are shown.' / 'Sunucudaki zamanlanmış iletiler yüklenemedi. Bu cihazda bekleyenler gösteriliyor.'
- **offline-14** (minor). Composer, offline with a chosen time: advice about a button that is not there, and on the phone a text squeezed into a narrow column.
  - Steps: 390x844 TR, light. Offline, new message, choose 'Yarın' as the time.
  - Fix: apps/client/src/features/mail/Composer.tsx:550: with schedule?.sendAt use a second text, for example 'You are offline. The scheduled message goes to the server when you are back online.' / 'Çevrimdışısınız. Zamanladığınız ileti bağlantı gelince sunucuya iletilir.' In apps/client/src/design/css/narrow.ts (near :43), for the phone width: .composer-notices .notice { flex-wrap: wrap; } and give its .btn-link a full row under the text (flex-basis 100%, max-inline-size none, start aligned with the text). This overrides base.ts:90.
- **live-3** (minor). A sent message stands twice for a moment: "Sending" and "Sent".
  - Steps: Send on a real provider and watch the outgoing card.
  - Fix: One row per message in the outgoing card (apps/client/src/features/mail/OutgoingBar.tsx), keyed by the operation.

The same defects were also reported as offline-12.

## P22.37 — Snooze, sign-in and narrow heads

- **live-1** (major). On the address of one's own server the first sign-in screen says "official ToWhom cloud" until Continue has checked the server.
  - Steps: Open a fresh self-hosted server in a browser that does not know it.
  - Fix: apps/client/src/features/signin/SignInScreen.tsx ServerSummary: `official` is true for an empty address. On the web ask the page's own origin (`GET /v1/capabilities`) when the screen opens, show its name, and show nothing about the cloud before the answer; when it does not answer, show the host.
- **offline-10** (minor). A snooze that has ended stays in Snoozed as 'Snoozed until' a time in the past.
  - Steps: 1440x900 EN and 390x844 TR. Snooze a message with a short time (the invented server shortened it to 8 s). Stay in the app, look at the inbox and at Snoozed after the time is over.
  - Fix: apps/client/src/features/reminders/ReminderLists.tsx, ReminderRows `status`: use 'back' when r.state === 'due' || Date.parse(r.dueAt) <= now.getTime(). Also, in Reminders.tsx, the nextSnoozeEnd timer should call loads.load() besides setTick, so the server's state follows.
- **offline-11** (minor). On a slow server a snooze gives no sign for seconds, and the row stays after 'Snoozed until'.
  - Steps: 1440x900 TR. The server answers after 5 s. Open a message, snooze until tomorrow.
  - Fix: apps/client/src/features/reminders/Reminders.tsx pick(): put the reminders that create() returned into `reminders` with setReminders at once, replacing an earlier pending one of the same message and kind, before onSnoozed and the notice. Then reload in the background.
- **recheck-2** (minor). Rows in Snoozed and Follow-ups are still squeezed: the time breaks over two or three lines (write-10 was fixed only for Scheduled).
  - Steps: 390x844, light, TR. Snooze a message and open Ertelenenler; More > Takip et on another and open Takip edilenler. Also at 1440x900 EN: Snoozed with two entries.
  - Fix: apps/client/src/features/reminders/ReminderLists.tsx, the EntryRow in ReminderRows (key={r.id}): add `below`.
- **recheck-6** (minor). On a Sunday, Snooze and Follow up offer 'Tomorrow' and 'Next week' with the same time.
  - Steps: Device date Sunday 27 December 2026. 390x844 or 1440x900, TR. Open a message and press Ertele, or More > Takip et.
  - Fix: apps/client/src/features/reminders/Reminders.tsx:294: compute the times of PRESETS first and leave out an entry whose time an earlier one already has, as apps/client/src/composer/schedule.ts does.
- **recheck-7** (minor). The notice 'Scheduled for …' stays after that send was cancelled.
  - Steps: 390x844, dark, TR. Schedule a message, go to Zamanlananlar through Kutular (not through the notice), press 'Gönderimi iptal et'.
  - Fix: apps/client/src/features/reminders/Reminders.tsx:223 and :228: call notices.dismissScheduled() in cancelSend and cancelWaiting, and add 'dismissScheduled' to the Pick<MailNotices, ...> of useReminders.
- **recheck-10** (minor). The Turkish list heading is still cut in windows narrower than 1440 px and at the largest text size.
  - Steps: (a) 1100x800, light, TR, sidebar collapsed. (b) 1440x900, TR, text size 'Çok büyük', sidebar open.
  - Fix: (a) apps/client/src/design/css/narrow.ts, inside the max-width 79.9375rem block: `.workspace[data-layout="three"][data-sidebar="closed"] .pane-title { font-size: var(--font-size-lg); }`, the size two panes use, which measured 151 px. (b) apps/client/src/design/css/list.ts, .unified-filter: `flex: 0 100 auto`, so the filter text gives way before the title. Neither was tried.
- **recheck-11** (minor). Ordinary addresses in the message head still break in the middle of a word at 640 px.
  - Steps: 640x900, light, EN (list and reader side by side). Open 'Sergi duvarı ölçüleri ve cuma teslimi' with a date that is not today.
  - Fix: apps/client/src/design/css/reader.ts:69-71: apply the .reader-address and .reader-date rules also to data-layout="two" inside @media (max-width: 47.9375rem), the breakpoint narrow.ts already uses.
- **recheck-13** (minor). Reconnect form: the three steps for a new app password run together in one paragraph.
  - Steps: 390x844, dark, TR. A Gmail mailbox that needs sign-in: press 'Yeniden bağla' in the notice above the list.
  - Fix: apps/client/src/features/mailboxes/ReconnectMailbox.tsx, the <p> under preset.method === 'app_password': for preset.guide === 'gmail' render an <ol className="steps"> with the existing keys onboarding.gmail.steps.open, .name, .copy and .copyHint; other presets keep the <p>.
- **recheck-14** (minor). After a refused Gmail app password on a small phone, the focused password field is below the screen.
  - Steps: 360x740, light, TR. Onboarding > Gmail > app password, enter one, press Enter; the server refuses.
  - Fix: apps/client/src/features/onboarding/SecretField.tsx:25: after focus() call field.current?.scrollIntoView?.({ block: 'nearest' }), in requestAnimationFrame if the layout is not final yet. The move is about 100 px, so the notice at y 580 stays visible. Not tried.
- **live-12** (minor). Phone: the page with the boxes has two vertical scrollers.
  - Steps: 390x844: open Boxes; the page and the tree both scroll.
  - Fix: apps/client/src/design/css/narrow.ts: one scroller, the tree.

## P20.31 — A pause does not cost the first request

- **live-13** (major). After a pause the first request to the server often answers 503.
  - Steps: A signed-in app over real Gmail: 6 of 503 in 8 minutes (envelopes, draft save), each on the first use after about a minute.
  - Fix: backend/bin/worker/src/routing.rs keeps a provider session for 300 s; a session that was closed meanwhile fails the call of the user, and only the next one opens a new session. Repeat a call once on a new session when a reused one fails with a connection-level error, for every call that may be repeated (never `submit`; a draft save only with the same key). Put the code of the adapter (`imap_connection_closed`, `imap_timeout`, ...) in the log line `provider.unavailable`; it holds no address and no content.
