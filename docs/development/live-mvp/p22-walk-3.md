# P22: what the third walk and the fourth live run found

> Last updated: 2026-12-28 — P22.44–P22.47
> Source: four walks of the shipped app over an invented backend at commit 4b9ada8a (a recheck of the second round, a long day with two mailboxes, phone and tablet, careful edge cases), each repeated by a second reader, and a run on a real Gmail account on the same commit (points `live4-*`) · Owner of: the scope of P22.44–P22.47

Earlier rounds: [first](p22-walk.md), [second](p22-walk-2.md). The proposed fix is a proposal: the implementing task checks it in
the code and may choose a better one. Each point needs a test that is red before the fix; where only a real browser can show
it, a Playwright case.

## P22.44 — What is ticked, sent and answered stays what the user meant

- **day-1** (major). Ticks of snoozed messages come back hours later, and the next key acts on them instead of the open message.
  - Steps: 1440x900, dark, English, airy list, All Inbox, two mailboxes (also seen at 1280x720 compact with Undo). 1) Tick three rows (checkbox, Shift+click). 2) Press B, choose 'Later today'. The rows leave and the selection bar goes. 3) Open another message and read it. 4) Let 4 hours pass so the snooze ends. 5) With the other message open ('Weekly report G2'), press #.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1105-1107: in the snoozed.current callback, also drop the snoozed ids from the selection, next to leave(): setSelected((prev) => prev.size === 0 ? prev : new Set([...prev].filter((id) => !ids.includes(id)))). Removing only those ids keeps the ticks of a partly failed bulk snooze. Test: bulk snooze, then undo or let the time pass; no row is ticked and # acts on the open message.
- **day-2** (major). Ctrl+Enter is dropped while the original is still loading, and the next shortcut letters are typed into the reply.
  - Steps: 1440x900, dark, English, airy list. The text of a message takes about 1.5 s per request to arrive. 1) J to the next message, R at once, type 'Tamam, olur.'. 2) Press Ctrl+Enter while the original is still loading. 3) About a second later press J, then E, as after any sent reply.
  - Fix: apps/client/src/features/mail/Composer.tsx:694-697: when submit() runs while `waiting` (and not locked, busy or over), remember the press in state (sendWhenHere) instead of dropping it. While it is set, treat the fields as locked and show 'Sending...', so later letters cannot enter the text. When `waiting` turns false, run onSend() from an effect after the recipients and quote are in the fields, so the normal checks, review and Undo still apply. Clear it on minimize or close. Change mail.compose.waiting (en.json:277, tr.json:277) for that state to say it will be sent as soon as the original is here. The Send button at :724 should take the same press instead of being disabled by `waiting`.
- **day-3** (major). A reply that waits in 'Check before sending' turns into a draft without a word when the user goes on to the next mail.
  - Steps: 1440x900, dark, English, airy list. IMAP mailbox on a domain of its own, so every recipient outside it gets the review. 1) J, R, type a reply, Ctrl+Enter. The review opens. 2) Press J for the next message. 3) Press R to answer that one.
  - Fix: apps/client/src/features/mail/Composer.tsx:731-735: while `min` and status.step === 'review', the bar must say it was not sent, for example 'Not sent yet - check before sending' (EN and TR) beside the subject, with role=status, so it is announced when the review opens inside a minimized composer. apps/client/src/features/mail/MailWorkspace.tsx:347 (startComposing): when the composer it replaces is in review, show a notice 'Not sent, kept in Drafts' with an Open action. The composer handle needs to report the review state, as it does with queued(). The decided minimize behaviour can stay.
- **mobile-1** (major). Back with ticked messages leaves the app instead of ending the selection.
  - Steps: 390x844, Turkish, light, touch. Open the inbox, tap the avatars of three messages (the bar says 'Seçili: 3'), then use the phone's or browser's Back.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx, beside the other layers at :1387-1393: `useBack(selecting, clearSelection);` (both exist at :1253-1254). Add 'ticked messages' to the list in docs/product/ux.md, section Back, and a case in e2e/back.spec.ts.
- **mobile-3** (major). Phone: a reply that was started seems lost; tapping Reply again opens an empty one.
  - Steps: 390x844, Turkish, light. Open 'Sergi duvarı ölçüleri', tap Yanıtla, write 'İkisi de tamam.', use Back (or X), then tap Yanıtla again on the same message.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:363, start of answer(): look in draftList (:760) for the newest draft with `d.originalMessageId === message.messageId && d.answers === mode`; if there is one, `openDraft(d.draftId)` (:793, already waits for the closing save) and return. Drafts have both fields (store/drafts.ts:96-98). Check that localDrafts (:759) is refreshed by the closing save before a quick second tap; otherwise read listDrafts after openDrafts.closed(). Applies to desktop too.
- **recheck-w3-3** (minor). Back with the reconnect form open leaves the app and loses the typed app password.
  - Steps: 390x844, light, TR. A Gmail mailbox needs sign-in: press 'Yeniden bağla' in the notice above the list, type the 16-letter app password, press the browser's Back.
  - Fix: apps/client/src/features/mailboxes/ReconnectMailbox.tsx: call useBack(open && inDialog === undefined && state === 'auth_required' && reconnector != null, close). The hook must stand before the early return at `if (!reconnector || state !== 'auth_required') return null;`, so move turn() and close() above it and use reconnector?.forgetReturn(). Leave the inDialog case out, because Dialog has its own layer. Add the form to 'What counts as open' in docs/product/ux.md:751 and a case to apps/client/e2e/back.spec.ts. Not tried.
- **recheck-w3-1** (minor). Minimizing or closing a reply throws a long message back to its top.
  - Steps: 390x844, 800x900 and 1440x900, light, TR. Open a long message (200 lines; also a conversation of 25). Scroll to the middle (3000 px down) and press Yanıtla (Reply). Then either type a letter and press the browser's Back or Escape, or press the X of the empty composer.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1050: call .focus({ preventScroll: true }). I tried the same effect by patching focus() in the browser: scrollTop stays 3000 at all three widths for Close, Escape and Back, and the focus is still on the subject. A newly opened message starts at its top anyway, because .reader-scroll is keyed by message (line 1727). Add a case to an e2e spec: scroll, reply, then Escape / Back / Close gives the same scrollTop.
- **day-4** (minor). After a search the keyboard cannot reach the results the way the screen says.
  - Steps: 1440x900, dark, English, airy list. 1) Press /, type 'invoice', Enter. Results show. 2) Press J, or the down arrow, or Escape.
  - Fix: apps/client/src/features/mail/MailSearch.tsx:115 (onKeyDown): on ArrowDown in #mail-search-text while `active`, preventDefault and focus the first result row through a new onIntoResults prop. MailWorkspace.tsx passes it and focuses the first '.inbox-row' of the list; J, K and O work from there. The hint at MailWorkspace.tsx:1549 then needs to be true as well: either leave it out while the search field has the focus, or move the focus to the first result when Enter ran the search and results are there.

## P22.45 — A sent message is in Sent at once

Critical path: [sync-send.md](../../../.claude/rules/sync-send.md). Exactly one submission stays the first rule.

- **live4-2** (major). A sent message stands in Sent only about 20 s after "Sent".
  - Steps: Real Gmail: send, open Sent at once. The card says "Sent" after 20.7 s, the row is there after 40.6 s.
  - Fix: When a send ends, ask for a sync round of that mailbox at once (the worker has just talked to the provider) and send the change over the live channel; until the copy of the provider is there, Sent may show the message from the device, marked as such, and never twice.
- **live4-5** (minor). Sending takes 11 to 14 s after the time to undo.
  - Steps: Real Gmail, a short text without a file.
  - Fix: Measure the parts first (draft save, submission, removal of the draft); do what may wait after "Sent" was said.
- **live4-6** (minor). A request that is given up costs a new sign-in at the provider.
  - Steps: Go through messages quickly with J on a slow line.
  - Fix: A short read that has begun is finished in the background and its answer dropped, so that the connection stays; long streams are cut as today (P20.36). backend/bin/worker/src/routing.rs.

## P22.46 — Writing on a small phone and with the largest text

- **mobile-2** (major). With the keyboard open, the notice of an earlier send takes the space of the message being written.
  - Steps: 360x640, English, dark (also 390x844 Turkish light). (a) Send a message, tap New message straight away, and let the keyboard open (viewport 360x340). (b) Offline: send two messages, then New message with the keyboard open. (c) Schedule a message, then New message with the keyboard open and type a letter in To.
  - Fix: (1) apps/client/src/design/css/composer.ts:29 .composer-scroll: `min-block-size: 4.5rem` instead of 0 (the notices in the foot already scroll and give way); tried, gives 72 px at 360x340. (2) apps/client/src/design/css/narrow.ts: `@media (max-width: 39.9375rem) and (max-height: 28rem)`: with a .composer on screen hide .outgoing-hint, .outgoing-about and every .outgoing-list > li after the first, so state and Undo remain; tried, visible height at 390x420 grew from 49 to 138 px. On iOS media queries do not see the keyboard: use the --keyboard state there (app/keyboardInset.ts). (3) For (c), in the same block put .mail-notice-actions under one line of ellipsized text (workspace.ts:87-89).
- **mobile-4** (minor). Small phone turned sideways with the keyboard open: the text being written is not visible at all.
  - Steps: 360x640, English, dark. New message, write some lines, turn the phone (width 640 or 740) with the keyboard open (viewport height 170), and go on typing.
  - Fix: With .composer-scroll min-block-size from mobile-2, add in apps/client/src/design/css/composer.ts near :87 `@media (max-height: 20rem) and (min-width: 40rem) { .composer-format { display: none; } .composer-actions { padding-block: 0.25rem; } }`, so the bar is one row. Tried: 72 px of text visible at 640x170 (the bar loses a few px at the bottom), 81 px at 844x190.
- **mobile-14** (minor). Largest text on a small phone: with a send time chosen, the message can no longer be written; the head also jumps at each autosave.
  - Steps: 360x640, Turkish, light, text size 200%. (a) New message with text, schedule button > Yarın, then open the keyboard (360x340) and tap the text. (b) New message, write until the draft is saved.
  - Fix: (a) solved by `min-block-size: 4.5rem` on .composer-scroll (apps/client/src/design/css/composer.ts:29, see mobile-2); tried, the typed line is visible above the note. (b) composer.ts, beside :118: `.workspace[data-layout="one"] .composer-head h2 { flex: 1 1 4rem; min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; }`; tried, head stays 57 px and Send stays at 189..352 (the title is then shortened at 200%).
- **mobile-13** (minor). Largest text on a small phone: Undo of a send is below the edge of its notice.
  - Steps: 360x640, Turkish, light, text size 200%. Write a message, Gönder, confirm.
  - Fix: apps/client/src/design/css/workspace.ts:65: `max-block-size: min(40dvh * var(--text-scale), 70dvh)` instead of 40dvh (inside min() a calc is not needed). Tried: card 314..632, Geri al at 580..624, visible. Together with the low-height rule of mobile-2 so that it does not grow over an open keyboard.
- **mobile-11** (minor). Largest text, Turkish: 'Gelecek hafta' in the snooze and schedule menus is written one letter under the other, and the schedule menu leaves the screen.
  - Steps: Text size 200%, Turkish, light. (a) 820x1180: open a message > snooze. (b) 360x640: the same, and the schedule button of a new message. (c) 820x1180: new message > arrow beside Gönder.
  - Fix: apps/client/src/design/css/base.ts:117: `.menu-item:has(> .menu-detail) { flex-wrap: wrap; }` and `.menu-detail { margin-inline-start: auto; }`; apps/client/src/design/css/composer.ts:88: `.btn-split { position: relative; } .btn-split > .menu-layer { position: static; }`, so the menu starts at the Send button. Tried without the margin: names whole, menu 340..724 on 820 px.
- **mobile-9** (minor). Recipient suggestions: the arrow keys mark a person who is out of sight.
  - Steps: 390x420 (keyboard open) Turkish light, or a low window with a hardware keyboard. New message, type 'a' in To, press ArrowDown four times.
  - Fix: apps/client/src/features/mail/RecipientField.tsx after :87: `useEffect(() => { if (open && at >= 0) document.getElementById(`${listId}-${at}`)?.scrollIntoView({ block: 'nearest' }); }, [open, at, listId]);` (nearest scrolls both the list and .composer-scroll). In tests jsdom has no scrollIntoView: call it with `?.()`.
- **mobile-10** (minor). 360 px: an ordinary address breaks before its last letter in a conversation and in the suggestions.
  - Steps: 360x640, English, dark. (a) Open a conversation and open an older message in it. (b) New message, type 'mar' or 'a' in To.
  - Fix: Tried, both addresses then stand on one line: (a) apps/client/src/design/css/reader.ts after :87: `.workspace[data-layout="one"] .reader-head:has(.reader-own) .reader-to { margin-inline-end: -6rem; }` (that line lies under the two buttons, not beside them; check it with a sender address of two lines); (b) apps/client/src/design/css/composer.ts:64: `.workspace[data-layout="one"] .recipient-suggestions { inset-inline: 0; }`.
- **mobile-8** (minor). Search filters: the Search button is cut or hidden although the screen below is empty.
  - Steps: Search > filter icon. 390x844 Turkish light; also 820x1180 and 1180x820.
  - Fix: apps/client/src/design/css/search.ts:19: add `.mail-search-done { position: sticky; inset-block-end: -0.25rem; z-index: 1; }`. Tried on all three sizes: the whole button is always visible at the lower edge of the panel.
- **mobile-12** (minor). Largest text on a 1180 px tablet: the search button is gone from the sidebar.
  - Steps: 1180x820, Turkish, light, text size 200%. Look at the head of the sidebar.
  - Fix: apps/client/src/design/css/auth.ts:5 .wordmark, or a rule `.sidebar-head > .wordmark` in workspace.ts:30: `min-inline-size: 0; overflow: hidden; text-overflow: ellipsis;`. Tried: search at 164..212, name shown as 'To...'.
- **mobile-15** (minor). Largest text on a small phone: the big headings of the Gmail steps break inside a word.
  - Steps: 360x640, Turkish, light, text size 200%. Providers > Gmail, enter an address, Devam.
  - Fix: apps/client/src/design/css/onboarding.ts:75 and auth.ts:47: `font-size: min(calc(var(--font-size-3xl) * 0.867), 11vw)`. I tried 12.5vw and it is still too large (both words still break); 11vw is calculated, not tried. For the theme cards: `.choice-cards { grid-template-columns: repeat(auto-fit, minmax(min(calc(6rem * var(--text-scale)), 100%), 1fr)); }` in settings.ts:74, not tried.
- **mobile-6** (minor). Settings of one mailbox: at its end the page scrolls on into an empty strip.
  - Steps: 360x640, Turkish light or English dark. Boxes > Settings > Accounts > Manage, then drag up to the end of the page.
  - Fix: apps/client/src/design/css/settings.ts:17: add `position: relative;` to .settings-content. Tried: document 640/640, scrollY 0.
- **mobile-7** (minor). After Back from Settings, a tooltip 'Settings Ctrl+,' stays on a touch screen.
  - Steps: 390x844, 360x640, 820x1180 or 1180x820, touch only. Boxes > gear, then Back to the mail.
  - Fix: apps/client/src/design/controls/IconButton.tsx:49: `onFocus={(e) => { if (e.target.matches(':focus-visible')) soon(); }}`. Keyboard users keep the tooltip. On jsdom check that the selector is supported in the unit tests.

## P22.47 — Small truths

- **edges-3** (minor). The new signature is lost when the composer closes soon after From was changed, and the mail goes without one.
  - Steps: 1440x900, light, Turkish, signatures as in edges-1. New message, type everything, change From to the second mailbox: 'EV-IMZASI' shows. Within about a second open Settings, come back and send.
  - Fix: apps/client/src/features/mail/Composer.tsx:1163-1168: when the loaded signature is not empty and the draft was already touched, count it as a change: `if (n && changes.current > 0) changed();` after setSignature. An untouched composer still makes no draft.
- **edges-2** (minor). Sign out says a scheduled mail and a saved draft 'exist only here and will be lost', which is not true.
  - Steps: 1440x900, light, Turkish. (a) Write a mail, choose Yarın 08:00, press Zamanla, wait until the server has accepted it (POST .../send with send_at was answered), then Ayarlar > Oturumu kapat. (b) Separately: write a draft, wait until it is saved in the mailbox (POST /v1/drafts was answered), close it, then Oturumu kapat.
  - Fix: apps/client/src/app/mailRuntimes.ts:154-164 (unsentWork): count a draft only when the provider lacks it, with the test onlyInThisPage already uses at :171 (d.raw !== undefined || d.provider?.conflict || providerSaveDue(d)). Leave out of sends and waiting a row with status 'sending', an operationId and a sendAt in the future (scheduledLater in src/store/drafts.ts). Leave AccountSettings.tsx:207 alone.
- **edges-4** (minor). After the app lock or an ended session the open message and the text being written are gone from the screen, without a word.
  - Steps: 1440x900, light, Turkish. Turn on the app lock (1 dk), open a message, press Yanıtla and write. Stay idle until it locks, enter the right code. The same happens when the server ends the session while writing and the user signs in again.
  - Fix: Smallest: keep the ID of the draft that was open when the mail area unmounts above the gate (a ref in SignedInView, around apps/client/src/features/signin/SignedInView.tsx:122, handed through mail(shell) to apps/client/src/features/mail/SignedInMail.tsx) and open that draft on the next mount, which also takes the focus. For the ended session either the same, or change signin.expired.note (src/i18n/locales/tr.json:16, en.json:16) to say that the text is in Drafts.
- **edges-10** (minor). An encrypted mail opens as an empty page without an explanation.
  - Steps: Open a PGP-encrypted mail (parts application/pgp-encrypted and encrypted.asc), any width; here 1440x900, light, Turkish.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:509-516: when the body text is empty and an attachment has the type application/pgp-encrypted or application/pkcs7-mime (or .p7m), show one line, for example 'Bu ileti şifreli; ToWhom içeriğini gösteremez.' / 'This message is encrypted; ToWhom cannot show its content.', with a new key in tr.json and en.json. Nothing for a plain empty mail.
- **edges-6** (minor). Reply all to many people: the place to write is out of view.
  - Steps: Open a mail with 25 recipients in To and 15 in Cc, press Tümünü yanıtla. 1440x900 and 390x844, light, Turkish.
  - Fix: apps/client/src/design/css/composer.ts, the `.chips` rule: add `max-block-size: 8.5rem; overflow-y: auto;` so To and Cc scroll on their own. The suggestion list is not inside .chips (it is positioned on .composer-row), so it is not cut; check that and the focus outline of a chip.
- **edges-7** (minor). Settings: the keyboard focus is lost after almost every action.
  - Steps: Keyboard only, 1440x900. Press Space on a switch in Bildirimler, on the working hours switch or on the usage counts switch; Enter on İmzayı kaydet; save, turn off or cancel the app lock; sign out another device; press Verilerimi indir.
  - Fix: apps/client/src/features/settings/parts.tsx:71: keep `disabled` only for on === null; while busy give the Switch `aria-disabled` and ignore onChange. Same for the buttons: aria-disabled plus an early return while saving at SignatureSettings.tsx:89 (also when nothing changed after the save), WorkingHours.tsx:97, AccountData.tsx:212 and DeviceSecurity.tsx:46. In AppLockSettings (src/features/security/DeviceSecurity.tsx:108-172) focus the button in the row (turn on or change) after save, cancel and turn off.
- **edges-5** (minor). Shortcut list: pressing 'Değiştir' makes all rows jump, and the prompt can end up out of view.
  - Steps: 1440x900, light, Turkish. Ayarlar > Okuma ve yazma > Kısayolları değiştir. Scroll to the last row, 'Geçerli iletiyi seç ya da seçimi kaldır', and press its Değiştir.
  - Fix: apps/client/src/design/css/workspace.ts:104: add `white-space: nowrap` to `.shortcut-settings-table .shortcut-actions` (narrow.ts:87 stacks its buttons by its own rule on phones). Only the recording row can then grow, by one line; scroll it into view with block 'nearest' when recording starts (src/features/commands/ShortcutSettings.tsx, onClick of the record button).
- **edges-8** (minor). Tooltips of the composer's bottom bar are cut off at the window edge.
  - Steps: 1440x900, light, Turkish. New message, put the mouse on Italic, the list button or the paper clip.
  - Fix: apps/client/src/design/controls/IconButton.tsx:7: add `up: 'tooltip tooltip-up'` to TOOLTIP. Then use tooltip="up" in apps/client/src/features/mail/Composer.tsx:348, 363, 452 and 479, and tooltip="up-end" at 841 (delete).
- **edges-11** (minor). Wrong input for a server or alias address gets the browser's own bubble, in the browser's language.
  - Steps: App in Turkish, browser interface in English, 1440x900. Ayarlar > Sunucu: type 'bozuk adres' and press Enter. Or Ayarlar > Hesaplar > Yönet > Takma ad adresi: type 'yanlış adres' and press Enter.
  - Fix: Add `noValidate` to the form in apps/client/src/features/settings/ServerSettings.tsx (className "settings-server field") and at apps/client/src/features/settings/SenderAliases.tsx:139. The existing error paths then show their own messages; check that an address without '@' ends as 'invalid' there.
- **edges-12** (minor). The chosen value '3 saniye sonra okundu olarak işaretle' is cut in its field.
  - Steps: 1440x900, normal text size, Turkish. Ayarlar > Okuma ve yazma, set 'Bir iletiyi açtığımda' to the second choice.
  - Fix: apps/client/src/design/css/settings.ts:45: after `.settings-row-control > .input { inline-size: 14rem; }` add `.settings-row-control > select.input { inline-size: auto; min-inline-size: 14rem; max-inline-size: 100%; }`. The phone rule at narrow.ts:101 still wins.
- **edges-13** (minor). On a public computer the signature page says 'Bu cihazda saklanır'.
  - Steps: Sign in with 'Bu ortak ya da herkese açık bir bilgisayar' ticked, open Ayarlar > İmza. 1440x900, light, Turkish.
  - Fix: Smallest: drop the sentence 'Bu cihazda saklanır.' / 'Saved on this device.' from mail.compose.signature.hint (apps/client/src/i18n/locales/tr.json:315, en.json:315), which makes it right in both modes. If the sentence is to stay for normal sessions, pass publicComputer to SignatureSettings.tsx as DeviceSecurity gets it and use a second key: 'Oturumu kapatana kadar saklanır.'
- **recheck-w3-2** (minor). The Turkish list heading is still cut at larger text sizes (recheck-10 b is not gone).
  - Steps: 1440x900, light, TR, three mailboxes, sidebar open. Settings > Appearance > text size 'Büyük' (1.2) or 'Çok büyük' (1.5). Look at the head of the inbox.
  - Fix: apps/client/src/design/css/list.ts:14: change `flex: 0 1000 auto` to `flex: 0 1000000 auto`. Tried: the heading box then equals its text exactly at 1.2 and 1.5, and a long title can still shrink once the filter has nothing left to give. In apps/client/e2e/narrow-heads.spec.ts:100 compare a Range's getBoundingClientRect().width with the element's width instead of scrollWidth - clientWidth, and add textScale 1.2 at 1440.
- **recheck-w3-4** (minor). An unread message folded into 'Show more messages' gives no sign inside the conversation.
  - Steps: 1440x900 light TR, also 390x844 dark TR. A conversation of 25 messages whose message 23 is unread. Open the newest one (25) from the list.
  - Fix: apps/client/src/features/mail/MessageReader.tsx:574, foldedMessages: fold only read messages, `thread.slice(1, -2).filter((m) => m.flags.seen).map((m) => m.messageId).filter(...)`. An unread one then has its row with the dot, keeps it after it is read (the `seen` set, line 598), and the runs on both sides get their own buttons, which the code already supports. No new text is needed. Update the sentence in docs/product/ux.md:538-540 and add a case to apps/client/tests/reader-thread-view.test.tsx. Not tried.
- **live4-3** (minor). Nested quote levels are lost in a plain-text answer.
  - Steps: Answer a message that itself quotes with `>>`: every level becomes one `>`.
  - Fix: The plain-text quote of the composer keeps the levels: one `>` more for each `blockquote` or for a line that already starts with `>`.
- **live4-4** (minor). Reading with J and K draws the thick focus frame around the whole reading pane.
  - Steps: 1440x900: J, then look at the pane.
  - Fix: Keep the frame for Tab. A focus that J, K or O set shows no frame of the pane, because the row beside it already shows where the user is (apps/client/src/design/css/reader.ts).
