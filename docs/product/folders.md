# Folders, filters and Primary

> Last updated: 2027-01-01 — P26.26, P26.25, P26.23, P25.15, P26.21, P26.20, P26.19, P26.18, P26.17, P26.16, P26.15, P26.11, P26.10, P25.11, P25.10, P26.12, P26.09, P26.08, P26.07, P26.06, P26.05, P26.04, P26.03, P26.02, P26.01, P25.09, P25.08, P25.07, P25.01, P24.00
> Source: owner decisions 2026-12-29 (KR46–KR51), [ADR-0037](../adr/0037-user-folders-and-filters.md), [ADR-0038](../adr/0038-gmail-tabs-as-provider-facts.md) · Owner of: folders of the user, filters, Primary, pins and the question after a move: their meaning, scenarios and texts

**Status: folders and filters are built (P25), and Primary as list, number and start view with the notifications by place (P26.01, P26.02), the strip with its keys (P26.03) and pinning (P26.04). A message is moved by keyboard, button, mouse (P26.08) and finger (P26.09), once (P26.05, P26.06) or for good (P26.07). P26 is built.** Phases P24–P27 build it. The sidebar has folders since P25.07 ([UX](ux.md), UX-02): make, rename, icon and color, order, delete, open. The filter is written in an editor that shows what comes in and goes out before it is saved (P25.08). The folder has its page with the filter, its states and its changes (P25.09). There is no "Why here?" yet (P27). What the [first walkthrough](../development/folders/p26-walkthrough-fixes.md) changed in this file is built too (P26.12–P26.21). Where data lives, where membership is computed,
how undo works and all limits are in [ADR-0037](../adr/0037-user-folders-and-filters.md). Values marked [PROPOSED] can change without a new decision.

## The rule in three sentences

1. **A message the user moved is only where it was moved to; a message nobody moved shows in every folder whose filter it matches.**
2. **Primary holds the inbox mail that matches no pinned folder and was not moved to a folder; a message moved to Primary stays there.**
3. **A permanent move adds the sender to the filter of the target and takes it out of the folder the message came from, earlier mail included unless
   the user says no; Undo makes that one operation not have happened and touches nothing that came later.**

Two folders of a user never have the same name, compared without case. A folder and a provider folder of the same name are two things and are not merged.
A folder without a filter is allowed: it holds what the user moves there.

## What a folder can contain

| Mail | In a folder | In Primary | In All Inbox |
|---|---|---|---|
| In the provider inbox | Yes | By sentence 2 | Yes, once |
| Archived | Yes, so a filter can bring earlier mail | No | No |
| Spam, Trash | **Never**, by filter or by hand. The placement is kept and counts again when the message is back | No | No |
| Only in Sent or Drafts | Never | No | No |
| Sent to oneself, so also in the inbox | As inbox mail | As inbox mail | Yes |
| Snoozed, or held by the Screener | Hidden until the snooze ends or the sender is allowed | The same | The same |

A message moved by hand into an unpinned folder leaves Primary. Mail that a filter brings to an unpinned folder also shows in Primary, with the folder's name in the row.

## The filter

The editor writes one readable sentence and the user changes its parts. No operator sign, no bracket and no order is shown.

| On the screen | Meaning |
|---|---|
| Values beside each other in a row | **or** |
| Rows under each other in a card | **and** |
| Cards under each other | **or else** |
| "Except", at the end | A message that matches **any** value of any row here is out, whichever card let it in |

Example: from `bulutbayi.example` *or* `limanenerji.example` *and* subject contains "fatura" *or* "makbuz"; *or else* from `muhasebe@firma.example`; *except* subject contains
"güvenlik uyarısı".

- **A card with only a "From" row** is the folder's sender list. A permanent move adds to it and never writes into a card with more rows.
- **An address beats its domain** in the same folder: with `ayse@firma.example` in the list and `firma.example` under "Except", mail from `ayse@` comes in, and the other way round it stays
  out. The same value in both places for the same time is refused when saving. "Except" with another field, such as a subject, also applies to a listed address.
- **An empty card or row** cannot be saved. The filter as a whole may be empty.
- **Earlier mail** is on by default. Off, what was added in this session counts only from now on; the sentence then says "since {date}". "Now" is the moment the box was cleared, for the preview and
  for Save. What was removed or changed stays as it was for earlier mail ("until {date}"); changing an entry that had ended already changes nothing then, removing it takes it away for good.
  A sender whose row asks for something else now, or whose row went while its card stands, was changed; one whose value, last row or card was removed is gone.
  The same address typed anew, in any place, is a new entry: it counts from now on and does not bring the removed one back; removing it again leaves an entry that was only changed as it is. Answering a question about
  another device's change alters none of this, also when it makes one row of two sender lists.
- **Paused:** the filter counts only mail received before the pause. What is in the folder stays. After "Resume" the mail that came in between joins.
- **What is still typed counts.** Create and Save first take it as a value. What cannot be one keeps the editor open with the reason in view; nothing is saved without it, and closing asks first.
- **An existing folder opens at its filter**, a new one in its name: what is typed after "+" is the name from the first letter and never acts on mail.
- **Saving** shows what comes in and what goes out before it is done. Messages placed by hand are not touched, and the preview says how many.

### Fields, first version

| Field | Matches | Notes |
|---|---|---|
| From | is a person (address), or a domain **with its subdomains** | `firma.example` also matches `mail.firma.example`, not `benimfirma.example`. No case; an international domain in either form is one value |
| To or Cc | is an address or a domain, as above | An address with `+shop` is a value of its own. Bcc is not read |
| Subject | contains | Part of a word is enough: "fatura" finds "FATURANIZ". Case, accents and the Turkish i forms do not matter |
| Has attachment | yes or no | Known after the [second envelope step](../adr/0032-envelopes-two-steps-and-user-work-first.md); until then unknown, so later than the other fields |
| Size | is larger than | |
| Account | is any of | Only accounts of the user |

Unknown is no match, also for "has attachment: no" and under "Except": such a message is in no folder by filter until the value is known.

**Later in this round (P27):** Newsletter (needs two more headers, [ADR-0032](../adr/0032-envelopes-two-steps-and-user-work-first.md)) and Gmail tab ([ADR-0038](../adr/0038-gmail-tabs-as-provider-facts.md)).

| Not offered | Why |
|---|---|
| Text of the message | The server keeps none (I-06) and each device has other texts cached, so results would differ |
| Regular expressions | Not allowed in any filter of ToWhom |
| Unread, starred, age | They change by themselves: a message would fall back into Primary when it is read. They belong to the search |
| Name of the sender | Everybody can write any name there. The address counts |
| Importance or category | That is the decision model's work ([smart boxes](smart-boxes.md)) |

### Public mail domains

At `gmail.com`, `googlemail.com`, `outlook.com`, `hotmail.com`, `live.com`, `icloud.com`, `yahoo.com` and other addresses anybody can get, "everyone at this domain" is not offered after a move
or in the sender menu; the panel says why. Nor is an ending that many share, such as `com.tr`: at `firma.com.tr` the offer is `firma.com.tr`. The list is one file beside the filter contract, used by client and server. In the editor the user can still type such a domain; the row then says that it takes mail from everybody there.
A value without a dot, such as `com`, is refused as a domain.

## Moving a message

The message moves at once. Then **one** panel asks about the next ones: at the lower end of the reader, above the reply bar, and as a sheet on a phone. "Only this message" is selected.

| Choice | What it does |
|---|---|
| Only this message | Nothing more. It is also the answer when the panel is left alone for 10 s [PROPOSED], closed, or followed by another move |
| Everything from this sender | The **same** panel grows: number of messages, the last three, "Also apply to earlier mail" (on), a pin box when the target is not pinned, and one button that is always in view. No second window opens |
| Everyone at this domain | The same for the whole registered domain with its subdomains: mail from `no-reply@mail.firma.example` offers `firma.example` |

- **When the page is hidden or closed** the move itself is sent, as "only this message". The panel stays; an answer given later is an operation of its own, and one Undo takes back both.
- The time stands still while the pointer or the focus is on the panel, and ends for good once a permanent choice is selected.
- It appears only for folders of ToWhom. A move to Archive, Spam, Trash or a provider folder is a real move with its [usual notice](ux.md#mail-actions-and-undo).
  Drafts is offered only for drafts, and Sent only for mail the user wrote.
- It offers no permanent choice when the target's filter already takes the sender, when the sender cannot be read or is one of the user's own addresses, and
  after a move to Primary when the source's filter does not take the sender.
- **A message moved before its headers arrived** moves at once like any other. The question comes in the same panel once the headers of all moved messages are there, and has its whole 10 s from then.
  If the panel ended before that, the answer is "Only this message".
- After a move to Primary the only permanent choice is "Don't put this sender in {source} anymore".
- **Several messages:** the senders are listed with a box each. The domain is offered only when all share one that is not public.
- **Which place the next ones keep coming to:** the folder the message came from, if its filter takes the sender; else a pinned folder whose sender list takes all mail of the sender; else Primary. A folder that takes only some of it is not named.
- **A target that is not pinned** leaves earlier and new mail in Primary too ([2b](#scenarios)). The panel says so before the choice, and after it how many earlier messages that are. "Out of Primary" is said only of a single move.
- **Earlier mail** is what the filter finds of that sender, and what lies in the **source** folder by hand. What the user put in any other folder, or in Primary, stays there, and the panel says how many.
  While mail is still being scanned the number says so ([counts](#counts)).
- **From a place that is no folder** (All Inbox, search): nothing is taken out of a folder by itself. Folders that also take the sender are shown with a box to take the sender out of them.
- "Also goes to" names a folder whose filter names the sender. One whose condition holds for anybody, such as a subject, is not listed, nor is one that is paused.
- **Not asked either [PROPOSED]:** when the target's filter is paused or was made with a newer version, and for more than 30 senders, because one operation holds 100 changes. From All Inbox to Primary the source is the one folder the messages lay in;
  with several there is no question. One operation holds at most 1,000 messages, the moved ones and those of all chosen senders together: what lies in the source by hand is taken out up to that number, the newest first; the rest stays there. A message of two chosen senders counts once.
- An archived message can go into a folder, not to Primary; that target is dim and names "Move to inbox", which is a real move.
- Dropping where nothing would change does nothing. Later replies in a conversation do not follow a moved message.

## Scenarios

A = the source folder, B = the target, C = a third folder; all pinned unless said otherwise. S = `ayse@firma.example`, M = `mehmet@firma.example`. x = the moved message, in the provider inbox.
*Place*, *Add* and *Close* are the [three changes](../adr/0037-user-folders-and-filters.md#placement-and-operations). T = the moment of the move. The numbers are the case names of the
contract's example file. **The table is the source of the expected results, not the code.** All Inbox shows x and every new message once in all rows but 12.

| # | Move | Written | x and earlier mail of S | New mail of S | Undo returns |
|---|---|---|---|---|---|
| 1a | Primary → B, once | Place x in B | x only in B; earlier unchanged | Primary | x to Primary |
| 1b | Primary → B, permanent | Place; Add(B, S) | All only in B | B | x, the entry in B; all to Primary |
| 2a | Primary → **unpinned** B, once | Place x in B | x only in B, **not in Primary** | Primary | x to Primary |
| 2b | Primary → unpinned B, permanent | Place; Add(B, S); the pin if ticked | x only in B; earlier in B **and Primary**. With the pin: all only in B | B and Primary. With the pin: B | x, the entry, the pin if set here |
| 3 | A → B, once | Place x in B | x only in B | A if its filter takes S, else Primary | x to its place before: by filter, or by hand in A |
| 4a | A → B, permanent; A lists S | Place; Add(B, S); Close(A, S) removes the entry | All only in B | B | x, B without S, A with S |
| 4b | A → B, permanent; A lists the **domain** | Place; Add(B, S); A gets "Except S" | S only in B; M stays in A | S: B. Others of the domain: A | x, the entry in B, the exception in A |
| 4b′ | A → B, permanent for the **domain** | Place; Add(B, domain); A loses the domain and every address under it | The whole domain only in B | B | x, the entry in B, **every** entry A lost |
| 4c | A → B, permanent; S is in an **and** card of A | Place; Add(B, S); A gets "Except S"; the card stays as it is | All of S only in B | S: B, whatever the subject. M in the same card: A | as 4b |
| 4d | A → B, permanent; x is in A **by hand** only | Place; Add(B, S); placements of S in A removed; A's filter stays, unless a card can still take S (then "Except S") | All only in B | B | x and the others by hand in A; B without S |
| 5a | A → Primary, once | Place x in Primary | x only in Primary | A | x to its place before |
| 5b | A → Primary, "not anymore" | Place x in Primary; Close(A, S) | x in Primary; earlier not in A, in Primary unless another pinned folder takes them | Primary, or C if its filter takes S | x and what Close changed |
| 6 | No move; x matches A **and** B | Nothing | In A and in B, not in Primary | The same | Nothing to undo; moving x by hand leaves one place |
| 7 | Primary → B, permanent for the domain; C lists M | Place; Add(B, domain). If ticked: "Except M" in B | S and others only in B; M in B **and** C. Ticked: M only in C | The same | x, the domain, the exception |
| 8a | Permanent, earlier mail **on** (default) | Entries without a date | Earlier mail in B; what lies by hand in C stays in C | B | as 1b or 4 |
| 8b | Permanent, earlier mail **off** | Place; Add(B, S) from T; in A the entry ends at T, or "Except S" starts at T | x in B; earlier mail where it was | B | x and the dated entries; A's entry without its end |
| 9 | 4a, then one message of S goes B → C, then the **first** operation is undone from the list of changes | The first operation counts as undone | x and earlier mail in A; the one moved later stays in C; filters of other senders as they are | A | Only the first operation |
| 10a | Two devices add **different** entries to B | Both, one after the other | Both in B | B | Each device its own |
| 10b | The editor is open; another device changed B | Another entry: merged. The **same** entry: `409` and a question | The server's filter until the answer | The same | The saved choice |
| 10c | x goes to B on one device and to C on another | One placement; the one that reached the server **last** wins (C) | x only in C | Unchanged | The last move: x in B |
| 10d | Offline move to B, which was deleted elsewhere | Nothing; the operation is refused whole | x where it was | As before | Nothing to undo |
| 11a | 4 messages of 3 senders → B, once | 4 placements, one operation | The 4 only in B | Unchanged | Each to its **own** place before |
| 11b | The same, permanent | 4 placements; for each ticked sender Add(B) and Close on its source | The 4, and earlier mail of the ticked senders, in B | Ticked: B. Others: as before | All together |
| 12a | A message in Spam or Trash matches B | Nothing | Only in Spam or Trash | Inbox mail: B. Spam: Spam | Nothing |
| 12b | A message in Spam is dragged to B | Nothing; the target is dim | Stays in Spam | Unchanged | Nothing |
| 12c | x in B by hand goes to Trash and back, in ToWhom or on Gmail | The real moves; the placement stays | In Trash only there, then B again | Unchanged | The usual undo of a real move |

Rules around the table:

- **The entry is removed later in the editor:** x stays in the folder as "Moved by hand"; earlier mail goes back.
- **The folder is deleted:** no message is deleted. What lay there by hand follows the filters again, or is in Primary. Undo brings folder, filter, placements and its place in the strip back, and says so. When all places
  are taken meanwhile, it comes back unpinned.
- **The pin is removed:** mail that came by filter shows in Primary again; what was moved by hand stays only in the folder. The notice counts the first kind.
- **A new or changed filter** never takes a message that was moved by hand.
- **12c in another mail program, on an account that is not Gmail:** the message comes back as a new one, so its placement is lost and the filters decide
  ([why](../adr/0037-user-folders-and-filters.md#consequences)).
- **A moved message that was deleted meanwhile** is left out without a notice; the rest of the operation counts.
- **`Z` and the panel** undo the last operation. Older ones are in "Changes" on the folder's page, as long as the history is kept. When a page of it does not come, "Try again" asks for that page.

## Primary and the strip

- The app opens in Primary on every server. All Inbox stays in the sidebar. What takes a list away leads to Primary: Back, a deleted folder, a view the server no longer fills.
- While the server keeps no folders, Primary is the whole inbox: what this device knows of folders takes nothing out of it, a list that arrives late neither. They count again when the server keeps folders again.
- While a filter has not seen all mail, Primary says under its title how far the slowest one is, once that has lasted for 1.5 s [PROPOSED]: the headers of new mail take a moment, and the list would jump each time.
- While Primary is open, a new message whose sender is not known yet waits up to 1 s [PROPOSED] before its row and its number show, if a pinned folder could still take it; then it shows in any case. All Inbox shows it at once.
- While Primary is open its number goes with its rows: it rises when a row comes, not when the device has heard of the message, and it has none of those that wait.
- Above the list stands one strip: Primary first, then the pinned folders in the user's order, which never changes by itself. Without a pinned folder there is no strip.
- Every folder in the sidebar has a pin button, with a name and a tooltip. At most 8 are pinned. The ninth names the folder that wants a place and asks which one it replaces, with a visible way to close the question; nothing is replaced without an answer.
- What does not fit goes behind "{n} more". The selected folder is always in view. A name is cut after 16 characters, with the whole name in its tooltip.
- Without any folder, Primary offers a first step: the [Gmail tabs](../adr/0038-gmail-tabs-as-provider-facts.md#ready-folders) if an account has them, else the senders who write most, by count only. "Not now" ends the offer.
- The form for a new folder always offers the Gmail tabs that have mail and no folder yet, also when the user has other folders or said "Not now".

## Counts

A number has one meaning and says its scope.

| Number | What it counts |
|---|---|
| In the sidebar and the strip | **Unread messages of that list**, over every active account, from the same query as the list. Zero is not written; above 99 it is "99+" |
| In the editor and the panel | **Messages the filter would hold**: all accounts, all mail, this message included. Matches in Spam and Trash are named separately |

- An unread message in two folders counts in both and once in All Inbox. Primary plus the folders is therefore not All Inbox.
- The account filter narrows the open list, not these numbers.
- While headers are still arriving or a scan runs, a number reads "at least 42", never as a final one. This includes the button of the panel.
- Primary is the exception: a scan can only take mail out of it, so "at least" would be wrong. Its number is the unread mail its list holds now; the scan line says that some may still move.
- The row disappears at once; the number may follow a moment later.

## States

| State | What the user sees |
|---|---|
| Folder without a filter, empty | That it is empty, how to move a message there, and "Add filter" |
| Folder with a filter, empty, all scanned | That nothing matches yet, and the filter |
| Folder with a filter, no hit yet, scan running | "Still scanning" with the scanned part. **Never** "empty" |
| First fill of a device | How many messages were scanned, on Primary and in every folder with a filter |
| Public computer | That folders are scanned again in this session |
| Paused filter | A line under the title with "Resume" |
| Filter from a newer app | The folder works as far as this version can; the filter cannot be edited here |
| Offline | Moving, adding to a filter and undo work and are sent later. A refused operation brings the message back and says why |
| Filter full | What the limit is, and that a domain needs one entry for all its addresses |
| A filter saved offline that another device changed at the same entry | The server's filter works; the folder says that the change waits for an answer |

**The folder's page** has the filter as one line under its title. Pressing it opens the editor in place. The line begins with the field, has three lines at most and is shortened by whole values, groups and
conditions, each with their number, so that a further group and an exception are always seen. Where not even the first condition has room (a phone with text at 200 %), only the numbers stand there. With no filter "Add filter" stands there, also when the folder is not empty.
Every message in it answers "Why here?": the value that matched, or "Moved by hand", with "Don't put this sender here anymore".

## Notifications

Each folder has a switch, **off** for a new folder. On a server without a decision model, new mail in Primary is announced, and mail in a folder when its switch is on; a message in several
places is announced once. Mail in a pinned folder with the switch off is silent. When, how many and with which text: [client](../architecture/client.md#notifications). With a decision model
the rule of [ADR-0030](../adr/0030-start-view-without-decision-model.md) stays. Nothing arrives while the app is closed. The switch is read since P26.02; the bell that sets it comes with P27.

## Keyboard, phone and screen reader

Everything dragging does can be done without it, with one pointer or with keys (WCAG 2.5.7).

| Task | Mouse | Keyboard | Phone |
|---|---|---|---|
| Move to a folder | Drag onto the sidebar or the strip, or the Move button | `V`, type, `Enter` | Long press or the select box, then "Move to folder" |
| Several messages | Tick, then drag one of them | `X`, then `V` | Select, then "Move to folder" |
| Make it permanent | The panel | "Make this move permanent" in the palette puts the focus into the panel | The same panel, as a sheet |
| Undo | In the panel or the notice | `Z` | In the panel or the notice |
| Cancel a drag | Let go outside a target | `Esc` | — |
| Make a folder | "+" beside "Folders" | "New folder" in the palette | "+" in Boxes |
| Open Primary or a pinned folder | The strip | `1` is Primary, `2`–`9` the pinned folders | The strip scrolls; also in Boxes |
| Order of folders and pins | Drag | "Move earlier" and "Move later": for the sidebar in the folder's menu there, for the pins in the menu of the strip item (right button, menu key or `Shift+F10`) | The same menus; that of a strip item by a finger that rests on it |
| Everything about one sender | The name in the reader | The same button with `Enter` | The same, as a sheet |

- **The Move menu** has a search, the last used folders, the other folders, "New folder", and apart from them, under "Moves in your account", Archive, Spam, Trash and the provider's folders.
- **While dragging**, the card at the pointer says what the drop does, for every kind of target; the row under it shows its name. The sidebar scrolls near its edge, but never while the pointer is over a target that is wholly visible.
- **The panel never takes the focus** and does not stop the shortcuts. It is announced politely. After a drop the focus stays in the list.
- A phone has no dragging. The strip, the sheets and every delete button of the editor have the [sizes](ux.md#phone) of the phone.
- The digits do nothing in a text field. A user's own shortcut on a digit stays.
- Comes in and goes out are written and have a sign, never colour alone. "Don't let in" in the preview is reachable by keyboard. A value of a row can be removed with `Backspace`, as [recipients](ux.md#compose) are.

## Texts

Every text in English and Turkish (I-14). The word is **filter / filtre**; the user never reads "rule" or "kural". A ToWhom folder is **folder / klasör**, never "label" or "etiket". Turkish puts the case ending on "klasörü" and
"adresi", never on a name or address. A count of one gets its own English form ("1 message"). Names, addresses and subjects in a text are untrusted data and are drawn as plain text.

### Folder and editor

| Where | English | Turkish |
|---|---|---|
| Sidebar | Primary · All Inbox · Folders · Accounts | Birincil · Tüm Gelen Kutusu · Klasörler · Hesaplar |
| Start view: command, introduction, line in Settings | Go to Primary · You start here: new mail that is in none of your pinned folders. All Inbox always shows everything. · Automatic sorting is off on this server. New mail is in Primary and in your folders. | Birincil'e git · Buradan başlarsınız: sabit klasörlerinize düşmeyen yeni iletiler. Tüm Gelen Kutusu her zaman hepsini gösterir. · Bu sunucuda otomatik ayırma kapalı. Yeni iletiler Birincil'de ve klasörlerinizde. |
| Filter over a list; search; Settings | All accounts · Account · Show all accounts | Tüm hesaplar · Hesap · Tüm hesapları göster |
| Opening, chunk not there | Opening… · This part could not be loaded. Check the connection and try again. · Try again | Açılıyor… · Bu bölüm yüklenemedi. Bağlantıyı kontrol edip yeniden deneyin. · Yeniden dene |
| Create | New folder · Folder name · Icon and color | Yeni klasör · Klasör adı · Simge ve renk |
| Name refused | Enter a name for the folder. · A folder name can have up to {limit} characters. · This name can't be used. · You can have up to {limit} folders. | Klasör için bir ad yazın. · Klasör adı en çok {limit} karakter olabilir. · Bu ad kullanılamaz. · En çok {limit} klasörünüz olabilir. |
| Refused later, what | The folder {folder} was not created. · … was not renamed. · … was not deleted. · … could not be brought back. · The change to the folder {folder} was not saved. | {folder} klasörü oluşturulamadı. · … yeniden adlandırılamadı. · … silinemedi. · … geri getirilemedi. · {folder} klasöründeki değişiklik kaydedilemedi. |
| Refused later, why | The text of the name · It was deleted on another device. · The server did not accept it. | Adın metni · Başka bir cihazda silinmiş. · Sunucu bunu kabul etmedi. |
| Menu of a row | More actions for {folder} · Rename · Icon and color · Move earlier · Move later · Delete folder | {folder} klasörü için diğer işlemler · Yeniden adlandır · Simge ve renk · Yukarı taşı · Aşağı taşı · Klasörü sil |
| Name in use | You already have a folder with this name. | Bu adda bir klasörünüz var. |
| Suggestion | Mail from {domain} · {count} messages | {domain} alan adından gelenler · {count} ileti |
| Suggestion | Subject contains "{word}" · {count} messages | Konusunda "{word}" geçenler · {count} ileti |
| Suggestion | Folder without a filter. You move messages here yourself. | Filtresiz klasör. İletileri elle taşırsınız. |
| Where it lives | Folders exist only in ToWhom. The folders in your accounts don't change. | Klasörler yalnız ToWhom'da durur. Hesaplarınızdaki klasörler değişmez. |
| Filter heading | What comes here | Buraya gelenler |
| No filter | No filter. Only messages you move here stay in this folder. | Filtre yok. Klasörde yalnız taşıdığınız iletiler durur. |
| Joining words | or · and · or else · Except | veya · ve · ya da · Hariç |
| Buttons of the filter | + or · + and condition · + or else group · + except | + veya · + Koşul ekle (ve) · + Grup ekle (ya da) · + Hariç tut |
| In the sentence: senders; To or Cc | from {values} · to or cc {values} | göndereni {values} olan · alıcısı {values} olan |
| Fields | From · To or Cc · Subject · Has attachment · Size · Account | Gönderen · Kime ya da Bilgi · Konu · Ek var · Boyut · Hesap |
| Words after a field (From, To or Cc and Account have none) | contains · larger than · yes · no | içeriyor · şundan büyük · evet · hayır |
| Hint, domain | Subdomains included | Alt alan adları da dahil |
| Hint, public domain | {domain} is a public mail service. This takes mail from everyone there. | {domain} herkese açık bir posta hizmeti. Oradaki herkesten gelen iletiler alınır. |
| Hint, message text | The text of messages is not kept on the server, so a filter can't use it. | İleti metni sunucuda saklanmaz, bu yüzden filtrede kullanılamaz. |
| Earlier mail | Also apply to earlier mail. Off: only new mail. | Geçmişteki iletilere de uygula. Kapalıysa yalnız yeni gelenlere uygulanır. |
| Since, until | since {date} · until {date} | {date} tarihinden beri · {date} tarihine kadar |
| Titles | New folder · Edit folder | Yeni klasör · Klasörü düzenle |
| Remove buttons | Remove {value} · Remove the condition {field} · Remove this group | {value} değerini sil · {field} koşulunu sil · Bu grubu sil |
| Refused in a row | Enter an address or a domain, such as {example}. · Enter a value or remove this condition. · One condition can have up to {limit} values. | Bir adres ya da alan adı yazın, örneğin {example}. · Bir değer yazın ya da bu koşulu silin. · Bir koşulda en çok {limit} değer olabilir. |
| Reason in the preview | Comes in: {why} · Goes out: {why} · except {why} · no condition matches | Girecek: {why} · Çıkacak: {why} · {why} hariç · hiçbir koşula uymuyor |
| Preview, more rows | {count} more messages | {count} ileti daha |
| Unsaved | Close without saving? · Keep editing · Close | Kaydetmeden kapatılsın mı? · Düzenlemeye dön · Kapat |
| Kept edit | Your change to this filter waits: the same condition was changed on another device. · Open filter | Bu filtredeki değişikliğiniz bekliyor: aynı koşul başka bir cihazda değişti. · Filtreyi aç |
| Changing all the time | This folder keeps changing on another device. Your filter is not saved yet, and nothing is lost. · Try again | Bu klasör başka bir cihazda sürekli değişiyor. Filtreniz henüz kaydedilmedi, hiçbir şey kaybolmadı. · Yeniden dene |
| Deleted while editing | This folder was deleted on another device. · Create as new folder | Bu klasör başka bir cihazda silindi. · Yeni klasör olarak oluştur |
| Pin | Pin above Primary · {used} of {limit} used | Birincil'in üstüne sabitle · {limit} yerin {used} tanesi dolu |
| Preview | {count} messages in the folder after saving, {now} now | Kaydedince klasörde {count} ileti, şimdi {now} |
| Preview scope | All accounts, all mail | Tüm hesaplar, tüm geçmiş |
| Preview changes | All · {in} come in · {out} go out | Hepsi · {in} girecek · {out} çıkacak |
| Preview, spam | {count} more matches are in Spam or Trash and are not added. | Uyan {count} ileti daha Spam'de ya da Çöp Kutusu'nda, alınmaz. |
| Preview, by hand | {count} messages were moved by hand and stay where they are. | {count} ileti elle taşındığı için yerinde kalır. |
| Preview, one row | Don't let in | Gelmesin |
| Save | Create · Create and take in {count} messages · Save: {in} in, {out} out · Cancel | Oluştur · Oluştur ve {count} iletiyi al · Kaydet: {in} girecek, {out} çıkacak · Vazgeç |
| Same value twice | {value} is both in the filter and under Except. Remove one. | {value} hem filtrede hem Hariç bölümünde. Birini silin. |
| Filter full | This filter is full ({limit} senders). One domain can stand for all its addresses. | Bu filtre doldu ({limit} gönderici). Bir alan adı, bütün adreslerinin yerine geçer. |
| Changed elsewhere | This condition was changed on another device. · Use this one · Use the other one | Bu koşul başka bir cihazda değişti. · Buradakini kullan · Oradakini kullan |
| Newer app | This filter was made with a newer version. Update the app to edit it. | Bu filtre daha yeni bir sürümle yapıldı. Düzenlemek için uygulamayı güncelleyin. |

### Folder page, strip and row

| Where | English | Turkish |
|---|---|---|
| Menu | Edit filter · Add filter · Rename · Changes · Pause filter · Delete folder | Filtreyi düzenle · Filtre ekle · Yeniden adlandır · Değişiklikler · Filtreyi durdur · Klasörü sil |
| Menu, second line: Pause filter; Resume; Changes | New messages stop coming, the ones here stay · Also takes in what came meanwhile · See what was changed and undo it | Yeni iletiler gelmez, buradakiler kalır · Arada gelenler de alınır · Yapılanları görün ve geri alın |
| Paused | Filter paused. New messages don't come here. · Resume | Filtre durduruldu, yeni iletiler gelmiyor. · Yeniden başlat |
| Delete | Delete the folder {folder}? The folder and its filter are deleted. {count} messages are not deleted; they go back where they were. | {folder} klasörü silinsin mi? Klasör ve filtresi silinir. {count} ileti silinmez, eski yerine döner. |
| Deleted | {folder} deleted · Undo | {folder} klasörü silindi · Geri al |
| Deleted, brought back | {folder} is back. · {folder} is back, but not pinned: {limit} folders are pinned already. | {folder} klasörü geri geldi. · {folder} klasörü geri geldi ama sabitlenemedi: {limit} yerin hepsi dolu. |
| Menu, delete | Your messages are not deleted | İletileriniz silinmez |
| Filter line | Edit · Add filter | Düzenle · Filtre ekle |
| Filter line, conditions | From: {values} · To or Cc: {values} · Subject: {values} · Account: {values} · Has attachment · No attachment · Larger than {size} · ({time}) | Gönderen: {values} · Kime ya da Bilgi: {values} · Konu: {values} · Hesap: {values} · Ek var · Ek yok · {size} üstü · ({time}) |
| Filter line, joined and shortened | {a} and {b} · {a}; or else {b} · or {count} more · and {count} more groups · Except: {values} · Except: {count} conditions · and {count} more conditions · {count} groups · {count} conditions | {a} ve {b} · {a}; ya da {b} · veya {count} tane daha · ve {count} grup daha · Hariç: {values} · Hariç: {count} koşul · ve {count} koşul daha · {count} grup · {count} koşul |
| Filter line, times; unknown | since {date} · until {date} · from {date} until {end} · Something this version doesn't know | {date} tarihinden beri · {date} tarihine kadar · {date} ile {end} arasında · Bu sürümün bilmediği bir koşul |
| Frame of the editor | Widen · Shrink | Büyüt · Küçült |
| Badges in place | Comes in · Goes out | Girecek · Çıkacak |
| Empty, no filter | {folder} is empty. Move a message here, or add a filter and matching messages come by themselves. | {folder} klasörü boş. Buraya bir ileti taşıyın ya da filtre ekleyin; uyan iletiler kendiliğinden gelir. |
| Empty, filter | No message matches this filter yet. | Bu filtreye uyan ileti henüz yok. |
| Scanning | Still scanning: {done} of {total} messages | Hâlâ taranıyor: {total} iletinin {done} tanesi tarandı |
| Partial count | at least {count} | en az {count} |
| Public computer | Folders are scanned again in this session, because this computer keeps nothing. | Bu bilgisayarda hiçbir şey saklanmadığı için klasörler bu oturumda yeniden taranıyor. |
| Why | Why here? | Neden burada? |
| Why, domain | The sender's address ends with {domain}. | Gönderenin adresi {domain} ile bitiyor. |
| Why, address | {sender} is in this folder's filter. | {sender} bu klasörün filtresinde. |
| Why, subject | The subject contains "{word}". | Konuda "{word}" geçiyor. |
| Why, other field | It matches: {condition}. | Şu koşula uyuyor: {condition}. |
| Why, by hand | Moved by hand | Elle taşındı |
| Correct it | Don't put this sender here anymore | Bu gönderici artık gelmesin |
| Row | Also in {folder} · Also in {folder} and {n} more | {folder} klasöründe de var · {folder} ve {n} klasörde daha var |
| Row, by hand | Moved by hand | Elle taşındı |
| Changes, title | Changes in {folder} | {folder} klasöründeki değişiklikler |
| Changes, entries | {value} added · {value} removed · {value} added to Except | {value} eklendi · {value} çıkarıldı · {value} Hariç bölümüne eklendi |
| Changes, other | Folder created · Folder deleted · Condition changed · Filter paused · Filter resumed · {count} messages moved here · Folder pinned · A change this version doesn't know | Klasör oluşturuldu · Klasör silindi · Koşul değişti · Filtre durduruldu · Filtre yeniden başlatıldı · Buraya {count} ileti taşındı · Klasör sabitlendi · Bu sürümün tanımadığı bir değişiklik |
| Changes, state | Undone · No changes in the last {days} days. · Older changes can't be undone. · Reading the changes… · Show older changes | Geri alındı · Son {days} günde değişiklik yok. · Daha eski değişiklikler geri alınamaz. · Değişiklikler okunuyor… · Daha eski değişiklikleri göster |
| Changes, trouble | The list of changes needs a connection. · The changes could not be read. | Değişiklik listesi için bağlantı gerekir. · Değişiklikler okunamadı. |
| Changes, undo | Undo: {change} · It is undone as soon as there is a connection. · The change to the folder {folder} was not undone. | Geri al: {change} · Bağlantı gelince geri alınacak. · {folder} klasöründeki değişiklik geri alınamadı. |
| Changes, undone | Filter change undone. · Undone. {count} messages you moved later stay where they are. | Filtre değişikliği geri alındı. · Geri alındı. Sonradan taşıdığınız {count} ileti yerinde kaldı. |
| Row in Primary | Folder: {folder} | Klasör: {folder} |
| Strip | Primary and pinned folders · {n} more · {n} more, with unread messages · unread messages: {count} | Birincil ve sabit klasörler · Diğer {n} · Diğer {n}, okunmamış ileti var · okunmamış ileti: {count} |
| Commands: shortcut list, palette | Pinned folder {n} · Go to {folder} · New folder | {n}. sabit klasör · Git: {folder} · Yeni klasör |
| Pin button | Pin {folder} · Unpin {folder} | {folder} klasörünü sabitle · {folder} klasörünün sabitlemesini kaldır |
| Ninth pin | You can pin up to {limit} folders. Which one should make room for {folder}? | En çok {limit} klasör sabitlenir. {folder} hangisinin yerine geçsin? |
| Ninth pin, a new folder without a name yet | You can pin up to {limit} folders. Which one should it replace? | En çok {limit} klasör sabitlenir. Hangisinin yerine geçsin? |
| Unpinned | {folder} is no longer pinned. {count} messages show in Primary again. | {folder} artık sabit değil. {count} ileti yeniden Birincil'de görünüyor. |
| Unpinned, nothing comes back | {folder} is no longer pinned. | {folder} artık sabit değil. |
| Pinned after it was deleted elsewhere | {folder} was deleted on another device. | {folder} klasörü başka bir cihazda silinmiş. |
| Notifications | Notify about new messages in {folder} | {folder} klasörüne yeni ileti gelince bildir |
| Gmail offer | Make folders from Gmail's Promotions, Social and Updates tabs? · Add · Not now | Gmail'in Tanıtımlar, Sosyal ve Güncellemeler sekmeleri klasör olsun mu? · Ekle · Şimdi değil |
| Gmail tabs in the form | From Gmail · Add {tab} · {count} messages | Gmail'den · {tab} klasörünü ekle · {count} ileti |
| Gmail folder | Only Gmail accounts fill this folder. Mail archived before you connected the account is not in it. Moving a message here doesn't change its tab in Gmail. | Bu klasörü yalnız Gmail hesapları doldurur. Hesabı bağlamadan önce arşivlenmiş iletiler burada yoktur. İletiyi taşımak Gmail'deki sekmesini değiştirmez. |
| Sender offer | These senders write to you most. Make a folder for one? | Size en çok bu göndericiler yazıyor. Biri için klasör açalım mı? |

### Moving

`{target}` is the folder the message goes to, `{source}` the one it came from. The case numbers are those of the [scenarios](#scenarios).

| Where | English | Turkish |
|---|---|---|
| Title, 1, 3, 4 | Moved to {target} · Undo | {target} klasörüne taşındı · Geri al |
| Title, 2a, and 2b while it is asked | Moved to {target} and out of Primary · Undo | {target} klasörüne taşındı, Birincil'den çıktı · Geri al |
| Title, 2b after the answer, without the pin | Moved to {target} · Undo | {target} klasörüne taşındı · Geri al |
| Title, 5 | Moved to Primary · Undo | Birincil'e alındı · Geri al |
| Title, 11 | {count} messages moved to {target} · Undo | {count} ileti {target} klasörüne taşındı · Geri al |
| Title, several to Primary [PROPOSED] | {count} messages moved to Primary | {count} ileti Birincil'e alındı |
| Several, in the card [PROPOSED] | {count} messages from {senders} senders | {senders} göndericiden {count} ileti |
| Left a third folder too | Also removed from {folder} | {folder} klasöründen de çıktı |
| Question | What about the next ones? | Bundan sonra gelenler ne olsun? |
| Choice, once | Only this message · Only these {count} messages | Yalnız bu ileti · Yalnız bu {count} ileti |
| Under it, 1, 2 | The next ones keep coming to Primary | Sonrakiler Birincil'e gelmeye devam eder |
| Under it, 3, 5a | The next ones keep coming to {source} | Sonrakiler {source} klasörüne gelmeye devam eder |
| Choice, sender | Everything from this sender | Bu göndericiden gelenlerin hepsi |
| Under it | {sender} · {count} messages, this one included | {sender} · bu ileti dahil {count} ileti |
| Choice, domain | Everyone at this domain | Bu alan adından gelenlerin tamamı |
| Under it | {domain} and its subdomains · {count} messages | {domain} ve alt alan adları · {count} ileti |
| Public domain | {domain} is a public mail service, so it can't be chosen as a whole. | {domain} herkese açık bir posta hizmeti, tamamı seçilemez. |
| Choice, 5b | Don't put this sender in {source} anymore | Bu gönderici artık {source} klasörüne gelmesin |
| Choice, 11b | Everything from these {count} senders | Bu {count} göndericiden gelenlerin hepsi |
| Choice, 11b, not all ticked; none [PROPOSED] | Everything from {count} chosen senders · Choose at least one sender. | Seçilen {count} göndericiden gelenlerin hepsi · En az bir gönderici seçin. |
| Choice, 5b, several [PROPOSED] | Don't put {count} chosen senders in {source} anymore | Seçilen {count} gönderici artık {source} klasörüne gelmesin |
| Earlier, 8a | Also apply to earlier mail: {count} messages | Geçmişteki iletilere de uygula: {count} ileti |
| Earlier, placed elsewhere | {count} messages were put in another folder by hand and stay there. | {count} ileti elle başka klasöre konmuş, orada kalır. |
| Earlier, placed in Primary | {count} messages were put in Primary by hand and stay there. | {count} ileti elle Birincil'e konmuş, orada kalır. |
| Not pinned, 2b | {target} isn't pinned: earlier and new mail also shows in Primary. · Pin {target} | {target} sabit değil: öncekiler de yeni gelenler de Birincil'de görünür. · {target} klasörünü sabitle |
| Not pinned, earlier mail off | {target} isn't pinned: new mail also shows in Primary. | {target} sabit değil: yeni gelenler Birincil'de de görünür. |
| Not pinned, the pin ticked | Once {target} is pinned, this mail leaves Primary. | {target} sabitlenince bu iletiler Birincil'den çıkar. |
| Pin came too late | {target} wasn't pinned: {limit} folders are pinned already. Its mail also shows in Primary. | {target} sabitlenemedi: {limit} yerin hepsi dolu. İletileri Birincil'de de görünür. |
| Pin came too late, but another pinned folder keeps all mail of the sender | {target} wasn't pinned: {limit} folders are pinned already. | {target} sabitlenemedi: {limit} yerin hepsi dolu. |
| Also elsewhere, 7 | {sender} also goes to {folder} and will show in both. · Keep it only in {folder} | {sender} {folder} klasörüne de geliyor, iki yerde görünecek. · Yalnız {folder} klasöründe kalsın |
| Also elsewhere, no source | This sender also goes to {folder}. · Take it out of there | Bu gönderici {folder} klasörüne de geliyor. · Oradan çıkar |
| Button | Add to filter and move {count} messages · Add to filter · Done | Filtreye ekle ve {count} iletiyi taşı · Filtreye ekle · Tamam |
| Result, 1b, 4d, and 2b with the pin | {count} messages moved. Mail from {sender} now goes to {target}. | {count} ileti taşındı. {sender} adresinden gelenler artık {target} klasörüne düşer. |
| Result for a domain, 1b, 4d; 4c | Mail from everyone at {domain} now goes to {target}. · All mail from {domain} now goes to {target}, not only what matched the filter of {source}. | {domain} alan adından gelenler artık {target} klasörüne düşer. · {domain} alan adından gelenlerin tamamı artık {target} klasörüne düşer, yalnız {source} filtresine uyanlar değil. |
| Result, 2b, and any other target that is not pinned: after the sentence of its case, without "{count} messages moved" | {count} earlier messages and new mail also show in Primary. · New mail also shows in Primary. | Önceki {count} ileti ve yeni gelenler Birincil'de de görünür. · Yeni gelenler Birincil'de de görünür. |
| Result, 4a | Mail from {sender} now goes to {target}, not {source}. | {sender} adresinden gelenler artık {target} klasörüne düşer, {source} klasörüne değil. |
| Result, 4b | Mail from {sender} now goes to {target}. Others at {domain} stay in {source}. | {sender} adresinden gelenler artık {target} klasörüne düşer. {domain} alan adından gelen diğerleri {source} klasöründe kalır. |
| Result, 4b′ | Mail from everyone at {domain} now goes to {target}. Senders removed from {source}: {count}. | {domain} alan adından gelenlerin tamamı artık {target} klasörüne düşer. {source} filtresinden çıkan gönderici: {count}. |
| Result, 4c | All mail from {sender} now goes to {target}, not only what matched the filter of {source}. | {sender} adresinden gelenlerin tamamı artık {target} klasörüne düşer, yalnız {source} filtresine uyanlar değil. |
| Result, 5b | Mail from {sender} won't go to {source} anymore. | {sender} adresinden gelenler artık {source} klasörüne düşmeyecek. |
| Result, several senders; 5b, several [PROPOSED] | {count} messages moved. Mail from these {senders} senders now goes to {target}. · Mail from these {senders} senders won't go to {source} anymore. | {count} ileti taşındı. Bu {senders} göndericiden gelenler artık {target} klasörüne düşer. · Bu {senders} göndericiden gelenler artık {source} klasörüne düşmeyecek. |
| Result, 8b | Only new mail goes to {target}. Earlier mail stayed where it was. | Yalnız bundan sonra gelenler {target} klasörüne düşer. Eskiler yerinde kaldı. |
| Under the result | Open filter · Undo takes back the change to the filter and the move together. | Filtreyi aç · Geri al, hem filtre değişikliğini hem taşımayı geri alır. |
| Undone | Undone. {count} messages are back where they were. | Geri alındı. {count} ileti eski yerine döndü. |
| Undone, 9 | Filter change undone. {count} messages you moved later stay where they are. | Filtre değişikliği geri alındı. Sonradan taşıdığınız {count} ileti yerinde kaldı. |
| Refused, 10d | {target} was deleted on another device. The message is back where it was. | {target} klasörü başka bir cihazda silinmiş. İleti yerine döndü. |
| Refused, several messages; another reason | … {count} messages are back where they were. · The text "Filter full", or "The server did not accept it.", in place of the first sentence | … {count} ileti yerine döndü. · İlk cümlenin yerine "Filtre doldu" ya da "Sunucu bunu kabul etmedi." metni |
| Spam, 12b | Move it out of Spam first. · Move it out of Trash first. | Önce Spam'den çıkarın. · Önce Çöp Kutusu'ndan çıkarın. |
| Archived → Primary | This message is archived. · Move to inbox | Bu ileti arşivde. · Gelen kutusuna taşı |
| Not in the inbox → Primary: in a folder of the provider; several, not all in the inbox [PROPOSED] | This message is not in the inbox. · Some of these messages are not in the inbox. | Bu ileti gelen kutusunda değil. · Bu iletilerin bazıları gelen kutusunda değil. |
| Move menu | Move to folder · Find a folder · Recently used · Other folders · New folder · Moves in your account | Klasöre taşı · Klasör ara · Son kullanılanlar · Diğer klasörler · Yeni klasör · Hesabınızda taşınır |
| While dragging | {count} messages · Drop in {target} | {count} ileti · {target} klasörüne bırak |
| While dragging, over Archive; Spam; Trash; a folder of the account | Drop in Archive · Drop in Spam · Drop in Trash · Drop in {target} in your account | Arşive bırak · Spam'e bırak · Çöp Kutusu'na bırak · Hesabınızdaki {target} klasörüne bırak |
| While dragging, over Primary; over a target that has all of them; mail that is a draft or was only sent [PROPOSED] | Drop in Primary · Already there. · Only mail you received can go there. | Birincil'e bırak · Zaten orada. · Oraya yalnız size gelen iletiler konabilir. |
| Palette | Make this move permanent · Go to {folder} | Bu taşımayı kalıcı yap · {folder} klasörüne git |
| Sender menu | All messages from this sender · Always put in… · Copy address · Unsubscribe | Bu göndericinin tüm iletileri · Hep şu klasöre gelsin… · Adresi kopyala · Abonelikten çık |
| Select all | All {count} shown messages are selected. · Select all {total} messages in {folder} | Görünen {count} iletinin hepsi seçili. · {folder} klasöründeki {total} iletinin tümünü seç |
| Order in the strip; that of the sidebar is in the [menu of a row](#folder-and-editor) | Move earlier · Move later | Başa doğru taşı · Sona doğru taşı |

## Next round

Approved by the owner on 2026-12-29 as follow-ups, **not scheduled** and not part of P24–P27. The order is the order of work; each one needs its own specification
first. Why these: [research](../research/folders-2026-12-29.md#ideas-and-their-order).

| Order | Idea | What it does |
|---:|---|---|
| 1 | Turn a search into a folder | A button above the results makes a folder from the search. A condition a filter cannot hold, such as words of the text, is named and left out |
| 2 | Clean up a sender | For all mail of one sender: everything, keep only the last, or older than 10 days, into Archive or Trash. Once, after a question with the number (I-08); never a lasting rule that deletes |
| Later | Reply and archive | Sending archives the conversation; Undo of the sending takes both back |
| Later | Choose the swipe actions | Archive, read, snooze or move for each side |
| Later | Subscriptions screen | Newsletters by sender with their number; leave or put in a folder |
| Later | Suggest a filter | After the third single move of the same sender into the same folder |
| Later | Mute a conversation | New replies stay out of Primary and make no notice |

Decided against: one row per sender (it needs another list) and a delivery hour for a folder (a silent folder is enough).
