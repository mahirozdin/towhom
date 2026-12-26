# P22: what four walks of the finished screens found

> Last updated: 2026-12-26 — P22.15–P22.21
> Source: four walks of the shipped app over an invented backend at commit 2759f50e (daily triage, writing, first sign-in and settings, phone), each repeated and checked by a second reader · Owner of: the scope of P22.15–P22.21

The screens follow the [design specification](p22-design.md); this file lists what was wrong in use. Every point was repeated by
the second reader. The proposed fix is a proposal: the implementing task checks it in the code and may choose a better one. Each
point needs a test that is red before the fix; where only a picture or a real browser can show it, a Playwright case.

## P22.15 — What is typed never acts on mail and never sends by accident

Decision for write-1: open the composer at once and let the quoted text follow, so that no letter is lost; until its text field has the focus, single-key shortcuts are off. Decision for write-6: a scheduled send closes the composer like any other send, with a notice "Scheduled for {time}" that leads to Scheduled.

- **write-1** (major). Typing right after Reply is lost and runs as shortcuts: the message gets archived.
  - Steps: 1440x900, light, EN. Open 'Contract draft v3' and wait 2 s. Click Reply (or press R) and type 'Everything is fine' at normal speed (110 ms per key). Same in TR with R and then 'Evet, tamam' at 70 ms. On a 390 px viewport with a keyboard, 'Selin merhaba' starred the message and left 'elin merhaba'.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:347 answer(): keep an 'answering' state from the call until startComposing, setUnanswered or a newer paneTurn. While it is set, pass no handlers to useWorkspaceCommands (:1292) and show the pressed reply button (:1532-1534) as busy. Better if cheap: open the composer as soon as getParticipants answered (replyContext.ts:44) and let the quoted text follow, so the letters are kept too.
- **write-2** (major). Enter in the Subject field sends the message.
  - Steps: Both viewports, TR. Write a message with a recipient, put the cursor in Subject, press Enter.
  - Fix: apps/client/src/features/mail/Composer.tsx:688: onKeyDown on #composer-subject. For Enter without Ctrl/Meta and not while composing (IME): preventDefault and move the focus to the text (textarea, or rich.handle.current.focus()).
- **write-3** (major). A chosen send time is announced as fact, then silently dropped when the composer is closed.
  - Steps: Both viewports, EN. Write a message, arrow beside Send, 'Next week'. The notice says 'Will be sent on Monday, December 28, 2026 at 8:00 AM'. Close with X. Open the draft from Drafts.
  - Fix: Smallest: a new text for the notice only, apps/client/src/features/mail/Composer.tsx:534, for example 'Not scheduled yet. Press Schedule to send it on {time}.' / 'Henüz zamanlanmadı. {time} için Zamanla'ya basın.' in en.json and tr.json. Keep time.sends for the dialog (:443). Storing the time with the draft is not needed for this.
- **write-6** (major). After scheduling, the composer keeps saying 'waiting for sync' although the server has the message.
  - Steps: Both viewports, TR. Send later, 'Gelecek hafta', 'Zamanla'. Wait 12 s without closing.
  - Fix: Smallest: close the composer when a send is scheduled, as for any other send. In apps/client/src/features/mail/MailWorkspace.tsx sendQueued, drop `if (d.sendAt) return;` and show a notice 'Scheduled for {time}' with a way to the Scheduled list, whose Cancel works in both states. If it must stay open: update the notice at Composer.tsx:521 when the draft is no longer pending_send, and cancel through the backend operation in onCancelSend (:1626).

## P22.16 — A large attachment: Send says what it does, and the time to undo starts after the save

The hold must never start before the message is stored, and never be shorter than the setting. A send that was interrupted between the two writes must stay safe: not sent twice, not lost.

- **write-4** (major). With a large attachment Send looks frozen, and the time to undo is used up before Undo is shown.
  - Steps: 1440x900, light, EN. Attach a file of 8 MB (also tried 2 and 24 MB), press Send.
  - Fix: (1) apps/client/src/features/mail/Composer.tsx:634: while status is saving with send, show 'Sending…' or a spinner on the button and a notice in the live region. (2) apps/client/src/store/localStore.ts:1233: count the hold from the end of the write. The deadline is sealed in the same large blob, so either store it in a small value of its own after replaceDraft, or do not write the unchanged file bytes again when only the status changes.

## P22.17 — Undo and the keys always mean the last action

Builds on P22.13 and P22.14 (the same file). Decision for triage-1: the complete fix (a notice "Snoozed until ..." whose Undo and `Z` take the snooze back), for follow-ups as well. Decision for triage-3: J, K and O work in the lists of entries (Snoozed, Scheduled, Follow-ups, Drafts, Not sent); if that proves large, hide the hint and say so.

- **triage-1** (major). After a snooze, Z and the notice's Undo take back an older action, and the snooze itself is not confirmed.
  - Steps: 1440x900, light, EN (the same in TR). J opens the first message, E archives it. On the next message press B, ArrowDown, Enter (Tomorrow). Then press Z.
  - Fix: Minimum: in apps/client/src/features/mail/MailWorkspace.tsx:991 (the snoozed.current callback) also clear the previous undo. Add a small method to apps/client/src/features/shell/useMailNotices.ts that sets last.current = null, setUndoable(null) and setAction(null), as draftDeleted does at :88-94. That also covers mail.undo at MailWorkspace.tsx:1247. Complete fix: keep the reminder ids that create() returns in apps/client/src/features/reminders/Reminders.tsx pick() (:178), show a 'Snoozed until ...' notice there, and let its Undo and Z call source.cancel(id).
- **triage-2** (minor). Delete inside Trash and Archive inside Archive change nothing but report success and close the message.
  - Steps: 1100x800, light, TR. Delete a message in the inbox, open the account's Çöp Kutusu, J, then #. In the same way: archive a message, open Arşiv, J, then E.
  - Fix: In act() (apps/client/src/features/mail/MailWorkspace.tsx, targets filter near :1000) drop the targets for which archive or trash changes nothing, using the applyIntent comparison moveTargets already does (apps/client/src/features/mail/mailActions.ts:239-249). Offer Archive and Delete in MailActions.tsx and 'mail.archive'/'mail.trash' (MailWorkspace.tsx:1233-1234) only when at least one target would change.
- **triage-3** (minor). J, K and O do nothing in the Snoozed list while the empty reader says 'J / K to move, O to open'.
  - Steps: 1440x900, light, EN. Snooze two messages, open Snoozed, press J, K, O. Then click the first row and press J.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:1538: show the hint only when entry === null (`entry !== null || emptyHint === '' ? null : emptyHint`). Making J/K work in the entry lists is a separate, larger change.
- **triage-4** (minor). Shift+click on a second checkbox does not select the rows between.
  - Steps: 1440x900, dark, TR. Tick the 2nd row, then Shift+click the checkbox of the 6th row.
  - Fix: Pass shiftKey from the checkbox click in apps/client/src/features/mail/InboxRow.tsx:70 (type at :37, InboxList.tsx:53). In toggleSelected (apps/client/src/features/mail/MailWorkspace.tsx:954) keep the last toggled id in a ref and, with Shift, tick every non-remoteOnly row between the two in rows.current.
- **triage-9** (minor). A collapsed sidebar is open again after every reload.
  - Steps: 1100x800, light, EN. Collapse the sidebar, reload the page.
  - Fix: apps/client/src/features/mail/MailWorkspace.tsx:378: store the choice as a device setting (for example 'sidebar.collapsed') in the way of tree.open_accounts (:255, read at :612, written at :623), written from the toggle at :1339.
- **triage-8** (minor). With the sidebar collapsed the Turkish list heading and the account filter are both cut at 1440 px.
  - Steps: 1440x900, light, TR, more than one account. Collapse the sidebar with the menu icon.
  - Fix: Hide .unified-filter-text while the sidebar is collapsed too, with the same two rules as apps/client/src/design/css/narrow.ts:18-19, scoped to the workspace's collapsed state (its data-sidebar attribute) in apps/client/src/design/css/list.ts:14. The accessible name stays in the visually hidden span.
- **triage-7** (minor). The focus frame around the message subject is cut off at the top after Escape closes the composer.
  - Steps: 1100x800, light, EN, sidebar collapsed. With a message open press C, then Escape.
  - Fix: apps/client/src/design/css/reader.ts:22: use a non-positive offset for the h2 (for example outline-offset: -2px, as .pane-title does at list.ts:11), and keep 0.25rem for .reader-panel.

The same defects were also reported as write-15.

## P22.18 — The composer in daily use

Also: on a phone the Send button touches the top edge of the screen; it gets the same distance to the edge as the other controls of a head.

- **phone-1** (major). At 360 px the Send button drops to a second row on the left as soon as the draft is saved.
  - Steps: 1. Phone 360x740, normal text size, Turkish or English. 2. New message, add a recipient, type a word. 3. Wait about a second until 'Taslak kaydedildi' / 'Draft saved' appears. The same happens at 390x844 with text size Large.
  - Fix: apps/client/src/design/css/composer.ts:106 (phone rules): show only the check mark there, `.workspace[data-layout="one"] .composer-hint { flex: none; inline-size: 1rem; overflow: hidden; }`; the role=status text stays for screen readers. Add title={t(shortState)} at apps/client/src/features/mail/Composer.tsx:669, because the hint can also mean 'on this device only'. Tried by injection at 360 px in TR and EN: Send stays at the top right (fix-tr-3head.png, fix-en-3head.png). Not tried with Large text.
- **write-5** (minor). Reply all puts the user's own address into To.
  - Steps: Both viewports, EN. Open a message addressed to deniz@kuzeyatolye.example, Reply all.
  - Fix: apps/client/src/features/mail/Composer.tsx:1009 and the ownAddresses effect above it: also add the addresses of fromLists.get(accountId) (source account or verified) to `own`, and recompute the prefill as that effect already does while the user has not edited it.
- **write-7** (minor). A reply that is undone or reopened comes back as 'New message' with the whole quote inside the text.
  - Steps: Both viewports, TR. Reply, type, Send, 'Geri al'. Or close the reply and open it from Taslaklar.
  - Fix: Keep the reply mode with the local draft (or hand `compose.reply?.mode` from the queued send to openDraft). Use it in MailWorkspace.tsx openDraft (:748: `under`, focus in the text) and in Composer.tsx:1489 (`mode={reply?.mode ?? draft mode ?? 'new'}`). Folding the quote again can stay out.
- **write-8** (minor). A forwarded message shows a machine date in the text the recipient gets.
  - Steps: Any viewport, TR or EN. Forward a message and open 'İletilen ileti'.
  - Fix: apps/client/src/composer/reply.ts quotedHistory: use a formatted date in the forward head instead of o.receivedAt. Composer.tsx already computes `date` for the attribution; pass it in QuoteLabels, for example as `when`.
- **write-9** (minor). Files added to a long message give no sign that they were attached.
  - Steps: Both viewports, TR. Write a text longer than the window, attach two files.
  - Fix: apps/client/src/features/mail/Composer.tsx:1531 (onAdd): after setAttachments(next), scroll the new card into view (scrollIntoView with block 'nearest' on .composer-attachments), without moving the focus.
- **write-10** (minor). Rows in Scheduled are squeezed: address cut and time broken over three lines.
  - Steps: Both viewports, TR. Schedule a message and open 'Zamanlananlar'.
  - Fix: apps/client/src/features/reminders/ReminderLists.tsx ScheduledRows: pass `below` to both EntryRow elements (waiting and sends).
- **write-11** (minor). Keyboard focus is lost after a refused Send and after 'Keep' in Not sent.
  - Steps: 1440x900, EN. (a) Recipient 'half@', Tab to Send, Enter. (b) Not sent, Dismiss, Keep (seen on 390 px in TR too).
  - Fix: (a) apps/client/src/features/mail/Composer.tsx:634: use aria-disabled instead of disabled while busy (submit() already ignores a second press), or focus the field with the wrong address when the status becomes error. (b) apps/client/src/features/mail/UnsentList.tsx: when `asking` is ended by Keep or Escape, focus the row's [data-action="dismiss-send"] again.
- **write-12** (minor). Bold, Italic and the lists do not show that they are on.
  - Steps: 1440x900, TR. Select text, press Bold, move the pointer away.
  - Fix: apps/client/src/features/mail/RichEditor.tsx: report the active formats on selection change (from the Lexical selection). Composer.tsx:286: pass `pressed={active.has(format)}` to the format buttons.
- **write-16** (minor). A draft without a recipient shows the initials 'AY', as if a person were meant.
  - Steps: 1440x900, TR. Save a draft without a recipient and open Taslaklar.
  - Fix: apps/client/src/features/mail/EntryRow.tsx: an optional prop (for example `nobody`) that shows a neutral icon instead of <Avatar name>. Set it in DraftsView.tsx, UnsentList.tsx and ReminderLists.tsx where mail.drafts.noRecipient is used.

## P22.19 — First sign-in and settings say what happened

- **start-1** (major). Other (IMAP): a refused password shows no visible message, because the error is far above the button.
  - Steps: Onboarding > Diğer (IMAP/JMAP) > bilgi@kiyidernegi.example > servers filled in > type the password, tick the confirmation, press Enter or 'Posta kutusunu bağla'; the server refuses (400). 1440x900 light TR and 390x844 dark TR.
  - Fix: Move <Problem busy={busy} /> from the first panel to the top of the last panel, directly above <SecretField id="other-secret">: apps/client/src/features/onboarding/OtherGuide.tsx (the line after <form className="onboarding-form"><div className="panel">, to the panel after <StorageNote preset="other" />).
- **start-2** (minor). Step 4 says 'Gelen kutunuz geliyor' although the provider refused the password.
  - Steps: Gmail > app password > 'Posta kutusunu bağla'. The server accepts the request, then the provider refuses the sign-in (state auth_required). Same at 1440 TR, 390 TR and 768 EN.
  - Fix: In apps/client/src/features/onboarding/Onboarding.tsx, FirstInbox <Screen title=... lead=...>: for state 'auth_required' (and 'disabled') use a new title such as 'Posta kutusu bağlanamadı' / 'The mailbox could not be connected' and no lead (EN+TR keys). Making Reconnect the primary button needs a change of the specification.
- **start-3** (minor). Empty or wrong fields: the focus does not go to the field, and on long forms the error is off screen.
  - Steps: 390x844 dark TR. (a) Diğer > settings by hand > press 'Posta kutusunu bağla' with everything empty. (b) iCloud > type only the address, press Enter. The focus also stays on the button after an empty submit in the Gmail, Outlook and new-password forms at every width.
  - Fix: After a failed local check focus the first [aria-invalid="true"] of the form (focus also scrolls to it). One small shared effect or helper in apps/client/src/features/onboarding/Screen.tsx, used by submit in OtherGuide.tsx and in GmailGuide, PasswordGuide and MicrosoftGuide of guides.tsx, plus apps/client/src/features/mailboxes/ReconnectMailbox.tsx.
- **start-4** (minor). In the web app another server can never be reached, and the message blames the address and its certificate.
  - Steps: Sign-in > Değiştir > type the address of a healthy ToWhom server on another host > Bağlan. The same in Ayarlar > Sunucu > 'Başka bir sunucu kullan'. Any width and language.
  - Fix: Smallest: where the web surface cannot admit another origin, show a text such as 'Tarayıcıda başka bir sunucuya geçmek için o sunucunun kendi adresini açın' instead of signin.error.unreachable, for a custom origin outside connect-src. Decide it in admitBackend, apps/client/src/platform/web.ts:275 (and correct the comment below it), handled in src/session/connect.ts where deps.admit is asked, shown by SignInScreen.tsx and ServerSettings.tsx. Widening the CSP or dropping the promise of ADR-0013 needs an ADR.
- **start-5** (minor). A typed signature is lost without a word when another settings page is opened.
  - Steps: Ayarlar > İmza > type a signature, do not save > open 'Okuma ve yazma' > open İmza again. 1440, 768 and 390.
  - Fix: Lift `typed` out of apps/client/src/features/settings/SignatureSettings.tsx (the `const [typed, setTyped]` line) into apps/client/src/features/settings/Settings.tsx (beside the state at line 148-158) and pass it down, so it lives while Settings is open.
- **start-6** (minor). Outlook: 'Oturum açmayı bitirdim' does nothing visible when the sign-in is not finished.
  - Steps: Outlook.com / Hotmail > address > 'Microsoft ile oturum aç' > close Microsoft's tab > press 'Oturum açmayı bitirdim'. All widths, TR and EN.
  - Fix: In apps/client/src/features/onboarding/guides.tsx, MicrosoftGuide: let check() return whether it connected; when the button's own call returns false, show a role="status" line ('Microsoft henüz onaylamadı. Sayfasını yeniden açıp girişi bitirin.' plus EN). The timer stays silent.
- **start-8** (minor). The form for a new password still has the old look and is misaligned.
  - Steps: (a) Ayarlar > Hesaplar > 'Yeniden bağla' on a refused mailbox. (b) The same link on step 4 of onboarding. 1440, 768 and 390.
  - Fix: (1) Zero the padding in the dialog: add `.dialog .mailbox-reconnect { padding: 0; }` beside apps/client/src/design/css/settings.ts:47. (2) In apps/client/src/features/mailboxes/ReconnectMailbox.tsx use the existing SecretField with its error prop in place of label + input + the alert below, and focus it when the inline form opens. The step list can reuse ol.steps.
- **start-10** (minor). Phone and tablet: 'Gelen kutunuza devam edin' opens the list of boxes, not the inbox.
  - Steps: 390x844 and 768x1024: open Settings from the boxes > Hesap ekle > connect iCloud > 'Gelen kutunuza devam edin'.
  - Fix: When onboarding finishes, tell the workspace to show the inbox list: from onFinish in apps/client/src/features/signin/SignedInView.tsx:135 pass a signal to MailWorkspace.tsx that runs setDrawer(false) and go('list') (state at MailWorkspace.tsx:379). Keep the plain way back from Settings as it is.
- **start-12** (minor). Working hours: the times are cut at the largest text size.
  - Steps: Ayarlar > Görünüm > text size 'Çok büyük', then Bildirimler > working hours on, in a browser that shows AM/PM. 1440x900 and 390x844.
  - Fix: apps/client/src/design/css/settings.ts:46: inline-size: calc(8.5rem * var(--text-scale)) with max-inline-size: 100%.
- **start-13** (minor). Other (IMAP): the port error is squeezed into a very narrow column.
  - Steps: Diğer > settings by hand > outgoing port 25 > connect. 1440, 768 and 390, TR and EN.
  - Fix: apps/client/src/design/css/onboarding.ts:57-58: let the error of a grid field span the row, for example `.server-grid > .field:has(.field-error) { display: contents; }` with `.server-grid .field-error { grid-column: 1 / -1; }` and checked placement of label and input; or render the error of the port under the grid in the `text()` helper of OtherGuide.tsx.
- **start-16** (minor). The focus is lost after a mailbox was disconnected.
  - Steps: Ayarlar > Hesaplar > Yönet > Bağlantıyı kes > confirm. All widths.
  - Fix: apps/client/src/features/settings/AccountSettings.tsx, the useEffect on [open]: when the button of `before` is missing or the mailbox was just removed, focus the page heading, document.getElementById('settings-title')?.focus(). Prefer the removed case explicitly, because the old row can still be there when the effect runs.
- **start-17** (minor). Phone: a provider lower in the list opens already scrolled, so Back is out of view.
  - Steps: 390x844 dark TR: step 3 > scroll down > Fastmail or Thundermail.
  - Fix: apps/client/src/features/onboarding/Screen.tsx, the useEffect on [screen]: focus the heading with { preventScroll: true } and set the scrolling page container (the AuthPage element, not the window, whose scrollY stays 0) to scrollTop = 0.

## P22.20 — Phone: gestures, targets and heads

Also: `apps/client/index.html` does not say what the on-screen keyboard does to the page. With `interactive-widget=resizes-content` Chrome on Android shrinks the page; Safari on iOS ignores it, so the lower bar of the composer follows `visualViewport` there. Checked on a real phone in the owner's trial.

- **phone-3** (major). Swiping a row does nothing on a touch screen.
  - Steps: 1. 360x740 or 390x844 with touch. 2. In the inbox, swipe a row 150 px to the left or 170 px to the right, quickly.
  - Fix: apps/client/src/design/css/list.ts:29: add `touch-action: pan-y pinch-zoom` to .inbox-row, and remove the inline style that does nothing at apps/client/src/features/mail/MailWorkspace.tsx:1398 (if rows without commands must stay as they are, keep the condition as a data attribute). Add a real-browser test with CDP touch events.
- **phone-4** (minor). Keyboard shortcuts sheet breaks its buttons in the middle of the word: 'Chang/e', 'Remo/ve', 'Değiş/tir'.
  - Steps: 1. 390x844 English or 360x740 Turkish. 2. Settings > Reading and writing > Change shortcuts.
  - Fix: apps/client/src/design/css/narrow.ts:75: add `white-space: nowrap` to `.shortcut-actions .btn`, with enough weight to beat .btn-link (for example `.shortcut-settings-table .shortcut-actions .btn`). Tried at 360 px in EN and TR: whole words, no sideways overflow (fix-en-5keys.png, fix-tr-5keys.png).
- **phone-6** (minor). Ordinary addresses in the message head break in the middle of a word, because the date narrows the column.
  - Steps: 360x740. Open a message that is not from today, for example 'Marangoz teklifi geldi' (yesterday) or one from last year.
  - Fix: apps/client/src/design/css/reader.ts:67 (phone rules): give the date its own line under the addresses, `.workspace[data-layout="one"] .reader-date { order: 1; flex: 1 1 100%; margin-block: 0; margin-inline-start: 3rem; }`. Tried at 360 px: both addresses fit on one line (fix-en-2addr.png, fix-tr-2addr.png). Check also a thread message that has the message menu in its head.
- **phone-7** (minor). Several buttons are far below 44 px on a phone.
  - Steps: Any phone size. Measured with getBoundingClientRect; the ::after hit areas of the switches are left out because they are fine.
  - Fix: apps/client/src/design/css/narrow.ts:43, inside the max-width 39.9375rem block: `.btn-link { position: relative; } .btn-link::after { content: ""; position: absolute; inset-inline: 0; inset-block: min(0px, (100% - 2.75rem) / 2); }` for the links, without moving the layout; and for the form `.mailbox-reconnect .btn:not(.btn-link) { min-block-size: 2.75rem; }` with `.mailbox-reconnect, .mailbox-reconnect form { gap: 0.75rem; }` (base gap in apps/client/src/design/css/sidebar.ts:25 and :28). Not tried; check that two links under each other, as in the shortcuts table, do not cover each other's hit area.
- **phone-10** (minor). The Turkish search field's placeholder is cut in the middle of a word at 360 px.
  - Steps: 360x740 Turkish, normal or Large text. Bottom bar > Ara.
  - Fix: apps/client/src/design/css/narrow.ts:50: keep the 3rem only when the button is there, `.search-input:has(> .tooltip-anchor) > .input { padding-inline-end: 3rem; }`, and `.search-input:not(:has(> .tooltip-anchor)) > .input { padding-inline-end: 0.75rem; }`; add `text-overflow: ellipsis` to `.search-input > .input` in apps/client/src/design/css/search.ts:10 for the case with a chip chosen. Tried in TR and EN with the field empty: the whole placeholder shows (fix-tr-4search.png).
- **phone-11** (minor). Add account: the server name in the head is squeezed to 'Re / s…'.
  - Steps: 360x740 Turkish. Settings > Hesaplar > Hesap ekle.
  - Fix: apps/client/src/design/css/onboarding.ts:14: under 40rem hide the name in the head, `@media (max-width: 39.9375rem) { .auth-top > .server-id { display: none; } }`, or, if the server must stay visible, a line of its own: `.auth-top { flex-wrap: wrap; } .auth-top > .server-id { order: 1; flex: 1 1 100%; }`. The second was tried at 360 px and gives the whole name (fix-tr-6add.png), but it aligned to the end and moved Sign out off the edge, so it still needs alignment.
- **phone-12** (minor). In English at 360 px the bottom bar wraps to two rows and takes about 117 px.
  - Steps: 360x740 English, normal text size, any list.
  - Fix: apps/client/src/design/css/narrow.ts:26-27: `gap: 0.25rem; padding-inline: 0.5rem` on .list-bar and `padding-inline: 0.5rem` on `.list-bar > .btn`; keep flex-wrap for very large text. Tried at 360 px: one row in EN and TR (fix-en-1list.png, fix-tr-1list.png).
- **phone-13** (minor). Focus is lost after 'Not now' in the reconnect form.
  - Steps: A mailbox that needs sign-in: 'Yeniden bağla', then 'Şimdi değil'.
  - Fix: apps/client/src/features/mailboxes/ReconnectMailbox.tsx:79 and :83: put a ref on the offer button, set a flag in close(), and focus the button in an effect after `open` becomes false when inDialog is undefined. Red test first: 'Not now' in the notice returns the focus to [data-action="mailbox-reconnect"].
- **start-9** (minor). The tooltip of the Settings button opens below the screen edge and makes the whole page scroll.
  - Steps: 1440x900 or 768x1024: go back from Settings to the mail, or press 'Gelen kutunuza devam edin' after adding a mailbox from Settings. The focus lands on the gear at the bottom left and its tooltip opens.
  - Fix: Give IconButton an upward variant as the menu has (.menu-up): `.tooltip-up { inset-block: auto calc(100% + 0.25rem); }` with its ::before mirrored, at apps/client/src/design/css/base.ts:126-128, and use it for the Settings button at apps/client/src/features/mail/MailWorkspace.tsx:1387.

The same defects were also reported as start-11, write-14.

## P22.21 — Texts in English and Turkish

One message is "1 message" in every notice; one name per folder and one spelling of "offline" in each language.

- **triage-5** (minor). English: '1 messages' after every action on one message, and 'message(s)' in the follow-up menu.
  - Steps: EN, any size and theme. Archive, delete, star, move or mark one message. Also More > Follow up.
  - Fix: The smallest fix needs no plural system: in apps/client/src/i18n/locales/en.json make :443 '{label}: {count}', :920 'Snooze until', :921 'Remind me if no reply by'. Otherwise add a singular key for count 1 and use it in MailActions.tsx:237 and :258. For the screen reader, do the same for mail.tree.entries (en.json:358, used in MailboxTree.tsx:201).
- **triage-6** (minor). Turkish: the search page calls the Spam folder 'İstenmeyen', everywhere else it is 'Spam'.
  - Steps: TR, 1100x800, light. Press / and read the sentence under the chips; then run a search and read the link at the bottom of the results.
  - Fix: apps/client/src/i18n/locales/tr.json:531: 'Bütün hesaplarda aranır. Spam ve Çöp Kutusu dışarıda kalır.' Change docs/development/live-mvp/p22-design.md:412 the same way.
- **phone-9** (minor). Turkish uses two names for the spam folder and two spellings of 'offline'.
  - Steps: Turkish. Open Search and compare with the boxes list and the link under the results. Then compare the offline notice with Settings > Hesaplar.
  - Fix: apps/client/src/i18n/locales/tr.json:531 -> 'Bütün hesaplarda aranır. Spam ve Çöp Kutusu dışarıda kalır.'; write 'çevrim dışı' in lines 219, 648, 692, 694, 695, 703 and 708. Update tests that hold the old text.
- **write-13** (minor). The text about an uncertain send names a folder that is called differently in Turkish.
  - Steps: TR. A send whose outcome is unknown, in 'Gönderilemeyenler' or after 'Düzenle ve yeniden gönder'.
  - Fix: apps/client/src/i18n/locales/tr.json:272: 'Yeniden göndermeden önce Gönderilmiş kutusuna bakın.'
- **start-7** (minor). The Turkish button that turns the app lock on reads as 'unlock'.
  - Steps: Ayarlar > Cihazlar ve kilit, Turkish.
  - Fix: apps/client/src/i18n/locales/tr.json:103 security.lock.turnOn -> 'Uygulama kilidini etkinleştir'.
- **start-14** (minor). Choice of provider: 'hemen silinir' does not say what is deleted.
  - Steps: Onboarding step 3, the note beside or under the provider cards. TR and EN.
  - Fix: New key onboarding.keep.disconnect (TR: 'Bağlantıyı kestiğinizde şifreniz sunucudan hemen silinir. Postalarınız sağlayıcınızda kalır.', EN alike) used in Keep() of apps/client/src/features/onboarding/ConnectMailbox.tsx instead of onboarding.note.disconnect.
- **start-15** (minor). Wrong or odd Turkish in three texts of settings and sign-in.
  - Steps: Turkish. (a) Ayarlar > Hesaplar > Yönet, offline mail. (b) The same page, 'Gönderen adresleri'. (c) Sign-in on a self-hosted server, under the setup code.
  - Fix: apps/client/src/i18n/locales/tr.json: line 696 -> 'İletilerin ne kadar geriye kadar internet yokken de okunabileceğini seçin. Daha eski e-postalar yine listelenir ve çevrimiçi açılır.'; lines 994 and 1058 -> 'Çevrimdışı' / 'çevrimdışı'; line 76 -> 'Yalnız kendi sunucusunu yeni kuran kişi için gerekir: ...'. Line 1112 (and en.json:1112): drop the protocol names, for example only the alias sentence, since providerManaged already covers the JMAP case.

The same defects were also reported as write-17, phone-5.
