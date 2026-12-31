# P22 — Design, direction B: task specifications

> Last updated: 2026-12-31 — P26.20, P24.07, P22.21, P22.08, P22.07, P22.06, P22.05, P22.04, P22.03, P22.02, P22.01, P22.00
> Source: owner decision of 2026-12-24 (direction B, "airy and warm"); [live run of 2026-12-24](../../quality/live-gmail-2026-12-24.md) (L14–L16); code reading at `c33a74d` · Owner of: the design specification (tokens, measures, states) and the task specifications P22.01–P22.08

P22 changes appearance, layout and the application shell. The behaviour comes from [P21](p21-wiring.md), whose [shared
rules](p21-wiring.md#shared-rules) (stable sources, lazy chunk, no dead control, accessibility, EN + TR) stay in force.
Where the design needs behaviour that P21 did not build, [Design against code](#design-against-code) decides per item:
small enough for P22, or not drawn.

> **Where the local prototype is.** On the development machine, in the working tree: `.setup/design-b/` (git-ignored): `prototype/` (pages, `towhom.css`, `icons.json`; open a state with `prototype/mail.html#state=select&theme=dark&lang=en`), `shots/` (`<page>-<state>-<width>-<theme>[-en|-more].png`),
> `screens.md`, `components.md`, `tokens.md` (Turkish). Open the screenshots of the states of your task before you start and compare the real app with them before you finish. If the folder is missing, this document alone is binding.

## How to read a task

- `C/` = `apps/client/src/`, `T/` = `apps/client/tests/`, `E/` = `apps/client/e2e/`. Line numbers are those of
  `c33a74d`; search by function name.
- "The local prototype" is a folder of static HTML pages with one stylesheet (`towhom.css`), an icon file (`icons.json`)
  and screenshots. Its path is local and git-ignored, so it is an aid, not a source. **The committed source of truth is
  the code and the tables of this file.** Where the prototype and this file differ, this file wins.
- `mail/default`, `reader/move` … are state names of the prototype. Each state has one owner task, which finishes it
  from 640 px up. P22.08 finishes the phone width (360–639) of all states.
- "CSS §n" is a numbered section of `towhom.css`: 1 base, 2 components, 3 shell and sidebar, 4 list, 5 reader, 6
  composer, 7 search and commands, 8 sign-in and onboarding, 9 settings, 9b menu layer / file preview / prompt, 10
  narrow layouts.
- "Real App" means `<App/>` mounted by `T/app-support.tsx`. "Real browser" means a Playwright spec: layout, contrast,
  focus and overflow cannot be proven in jsdom.
- Every listed test case is new or changed and is seen red first. A case marked "stays green" is a guard: it already
  holds at `c33a74d` and must hold after the change. If another case turns out to pass before the change, attach it to
  the behaviour that makes it red or mark it as a guard in the commit; never report it as seen red. **NOT RUN:** this
  file is a specification; none of its tests exists or has run.
- `[TARGET]` = not measured. `[PROPOSED]` = a default chosen here that the implementer may correct with a stated reason.
- A split `<ID>a/<ID>b` is one independently mergeable change per letter, in that order, with its own commit.

## Shared rules

1. **Copy, then correct.** Copy the named CSS section and the markup of the state, keep the class names, then apply the
   corrections of [Known defects of the prototype](#known-defects-of-the-prototype).
2. **Hooks are a contract.** The `data-*` hooks, IDs, roles and class names of
   [Hooks](#hooks-that-tests-and-benches-rely-on) keep working. A hook that must change is changed in the same commit as
   its tests, with the reason in the commit message. An expected value is never changed only to turn a test green.
3. **Only tokens.** No colour, font size or shadow literal in a component or in the layout CSS; logical properties only
   (`inset-inline-start`, never `left`).
4. **No new data.** No new endpoint, contract change or client schema migration in P22. One exception is named in
   P22.03c.
5. **HTML mail is not styled.** The reader stays in its sandboxed frame. `READER_CSP`, `READER_SANDBOX`, the sanitizer
   and the remote content rules of [mime-reader.md](../../../.claude/rules/mime-reader.md) and
   [ADR-0003](../../adr/0003-html-reader-sandbox.md) do not change. Host CSS only sets the box around the frame.
6. **Text.** Every visible text and accessible name is a key in `C/i18n/locales/en.json` and `tr.json` in the same
   commit (I-14, `npm run i18n:check`). Reuse a key when its meaning is the same; [New texts](#new-texts) lists the new
   ones.
7. **Keyboard.** Reading order is sidebar → list → reader. A menu or dialog takes the focus when it opens and gives it
   back to its opener when it closes. Focus never falls to `<body>`. Icon buttons have an `aria-label`; a tooltip never
   holds the only name.
8. **Text can grow.** Bars, rows and buttons that hold text use `min-block-size`, never a fixed `block-size`. The list
   row is the only fixed height, and it follows the text size (see [Measures](#measures)).
9. **50 ms.** An action changes only its rows in the urgent render (`act`, `C/features/mail/MailWorkspace.tsx:810`).
   Notices, bars and the next message follow in `startTransition`. No new prop may break the `memo` of a row or a pane.
10. **No private data.** Fixtures use `example.com`, `example.org`, `.example` and invented names only.
11. **Live runs.** No P22 test contacts a real provider.

## Order and file ownership

One writer does the tasks in this order. Each file is restyled once, by its owner task; later tasks only add to it.

| Order | Task | Owns (creates or rewrites) | Later tasks may only add |
|---|---|---|---|
| 1 | P22.01a, b | `C/design/**`, `apps/client/vite.config.ts`, `index.html`, `main.tsx`, `E/harness/controls.*` | CSS sections to `C/design/css/*` |
| 2 | P22.02a, b, c | `C/features/signin/SignedInView.tsx`, `C/features/mail/SignedInMail.tsx`, `C/app/AppShell.tsx`, new `C/features/shell/*`, new `C/features/mail/MoveMenu.tsx`, `ActionNoticeBar`, `DraftNoticeBar`, `OutgoingBar.tsx`, `C/features/commands/*`, `StartScreen.tsx`, `SignOutQuestion.tsx` | props |
| 3 | P22.03a–d | `InboxRow.tsx`, `InboxList.tsx`, `virtualList.ts`, `MailboxTree.tsx`, `SyncHealth.tsx`, `DraftsView.tsx`, `MailSearch.tsx`, `C/store/importance.ts` | — |
| 4 | P22.04a–c | `MailActions.tsx` (`ActionBar`), `MessageReader.tsx`, `Attachments.tsx`, `ReminderPicker`, `C/reader/frame.ts` | — |
| 5 | P22.05a–c | `Composer.tsx`, `RecipientField.tsx`, `FromField.tsx`, `RichEditor.tsx` | — |
| 6 | P22.06a, b | `SignInScreen.tsx`, `AppLockGate`, `C/features/onboarding/*`, `McpConsent.tsx`, `AccountDeletionInfo.tsx` | — |
| 7 | P22.07a–d | `C/features/settings/*`, `DeveloperSettings.tsx`, `ApprovalQueue.tsx`, `DeviceSecurity.tsx`, `PlanPanel.tsx`, `ReconnectMailbox.tsx` | — |
| 8 | P22.08a–c | CSS §10, state components, visual baselines | — |

`MailWorkspace.tsx`, `T/app-support.tsx` and the two locale files are touched by most tasks, so no two tasks run in
parallel. P21.14 edits `MessageReader.tsx`; it is merged before P22.04 starts.

## Tokens

Target: `C/design/tokens.ts`, `stylesheet.ts`. "new" = the role does not exist in `Palette` today.

### Colour roles

| Role | | Light | Light, more | Dark | Dark, more | Used for |
|---|---|---|---|---|---|---|
| `bg` | | `#FFFFFF` | `#FFFFFF` | `#1F1E1C` | `#000000` | List, reader, settings page, fields |
| `app` | new | `#EFEFEC` | `#EFEFEC` | `#161513` | `#000000` | Shell ground: sidebar, sign-in, onboarding, settings menu, `<body>` |
| `surface` | | `#F6F6F4` | `#F6F6F4` | `#262522` | `#0E0D0C` | Neutral notice, attachment card, read-only field |
| `surfaceRaised` | | `#FFFFFF` | `#FFFFFF` | `#2A2926` | `#171614` | Menu, dialog, composer, palette |
| `hover` | new | `#F3F3F0` | `#F3F3F0` | `#282724` | `#1B1A18` | Pointer over a row |
| `current` | new | `#EAE9E4` | `#EAE9E4` | `#35332F` | `#2B2926` | **Open** message, active menu row, chip, disabled button |
| `selected` | new | `#DFEFE7` | `#DFEFE7` | `#203A30` | `#12382A` | **Ticked** message, pressed filter, active palette row, search match |
| `border` | | `#E4E3DF` | `#66635C` | `#383631` | `#ABA79E` | Dividing lines only |
| `borderStrong` | new | `#807D75` | `#66635C` | `#8F8B82` | `#ABA79E` | Edge of field, checkbox, secondary button |
| `text` | | `#1F1E1B` | `#000000` | `#EEECE7` | `#FFFFFF` | |
| `textMuted` | | `#5F5C55` | `#33312C` | `#B4AFA5` | `#DEDBD4` | |
| `accent` | | `#1D6B52` | `#0F4A37` | `#2E8064` | `#9BE3C8` | **Fill only**: primary button, checked box |
| `accentHover` | new | `#165642` | `#0A3627` | `#286F57` | `#B8EFD9` | |
| `accentText` | | `#1D6B52` | `#0F4A37` | `#86D1B3` | `#9BE3C8` | Links, open-message bar, unread dot, progress |
| `onAccent` | | `#FFFFFF` | `#FFFFFF` | `#FFFFFF` | `#000000` | |
| `focusRing` | | `#1D6B52` | `#0F4A37` | `#86D1B3` | `#9BE3C8` | |
| `success` | | `#17703C` | `#0B5229` | `#7CCB8F` | `#9BE6AC` | Never alone: always with a check icon and text |
| `warning` | | `#8A5300` | `#5E3800` | `#E7AF4C` | `#FFD583` | |
| `danger` | | `#BE2A2A` | `#8C1515` | `#FF9C94` | `#FFBDB7` | |
| `warningSoft` | new | `#FBF1DF` | `#FBF1DF` | `#3A2E16` | `#3A2E16` | Warning notice ground |
| `dangerSoft` | new | `#FBECEC` | `#FBECEC` | `#432321` | `#432321` | Danger notice ground, invalid chip |
| `star` | new | `#B87400` | `#7A4D00` | `#E7AF4C` | `#FFD583` | Icon only |
| `toast` | new | `#23221F` | `#000000` | `#EEECE7` | `#FFFFFF` | Notice ground |
| `onToast` | new | `#F6F5F2` | `#FFFFFF` | `#1F1E1B` | `#000000` | |
| `toastAction` | new | `#93D9BE` | `#A9EBD2` | `#17573F` | `#0F4A37` | |

`info` stays `accentText`. Three values are not colour roles and live in `stylesheet.ts` beside the palette blocks:

| Value | Light | Light, more | Dark | Dark, more |
|---|---|---|---|---|
| `--color-scrim` | `rgba(40,38,33,.36)` | `rgba(0,0,0,.6)` | `rgba(0,0,0,.6)` | `rgba(0,0,0,.75)` |
| `--shadow-pop` | `0 2px 4px rgba(40,38,33,.06), 0 16px 40px rgba(40,38,33,.18)` | as light | `0 0 0 1px #45423C, 0 16px 40px rgba(0,0,0,.5)` | as dark |
| `--frame-line` (edge of the white mail frame) | `border` | `border` | `transparent` | `transparent` |

### Contrast

Worst value over the seven grounds `bg`, `app`, `surface`, `surfaceRaised`, `hover`, `current`, `selected`. Required:
text 4.5 (standard) and 7 (more); non-text 3. Computed from the values above.

| Palette | text | textMuted | accentText | success | warning | danger | onAccent / accent | onAccent / accentHover | warning / warningSoft | danger / dangerSoft | onToast | toastAction | focusRing | borderStrong | accent on bg, surface |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| light | 13.71 | 5.49 | 5.27 | 5.05 | 5.21 | 4.86 | 6.41 | 8.59 | 5.65 | 5.15 | 14.59 | 9.78 | 5.27 | 3.38 | 5.92 |
| light, more | 17.27 | 10.69 | 8.41 | 7.67 | 8.46 | 7.74 | 10.22 | 13.38 | 9.18 | 8.20 | 21.00 | 15.50 | 8.41 | 4.93 | 9.44 |
| dark | 10.41 | 5.63 | 6.89 | 6.32 | 6.22 | 6.10 | 4.79 | 6.00 | 6.72 | 6.95 | 14.12 | 7.20 | 6.89 | 3.62 | 3.20 |
| dark, more | 12.92 | 9.35 | 8.75 | 8.81 | 9.29 | 8.13 | 14.22 | 16.39 | 9.54 | 8.80 | 21.00 | 10.22 | 8.75 | 5.39 | 13.14 |

- `star` as an icon: 3.12 light, 5.98 light more, 6.22 dark, 9.29 dark more.
- The accent hue of the four palettes is 158–161°, inside the 8° limit of the existing test.
- Known limit: in dark, `accent` on `selected` is 2.57. The checked box is therefore identified by its white check mark
  (4.79 on `accent`), and lines, dots, focus and progress use `accentText`, never `accent`.

### Account and avatar colours

They carry no meaning: an account dot always has the account name beside it, an avatar the sender's name.

| # | Account, light | Account, dark | Avatar, light (ground / letters) | Avatar, dark (ground / letters) |
|---|---|---|---|---|
| 1 | `#2F66AC` | `#7FAEE6` | `#DDE8F8` / `#1F4C86` | `#22344D` / `#B4D0F5` |
| 2 | `#B4552D` | `#E08A62` | `#E6E1F6` / `#54399A` | `#332C50` / `#CFC2F7` |
| 3 | `#7A4FB5` | `#B18CE6` | `#F7DDEA` / `#8A2A5B` | `#48263A` / `#F3BBD6` |
| 4 | `#8A6A12` | `#D3AE52` | `#DDEBEC` / `#1C5A62` | `#1E3B40` / `#A6D6DD` |
| 5 | `#A33D6B` | `#E58BB3` | `#F9E0D9` / `#8F3620` | `#4A2A21` / `#F5BDAB` |
| 6 | `#2B7A78` | `#6FC2BF` | `#F3E7C9` / `#6B4C0B` | `#42361A` / `#EBD08E` |

Lowest contrast: account dot 4.04 (light) and 4.54 (dark) on any ground; avatar letters 6.14 and 7.57 on their ground.
In "more" the letters take the `text` colour (at least 11.8). Accounts get colours 1–6 in the order in which they were
added, then again from 1; there is no colour choice. The avatar number is
`(sum of the UTF-16 code units of the shown name) % 6 + 1`.

## Measures

### Type

| Token | px at 16 px root | Used for |
|---|---|---|
| `xs` | 12 | Date, count, hint, badge, group heading |
| `sm` | 13 | Subject and snippet in the list, notice, field label |
| `base` (new) | 14 | Body text of the app, sender in the list, buttons |
| `md` | 15 | Sender in the reader, composer text, dialog heading of a section |
| `reading` (new) | 16 | Message text, lead text, palette field |
| `lg` | 17 | Dialog title, wordmark, list title at 640–1023 |
| `xl` | 20 | List title |
| `2xl` | 24 | Message subject, settings title |
| `3xl` | 30 | Sign-in and onboarding title (26 below 640 px) |

Keep the object order `xs, sm, base, md, reading, lg, xl, 2xl, 3xl`: a test requires rising values. Line height: body
1.43, message text 1.625, composer 1.6. Weights 400, 500, 600. Fonts are unchanged (system fonts; none is loaded).

**By width** (tokens, not new sizes, except the 22):

| Element | ≥ 1024 | 768–1023 | 640–767 | < 640 |
|---|---|---|---|---|
| List title | 20 | 17 | 15 | 20 |
| Comfortable row: sender / subject / snippet | 14 / 13 / 13 | same | same | 15 / 14 / 13, line tracks 22 / 20 / 19 |
| Compact row: sender / subject | 13 / 13 | same | same | same |
| Message subject | 24 | 24 | 24 | 22, line height 28 |
| Tree, account and settings menu rows | 14 | same | same | 15 |
| Composer text; other fields | 15; 14 | same | same | at least 16 |

**Text size.** Every `--font-size-*` is multiplied by `--text-scale` (0.85–2). Choices in Settings [PROPOSED]: Small
0.9, Normal 1, Large 1.2, Extra large 1.5. Scale 2 stays a tested limit.

### Spacing, radii, motion

- `space` is unchanged: 4, 8, 16, 24, 32, 40, 48, 64.
- `radius`: `sm` 6, `md` 12, `lg` 16. Dialog and phone sheet 20, tree row 10, menu row 8, compact list row 8.
- Motion: hover `fast` 100 ms; menu, palette, notice, dialog `base` 150 ms (8 px rise and fade); composer window and
  drawer `slow` 200 ms. With reduced motion every duration is 0 and the spinner stands still beside its text.

### Density

| Token | Comfortable (default) | Compact | Coarse pointer |
|---|---|---|---|
| `listRow` | 76 | 48 | same as density |
| `control` | 40 | 32 | 48 |
| `paneGap` (outer edge of the shell, no longer a gap between panes) | 12 | 8 | same |
| `rowPaddingX` | 12 | 8 | same |

**Row height in px** = `round(listRow × max(1, textScale) × rootFontPx / 16)`. JavaScript computes it, because the
virtual list places rows by index × height; the row gets it as an inline height, as today. Line tracks inside the row
are multiplied by `--text-scale` in CSS.

Rows fully visible with the default text size. **Required floor**, the only numbers a test asserts: comfortable 10 at
1440×900, compact 14 at 1280×800. Measured on the prototype, for orientation: comfortable 10 at 1440×900 and 9 at
1280×800; compact 17 at 1440×900, 15 at 1280×800, 14 at 1024×768.

### Shell, panes, breakpoints

| Width | `data-layout` | Sidebar | List | Reader | Other |
|---|---|---|---|---|---|
| ≥ 1280 | `three` | 264 | 412 | rest | outer edge `paneGap`; list and reader are one white sheet with a 1 px line between them and 16 px outer corners |
| 1024–1279 | `three` | 224 | 320 | rest | composer window fills the reader |
| 640–1023 | `two` | drawer, 288 over both panes | `clamp(296, 40vw, 320)` | rest | no outer edge, no corners |
| < 640 | `one` | one pane at a time: `nav` → `list` → `reader` | | | control height 48, bottom bar on the list |

`LAYOUT_BREAKPOINTS` (640, 1024) and the names `three`, `two`, `one`, `nav`, `list`, `reader` do not change. All widths
are in `rem`, so a larger browser font widens them.

| Element | Size |
|---|---|
| Pane header, reader bar, bulk bar | min 60; compact 48; phone 56 (reader bar) |
| Sidebar head / foot | min 52 / control height |
| Tree row, account row | min 34; phone 48 |
| Icon in a control / small icon | 18 / 14, stroke 1.75 |
| Avatar in list and message / in a collapsed message | 36 / 28 |
| Checkbox | 20; compact row 16 (its hit area is the 32 px wide start of the row over the full row height) |
| Switch | 44 × 24 |
| Badge | min 22 |
| Menu row | min 36; with two lines 52; phone 48 |
| Menu / dialog / wide dialog / palette | 320 (min 240) / 448 / 576 / 608 |
| File preview | 960 × 736, phone full screen |
| Reader text column | max 720 |
| Collapsed message | min 52 |
| Attachment card | min 248 wide, wraps in a grid |
| Composer window / minimized / reply while writing | 656 × 720 / 384 × 48 / lower 52 % of the reader (larger for the review, P22.05a) |
| Composer row | min 44, label column 68 |
| Settings | menu 264 (224 below 1280), page column max 720, row min 56 |
| Sign-in column / onboarding | 400 / 528, provider list 1000 with a 304 note |

## Icons

`icons.json` holds 72 Lucide icons (1.96.0, ISC) as path data on a 24 × 24 grid. They are copied as data, not added as a
dependency; `NOTICE` gets the ISC attribution, and the MIT one with the names of the icons that Lucide took from Feather
(`T/icon-attribution.test.ts`). Two files keep the entry chunk small, because a module that the entry
imports is put there whole:

- `C/design/icons/entry.ts` (18): app-window, arrow-left, check, chevron-right, circle-alert, circle-check, copy,
  external-link, eye, eye-off, key-round, loader-circle, lock, log-in, server, shield-check, triangle-alert, x.
- `C/design/icons/mail.ts` (54), loaded with the mail area: alarm-clock, archive, bell, bold, book-open, bot, calendar,
  calendar-clock, chevron-down, chevron-left, chevron-up, clock, code, download, ellipsis, file-archive, file-pen,
  file-text, file-x, folder, folder-input, forward, image, image-off, inbox, italic, list, list-filter, log-out, mail,
  mail-open, mail-x, maximize-2, menu, minus, monitor-smartphone, octagon-alert, palette, paperclip, plus, refresh-cw,
  reply, reply-all, search, search-x, send, settings, shield-alert, signature, square-pen, star, sun, trash-2, wifi-off.

`<Icon of={archive} />` renders `<svg class="icon" aria-hidden="true">`. Direction icons (arrow-left, chevron-left,
chevron-right, reply, reply-all, forward, send, log-in, log-out) also get `icon-dir`, which mirrors them under
`[dir="rtl"]`.

| Task | Icons it puts on screen first |
|---|---|
| P22.01 | the 18 entry icons, in the controls page |
| P22.02 | search, square-pen, settings, menu; in the palette archive, reply, alarm-clock, folder-input, inbox, file-pen; in the folder menu folder, send, octagon-alert, trash-2 |
| P22.03 | star, calendar-clock, chevron-down, paperclip, list-filter, mail-open, ellipsis, search-x, refresh-cw, wifi-off, circle-alert |
| P22.04 | mail, chevron-up, chevron-left, reply-all, forward, clock, sun, calendar, mail-x, list, code, image-off, shield-alert, download, file-text, file-archive, file-x, image |
| P22.05 | minus, maximize-2, bold, italic |
| P22.06 | the entry icons again |
| P22.07 | palette, book-open, signature, bell, monitor-smartphone, bot, log-out, plus |

## Known defects of the prototype

The prototype is static and was not run at text scale 2, with a real focus trap or in Firefox and WebKit. Correct these
while copying:

| # | In `towhom.css` or the markup | In the app |
|---|---|---|
| K1 | `.switch:checked::before` moves with `translateX`, so it leaves the track in RTL | Negative offset under `[dir="rtl"]` |
| K2 | The black check mark is set only for `[data-theme="dark"][data-contrast="more"]`; with OS settings it stays white on a light fill | `--check` is part of every palette block, in the `onAccent` colour |
| K3 | The edge of `.reader-frame` is drawn only for `[data-theme="light"]`, not for a light system theme | `--frame-line` in every palette block |
| K4 | `@media (prefers-reduced-motion)` ignores the app's `data-motion` | `animation: none` under the same two selectors that set the motion tokens to 0 |
| K5 | `.account-dot[data-account="1"]` uses a hook that already holds the account ID | `data-dot="1"` … `"6"` |
| K6 | Hover rules hide the avatar; on a touch screen hover sticks after a tap | All row hover rules inside `@media (hover: hover)` |
| K7 | `:has()` on list rows makes every focus change re-match the list | The checkbox label comes before the row button: `.inbox-select-hit:focus-within ~ .inbox-row .inbox-avatar` |
| K8 | Fixed `block-size` on bars and chips cuts text at larger sizes | Shared rule 8 |
| K9 | The paperclip in a row has no text | Hidden text "Has attachment" |
| K10 | Texts in the prototype come from its own build | Keys of [New texts](#new-texts) |
| K11 | Phone panes are hidden with CSS | The app keeps rendering only the panes that are visible (`visiblePanes`) |

## Hooks that tests and benches rely on

Counts are the test and e2e files that use the hook at `c33a74d`.

### Kept without change

| Area | Hooks |
|---|---|
| App | `#app-root[data-backend]`, `[data-start]`, `[data-session="signed-in"]` (14), `#signed-in-title[data-instance-official]` (2), `[data-app-lock="locked"]`, `[data-question="sign-out"]`, `[data-action="sign-out-confirm"]`, `sign-out-cancel`, `[data-unsent]` |
| Workspace | `.workspace` with `data-layout`, `data-stage`, `data-sidebar`, `data-selection`, `data-filter`, `data-search`; `.workspace-sidebar`, `.mail-list`, `.mail-detail.workspace-reader`, `#workspace-list-title` (12), `.pane-kind` (visually hidden), `#workspace-account-filter` (4) in `label.unified-filter` in the list head |
| List | `.inbox[data-inbox]`, `.inbox li[aria-posinset]`, `.inbox-row[data-message-id]` (45) with `data-unread`, `data-flagged`, `data-pending`, `data-account`, `data-importance`, `aria-current`; `.inbox-select[data-select]`, `.inbox-sender`, `.inbox-subject`, `.inbox-snippet`, `.inbox-account`, `.inbox-star`, `.inbox-source`, `.inbox-importance`, `.inbox-empty`, `.draft-list`, `.draft-row` |
| Tree | `.mailbox-tree`, `.tree-item` (28) with `data-view`, `data-folder-id`, `data-kind`, `data-role`, `data-library`; `[data-section="smart"]`, `[data-section="mailbox"][data-account][data-state]`, `.tree-name`, `.tree-mailbox-name`, `.tree-state`, `.tree-count[data-count]`, `.tree-badge[data-badge]` (visually hidden: `/^Inbox Provider folder/` is an accessible name in `E/selfhost.spec.ts` and `E/session-support.ts`) |
| Actions | `.mail-actions` as `role="toolbar"`, in the list and in `.workspace-reader`; `[data-action]` = `archive`, `trash`, `star`, `unstar`, `read`, `unread`, `spam`, `not-spam`, `snooze`, `follow-up`, `clear-selection`, `compose`, `reply`, `reply-all`, `forward`; `[data-count="selected"]` |
| Notices | `.mail-notice[data-notice]`, `.mail-notice [role="status"]`, `undo`, `dismiss-notice`; `.outgoing [data-send]`, `undo-send`, `edit-send`, `dismiss-send`, `dismiss-send-confirm`, `dismiss-send-cancel` |
| Reader | `article.reader[data-reader]`, `#reader-subject` (6, also the bench), `.reader-message[data-message-id]` (18), `iframe.reader-frame` with `sandbox`, `srcdoc`, `data-remote-blocked`, `data-remote-loaded`; `.reader-remote[data-remote]`, `load-remote`, `[data-warning]`, `[data-sender-address]`, `.reader-thread[data-thread-size]`, `[data-expanded]`, `expand`, `quoted`, `.reader-details`, `.reader-headers`, `.reader-source`, `[data-panel-empty]`, `[data-unsubscribe]`, `[data-remote-only]` |
| Attachments | `.attachment[data-part-id]` with `data-kind`, `data-preview`, `data-save`; `attachment-preview`, `attachment-save`, `attachment-save-confirm`, `attachment-save-cancel`; `iframe[data-preview-kind]`, `[data-refused]` |
| Composer | `form.composer[data-composer]`, `#composer-to` (24), `#composer-cc`, `#composer-bcc`, `#composer-subject`, `#composer-body`, `#composer-from` (native `select`), `#composer-signature`, `#composer-attach`, `#composer-review-title`, `[data-autosave]`, `[data-part]`, `show-bcc`, `send`, `schedule-send`, `confirm-send`, `review-back`, `[data-send-time]`, `format-rich`, `format-plain`, `[data-rich]`, `remove-attachment`, `[data-original-part]`, `[data-size]` (the message size warning; the window size of the form is `data-frame`) |
| Search | `form.mail-search[role="search"]`, `#mail-search-text`, `search`, `search-filters`, `search-clear`, `#mail-search-filters` with inputs named `from`, `to`, `subject`, `after`, `before`, `hasAttachment`, `unread`, `accountId`, `folderId`; `.mail-search-coverage[data-server]` and its `[data-part]` lines, `search-junk-trash` |
| Palette | `[role="dialog"].command-palette`, `.command-palette-option[data-command]`, `[role="dialog"].shortcut-settings`, `[data-shortcut][data-keys]`, `record`, `remove`, `reset`, `reset-all`, `close` |
| Settings | `[data-section]` = `server`, `mailboxes`, `senders`, `offline`, `notifications`, `ai`, `developer`, `privacy`, `data`, `#settings-<id>`, `[data-account-id]`, `[data-developer]`, `[data-security]`, `[data-approvals]`, and every `data-action` inside them |
| Onboarding | `[data-preset]`, `[data-guide][data-screen]`, `#gmail-email`, `#gmail-secret`, `#password-email`, `#password-secret`, `#ms-email`, `#other-*`, `[data-connection]`, `[data-coverage]`, `[data-reconnect]` |

### Changed together with their tests

| Hook today | New | Task | Files | Reason |
|---|---|---|---|---|
| `nav.mail-sections`, buttons "Mail", "Settings", "Custom boxes" | Settings: `[data-action="settings"]` in the sidebar foot; back: `[data-action="settings-back"]`; boxes: `[data-library="boxes"]` | .02a | 11 | The section row is gone; one screen at a time |
| Button "Sign out" in the page head | Same text and `[data-action="sign-out"]`, in the settings menu and in the onboarding head | .02a | 10 | As above |
| `openApp` waits for `nav.mail-sections` | waits for `[data-screen="mail"] .workspace` or `[data-screen="onboarding"]` | .02a | `app-support.tsx` | As above |
| Focused list heading is `h2` | `h1` | .03b | `a11y.spec.ts` | One page heading per screen |
| `ROW_HEIGHT = 64`, `ROW = 64`, `* 64` | `rowHeight()`; the benches read the height of the first `li` | .03a | `mail-screen`, `app-list-stability`, `perf-support.ts`, `workspace-support.ts` | Height follows density and text size |
| `#mark-read-preference`, `#screener-enabled` in the sidebar | Same IDs in Settings › Reading and writing; `actions-support.ts` sets the stored preference through its harness | .03b, .07c | 4 | Settings leave the sidebar |
| `.reminder-tabs [data-tab]`, `section.reminders` in the sidebar | `[data-library]` = `snoozed`, `scheduled`, `followups` in the tree, `section.reminders[data-reminders]` in the list pane with the same `.reminder-item`, `data-status`, `cancel-*` hooks | .03c | 6 | A list like any other |
| `#mail-search-text` always present | Present after `[data-action="search-open"]` or `/` | .03d | 9 | The form opens in place of the list head |
| Two panes: sidebar + list while choosing | Drawer over list and reader | .02a | `workspace-support.ts` | Decision of the design |
| `.sync-health` above the list when all is well | `[data-sync-foot][data-level]` in the sidebar foot; `.sync-health[data-level]` in the list only for a problem; `sync-details` sits in the foot | .03b | 7 | A healthy state needs no panel |
| `select[data-action="move"]` | Button `[data-action="move"]` and options `[data-folder-target="<id>"]` | .02c | 4 | Searchable menu, and the only way in which `V` can open it |
| `[data-section="views"]` = the Focus views and All Inbox, with a visible heading | `[data-section="views"]` = the combined boxes, heading hidden; `[data-section="focus"]` = the views of a decision model, visible heading "Focus" | .03b | `E/workspace-support.ts`, `mail-workspace`, `action-views-ui` | See P22.03b |
| `[data-section="library"] [data-library="drafts"]` | `[data-section="views"] [data-library="drafts"]`; Custom boxes stay in `[data-section="library"]` | .03b | `app-drafts`, `app-send-outcome`, `app-commands` | Drafts is a combined box |
| Folders of every account visible | Only of open accounts; the first account is open at the start | .03b | `E/workspace-support.ts`, `E/actions-support.ts` (both use the first account: stay green), `app-tree` | The tree stays short |
| Button `[data-action="palette"]` in the list head | None; the palette opens with its shortcut | .03b | `commands-ui`, `accessibility`, `accessibility-audit` | Not in the design; every command has its own control on the screen |
| `headers`, `source`, `unsubscribe` directly in the message | Same `data-action`, in the menu behind `[data-action="more"]` | .04a | 8 | One toolbar |
| `#reminder-custom-time` | `#reminder-custom-date`, `#reminder-custom-clock` | .04a | `reminders-ui` | Two native fields |
| `.attachment-confirm` in the card | Same actions in the preview dialog | .04c | 3 | One place for warnings |
| `#composer-undo` in the composer | `#settings-undo-send`; e2e specs write the stored setting | .05a | 6 | A device setting, not a field of a message |
| `details.composer-schedule`, `#composer-send-at` | `[data-action="schedule-open"]`, menu, `#composer-send-date`, `#composer-send-clock` | .05c | 2 | Menu beside Send |
| The value of `#composer-to` holds all recipients | The input holds only the text being typed; `.composer-row[data-field="to"]` has `data-value` with the whole text | .05b | 7 that read it | Recipients are chips |
| Button "Connect" before "Continue in your browser" | "Connect" only while the server is edited | .06a | 18 | One click for the usual case |
| `#signin-server-address` always present | After `[data-action="server-change"]` | .06a | 5 | As above; `startup.spec.ts` waits for `[data-action="signin-continue"]` |
| "Step n of 5/6", `[data-step="intro"]`, `[data-step="ai"]`, `[data-onboarding="done"]` | "Step n of 4"; the last step is `[data-step="first-inbox"]` | .06b | 6 | No required screen after the password |

The registry `T/app-workspace-capabilities.test.tsx` keeps every entry. Its probes go through the new way (for example:
open Settings, choose Reading and writing, switch the Screener on). A probe that needs one more click is right; an entry
set back to `notWired` is not.

## Design against code

What the design shows and the code does not have after P21, or the other way round.

| # | Item | Decision |
|---|---|---|
| D1 | "Starred" and "Sent" over all accounts | **P22.03c.** Two views over local reads; `inboxWhere`, `needsModel`, `leavesList`, titles and empty texts all change |
| D2 | "Snoozed", "Scheduled" as list rows | **P22.03c.** Data is in `useReminders`; subject and recipients from `getMessage` / `getDraft` |
| D3 | "Not sent" row | **P22.03c.** `listDrafts` + `isUnsent` already carry it |
| D4 | Follow-ups: in the code, not in the design | Kept: "Follow up" in the More menu, a "Follow-ups" tree row while there is one |
| D5 | Collapsing the sidebar at ≥ 1024: in the code and in [ux.md](../../product/ux.md), not in the design | Kept: icon `menu` in the sidebar head; in the list head while collapsed |
| D6 | Highlighted search matches | **P22.03d.** `markMatches` over `foldText` |
| D7 | Group heading "From the server, older" inside the results | Not drawn: it breaks index × height. Each such row has the server icon with text; the coverage line gives the number |
| D8 | "2 of them below" for ticked rows outside the view | Not drawn: it would render the bar on every scroll step |
| D9 | Shortcut `V` for Move, `Ctrl/Cmd+,` for Settings, `Drafts` in the palette | **P22.02c.** Commands `mail.move` with the folder menu it opens, `settings.open`, `nav.drafts` |
| D10 | "Search mail for …" in an empty palette | **P22.02c** |
| D11 | Key `!` beside "Report spam", two-key sequences | Not drawn; no such command |
| D12 | A read-only shortcut list with "Change shortcuts" | Not drawn: the existing dialog shows and changes them; it is grouped |
| D13 | "View message" on the "Sent" notice | Not drawn: the sent copy comes later by sync and has no known ID |
| D14 | Previous and next message | Exists (`step`); drawn as chevrons |
| D15 | "To: you and …" | **P22.04b.** "you" only for the mailbox's own address |
| D16 | Upload progress of an attachment | Not drawn: files are sealed on the device; there is no upload to measure |
| D17 | "Not sent" with the refused address marked | Not drawn: the send result has no address. The reason text of P21.06 is shown; an uncertain send says so |
| D18 | Minimize, expand, reply under the message | **P22.05a.** View state only |
| D19 | Custom list for From | Not drawn: the native `select` is styled |
| D20 | Underline, numbered list, quote, rich/plain switch: in the code, not in the design | Kept, in a "More formatting" menu |
| D21 | Signature as plain text; edited in Settings | Settings page added; the composer keeps `#composer-signature` behind the shown signature, so one message can go without it |
| D22 | Default sender | **P22.07c.** Device setting `compose.default_account` |
| D23 | Theme, density, text size, language | **P22.01a** stores and applies, **P22.07b** shows the choices |
| D24 | Number of waiting approvals | **P22.07d**, from the existing list request |
| D25 | Counts "50", "412 / 1,180" in the first sync | Not drawn: the server reports stages, not messages. Percent and connection state are shown |
| D26 | "Connected" badge on the server page | Not drawn; the sync state is in the sidebar foot |
| D27 | Copy buttons (admin message, MCP address) | **P22.06b.** New `PlatformAdapter.copyText(text): Promise<boolean>`; on `false` the text is selected instead |
| D28 | Plan, AI consent and own keys: in the code, not in the design | Kept: Plan under Server, AI under Privacy and data |
| D29 | Views of a decision model, Smart boxes, "Why important?", AI panel | Kept behind the server flags ([ADR-0030](../../adr/0030-start-view-without-decision-model.md)); they use the shared classes, get no design and no baseline |
| D30 | PDF preview, account colour choice, notifications per account, recent searches | Not drawn (owner decision 2026-12-24) |
| D31 | Resizing panes by dragging | Not drawn; stays open in ux.md |
| D32 | Sign-out while no mailbox is connected: not in the design | Added to the onboarding head; without it the user has no way out |
| D33 | Contrast choice in Settings | Not drawn; "more" follows the operating system |
| D34 | Reply all drawn as a window (1440) and as a full pane (1024) | **P22.05a.** Reply all is written under the message like Reply; its review uses the drawn size |
| D35 | Recipient chips with names | **P22.05b.** The draft keeps addresses only, as today; the name is display data of the chip |

## New texts

The Turkish texts are the ones the owner saw. Existing keys are not repeated. A text that is needed and stands in
neither place is added here first, in both languages; the implementer does not invent one.

| Key | English | Turkish |
|---|---|---|
| `shell.openSettings` / `shell.backToMail` / `shell.backToSettings` | Settings / Back to mail / Back to Settings | Ayarlar / Postaya dön / Ayarlara dön |
| `shell.opening.slow` | This takes longer than usual. | Bu her zamankinden uzun sürüyor. |
| `mail.bar.label`, `.boxes`, `.search` | Bottom bar, Boxes, Search | Alt çubuk, Kutular, Ara |
| `mail.tree.accounts` | Accounts | Hesaplar |
| `mail.tree.starred`, `.sent`, `.snoozed`, `.scheduled`, `.followups`, `.unsent` | Starred, Sent, Snoozed, Scheduled, Follow-ups, Not sent | Yıldızlı, Gönderilmiş, Ertelenenler, Zamanlananlar, Takip edilenler, Gönderilemeyenler |
| `mail.message.unread`, `.attachment` | Unread, Has attachment | Okunmamış, Eki var |
| `mail.date.yesterday` | Yesterday | Dün |
| `mail.actions.more`, `.findFolder`, `.noFolder` | More actions, Find a folder, No folder with this name. | Diğer işlemler, Klasör ara, Bu adda klasör yok. |
| `mail.reader.you`, `.moreMessages` | you, Show {count} more messages | siz, {count} ileti daha göster |
| `mail.reader.spoofTitle` | The sender may not be who they appear to be. | Gönderen, göründüğü kişi olmayabilir. |
| `mail.reader.unsubscribeTitle` | Unsubscribe from {sender}? | {sender} listesinden çıkılsın mı? |
| `mail.empty.title`, `.body` | Your inbox is empty, New mail will show up here. | Gelen kutunuz boş, Yeni ileti geldiğinde burada görünür. |
| `mail.listError.title`, `.body` | Messages cannot be shown, The copy on this device could not be read. Your mail is safe on the server. | İletiler gösterilemiyor, Bu cihazdaki kopya okunamadı. İletileriniz sunucuda güvende. |
| `mail.search.scope` | Searches all accounts. Spam and Trash are left out. | Tüm hesaplarda aranır. Spam ve Çöp Kutusu dışarıda kalır. |
| `mail.search.close`, `.removeFilters` | Close search, Remove filters | Aramayı kapat, Filtreleri kaldır |
| `mail.search.chip.from`, `.date`, `.files`, `.unread`, `.account` | From, Date, Files, Unread, Account | Kimden, Tarih, Ekli, Okunmamış, Hesap |
| `mail.compose.saveClose`, `.minimize`, `.expand`, `.shrink`, `.open`, `.delete` | Save and close, Minimize, Expand, Make smaller, Open draft, Delete draft | Kaydet ve kapat, Küçült, Büyüt, Daralt, Taslağı aç, Taslağı sil |
| `mail.compose.short.saved`, `.device` | Draft saved, Saved on this device | Taslak kaydedildi, Bu cihaza kaydedildi |
| `mail.compose.offline` | You are offline. If you press Send, the message is queued and sent once when you are back online. | Çevrimdışısınız. Gönder'e basarsanız ileti sıraya girer ve bağlantı gelince bir kez gönderilir. |
| `mail.compose.chip.remove`, `.invalid` | Remove {recipient}, {recipient}, invalid address | {recipient} alıcısını çıkar, {recipient}, geçersiz adres |
| `mail.compose.formatMore` | More formatting | Diğer biçimler |
| `time.date`, `time.clock`, `time.returns`, `time.sends` | Date, Time, Returns to your inbox on {time}., Will be sent on {time}. | Tarih, Saat, {time} tarihinde gelen kutunuza döner., {time} tarihinde gönderilir. |
| `mail.preview.previous`, `.next`, `.pdfTitle`, `.pdfBody`, `.none`, `.program` | Previous file, Next file, PDF is not previewed here, Save it and open it with the PDF reader on your device., No preview, This file is a program | Önceki ek, Sonraki ek, PDF burada önizlenmez, Kaydedip cihazınızdaki PDF okuyucuyla açın., Önizleme yok, Bu dosya bir program |
| `mail.attachments.saveNamed` | Save {name} | {name} dosyasını kaydet |
| `mail.tree.entries` | {count} messages | {count} ileti |
| `reminders.scheduled.message` | Scheduled message | Zamanlanmış ileti |
| `mail.empty.starred`, `.sent` | No starred messages., No sent messages. | Yıldızlı ileti yok., Gönderilmiş ileti yok. |
| `mail.empty.starred.body`, `mail.empty.sent.body`, `mail.drafts.emptyBody` | Star a message to find it here again., What you send shows up here., What you write is kept here until you send it. | Bir iletiyi yıldızlayın, burada durur., Gönderdiğiniz iletiler burada görünür., Yazdıklarınız gönderilene kadar burada durur. |
| `reminders.followups.emptyBody` | Choose "Follow up" in the menu of a message to be reminded when nobody answers. | Yanıt gelmezse hatırlatılması için bir iletinin menüsünden "Takip et"i seçin. |
| `mail.empty.accounts`, `.body` | No active mailbox, Connect a mailbox to see your mail here. | Etkin posta kutusu yok, Postalarınızı burada görmek için bir posta kutusu bağlayın. |
| `mail.search.tryRemovingMany`, `.tryWords` | Try removing a filter: {filters}., Check the spelling, or search with fewer words. | Bir filtreyi kaldırmayı deneyin: {filters}., Yazımı denetleyin ya da daha az sözcükle arayın. |
| `mail.reader.to`, `.others` | To: {recipients}, {names} and {count} others | Kime: {recipients}, {names} ve {count} kişi |
| `mail.reader.emptyHint.move`, `.open` (joined by a comma) | {keys} to move, {open} to open | {keys} ile gezin, {open} ile aç |
| `mail.search.tryRemoving` | Try removing the "{filter}" filter. | "{filter}" filtresini kaldırmayı deneyin. |
| `mail.compose.changeSubject` | Change subject | Konuyu değiştir |
| `time.snoozeTitle`, `time.sendTitle` | When should it come back?, When should it be sent? | Ne zaman geri gelsin?, Ne zaman gönderilsin? |
| `session.confirm.more` | and {count} more | ve {count} ileti daha |
| `notify.ask.title`, `.body` | Notify you about new mail?, Only while ToWhom is open. Sender and subject stay hidden; you can show them in Settings. | Yeni iletide haber verelim mi?, ToWhom açıkken gelir. Gönderen ve konu görünmez; Ayarlar'dan açabilirsiniz. |
| `commands.group.message`, `.go`, `.other`, `commands.cmd.move`, `.settings`, `.drafts`, `commands.palette.searchFor` | On the open message, Go to, Other, Move to a folder, Open settings, Go to Drafts, Search mail for "{text}" | Açık iletide, Git, Diğer, Klasöre taşı, Ayarları aç, Taslaklara git, "{text}" geçen postaları ara |
| `commands.palette.move`, `.run`, `.close` | move, run, close | gezin, çalıştır, kapat |
| `commands.shortcuts.group.navigation`, `.writing`, `.message` | Navigation, Writing, Message | Gezinme, Yazma, İleti |
| `signin.server.change`, `signin.server.own`, `signin.setup.have` | Change, Change it if you run your own server, I have a setup code | Değiştir, Kendi sunucunuz varsa değiştirin, Kurulum kodum var |
| `signin.expired.title`, `.body`, `.note` | Sign in again, Your session expired. Your mail, drafts and unsent messages are locked on this device., Sign in with the same account to pick up where you left off. | Yeniden giriş yapın, Oturumunuzun süresi doldu. Postalarınız, taslaklarınız ve gönderilmemiş iletileriniz bu cihazda kilitli duruyor., Aynı hesapla girince kaldığınız yerden açılır. |
| `onboarding.secret.show`, `.hide`, `.spaces`, `onboarding.copy`, `.copied`, `.showSteps` | Show password, Hide password, Spaces do not matter., Copy message, Copied, Show the steps | Şifreyi göster, Şifreyi gizle, Boşluklar önemli değil., İletiyi kopyala, Kopyalandı, Adımları göster |
| `onboarding.method.appPassword`, `.microsoft`, `.password` | App password, Sign in with Microsoft, Password | Uygulama şifresi, Microsoft ile giriş, Şifre |
| `onboarding.presetHint.google_workspace`, `.microsoft_365`, `.fastmail`, `.other` | Work or school address at Google, Your organization's Microsoft account, @fastmail.com and your own domain, Server settings are looked up for you | Google'daki iş ya da okul adresi, Kuruluşunuzun Microsoft hesabı, @fastmail.com ve kendi alan adınız, Sunucu ayarları otomatik aranır |
| `onboarding.keep.title`, `.details`, `.password`, `.notTitle`, `.not` | What your server keeps, Message details such as sender, subject and date, Your password, only in the encrypted vault, What it does not keep, Message text and attachments | Sunucunuzda ne durur, Gönderen, konu ve tarih gibi ileti bilgileri, Şifreniz, yalnız şifreli kasada, Ne durmaz, İleti metinleri ve ekler |
| `onboarding.gmail.steps.open`, `.openHint` | Open Google's page, Opens in a new tab; you may have to sign in. | Google'ın sayfasını açın, Yeni sekmede açılır, oturum açmanız istenebilir. |
| `onboarding.gmail.steps.name` | Type "ToWhom" as the name and choose "Create" | Ad olarak "ToWhom" yazıp "Oluştur"u seçin |
| `onboarding.gmail.steps.copy`, `.copyHint` | Copy the 16-letter password and come back here, Google shows it only once. | 16 harfli şifreyi kopyalayıp buraya dönün, Google onu yalnız bir kez gösterir. |
| `onboarding.gmail.blockedAdmin.messageLabel` | A message you can send to your admin | Yöneticinize gönderebileceğiniz ileti |
| `settings.signature.save` | Save signature | İmzayı kaydet |
| `settings.page.accounts`, `.appearance`, `.reading`, `.signature`, `.privacy`, `.devices` | Accounts, Appearance and language, Reading and writing, Signature, Privacy and data, Devices and lock | Hesaplar, Görünüm ve dil, Okuma ve yazma, İmza, Gizlilik ve veri, Cihazlar ve kilit |
| `settings.manage`, `.manageNamed`, `.allAccounts`, `.addAccount` | Manage, Manage {mailbox}, All accounts, Add account | Yönet, {mailbox} hesabını yönet, Tüm hesaplar, Hesap ekle |
| `settings.account.signIn`, `.lastSync`, `.offline` | Sign-in, Last synced {when}, Offline: {window} | Giriş, Son eşitleme: {when}, Çevrimdışı: {window} |
| `settings.offline.refused`, `settings.notSaved` | The server could not be asked for older mail, so nothing changed. Try again., This could not be saved on this device. Try again. | Sunucudan daha eski postalar istenemedi, bu yüzden bir şey değişmedi. Yeniden deneyin., Bu cihaza kaydedilemedi. Yeniden deneyin. |
| `settings.group.reading`, `settings.undo.hint`, `settings.shortcuts.change`, `settings.signature.saved` | Reading, The message is not sent until this time is up., Change shortcuts, Signature saved. | Okuma, Bu süre dolana kadar ileti gönderilmez., Kısayolları değiştir, İmza kaydedildi. |
| `settings.notifications.onDevice`, `.push`, `.pushHint`, `settings.hours.window` | On this device, Notify me in the background, Also while ToWhom is closed. Your browser asks for permission., Hours | Bu cihazda, Arka planda haber ver, ToWhom kapalıyken de. Tarayıcınız izin ister., Saatler |
| `settings.privacy.images`, `.training`, `settings.developer.tools`, `settings.server.current`, `security.lock.off` | Remote images, Your mail and models, Tokens and connections, Server in use, App lock is off. | Uzak görseller, Postalarınız ve modeller, Token'lar ve bağlantılar, Kullanılan sunucu, Uygulama kilidi kapalı. |
| `developer.copy`, `developer.mcp.copy` | Copy, Copy: {name} | Kopyala, Kopyala: {name} |
| `settings.theme`, `.theme.system`, `.light`, `.dark`; `settings.list`, `.comfortable`, `.compact` | Theme, System, Light, Dark; List, Comfortable, Compact | Tema, Sistem, Açık, Koyu; Liste, Ferah, Yoğun |
| `settings.textSize`, `.small`, `.normal`, `.large`, `.xlarge`, `.hint` | Text size, Small, Normal, Large, Extra large, Designed HTML mail keeps its own size; use the zoom of your browser for it. | Yazı boyutu, Küçük, Normal, Büyük, Çok büyük, Tasarımlı HTML iletiler kendi boyutunu korur; onlar için tarayıcının yakınlaştırmasını kullanın. |
| `settings.language`, `.system`, `.en`, `.tr` | Language, System language ({language}), English, Türkçe | Dil, Sistem dili ({language}), English, Türkçe |
| `settings.defaultSender`, `.new`, `.hint`, `.last` | Default sender, New messages, Inside an account's folder, that account is used., The account used last | Varsayılan gönderen, Yeni iletiler, Bir hesabın klasöründeyken o hesap kullanılır., En son kullanılan hesap |

The hint of the other provider cards is the domain (`@gmail.com`, `@outlook.com, @hotmail.com`, `@icloud.com, @me.com`,
`@yahoo.com`): no key. Thundermail has a card too, with the method "Password"; the design leaves it out.

**Existing keys instead of a drawn text.** The words in the app stay; the drawn ones were placeholders:

| Drawn | Key used |
|---|---|
| "Tüm hesaplar" in the account filter | `mail.unified.allAccounts`; name `mail.unified.accountFilter` |
| "İstenmeyen", "İstenmeyen olarak bildir" | `mail.folder.role.junk`, `mail.actions.spam` |
| "Güncel, az önce", "Giriş gerekiyor", "2 değişiklik bu cihazda bekliyor…" | `mail.health.*` |
| "Google şifreyi kabul etmiyor…", "Şifreyi yenile" | `mail.reconnect.intro`, `mail.reconnect.action` |
| Sign-out question, "Sil ve oturumu kapat" | `session.confirm.*` |
| "ToWhom başka sekmede açık" | `start.elsewhere.*` |
| "Bu cihazdaki verileri sil" with its question | `signin.data.*` |
| First sentence of the trust note | `onboarding.note.body` |
| Button "Uygulama şifreleri sayfasını aç" | `onboarding.gmail.link.appPasswords` |
| "Google bu şifreyi kabul etmedi…" | `onboarding.connect.problem.refused`; in step 4 `mail.reconnect.intro` |
| "Posta kutunuz bağlandı", its sentence, "Gelen kutusunu aç" | `onboarding.done.title` once connected, before that `onboarding.first.title`; `onboarding.first.body`; `onboarding.first.open` (this file calls that button "Open inbox") |
| "Hesabı kaldır" with its question, "Giden adı" | `settings.mailboxes.*`, `settings.senders.name` |
| "Onayınızı bekleyen", its number for screen readers | `approvals.title`, `approvals.pendingCount` |
| Search coverage, sending and result notices, remote images | `mail.search.coverage.*`, `mail.outgoing.*`, `mail.actions.*`, `mail.reader.remote*` |

Changed Turkish texts: `mail.compose.cc` "Bilgi (Cc)", `mail.compose.bcc` "Gizli (Bcc)". `settings.language.en`,
`.tr` and `settings.textSize.normal` read the same in both files and join the reviewed list `SAME_IN_TURKISH` (`T/accessibility.test.tsx`).

---

### P22.01 — Tokens, icons, controls

**Why.** The shipped app has the old blue palette and unstyled controls (L15). Every later task needs the same colours,
controls, icons and menu behaviour, and a theme choice needs a place to live before the first paint.

**Split:** **P22.01a** tokens, CSS structure, stored appearance, first paint · **P22.01b** icons and control components.

**Scope**

- **a.** `C/design/tokens.ts`, `stylesheet.ts`: the values of [Tokens](#tokens) and [Measures](#measures). Account,
  avatar, scrim, shadow, `--frame-line` and `--check` go through the same eight palette blocks as the colours (K2, K3).
- **a.** Replace the rule table of `C/design/layout.ts` by CSS strings, so that blocks can be copied:
  `C/design/css/base.ts` (§1, §2 and the menu part of §9b), `auth.ts` (§8), `workspace.ts` (§3–§7, rest of §9b),
  `settings.ts` (§9), `narrow.ts` (§10) and `legacy.ts` (the rules of today that no task has replaced yet).
  `buildLayoutStylesheet()` keeps its name and returns all of them: 12 harnesses call it.
- **a.** `legacy.ts` is written with `:where(…)`, so it never wins over a new class; today's `.workspace-pane
  button:not(.tree-item):not(.inbox-row)` would beat `.btn`. Each task deletes its part. P22.08 asserts that the file is
  gone. As built there is a second one, `legacyEntry.ts`: screens without styles of their own keep the browser's look
  under the reset of `base.ts`. The task that redraws a screen takes it out of the list `SCREENS` there; P22.08 asserts
  that both files are gone. Done in P22.08: what the design does not draw (D29) uses the shared controls and `css/extras.ts`.
- **a.** `main.tsx` adds only tokens, `base` and `auth` to the page. The mail area chunk adds `workspace`, `settings`
  and `narrow` through `installStyles(id, css)` (`C/design/install.ts`, once per ID) when `mailArea.tsx` loads, before
  it renders.
- **a.** Appearance store in `C/design/appearance.ts`: `readAppearance(storage)`, `saveAppearance(storage, prefs)`,
  `currentAppearance()`, `subscribeAppearance()`, `rowHeight()`. One `localStorage` record `towhom.appearance`: `{ v: 1,
  theme, density, textScale, locale }`. An unknown field, a wrong type or a value outside its range is ignored on its
  own; the rest applies. As built: a text size outside 0.85–2 goes to the nearest end, and a record of another version is
  not read at all, because its fields may mean something else. It holds no personal data and stays after a sign-out. In a "public computer" session a choice
  is applied but not written.
- **a.** `applyAppearance` also records the resolved values, so the 11 harnesses that call it before they render get the
  right row height without a new prop. Without a call the values are comfortable, 1, 16 px.
- **a.** **First paint without the wrong theme.** The page CSP allows no inline script, and the module script runs after
  the first paint. The Vite plugin therefore emits `/appearance-boot.js`, a classic script like `CSP_BOOT_PATH`, placed
  in `<head>` after the CSP element. It reads the record and sets `data-theme`, `data-density`, `--text-scale` and
  `lang` on `<html>`; every failure is swallowed. In a build it must be an emitted asset, not a `public/` file: only
  emitted files are in the app-shell precache, and an offline start needs it. `generateBundle` does not run on the dev
  server, but the injected tag does, also on every e2e harness page: there the plugin answers the path itself through
  `configureServer`, as `serviceWorkerEntry` does for `/sw.js`. Without that the page gets a 404 or HTML as a script,
  and the harness specs that assert no page error fail.
- **a.** **Head order.** The CSP element (the meta, or `CSP_BOOT_PATH` in a mobile build) stays the first element of
  `<head>`. The new script and style use `injectTo: 'head'`, never `head-prepend`, which can push the CSP down.
- **a.** Beside the script the plugin injects a `<style data-first-paint>` made from `palettes.*.app` with the ground
  colour and `color-scheme` for light, dark and both OS settings (`style-src` already allows inline styles). Budget 1 KB
  each [TARGET].
- **a.** `C/app/App.tsx:603`: the locale is state, `stored ?? resolveLocale(navigator.languages)`. The effect that
  starts the mail runtimes depends on `locale` (`:707`); read it through a ref there. Otherwise a language change closes
  and reopens the store.
- **b.** `C/design/Icon.tsx` and the two icon files. `C/design/controls/`: `IconButton` (label, tooltip after 500 ms on
  hover and focus with the shortcut, `Escape` hides it), `Notice`, `Badge`, `Field` (label, hint, error bound with
  `aria-describedby`), `Switch`, `Dialog`, `Menu`, `SearchMenu`, `DateTimeFields`, `Avatar`, `AccountDot`, `Skeleton`.
  Plain buttons, inputs and checkboxes stay native elements with the classes of CSS §2.
- **b.** `Dialog` uses `trapTab`, puts the focus on the first field or on the harmless choice, closes on `Escape` and on
  the backdrop (not while busy) and gives the focus back. `Menu` has `role="menu"`, arrow keys, Home, End, first letter,
  `Escape`, outside click; `SearchMenu` is a `combobox` with a `listbox` and folds letters with `foldText`. An open menu
  sets `data-menu-open`; `modalOpen()` in `useWorkspaceCommands.tsx` counts it, so `E` in a menu never archives.
- **b.** New harness `E/harness/controls.html`: every control in every state (default, hover class, focus, disabled,
  busy, invalid, checked). It joins the `SCREENS` table of `E/a11y.spec.ts`.

**First red tests**

- `T/design-tokens.test.ts`: text roles on all seven grounds; `warning/warningSoft`, `danger/dangerSoft`,
  `onToast/toast`, `toastAction/toast`, `onAccent/accentHover` at the text limit; `borderStrong`, `star` and the six
  account colours ≥ 3 on every ground; avatar letters ≥ 4.5, in "more" ≥ 7; the type order; `listRow` 76/48. The
  snapshot is renewed because the palette changes.
- `T/appearance-store.test.ts`: an empty, broken, half valid and future (`v: 2`) record; `textScale: 9` → 2; save →
  read; a storage that throws → defaults and no exception; `rowHeight()` for both densities at scales 0.9, 1, 1.5, 2 and
  root 20 px.
- `T/appearance-boot.test.ts`: the emitted script run against a fake document sets the attributes for each theme, does
  nothing for a broken record; in the built `index.html` and in the page of the dev server the CSP meta comes first,
  then script and style; the dev server answers `/appearance-boot.js` with JavaScript; the colours equal
  `palettes.*.app`; the script is in the precache manifest.
- `T/mobile-csp.test.ts`: in a mobile build `CSP_BOOT_PATH` is still the first element of `<head>`, before
  `/appearance-boot.js`.
- `T/app-appearance.test.tsx`: stored `locale: 'tr'` with an English browser → Turkish texts and `<html lang="tr">`;
  changing the language does not close the store and starts no second runtime.
- `T/controls.test.tsx`: `Menu` and `Dialog` keyboard, focus return, focus return when the opener is gone (list
  heading); `Tab` stays inside a dialog; in `SearchMenu` "te" finds "Teklifler" and "ISTAN" finds "İstanbul".
- Real browser, `E/first-paint.spec.ts`: OS light, stored dark, module script delayed 1 s → a screenshot taken before it
  runs has the dark ground; the same with the values swapped and offline from the worker cache.
- Real browser, `E/a11y.spec.ts`: `controls` in light, dark, `contrast=more`, `textScale=2` and `dir=rtl` has no serious
  violation.

**Acceptance**

- Every pair of the contrast table is asserted by a test, not only the palette snapshot.
- A reload with a stored theme never shows the other theme, also offline.
- `npm run bundle:check` passes; its number before and after is in the `RUNLOG.md` row (see
  [Performance](#performance)).
- The corpus screenshots (`tests/html-corpus/snapshots`) do not change.

**Out of scope.** The choices in Settings (P22.07b), a contrast setting, fonts, a native window colour.
**Depends on.** P21.
**Critical path rules.** None. `C/sync/csp.ts` is not changed.
**Docs to update.** [ux.md](../../product/ux.md) "Design system"; [client.md](../../architecture/client.md) (appearance
record, boot script); `NOTICE`; [accessibility-audit.md](../../quality/accessibility-audit.md).

---

### P22.02 — App shell, one screen at a time

**Why.** One page stacks the server name, onboarding, mail, approvals and devices
(`C/features/signin/SignedInView.tsx:43-90`), and onboarding is there again after each reload (L15).

**Split:** **P22.02a** one screen, settings way in and out, drawer · **P22.02b** notices, sends and the notification
question · **P22.02c** commands.

States: `mail/drawer`, `mail/notify`, `mail/notify-refused`, `mail/archived`, `mail/bulk-done`, `composer/sending`,
`composer/sent`, `commands/palette`, `commands/palette-none`, `commands/shortcuts`, `signin/other-tab`,
`settings/signout`.
CSS: §3 without the tree, the notice block of §3, `.mail-prompt` and `.pending-list` of §9b, the command part of §7,
`.lock-screen` of §9.

**Scope**

- **a.** `SignedInView` renders one of three screens as `data-screen` on `section.signed-in`: `onboarding`, `mail`,
  `settings`. `main#app-root` stays the only `main`. `#signed-in-title` stays as a visually hidden paragraph with
  `data-instance-official`.
- **a.** Which screen: with an account in the store → `mail`. Without one, wait for the first answer of the account
  list, which `startMailRuntimes` reports through a new `onAccounts(count)` → `onboarding` for 0. Until then "Opening
  ToWhom…"; after 10 s [PROPOSED] a second line and "Sign out". Offline with a stored account opens mail at once. Where
  the store cannot open (WebKit without OPFS) `onAccounts` still answers, so onboarding works there as today.
- **a.** The store decides only the **initial** screen. Once `onboarding` is on screen it stays until `onFinish` ("Open
  inbox") or an explicit way out (Sign out, Back to Settings), whatever `onAccounts` reports. The account enters the
  store while onboarding still needs the screen: right after the connection, before the first sync is shown, and with
  Microsoft even before the browser approval.
- **a.** Finished onboarding never returns: once an account was seen in this session, `onboarding` opens only through
  "Add account". Removing the last account shows it again. `Onboarding` is a lazy chunk since P22.01a.
- **a.** Mail and Settings keep each other's place. `SignedInMail` wraps the workspace in React's `<Activity
  mode="hidden">`: the message, selection and rows stay, while effects are cleaned up, so keys, timers and
  `arrivals.showing` stop. `InboxList` writes `held.current.top` back in a layout effect, because a hidden element may
  lose its scroll position. If a component does not survive this, keep its view state in `SignedInMail` instead and say
  so [PROPOSED].
- **a.** **The composer does not live through `<Activity>`.** Hiding it would give the draft free (`openDrafts.own`),
  the runtime's `DraftSaver` would then save it and advance its revision, and the same composer would go on with the old
  `base_revision`: a false "changed elsewhere". The workspace therefore closes the composer before the screen changes
  and remembers the draft ID, its place (`data-frame`), the focused field and a chosen send time. On return it waits for
  `openDrafts.closed()`, reads `getDraft` and opens the draft as `openDraft` does (P21.05). A composer without any
  change has no draft: it opens again with the same start values. A draft that was sent or deleted meanwhile is not
  opened.
- **a.** **Requests of the reader.** Effect cleanup aborts them, but the state that describes them stays. When the
  reader is hidden, `useRemoteImages` (`C/features/mail/MessageReader.tsx`) goes from `loading` back to `blocked`, or to
  `offline` with the images it already has, so "Load images" is there again. `useUnsubscribe` does not abort: the
  request may have reached the server, so its answer sets `done` or `failed`, and `failed` offers Retry.
- **a.** Approvals and devices become sections of Settings: pass `security` and `approvals` through `MailAreaSettings`.
  `AppLockGate` stays around all screens. "Sign out" moves to the settings menu (P22.07 dresses it) and to the
  onboarding head (D32).
- **a.** Sidebar head (wordmark, collapse, search), "New message" and foot (sync state, Settings) get their place here;
  P22.03 fills the tree and the state. Settings leave the sidebar in P22.03b and P22.07c.
- **a.** 640–1023: `[data-action="toggle-sidebar"]` opens the sidebar as a drawer, `data-drawer="open"`, over list and
  reader, which become `inert`. Focus goes to the current box. `Escape`, the scrim and choosing a box close it and give
  the focus back. `visiblePanes` returns list and reader for `two` in both cases.
- **b.** `C/features/shell/Notices.tsx`: one region in the shell, outside the workspace, so it stays when the screen
  changes. It takes the mail action, the deleted draft and the outgoing sends (`OutgoingBar`, same rows and hooks). It
  has its own grid row: under the sidebar at ≥ 1024, across the bottom below that. It covers no row, field or subject.
  At most two cards are shown: the newest mail action and the outgoing sends.
- **b.** A settled notice leaves after 10 s; the time stops while the pointer or the focus is on it. A partial result, a
  refused undo, a failed and an uncertain send stay until the user acts. The bar that shows the remaining time is
  `aria-hidden`; the live region does not announce seconds. State for undo stays in the workspace store of the action,
  lifted to `SignedInMail`.
- **b.** The outgoing card says "Will be sent in a moment" with the countdown and Undo; "Sent" has no action (D13).
  Failed sends show one line that opens "Not sent" (P22.03c).
- **b.** Notification question: `NewMailNotifier.arrived` (`C/app/newMail.ts:64`) calls a new `host.ask()` for new
  messages **before** its `host.active()` check, because that is `false` on every server with `classification`. The
  shell asks when all of this holds: the new device setting `notify.asked` is not set, `notify.new_mail` is `null`, the
  surface can notify, the permission is not denied, and something will announce mail here: ToWhom itself (no
  `classification`) or background push of this server. `arrived` never reports the first sync (`newMail`,
  `C/store/syncApply.ts`).
- **b.** The shell shows `.mail-prompt` in the notice place, after any notice. Its text is `notify.ask.body`; on a
  server with `classification` it is `onboarding.first.notifyBody`, because there only important mail is announced, also
  in the background. "Turn on notifications" runs the function that onboarding uses today, including the push
  registration; only this click asks the browser. Either answer, and either notification switch in Settings, stores
  `notify.asked`: it is never asked again. A refusal says once where to allow it.
- **c.** `MoveMenu` (`C/features/mail/MoveMenu.tsx`): a button `[data-action="move"]` that opens a `SearchMenu` with the
  folders of `moveTargets`, by role order then name; `Enter` takes the first match. It replaces the native `select` of
  `ActionBar` here, for the open message and for a selection, because a command cannot open a `select`. With messages of
  two accounts there is no Move, as today. P22.03a and P22.04a only place and dress it.
- **c.** Commands `mail.move` (`V`, opens that menu for the ticked messages, else for the open one; offered only when it
  has a target), `settings.open` (`Mod+,`) and `nav.drafts` (no key). `Mod+,` moves from the macOS list to the macOS
  browser list of `reservedChords`: a browser tab cannot take it, the desktop app can.
- **c.** Palette: options in `role="group"`s "On the open message", "Go to", "Other" inside the one listbox; one row to
  search the mail for the typed text when nothing matches; footer with the keys and their verbs. The shortcut dialog
  becomes a wide `Dialog` with the same table in three groups ("Navigation", "Writing", "Message"). The inline styles of
  both files go.
- **c.** `StartScreen` and `SignOutQuestion` use `.lock-screen` and `Dialog`. The sign-out question lists at most five
  waiting messages by subject from `listDrafts`, then "and n more"; when they cannot be read, the counts of P20.02
  remain.

**As built** (P22.02, where it differs or was open)

- The notices stand beside the workspace in the grid of `.signed-in-mail`; the workspace takes the tracks of that grid as a
  `subgrid`, so the notice row shortens the sidebar only. A workspace that stands alone (harnesses) keeps notices of its own.
- Custom boxes open in place of the workspace on the mail screen (`data-mail-section="boxes"`), back by
  `[data-action="boxes-back"]`. Onboarding from "Add account" has `[data-action="onboarding-back"]`.
- Settings starts at its top each time it opens: kept hidden, it would hold typed keys and a token that is shown once. P22.07
  makes it pages.
- There is no minimized composer yet, so that case of test 4 belongs to P22.05a. Until P22.03c a failed send keeps its row with
  Edit and Dismiss instead of one line; sends that can be undone stand first and a long card scrolls inside.
- The notice of a deleted draft does not wait for the pointer: the store deletes the draft when its undo ends.
- The boot of a session whose store cannot open waits for the four tries (about 4 s) before onboarding shows.
- `AppLockGate` has a file of its own, so the device panel left the entry: 164,224 B before, 164,292 B after.

**First red tests**

- `T/app-shell-screens.test.tsx` (real App)
  1. An account in the store → no onboarding element and one screen; after a reload the same.
  2. No account → onboarding only; no `.workspace`. Connect one and let the runtime scan store it →
     `[data-step="first-inbox"]` is still shown; mail opens only after "Open inbox". A Microsoft account that is still
     `auth_required` when the scan stores it → the page that waits for the approval stays. The list of accounts fails →
     "Opening ToWhom…", then Sign out is offered.
  3. Settings and back → the same open message, ticked rows, search text and `scrollTop`; while Settings is open `J` and
     `E` send nothing and no `set_read` is sent for the open message.
  4. Type in a composer, open Settings, let the runtime save the draft to the provider, return, type again → the text is
     there, the next update carries the new `base_revision`, and there is no `data-autosave="conflict"`. The same with a
     minimized composer and with one in which nothing was typed.
  5. Approvals and devices are found in Settings and nowhere else.
  6. Settings opened while images load → back: "Load images" is offered and works. Settings opened while an unsubscribe
     is on its way → back: "done", or "failed" with Retry, and exactly one request.
- `T/app-notices.test.tsx`: archive, then Settings → Undo is still there and works; focus on the notice for 15 s → it
  stays; a partial result stays; a send and an archive → two cards; a third archive → still two.
- `T/app-notify.test.tsx`: setting `null` and a new message → the question, and no permission request before the click;
  "Not now" → never again, also after a reload; a server with `classification: true` and push → the question with the
  text for important mail, and the click registers push; the same server without push → no question. Stays green: the
  first sync asks nothing; a denied permission asks nothing.
- `T/app-commands.test.tsx`: `V`, "te", `Enter` → `move` with the folder's ID for the open message and for two ticked
  ones; the current folder is not listed; the palette row does the same; two accounts ticked → no command.
- `T/commands.test.ts`: the three commands; `Mod+,` is refused on a Mac in a browser and allowed on Electron.
- Real browser, `E/shell.spec.ts`: 800 px: drawer open → `Tab` stays in it, `Escape` returns the focus; a click on the
  scrim closes it. At 1440, 1024, 800 and 390 the boxes of `.mail-notice` and of the last row, the reply bar and the
  subject do not intersect.

**Acceptance**

- One screen at a time; finished onboarding does not come back; Settings returns to the same message and row.
- Undo and the state of a send are visible on every screen for their whole time and cover nothing.
- Axe has no serious finding for the shell with drawer, prompt, notice, palette, shortcut dialog and sign-out question,
  EN and TR.

**Out of scope.** Browser history and the Android back key, several windows.
**Depends on.** P22.01.
**Critical path rules.** [ai-agents.md](../../../.claude/rules/ai-agents.md) is read for the moved approval queue
(I-08); its behaviour does not change.
**Docs to update.** [ux.md](../../product/ux.md) (entry point, UX-06, UX-13, UX-16, notifications);
[client.md](../../architecture/client.md).

---

### P22.03 — List and sidebar

**Why.** A row has no date and shows the sender as raw `"Name" <address>` (L14); there is no attachment mark, avatar or
account dot, and settings and three tabs sit in the sidebar.

**Split:** **P22.03a** row, density, selection · **P22.03b** tree, foot, health · **P22.03c** the lists behind the new
rows · **P22.03d** search head and results.

States: `mail/default`, `mail/dense`, `mail/select`, `mail/select-dense`, `mail/unsent`, `search/results`,
`search/server`.
CSS: the tree and foot of §3, all of §4, the search part of §7.

**Scope**

- **a.** `InboxRowView`: `li.inbox-item[data-checked]` with, in this order, the label `inbox-select-hit` around
  `input.inbox-select.checkbox[data-select]`, then the row button. Its children, in DOM order: avatar (`aria-hidden`),
  hidden "Unread" with the dot, sender, subject, snippet, `.inbox-meta` (paperclip, star, "Change pending", date),
  account dot and short name. The accessible name follows it: Unread, sender, subject, snippet, attachment, star, change
  pending, date, account. The prototype has `.inbox-meta` before the subject; CSS grid areas put it at the top right, so
  the look is the same.
- **a.** Sender: `parseMailbox` (`C/reader/sender.ts`): name, else address. The full sender and subject are in `title`.
  Initials: first letters of the first two words, by grapheme, upper case in the locale (`i` → `İ` in Turkish); an
  address gives one letter. The avatar is `aria-hidden`; no picture is ever loaded for it.
- **a.** Date: today → time; yesterday → "Yesterday"; this year → day and month; else with the year; `Intl` in the app's
  language and the device's time zone; `<time dateTime>` with the full date in `title`. The day comes in as a string
  prop, so rows render again at midnight only.
- **a.** Account dot and short name (the part before `@`; the whole address when two accounts share it) only with more
  than one account and in a list over several accounts.
- **a.** Three states are told apart: open = `current` ground and a 3 px `accentText` bar; ticked = `selected` ground
  and checked box; both = `selected`, bar and checked box. The box replaces the avatar on hover, on focus and while
  anything is ticked; the avatar area is always its hit area, so a phone needs no gesture.
- **a.** Virtual list: `rowHeight()` replaces `ROW_HEIGHT`. When it changes, the first visible message stays at the top:
  `scrollTop = index × new + offset × new / old`. `DraftsView` and the skeleton use the same height.
- **a.** While rows are ticked the bulk bar takes the place of the list head. From 1280: clear, "Selected: n", archive,
  delete, read/unread, move, more. Below 1280 Move is not in the bar but the first item of the More menu; the
  prototype only hides it with CSS, which would remove it. The menu holds, in this order: Move (below 1280),
  Star/Remove star, Report spam/Not spam, Snooze (offered for a selection today through `B`). Follow up is offered for
  the open message only, as today. An item that the selection does not allow is absent. In a list under 360 px the count
  is shown as a number only; the full text stays in `[data-count="selected"]`, visually hidden. `Escape` clears the
  selection when no menu or field has it.
- **b.** **List head**, in this order: menu button (640–1023, and from 1024 while the sidebar is collapsed), title as
  `h1`, account filter, New message icon `[data-action="compose"]` (whenever the menu button is there, because the
  sidebar's button is then out of sight). The account filter stays the native `select#workspace-account-filter`, styled
  as a quiet button with the icon `list-filter`; its text is hidden below 1280, its name stays. It is there only with
  more than one account and in a list over several accounts, Starred and Sent included. The choice of a time window
  (`ActionWindowFilter`) stays for the model views. The button "Open commands" leaves the head. In layout `one` there is
  only title and filter: the bottom bar has the rest.
- **b.** `MailboxTree`, sections in this order:

  | `data-section` | Heading | Entries, in order |
  |---|---|---|
  | `views` | hidden ("Views") | Not sent (while there is one), All Inbox, Starred, Snoozed, Drafts, Sent, Scheduled, Follow-ups (while there is one), Screener and Screened out (while the Screener is on) |
  | `focus` | "Focus" | only with a decision model: Important, Needs review, Action Required, Awaiting Reply, Possibly missed |
  | `smart`, `library` | as today | as today, but Drafts is no longer in `library` |
  | `mailbox`, one per account | "Accounts" above the first | provider folders |

  Since 2026-12-29 (P24.07) the table of [P24](../folders/p24-shared-boxes.md#sidebar) replaces this one, with the choice of open accounts below.

- **b.** Views keep `data-view`; entries that are not a view have `data-library` = `unsent`, `snoozed`, `drafts`,
  `scheduled`, `followups`, `boxes`.
- **b.** An account is a button in an `h3` with `aria-expanded`, dot, address, unread count while closed, warning icon
  with text. Without a stored choice the first account is open, whatever the list shows. Opening a folder opens its
  account. The user's choice is kept in the device setting `tree.open_accounts`. A closed list stays in the DOM with
  `hidden`.
- **b.** Counts: All Inbox and provider inboxes and folders show **unread** messages. Snoozed, Scheduled, Follow-ups,
  Drafts and Not sent show their **number of entries**. Both are hidden at 0. Starred and Sent show none. The visible
  number is `aria-hidden`; the accessible text is `mail.unified.unread` or `mail.tree.entries`.
- **b.** Role icons: inbox, star, file-pen, send, archive (archive and all), octagon-alert, trash-2, else folder. Hints
  and badges stay as visually hidden text.
- **b.** Foot: `SyncHealthPanel` is split into a hook `useSyncHealth` and two views. The foot shows a dot with text ("Up
  to date, just now", "Offline", "Sign-in needed") and opens the details in a dialog. The list shows a `list-notice`
  only for a problem, with Retry or Reconnect. A visually hidden status keeps announcing changes. P22.08 finishes the
  wording of the problem states.
- **b.** Mark-read and Screener switches leave the sidebar. They are shown as plain rows in Settings at once; P22.07c
  places them.
- **c.** `InboxView` gains `starred` and `sent` for all active accounts. Both walk `messages_received_idx` and stop at
  the page size. The view predicate alone is not enough; the scope is:
  - `inboxWhere` (`C/store/importance.ts`) adds `IN_PROVIDER_INBOX` to every view today. For `sent` it becomes "in a
    folder of role `sent`"; for `starred` "flagged and in no folder of role `junk` or `trash`". Both read the overlay
    (`o.has_locations`, the pending flag) like `IN_PROVIDER_INBOX`. Archived starred mail belongs to Starred. `starred`
    leaves out Screener mail like the other views; `sent` does not apply the Screener, which is about received mail.
  - `WITHOUT_MODEL` (`MailboxTree.tsx`) contains both; otherwise `needsModel` sends a server without `classification`
    back to All Inbox. `VIEW_TITLE` and the empty texts get both.
  - `leavesList` (`mailActions.ts`) gets the current view and answers **per message**, because the accounts differ. For
    these two views it applies `applyIntent` to the message's folders and flags and asks whether the view still holds:

    | Action | In Starred | In Sent |
    |---|---|---|
    | Archive | stays | stays (the copy keeps its `sent` folder) |
    | Move to an ordinary folder | stays | leaves, except in an account with labels (Gmail), where the message keeps Sent |
    | Move to Spam, delete | leaves | leaves |
    | Remove star | leaves, and the next message opens | stays |
    | Read, unread | stays | stays |
- **c.** Performance condition: the first page of `starred` with 100 starred messages among 100,000 within the `list`
  budget. If it is over, a partial index on flagged messages is allowed as the one client migration of P22.
- **c.** Snoozed, Scheduled, Follow-ups and "Not sent" are lists in the list pane with the same row look and their
  action in the row: Unsnooze, Cancel, Stop waiting, Edit and send again, Dismiss. A scheduled send has its subject and
  recipients from `getDraft`; without a local draft it says "Scheduled message" with its time. The texts of
  `reminders.*` and `mail.outgoing.*` and the hooks stay. The working hours editor moves to Settings.
- **d.** Search opens in place of the list head by the icon, by `/` or by the phone bar. `Escape` first empties the
  text, then closes; the list before the search, with its place, is back. `search-clear` empties and stays open;
  `[data-action="search-close"]` closes.
- **d.** Chips: "Files" and "Unread" switch their field at once; "From", "Date" and "Account" open the existing filter
  panel at their field. `aria-pressed` = the field has a value. A new filter runs the search again when one is shown.
- **d.** The coverage lines become one line with a spinner while the server searches; every sentence stays, long ones
  behind "Details". `markMatches` splits text into parts by folded comparison, character by character, so "ışık" marks
  "IŞIK"; it returns text parts, never markup.

**As built** (what this text left open)

- **b.** The notice of a refused sign-in and its password form stand over the list, once per mailbox; the tree only marks the
  mailbox. The account filter is the native `select` laid invisibly over its icon and text.
- **c.** A failed or uncertain send is one line of the outgoing card (`[data-action="show-unsent"]`), and its hooks moved to the
  list: `.entry-list [data-send]`. "Not sent" gives way to the list before it when its last entry goes. A starred message in no
  folder at all (deleted where there is no Trash) is not in Starred.
- **c.** No migration: the ids of flagged and of sent mail are read as a set first (`IS_STARRED`, `IN_SENT`), which cut the first
  page of 100 among 100,000 to a third in Node.
- **d.** Submit is the magnifier in the field (`[data-action="search"]`), `search-filters` an icon beside it. The form runs again by
  itself for a filter that is chosen (chip, mailbox, folder, box), not for one that is typed. The visible coverage line is the
  sentence about the server; the others are behind Details. A word is marked from its start, Chinese, Japanese and Korean anywhere.
- **d.** Until P22.08 brings the bottom bar, the search of a phone opens from the boxes screen.

**First red tests**

- `T/inbox-row.test.tsx`: the whole accessible name in order for an unread, starred, pending row with an attachment;
  `"Yılmaz, Ayşe" <ayse@example.com>` → `Yılmaz, Ayşe`; only an address; an empty sender; a 300-character subject; emoji
  and CJK initials; dates at 00:00 and 23:59, 31 December and 1 January, in both languages with a fixed clock and time
  zone.
- `T/app-bulk-bar.test.tsx` at 1440, 1024 and 390: each bulk action of today (archive, delete, star, read, spam, move)
  and Snooze is reachable exactly once, in the bar or in the menu; Move from the menu moves all ticked messages.
- `T/app-list-density.test.tsx`: compact → heights 48 and the same first message; text scale 1.5 → 114; the row count
  grows with the viewport.
- `T/app-list-stability.test.tsx`: stays green with `rowHeight()`.
- `T/app-tree.test.tsx`: two accounts with All Inbox shown → the first is open; opening the other is kept after a
  reload; the closed one shows its unread count; a refused account shows its state text; "Not sent" appears with a
  failed send and goes with it; snoozing raises Snoozed by one; Starred and Sent have no count; with a decision model
  the sections and their order are those of the table.
- `T/app-list-head.test.tsx`: at 800 px New message opens the composer with the drawer closed; with the sidebar
  collapsed at 1280 too; the account filter is there with two accounts in All Inbox and Starred, not with one account,
  in a folder or in Drafts, and its choice narrows the list.
- `T/app-starred.test.tsx`: on a server without `classification` Starred opens and shows its mail; archive there → the
  row stays and the open message too; Remove star → the row leaves at once and does not come back; delete → it leaves;
  Sent shows sent mail of both accounts, and archive keeps the row.
- `T/unified-views.test.ts`: starred has archived mail and leaves out Trash, Spam and a disabled account; a pending star
  counts, a pending move to Trash does not; sent over two accounts, newest first, paged without a double, also with the
  Screener on.
- `T/app-lists.test.tsx`: snooze → the row is in Snoozed with its time; Unsnooze brings it back; a scheduled send that
  the server holds; a send without a local draft.
- `T/app-search.test.tsx`: `/` opens with the focus in the field; `Escape` twice restores the box and its `scrollTop`;
  the chip "Unread" sends `unread: true`; marks for "ışık", "İSTANBUL" and a `<b>` in a subject stay text.
- Real browser: `E/workspace-support.ts` counts fully visible rows (the required floor of [Density](#density)) and
  checks that switching the density keeps the top message; `E/actions-support.ts` keeps the 50 ms limit;
  `E/perf-support.ts` reads the row height from the page and adds the `starred` view to the run as a record.

**Acceptance**

- 1440×900 comfortable shows at least 10 full rows, 1280×800 compact at least 14.
- Every row says who, what, when and which account, by eye and by screen reader.
- The performance benches pass against their present baselines. A baseline is recorded again only with a stated reason.
- Axe: list, selection, compact, tree with two accounts, each new list, search with filters open, EN and TR, light and
  dark.

**Out of scope.** Grouped conversations in the list, sender pictures, resizing panes, folder management, empty and error
looks (P22.08).
**Depends on.** P22.02.
**Critical path rules.** None of the listed paths. Views never change provider state (I-07, test E09).
**Docs to update.** [ux.md](../../product/ux.md) UX-02, UX-05, UX-09, UX-13, "Names of mailboxes", and the
sentence that names the "Open commands" button; [client-perf.md](../../benchmarks/client-perf.md) (row height).

---

### P22.04 — Reader

**Why.** Actions, snooze, reply and message tools are four rows of plain buttons, and a preview opens inside the
attachment list.

**Split:** **P22.04a** toolbar and menus · **P22.04b** message, conversation, warnings, text messages · **P22.04c** file
preview.

States: `mail/reading`, `reader/html`, `spoof`, `thread`, `menu`, `snooze`, `snooze-custom`, `snooze-past`, `move`,
`move-search`, `move-none`, `unsubscribe`, `unsubscribed`, `preview-image`, `preview-text`, `preview-pdf`,
`preview-none`, `preview-program`.
CSS: all of §5, the menu, date and file preview parts of §9b.

**Scope**

- **a.** One bar. Each action is rendered once, in the bar or in the menu, never in both:

  | Width | Bar | First in the More menu |
  |---|---|---|
  | ≥ 768 | archive, delete, move, snooze, star, read/unread, more; previous and next at the end | — |
  | 640–767 | archive, delete, move, snooze, more | star, read/unread, previous, next |
  | < 640 | back, archive, delete, move, snooze, more | star, read/unread; previous and next are not rendered, the way is Back to the list |

  Below 1280 the bar has no gap and 8 px inner padding: nine controls of 48 px then fit into the narrowest reader from
  768 px up (455 px at 1024). At 360 the six controls take 288 px.
- **a.** More: Follow up, Report spam / Not spam, Unsubscribe (only when offered), Details, Show source. The tools of
  the open message live in `MessageCard`; `MessageReader` hands them up through a stable callback `onTools`. The other
  open messages of a conversation have the same menu in their own head.
- **a.** Move is the `MoveMenu` of P22.02c with role icons in its rows and the look of the design.
- **a.** Snooze and Follow up: a menu with the presets and the real time in each row (`data-reminder-picker`,
  `data-preset`), then a dialog with date and time fields, a sentence with the result and a disabled button plus a
  reason for a time in the past. Local time zone; a time that does not exist on the day of a clock change is moved
  forward by `customTime` and the sentence shows the real one.
- **a.** Unsubscribe: a dialog that names the server; result and refusal are shown in the message
  (`[data-unsubscribe]`), not only as a notice.
- **b.** Head: avatar, name and real address together, "To: you and …" with the account dot, date. The impostor warning
  comes directly under the head, before the attachments and the body, as one warning notice with the existing sentences.
  Remote images: a neutral notice with "Load images".
- **b.** Reader pane without an open message (`mail/unsent`, `mail/empty`, `mail/error` at 1440; after the start and
  after the last message was archived): `.pane-empty` with icon `mail`, `mail.reader.none` as heading and the hint
  `mail.reader.emptyHint.*` with the present bindings of `nav.next`, `nav.previous` and `nav.open`. A command without a
  binding is left out of the hint. No hint with a coarse pointer. Layout `one` has no empty reader pane.
- **b.** Conversation: collapsed messages 52 px; more than four → the first and the last two stay, the rest is behind
  one button that opens them all. Focus goes to the first of the opened ones.
- **b.** HTML: the frame stays white with dark text in both themes (`background: #FFFFFF; color-scheme: light` on the
  iframe element, corner radius on a wrapper). `readerDocument` for HTML bodies does not change by one byte, and the
  golden corpus stays without an update.
- **b.** Text messages (`kind: 'text'`, also the simplified copy) follow the theme and the text size: `readerDocument`
  takes an optional `{ fontPx, lineHeight, color, background }`, accepts only numbers in range and `#RRGGBB`, and
  `ReaderFrame` passes it only for `text`, from an optional prop; without the prop the output is today's, so the corpus
  harness is not affected. The frame, its sandbox and CSP are the same. The text is still escaped by `textToHtml`.
- **b.** `reply-actions` is a bar in the flow under the scrolling message; nothing is hidden behind it. The view state
  `answer: failed` stays.
- **c.** `FilePreview`: one dialog for all files of a message, with previous and next, name, type, size, Save, close.
  Image and text use the present sandboxed `previewDocument` and limits (image 10 MiB, text 1 MiB). PDF, other types, a
  mismatch and an oversized file say why and offer Save. A program shows the warning and "Save anyway": this click is
  the confirmation. Bytes are asked for only when a file is opened; the next file is not loaded ahead. Leaving a file
  cancels its request.
- **c.** In the card a click on the file opens the preview; the icon saves. For a program both open the warning.

**As built** (what this text left open)

- More also ends with "Back to the list" (`close-reader`) from 640 px up: the way out of an open message had only the key `U`
  otherwise, and every command has a control on the screen (UX-06).
- Follow up uses the same menu and dialog. Its menu has a caption, because its button is More, and its sentence is
  `reminders.status.waiting`: "returns to your inbox" would be wrong.
- Details and Show source each open one panel over the text and take the focus; the same entry closes it.
- A `Reply-To` that differs, alone, is a neutral note: many newsletters have one, and "may not be who they appear to be" would
  be a false alarm. With a misleading name both sentences stand in the one warning.
- The previous and next buttons are `aria-disabled` at the ends of the list, not `disabled`: the focus would fall to the page.
- The files stand after the text, as drawn. "Leaving a file cancels its request" is about the preview; a save that the user
  started goes on, and the card shows how it ends.
- With more than three recipients the first two are named; `cc` stands in Details.
- `E/reader-pane.spec.ts` with its harness holds the real-browser cases; the bar over a composer has only the way back until
  P22.05a.

**First red tests**

- `T/app-reader-bar.test.tsx`: at 1440, 700 and 390 every action is reachable once and the bar has exactly the controls
  of the table; `E` while a menu is open archives nothing; `Escape` gives the focus back to the button; after archive
  from the menu the focus is in the workspace.
- `T/app-reader-empty.test.tsx`: after the start and after archiving the last message the pane says "Select a message to
  read it."; a changed shortcut changes the hint.
- `T/reminders-ui.test.tsx`: custom date in the past → disabled and explained; 28 March 2027 02:30 in `Europe/Berlin` →
  the sentence names 03:30.
- `T/app-message-details.test.tsx`, `T/app-unsubscribe.test.tsx`: through the menu; no unsubscribe item for a message
  without an offer, and "withheld" is still explained.
- `T/reader-thread-view.test.tsx`: 4 messages → all rows; 9 → first, button "6", two last; own address → "you", an alias
  look-alike → its name.
- `T/reader.test.tsx`: the text variant has the given colours; `color: 'red;}'` is refused; a text body with
  `</style><script>` stays text in the themed variant. Stays green: `readerDocument(html)` is byte-identical to today's.
- `T/app-attachments.test.tsx`: in the preview dialog, next file → exactly one request for that file; a program reached
  with "Next file" → its warning and no request before "Save anyway"; closing returns the focus to the card. Stays
  green: nothing is fetched before a click.
- Real browser: `E/reader-support.ts` in dark: the HTML frame is `#FFFFFF`, a text frame has the dark ground; no
  horizontal scroll with a 1200 px wide newsletter. At 1024, 768, 640 and 360 with a coarse pointer the reader bar does
  not overflow.

**Acceptance**

- The area gate of [mime-reader.md](../../../.claude/rules/mime-reader.md) (golden corpus, escape probes in four
  engines) is green **without** new screenshots.
- Every message tool is reached by keyboard; the warning is read before the body.
- `openCached` and `openHtml` stay within their limits.
- Axe: bar with each menu open, both dialogs, a conversation, a warning, all preview kinds, EN and TR.

**Out of scope.** PDF preview, "always show images", dark HTML mail, printing.
**Depends on.** P22.02, P21.14.
**Critical path rules.** [mime-reader.md](../../../.claude/rules/mime-reader.md);
[sync-send.md](../../../.claude/rules/sync-send.md) is read for the actions.
**Docs to update.** [ux.md](../../product/ux.md) UX-03, UX-11, "Unsubscribe"; [client.md](../../architecture/client.md)
"HTML mail rendering" (theme of text messages).

---

### P22.05 — Composer

**Why.** Fields are not aligned, the message field was 180 px wide on a phone (L16), and writing a reply removes the
message being answered from the screen.

**Split:** **P22.05a** frame, rows, action bar · **P22.05b** recipient chips · **P22.05c** schedule, review, failure.

States: `composer/new`, `attachments`, `reply`, `reply-all-review`, `from`, `suggest`, `bad-address`, `minimized`,
`failed`, `schedule`, `schedule-custom`, `schedule-chosen`.
CSS: all of §6.

**Scope**

- **a.** `form.composer[data-mode="new|reply"][data-frame="window|reply|full|min"]` (`data-size` is taken by the size
  warning). New message and forward: `window`, at the lower end of the reader pane, over the message; below 1280 it
  fills the pane. Reply and Reply all: `reply`, the lower 52 % of the pane; the original scrolls above.
- **a.** 52 % is for writing only. It is about 455 px at 1440×900 and 387 px at 1024×768, too little for the review of
  about 240 px. When the review opens, a `reply` takes the size of a `window` (from 1280) or fills the pane (below); it
  does the same while header rows and notices leave less than 128 px for the text. "Back to editing", or the end of that
  need, restores the size before; a size that the user chose meanwhile stays.
- **a.** `MailWorkspace` renders the open message **and** the composer; today `composing` replaces it. One composer at a
  time stays the rule: a second one saves and closes the first (P21.05). A draft in `min` stays mounted, its form
  `inert`, with a bar that shows the subject; the bar is also there while no message is open.
- **a.** The boolean `composing` is replaced by two derived facts: *a composer is open*, and *it covers the message*
  (`full`, one pane, or `window` below 1280):

  | Where `composing` is read today | Covers the message | `window` from 1280 | `reply` | `min` |
  |---|---|---|---|---|
  | `targets()` without ticked rows | none | open message | open message | open message |
  | Reply commands | off | on: saves and closes this one first | off | on: saves and closes this one first |
  | `leave()`: the open message left the list | message closes, composer stays, no next message | next message opens, composer stays | next message opens, composer becomes `min` | next message opens, `min` stays |
  | `nav.back` (`U`, outside a field) | saves and closes the composer, the message stays | same | same | closes the message only |
  | `openMessage`, `step` | composer becomes `min` | same | same | `min` stays |
  | `select` (another box) | message closes, composer becomes `min` | same | same | `min` stays |

  Layout `one` has no `min`: there leaving the composer saves and closes it (P22.08a).
- **a.** Head: title, save state, minimize, expand, close. Close and `Escape` save and close; `Escape` first closes an
  open menu or suggestion list. The save state is short ("Draft saved", "Saved on this device") and comes only from
  `data-autosave`; `conflict`, `failed` and `held` keep their full sentence as a notice. "Save draft" is shown only
  without autosave.
- **a.** Rows: From, To, Cc, Bcc, Subject, 44 px, one label column. Cc and Bcc open by a link and stay open with
  content. In a reply the subject row is behind the title, as text with a "Change subject" link, so it is never hidden
  from the user.
- **a.** Action bar: Send with the schedule arrow, bold, italic, list, more formatting (underline, numbers, quote,
  rich/plain), attach, delete draft (the existing `deleteDraft` with Undo). In plain text the first formatting command
  switches to rich text. The undo delay is read from the stored setting.
- **a.** The body grows with the window; the quoted history stays outside the editable text (ADR-0004).
- **b.** `RecipientField`: chips before the input. The model stays the field's string, and `C/store/drafts.ts` does not
  change. New `splitRecipients(value)` in `C/composer/recipients.ts` gives finished recipients and the rest that is
  being typed; the input edits only the rest. It splits at comma, semicolon and line break, but not inside quotes or
  `<…>`. Comma, semicolon, `Enter`, `Tab`, blur, paste and Send finish a recipient.
- **b.** **Only the bare address is stored.** `parseRecipients` splits at every comma and `ADDRESS` refuses names, so
  `"Yılmaz, Ayşe" <ayse@example.com>` in the string would be a draft that is never saved at the provider and cannot be
  sent. When a recipient of the form `Name <address>` is finished and `isAddress` accepts the address (`parseMailbox`),
  the string gets the address alone. The name is display data of the chip, kept in memory by address; after reopening it
  comes from the known people of the device, else the chip shows the address. Nothing is dropped silently: any other
  text, such as `half@` or `Ayşe ayse@example.com`, stays as typed and is a red chip.
- **b.** A name that itself looks like another address is not shown; the chip then shows the real address
  (`senderFacts`).
- **b.** `typedPart`, `withRecipient` and `suggestRecipients` use `splitRecipients`, so a comma inside an open quote
  does not cut the typed part. `draftRecipients` (`DraftsView.tsx`) reads addresses or raw text and stays.
- **b.** Keys and look: `Backspace` in an empty input selects the last chip, a second one removes it; arrow keys walk
  the chips. A chip shows the name, else the address; the whole recipient is in `title` and in its accessible name. A
  wrong address is a red chip with "invalid address" and stops Send; its text is not changed. A draft reopened from
  `raw` shows the same text again.
- **b.** Suggestions keep the combobox of P21.12; rows get an avatar.
- **c.** Schedule menu: the suggestions with real times and "Pick a date and time" (`DateTimeFields`). A choice does not
  send: the button becomes "Schedule", a notice gives the time and "Send now instead".
- **c.** Review, "Not sent" and size warnings are notices inside the form, above the action bar; the focus goes to the
  review heading. The reason of a failed send comes from `sendFailure(code)`; an uncertain send says that it may have
  been sent (D17).

**First red tests**

- `T/app-compose-layout.test.tsx`: reply → `.reader-message` and `.composer` are both there; opening another message →
  minimized and saved; open again → same text and cursor field; minimized, then Settings and back → still there, no false
  conflict (from P22.02a); a second New message → the first is in Drafts; `Escape`
  in the suggestion list closes only the list. With a minimized composer: `E` archives the visible message, the next one
  opens and the draft stays; `U` closes only the message. With a composer that covers the message `E` changes nothing.
  With a reply open, `E` archives, the next message opens and the reply is minimized. Every cell of the table has a
  case.
- Same file: Reply all with an outside recipient, Send → the review is open and the form is no longer `reply`; "Back to
  editing" → `reply` again.
- `T/recipient-chips.test.tsx`: `a@example.com, b@example.com;` → two chips; `"Yılmaz, Ayşe" <ayse@example.com>` → one
  chip "Yılmaz, Ayşe", and after Send the request to the server has `to: ['ayse@example.com']`; the same draft is saved
  at the provider by the autosave (no `raw`); `"boss@example.com" <x@example.org>` shows `x@example.org`; `Name <half@>`
  keeps its text; paste of 40 addresses with line breaks; a duplicate stays visible; `half@` is red and stops Send;
  `Backspace` twice removes; IME composition does not finish a chip.
- `T/composer-*.test.tsx` that read `#composer-to` read `data-value`; the expected recipients do not change.
- `T/app-send-outcome.test.tsx`: stays green through the new places of Undo and Edit.
- Real browser, `E/composer.spec.ts`: at 1440, 1024 and 800 all labels have the same start edge, the message field uses
  at least 90 % of the form's inner width, and Send is inside the viewport with ten recipients and three files; with
  `?textScale=2` too. Reply all with three recipients at 1440×900 and 1024×768: the review heading, the warning about
  outside recipients and both buttons are inside the viewport. `Ctrl+Enter` sends from the rich editor (stays green).

**Acceptance**

- The answered message is readable while writing; nothing typed is lost by minimizing, switching or closing.
- Every address is visible or in the name of its chip; nothing is sent to an address the user did not see.
- Axe: new, reply, review, suggestion list, bad address, minimized, schedule menu and dialog, EN and TR, light and dark.

**As built (2026-12-26).** A pasted piece that is no address yet is typed on instead of becoming a red chip at once; a red chip
goes back into the input when it is pressed. A draft made from a send that failed says why in the composer (`reopenSend` clears the code,
so the list hands it over). A composer whose send was scheduled is closed, not minimized. At 1024×768 a Reply all with a Cc row
opens in the size of a window, by the rule of 128 px. The first formatting button keeps the selection of the plain text. Axe
runs in `E/composer.spec.ts` over its own harness.

**Out of scope.** Several composers at once, templates, drag of recipients, upload progress.
**Depends on.** P22.02; P22.04a (menus in use).
**Critical path rules.** [sync-send.md](../../../.claude/rules/sync-send.md) is read (I-08, drafts); `C/sync` and
`C/store/drafts.ts` are not changed.
**Docs to update.** [ux.md](../../product/ux.md) UX-04, "Compose".

---

### P22.06 — Sign-in and onboarding

**Why.** Signing in takes a separate server check first, and after the password was accepted onboarding still shows up
to three screens (L15).

**Split:** **P22.06a** sign-in, lock, ended sessions, one-page screens · **P22.06b** onboarding.

States: `signin/default`, `server`, `checking`, `error`, `setup`, `public`, `refused`, `locked`, `expired`, `wipe`; all
13 of `onboarding/*`.
CSS: §8, `.lock-screen` of §9.

**Scope**

- **a.** The sign-in column: title, one sentence, server summary with "Change", public computer with its hint, one
  primary button. The server address stays in the column (owner decision), not at the top right.
- **a.** One click: "Continue in your browser" runs `connect` and then `signIn` with its answer. It does this for the
  official server and for a custom server that this device verified before. The build's own server counts as custom when it
  says that it is self-hosted: the first time it is shown with its setup code field (ADR-0035). A failed check opens the edit form with the
  error under the field and the typed address kept. A newer edit drops a late answer, as today (P6.12). The reload that
  a shell needs to admit an origin (P16.26) comes back to the same form.
- **a.** "Change" opens the address form with "Connect". On a server verified in this page load the setup code field is
  open; for a remembered one it is behind "I have a setup code", so the first administrator is not locked out.
- **a.** An expired session shows its own title and that mail is locked, not deleted. It gives no number of drafts: the
  store is closed. Removing the data is a dialog with the focus on "Keep it"; nothing is deleted before the
  confirmation.
- **a.** App lock: remaining tries under the field, focus in the field. `MailboxReturned`, `AccountDeletionInfo` and
  `McpConsent` use the same page frame; their texts, fields and hooks do not change.
- **b.** Frame: head with Back, the server and "Sign out"; "Step n of 4" (1 server, 2 sign-in, 3 mailbox, 4 first sync).
  Back is at the same place on every step and keeps what was typed except a password. From step 4 there is no Back.
- **b.** Provider cards say how the sign-in works (app password, sign in at Microsoft, password). A side note says what
  the server keeps and what it does not; its texts are `onboarding.keep.*`.
- **b.** Gmail: one question per screen; three numbered steps with the page link in the first; the trust note and the
  password field on one screen, which removes the separate `storageNote` answer. The note stands directly above the
  field, so it is read first. ADR-0009 asks for more, "a storage note that must be accepted before the password field
  appears", so this is a **change of ADR-0009**, not compliance with it; see the ADR below. I-10 is not affected.
  `gmailFlow.ts` loses that one screen and nothing else; the comment at its top is corrected. A refused password keeps
  the address, empties the password, takes the focus and offers the steps. The password can be shown; it is never stored
  or logged.
- **b.** Other providers: found settings are filled in, an error stands under its own field, the confirmation box
  appears only when a host needs it.
- **b.** Step 4: "Open inbox" is active at once and is the one primary button; connection state and percent; a refused
  password is replaced here. The percentage shows only while the server has a backfill plan; nothing here sets one, so without
  it there is no line that waits for it. A secondary link "Connect another mailbox" (`onboarding.done.another`, today on the last
  page) goes to step 3 with an empty form while the first mailbox keeps syncing; Back there returns to step 4. The
  questions about offline mail and notifications are gone: Settings and the question of P22.02b have them.
- **b.** On a server with `classification` or `ai`, step 4 also has a quiet link to the present introduction and AI
  pages. They are never required.
- **b.** The step count, the merged screens and the server address in the column deviate from blueprint §3.2: write the
  next free ADR with these three points before the code. It also says that it amends ADR-0009: the acceptance step is
  removed, the note stands on the same screen directly above the field. The line "Amended by" of ADR-0009 names it in
  the same change. The blueprint is not edited (I-17).

**First red tests**

- `T/sign-in.test.tsx`: one click on the official server → handshake, then the browser; a handshake error → form with
  the error and the address; address changed during the check → no browser opens; a remembered custom server → one
  click; "I have a setup code" sends it. Stays green: the official server never shows it.
- `T/app-session-end.test.tsx`: expired → locked text and no number; remove → dialog, "Keep it" focused, nothing deleted
  on `Escape`.
- `T/onboarding-ui.test.tsx`: the Gmail way without the note screen; Back from the password keeps the address and
  empties the password; refused → focus in the empty field; after success the first button opens the inbox; "Connect
  another mailbox" → step 3 with an empty address, a second mailbox can be connected, and the first one is still in the
  account list. Stays green: no request sets a plan or a consent.
- `T/app-shell-screens.test.tsx`: finish → mail; reload → mail; "Add account" → onboarding with Back to Settings.
- Real browser: `E/journeys-support.ts` in four engines with the new steps; `E/a11y.spec.ts` for sign-in, each guide and
  step 4, EN and TR, light and dark, 1280 and 390.

**Acceptance**

- Official server: one click from the start page to the browser. After an accepted password: one click to the inbox.
- Every step has a way back and a way out; no dead end without a next action.
- The area gate of the credential rules is green; no password is in the DOM after it was sent.

**Out of scope.** Passkeys, account creation, a tour of the app.
**Depends on.** P22.02.
**Critical path rules.** [credentials.md](../../../.claude/rules/credentials.md) (I-10, I-12).
**Docs to update.** [ux.md](../../product/ux.md) "Onboarding flow"; the ADR,
[ADR-0009](../../adr/0009-provider-presets-and-auth.md) "Amended by", [adr/README.md](../../adr/README.md) and
`ARCHITECTURE.md`; [startup-memory.md](../../benchmarks/startup-memory.md) (what the cold start waits for).

---

### P22.07 — Settings with appearance, language, density, devices, approvals

**Why.** Settings is one long unstyled page, and theme, language, density, text size and the default sender cannot be
chosen at all. Text size and default sender belong to this task as well (owner decision 2026-12-24).

**Split:** **P22.07a** pages, accounts · **P22.07b** appearance and language · **P22.07c** reading, writing, signature,
notifications · **P22.07d** devices, agents, approvals, privacy, server.

States: `settings/accounts`, `account`, `reconnect`, `remove`, `appearance`, `reading`, `signature`, `notifications`,
`privacy`, `devices`, `agents`, `token`, `server`.
CSS: §9.

**Scope**

- **a.** A menu with nine pages and one page at a time: Accounts, Appearance and language, Reading and writing,
  Signature, Notifications, Privacy and data, Devices and lock, Agent access, Server. Buttons
  `[data-settings-page="<id>"]` with `aria-current="page"`; the page heading takes the focus. The last page is kept
  while the app is open. Sign out is at the end of the menu.
- **a.** The present sections stay as `[data-section]` blocks inside the pages, so their hooks and tests hold:

  | Page | Sections |
  |---|---|
  | Accounts | `mailboxes`, then per account `senders` and `offline`; default sender |
  | Notifications | `notifications`; working hours |
  | Privacy and data | `privacy`, `data`, `ai` (only what the server offers or the member can take back) |
  | Devices and lock | `DeviceSecurity` |
  | Agent access | approvals, then `developer` |
  | Server | `server`, automatic sorting off (`[data-classification="off"]`), plan |

- **a.** A page asks its sources when it opens. A switch saves at once and returns to its old state with a reason when
  the server refuses; a text field has its own Save, active only after a change.
- **a.** Accounts: address, provider, last sync, offline window, state; "Manage" opens one account with sign-in, offline
  window, sender name (up to 256 characters, the contract's limit), sender addresses and Remove. "Add account" opens
  step 3 of onboarding. Reconnect and Remove are dialogs with the present logic; Remove names waiting drafts and sends
  (P21.05).
- **a.** The offline window was the only place that asked the server for more history. A wider choice in Settings
  therefore also asks for it (`createHistoryChooser`, first: a refusal changes nothing); a narrower one only changes this device, as today.
- **b.** Theme (System, Light, Dark) and list (Comfortable, Compact) as radio cards with a preview drawn from tokens;
  text size; language (system language, English, Türkçe). A choice applies in the same frame and is kept by
  `saveAppearance`. The previews are `aria-hidden`.
- **b.** A new language also sets `<html lang>`, dates and new notifications. Open text (a draft, a search) stays.
- **c.** Reading: mark as read (`#mark-read-preference`), Screener (`#screener-enabled`, off by default). Writing: undo
  delay (`#settings-undo-send`), keyboard shortcuts (opens the dialog).
- **c.** Signature per account: the present setting `compose.signature.<id>`, cleaned by `normalizeSignature`. A
  composer that is open keeps what the user edited there.
- **c.** Default sender: `compose.default_account`; first choice "The account used last" (no value). `sendFrom` in
  `MailWorkspace.tsx:541` becomes: folder → account filter → default → open message → used last → first account. A
  removed account falls back.
- **c.** Notifications (each switch also stores `notify.asked`, P22.02b): one switch per existing capability (new mail
  while open, background push, sender and subject), each with its true limit in the hint. Working hours: switch, days as
  pressed buttons, hours, time zone.
- **d.** Approvals first, with the count as a badge; the same count is on "Agent access" and on the Settings button in
  the sidebar, with text for screen readers. It is read when the session starts, when the window gets the focus after 5
  minutes [PROPOSED] and after a decision. The exact preview, the hash and the two buttons do not change; approving
  still needs the loaded preview (I-08).
- **d.** The two unavoidable changes of hooks: `#developer-grant-audience` is a list instead of radio buttons, `[data-push-device]`
  is the switch `notify-push`.
- **d.** New token and new webhook open in a wide dialog; nothing is preselected; the secret is shown once with Copy.

**First red tests**

- `T/app-settings.test.tsx`: each page by keyboard; every section of today is on exactly one page; each source asks the
  session's server.
- `T/app-appearance.test.tsx`: dark, compact, large, Türkçe → applied at once, still there after a reload and after a
  sign-out; on a public computer nothing is written; the open message and the list place survive a density change made
  in Settings.
- `T/app-default-sender.test.tsx`: the order above with two accounts; the default account removed. Stays green: a reply
  always uses the message's account.
- `T/app-workspace-capabilities.test.tsx`: the registry through the pages, all entries probed.
- `T/settings.test.tsx`: a wider offline window calls `setBackfillPlan` once, a narrower one never (stays green); a
  refused switch goes back and says why.
- `T/approval-queue.test.tsx`: stays green; the badge follows a decision.
- Real browser: `E/settings.spec.ts`: theme change without a frame in the old colours on the next load; all pages at
  1440, 1024 and 800 without overflow, EN and TR, `textScale=2`.

**Acceptance**

- Every choice survives a reload. No row is shown that does nothing.
- No setting of P21 is lost: a test compares the list of sources with the pages.
- Axe on all nine pages, one account and every dialog, EN and TR, light and dark.

**Out of scope.** Account colours, notifications per account, a contrast switch, syncing settings between devices.
**Depends on.** P22.02, P22.03 (row height), P22.05 (signature, undo delay), P22.06 (Add account).
**Critical path rules.** [credentials.md](../../../.claude/rules/credentials.md) for reconnect;
[ai-agents.md](../../../.claude/rules/ai-agents.md) for approvals and tokens.
**Docs to update.** [ux.md](../../product/ux.md) UX-12, UX-15, UX-16, "Design system" (the sentence that there is no
appearance setting); [client.md](../../architecture/client.md).

---

### P22.08 — Phone width and empty, loading, error, offline states

**Why.** At 390 px the mail area was below large headings (L16), and an empty, broken or offline list is one line of
text.

**Split:** **P22.08a** phone width of all states · **P22.08b** empty, loading, error, offline · **P22.08c** visual
baselines and final sweep.

States: `mail/nav`, `mail/empty`, `mail/loading`, `mail/error`, `mail/offline`, `mail/reauth`, `reader/body-error`,
`reader/preview-error`, `composer/offline`, `search/start`, `search/none`, `settings/nav`, and 360–639 px of every other
state.
CSS: §10, the empty and skeleton parts of §4.

**Scope**

- **a.** Stack Boxes → list → message. Back returns to the same row and place: the workspace keeps the list's
  `scrollTop` and gives it back to `InboxList`, because the list pane leaves the DOM (K11). The bottom bar (Boxes,
  Search, New message) is in the flow and covers no row; it respects `env(safe-area-inset-bottom)`.
- **a.** Reader bar and bulk bar as in P22.04a and P22.03a; text sizes from the table "By width".
- **a.** The composer cannot be minimized or enlarged here: its head has only Close and Send. Close, Back and every
  other way out save and close it, and "Close" returns to the message or list before it. When the window shrinks below
  640 with a minimized draft, the draft is saved and closed; a composer in any other size becomes the full screen.
- **a.** Menus are sheets from the bottom, dialogs too; palette, file preview and composer are full screen. In the
  composer Send is in the head and the schedule button in the bar, so the keyboard of the phone hides neither. Fields
  use at least 16 px text there, because iOS zooms into smaller ones.
- **a.** Settings is a list of pages first (`data-stage="nav|section"`). Targets are at least 44 px high.
- **a.** Swipes on rows stay; each has a button.
- **b.** One component `StateView` (icon, title, one sentence, at most one action). Empty depends on the list: inbox,
  folder, starred, sent, drafts, snoozed, scheduled, no accounts. The empty reader pane is P22.04b.
- **b.** Loading: skeleton rows of the row height, only after 200 ms, one `status`; never over rows that are already
  there. The sidebar works in every state.
- **b.** List error: says that the mail is safe on the server and offers "Try again" (`pager.refresh`). Offline: a
  neutral notice with the real number of waiting changes from the queue; reading and organizing go on. Sign-in needed:
  the account's address and one action.
- **b.** Body and preview errors keep reply, archive and save usable; `offline`, `unavailable` and `failed` keep their
  own sentences.
- **b.** Search start names what is searched. No result names the active filter and removes filters with one button.
- **c.** `C/design/css/legacy.ts` is deleted, `T/` asserts that no component uses a class without a rule and that no
  inline colour or `position: fixed` style is left outside the row placement.

**First red tests**

- `T/app-states.test.tsx`: each state through a fault of the fake backend or store; the text, the one action and what it
  does; a list that fails while rows are shown keeps the rows; a load of 100 ms shows no skeleton.
- `T/app-phone.test.tsx` (width 390): open the 40th row, Back → same `scrollTop` and focus on the row; from Settings
  back to the list; no minimize or expand button in the composer, and Close leaves the draft in Drafts. Resize from 800
  to 390 with a minimized draft → it is in Drafts with its text and no composer is left.
- Real browser, `E/overflow.spec.ts`: every screen at 360, 390, 639, 640, 800, 1023, 1024, 1279, 1280 and 1440, in EN,
  TR and `dir=rtl`: `scrollWidth ≤ innerWidth`; no text or button leaves its pane, bar or dialog; at 360 the reader bar
  and the bulk bar with "Selected: 100" fit with 48 px controls. A long German-length word, a 64-character address part
  and a 5-digit count are in the fixtures.
- Real browser, same file: `textScale=2` and 200 % zoom at 1280 and 390: every control can be reached and no text is cut
  except list rows and chips, whose full text is in `title`.
- Real browser: at 360 the message field of the composer is at least 320 px wide.

**Acceptance**

- No sideways scrolling from 360 px up; no element is covered by a bar or notice.
- Each state says what happened, what is safe and what to do next, with at most one main action.
- As built: the walk of the overflow spec runs in the shipped app over `E/design-support.ts` (invented mail, a fixed clock); `E/states.spec.ts`
  has the axe cases of this task and `E/harness/states.html` the faults of the device's store. "Every state in the real app" of
  `T/app-states.test.tsx` has one exception: without an active mailbox the app shows onboarding, so the state in the workspace is
  mounted alone. The 5-digit count is the server's list of scheduled sends; "boxes" is measured once more with that text in every
  count, as 10,000 unread messages would keep the device syncing for minutes. The baseline `reading` (390: a message with its folder sheet) is added to the
  table: 53 images.
- The baselines below exist and pass. Two independent reviewers look at real screenshots of the app for defects only; no
  open defect remains.

**Out of scope.** Native look of iOS and Android, landscape phones beyond no overflow, tablets with a pen.
**Depends on.** P22.03–P22.07.
**Critical path rules.** None; [shells.md](../../../.claude/rules/shells.md) is read for safe areas.
**Docs to update.** [ux.md](../../product/ux.md) (layouts, states); [testing.md](../../quality/testing.md) and
[verification.md](../verification.md) (new specs); [accessibility-audit.md](../../quality/accessibility-audit.md);
`TODO.md`.

---

## Performance

| What | Limit | How it is checked |
|---|---|---|
| Action feedback | < 50 ms | `E/actions-support.ts`, unchanged; `T/action-urgent-render.test.tsx` |
| List, open, search, scroll frame | budgets and baselines of `E/perf-baseline.json` | `playwright.perf.config.ts`; the bench reads the row height from the page |
| Cold load, warm start, Electron memory | `E/startup-baseline.json` | `playwright.startup.config.ts`; the ready mark becomes the Continue button |
| Entry chunk | 170,000 B gzip | `npm run bundle:check` in every task that adds texts, CSS or icons |
| Boot script and first-paint style | 1 KB each [TARGET] | `T/appearance-boot.test.ts` |

- Entry (`npm run bundle:check`, 2026-12-25): 167,977 B before P22.01, 164,062 B after P22.01a. The CSS of the mail area
  left it, but tokens, base CSS and the appearance store weigh more than that (170,665 B), so the next lever, onboarding
  as a lazy chunk, was taken in P22.01a instead of P22.02a.
- Nothing the entry imports may import `C/design/index.ts`: it leads to the CSS of the mail area and pulls it in.
- Measured on the source files with gzip level 9: the prototype's hand-written CSS 10.7 KB, all icons 3.5 KB, today's
  `layout.ts` 4.1 KB, the English and Turkish texts 26.2 and 28.3 KB. Both languages are in the entry.
- Levers, in this order: workspace, settings and narrow CSS and 54 icons outside the entry (P22.01); onboarding as a
  lazy chunk (done in P22.01a); the language that is not in use as a lazy chunk. The last one is taken only when the entry
  passes 165,000 B. The limit itself is not raised. After P22.04: 164,974 B; texts that nothing used any more were taken out for it. After P22.05: 164,997 B; texts that said the same twice are one key now. P22.06a passed the line
  (166,811 B) and took the last lever: 138,536 B with Turkish as a chunk of its own.
- A comfortable row has more elements than today (avatar, dot, date, icons): keep `Row` memoized, do not render the
  avatar and the snippet in compact, pass `accountLabel`, `today` and `rowHeight` as stable values, and read no layout
  during render.

## Accessibility cases

Each row is one axe case (WCAG 2.0–2.2 A and AA, no serious or critical finding) in EN and TR. "More" adds the 7:1 text
check of `T/design-tokens.test.ts`.

| Task | Screens |
|---|---|
| .01 | controls page: light, dark, more, 2×, RTL |
| .02 | shell, drawer, notice, prompt, palette, shortcuts, sign-out question, other tab |
| .03 | list with its head, selection with its menu, compact, tree, Starred, Snoozed, Scheduled, Not sent, search with filters |
| .04 | reader with each menu, empty reader pane, snooze and unsubscribe dialogs, conversation, warning, preview kinds |
| .05 | new, reply, review, suggestions, bad address, minimized, schedule |
| .06 | sign-in states, lock, expired, each guide, first sync, consent page |
| .07 | nine pages, one account, reconnect, remove, token |
| .08 | every state view; all of the above once at 390 px |

Checked by keyboard only, without a pointer event: sign in → connect → open → reply → send → undo; select three → move →
undo; settings → theme → back. `T/accessibility-audit.test.tsx` requires that every exported component of `C/features`
and `C/app` is reached by an audit; new components join the matching harness. The screen-reader pass on real devices
stays MV-04.

RTL: the layout uses logical properties; every overflow case runs once with `dir=rtl`, and the tab order test of
`E/a11y.spec.ts` stays.

## Visual regression

Chromium on Linux, as today (`playwright.config.ts`, `toHaveScreenshot`, animations off, caret hidden).

- `E/workspace-visual.spec.ts`: the look of all six present baselines changes from P22.01a on. They are renewed at the
  end of P22.03 and of P22.04; until then this spec is recorded as `NOT RUN: look in progress`. After P22.04 no task may
  change them unnoticed.
- `E/controls-visual.spec.ts` (P22.01b): the controls page, light, dark, more.
- `E/design-visual.spec.ts` (created in P22.03, completed in P22.08c): the shipped `App` against the fake backend of
  `E/session-support.ts`, with a fixed clock (`page.clock.setFixedTime`), a fixed time zone, invented mail and Turkish
  texts. Each screen in **light and dark at 1440×900 and 390×844**:

| # | Screen | | # | Screen |
|---|---|---|---|---|
| 1 | Inbox with an open text message | | 7 | Sign-in |
| 2 | Three ticked rows | | 8 | Provider choice |
| 3 | HTML message with blocked images | | 9 | Gmail password |
| 4 | New message with chips and a file | | 10 | Settings › Accounts with a refused sign-in |
| 5 | Reply (390: full screen) | | 11 | Settings › Appearance |
| 6 | Search results | | 12 | Offline with an empty list |

That is 48 images, plus one compact list at 1440 light. The body frame of screen 3 is masked, because the corpus gate
owns its rendering. A baseline is written by the task that finishes the screen, looked at by the writer, and updated
later only with `--update-snapshots` for the named file and a reason in the commit message.
