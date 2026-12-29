# P23 — Live acceptance: task specifications

> Last updated: 2026-12-29 — P24.08, P23.11, P23.10, P23.04, P23.09, P23.07, P23.06, P23.05, P23.01
> Source: owner-approved live MVP plan and decisions of 2026-12-24; [live run of 2026-12-24](../../quality/live-gmail-2026-12-24.md); code at `b7cbe69` · Owner of: the scope, first red tests and acceptance of P23.01–P23.04, and the numbered live acceptance checklist

P23 answers one question with evidence: can a person use ToWhom for a real mailbox for a day, without losing mail or
text and without reading a wrong status? The answer comes from one checklist, run on the web client and the desktop app.

**The privacy rules of live runs bind every task here:** [live-gmail-2026-12-24.md](../../quality/live-gmail-2026-12-24.md#privacy-rules-of-live-runs).
This file adds how they are enforced and does not repeat them.

| Task | Result | Size | Split |
|---|---|---|---|
| [P23.01](#p2301--live-test-kit-in-the-repository) | One command starts and removes a live stack; scripts can touch only our own test mail | Too large for one change | P23.01a, P23.01b, P23.01c |
| [P23.02](#p2302--the-acceptance-checklist-and-its-run-on-web-and-desktop) | 32 steps, each with a recorded result | Too large for one change | P23.02a, P23.02b |
| [P23.03](#p2303--fix-findings-update-docs-and-the-record) | No open blocker or major finding; docs match the product | One change per finding, then one closing change | per finding, then P23.03z |
| [P23.04](#p2304--the-owners-trial-address) | The owner opens the app from their own devices, behind a passphrase | Medium | trial stack, API setting |

Order: P23.01a → P23.01b → P23.01c → P23.02a → P23.02b → P23.03 → P23.04. The first two need nothing from P20–P22.

**Words used here.** *Live account*: a real Gmail account (about 1,600 messages). *Peer*: the second mailbox whose owner
agreed to receive and send test mail. *Local server*: the Stalwart test server of the self-host e2e, with synthetic users.
*Tagged*: see the rule in [P23.01b](#p2301b--gmail-audit-script).

---

### P23.01 — Live test kit in the repository

**Why.** P20–P22 claim that archive, undo, send and sign-in work with a real provider. Without a repeatable and safe kit
that claim rests on private scripts, and a mistake in one of them can change somebody's real mail.

**Common to all three parts**

- Everything a run writes (certificates, secrets, browser and desktop profiles, screenshots, downloads, audit snapshots,
  ports) goes to `infra/compose/live/.state/`: mode 0700, git-ignored, outside the Docker build context, deleted by `down`.
- The kit is never part of `verify:batch`, `verify:smoke` or CI, and gets no npm script. Only its **offline** proof,
  `infra/scripts/test_live_kit.py`, runs in `gates:test` (`package.json` picks up every `infra/scripts/test_*.py`). That
  proof uses synthetic values, opens no network connection, and never looks for the real `.env.live`.
- Variable names, the only place values may come from:

| Name in `.env.live` | Meaning |
|---|---|
| `TOWHOM_LIVE_GMAIL_ADDRESS` | Address of the live account |
| `TOWHOM_LIVE_GMAIL_APP_PASSWORD` | Its Google app password |
| `TOWHOM_LIVE_PEER_ADDRESS` | Address of the peer, the only allowed recipient besides the live account itself |

#### P23.01a — Stack, settings file and guards

**Scope**

- `infra/compose/live/compose.live.yaml` (new): overlay on `infra/compose/compose.yaml`. It adds the service `idp` and
  configures `api` for it, like `infra/compose/e2e/compose.e2e.yaml`, reusing `infra/compose/e2e/idp.mjs`. Differences:
  - no mail server and no `TOWHOM_MAIL_CA_FILE`: `api` (already `--real-providers`) and `worker` reach the real provider
    with public roots;
  - `idp` publishes on `127.0.0.1` only; `IDP_EMAIL` and `IDP_SUBJECT` are synthetic (an address below the reserved domain `towhom.test`; `live-owner`);
  - `TOWHOM_EGRESS_PRIVATE_ALLOW` of `api` is the run's own egress subnet (it must reach `idp`); the worker gets none;
  - `restart: "no"` on every long-running service. The base file says `unless-stopped`, which would bring a stack that
    holds a mail credential back after a reboot;
  - label `t3.project: towhom` on every service.
- `infra/compose/live/live.sh` (new), bash with `set -euo pipefail`:

| Command | Does |
|---|---|
| `live.sh up` | Checks the settings file, builds the three images, starts the stack, writes the one-time setup code and the URL to `.state/`, prints the URL only |
| `live.sh status` | Service states, message count of the ToWhom database (`SELECT count(*)` only), time left of the keepalive |
| `live.sh down` | `down -v --remove-orphans` of its own project, removes the three images it built, the keepalive container and `.state/`; then lists what is left and fails if anything is |

  - Project name is the constant `towhom-live`; no variable changes it. Image tags are `towhom-{backend,proxy,decision-model}:live`.
  - `TOWHOM_BIND_ADDRESS=127.0.0.1`, `TOWHOM_DOMAIN=localhost`, free ports and a free `/24` chosen as in
    `infra/compose/e2e/run.sh` (`free_port` and the subnet search), stored in `.state/ports` so later commands agree.
  - Reuse the guards of `infra/compose/e2e/run.sh`: `flock` on a fixed `/tmp/towhom-live.lock` during `up` and `down`;
    `up` refuses when the project already has containers, volumes or networks; a randomly named `--rm` keepalive
    container starts before the build (12 hours, against 2 in the e2e) and is removed last.
  - Every service carries the label `towhom.live.state=<absolute path of .state>`. `down` refuses a stack whose label
    names another checkout.
  - `up` runs `init-secrets.sh` and `check-config.py`. The latter rejects unknown `TOWHOM_*` names, so the `TOWHOM_LIVE_*`
    names are unset for it, as `run.sh` does with `TOWHOM_E2E_*`.
  - A failed or interrupted `up` cleans up like `down`.
- `infra/compose/live/live_env.py` (new): the only reader of `.env.live` (repository root; the tests pass another path).
  `check` validates; `exec -- <command>` validates, then starts the command with the three names in its environment.
  It parses `NAME=value` lines and never lets a shell evaluate the file. Values are never put on a command line, never
  printed, and never passed to `docker compose`. It exits 2, before any Docker or network call, when:
  - the file is missing, is a symlink, or is readable by group or others;
  - git tracks it or does not ignore it;
  - a name is missing, empty, doubled or unknown. The message contains the name, never the value;
  - the live account and the peer are the same address.
- `.env.live.example` (new, repository root): the three names with **empty** values and one comment line each.
- `.gitignore`: add `!.env.live.example` and `infra/compose/live/.state/`. Without the first line the example cannot be
  committed: `.env.*` ignores it, and `!*.env.example` does not match its name.
- `.dockerignore`: add `.env.live` and `infra/compose/live/.state`. Today `.env.live` is inside the context of the three
  builds. No `COPY` line takes it, so this is a second barrier.
- `infra/scripts/affected.py`: in `SMOKE_RULES`, a rule `^infra/compose/live/` → no scenario **before** the
  `^infra/(compose|images)/` rule (first match wins); `.env.live.example` beside `.env.example` in that table and in
  `classify`. Otherwise every kit change runs the self-host e2e, and the example file makes the scope full.

**First red tests** — `infra/scripts/test_live_kit.py`, a new file modelled on `infra/scripts/test_selfhost_e2e.py`
(`fake_docker_env` shows how to record Docker calls)

| Scenario | Expected value |
|---|---|
| `live.sh up` without a settings file | Exit 2, message names `.env.live`, recorded Docker calls: 0 |
| Settings file with mode 0644; as a symlink; tracked by git (throwaway repository); one empty value; one unknown name; both addresses equal | Each: exit 2, 0 Docker calls, the canary value is in neither stdout nor stderr |
| A value containing `$(touch <file>)` | The file does not exist afterwards |
| Merged compose model (`docker compose … config --format json`) | Services = the production ones + `idp`; no `stalwart`; every published port has `host_ip` 127.0.0.1; every image not built here is pinned by digest; no `restart` other than `no`; `worker` has an empty `TOWHOM_EGRESS_PRIVATE_ALLOW` |
| Canary password through a whole fake `up` and `down` | It is in no Docker argument, no environment of a Docker call and no output |
| `up` while the project already has a volume | Exit 2; no `down` was called |
| `down` on a stack labelled with another checkout | Exit 2; no `down` was called |
| `down` after a fake `up` | Exactly one `down -v` for `towhom-live`; the three `:live` tags removed; keepalive removed last; `.state/` gone |
| `down` when the keepalive cannot be removed, or Docker does not say whether it is there (P23.07) | Exit 1; the container is named as left behind; no `removed`; the next `down` removes it |
| Automation boundary | `package.json` scripts, `infra/scripts/{verify,smoke}.sh`, `infra/smoke/`, `.github/workflows/` contain neither `compose/live` nor `.env.live` |
| `.env.live.example` | `git check-ignore` does not ignore it; it holds exactly the three names, all empty; `.env.live` stays ignored |

Extend `infra/scripts/test_affected.py`: a file below `infra/compose/live/` and `.env.live.example` give an empty smoke
scope and no full scope; `infra/compose/compose.yaml` still gives `selfhost`.

**Acceptance**

- With a valid file, `live.sh up` prints a `https://localhost:<port>` address where sign-in with the setup code works.
- From another machine the address does not answer (`ss -ltn` shows the published ports on 127.0.0.1 only).
- `live.sh down` leaves no container, volume, network or `:live` image and no `.state/`. Shared base images and the build
  cache stay.
- Failure cases: port taken, Docker stopped, Ctrl-C during the build → non-zero exit, a one-line reason, nothing left.

**Security note.** The test identity provider signs in **every** visitor as the same user, without a password. Whoever
reaches both ports reads the mailbox. Loopback is therefore the access control, not a convenience.

#### P23.01b — Gmail audit script

**Scope** — `infra/compose/live/gmail_audit.py` (new, Python standard library, started only through `live_env.py exec`)

| Command | Does | May write to the mailbox |
|---|---|---|
| `probe` | One login; prints whether the server sent a `THROTTLED` code, then logs out | No |
| `snapshot` | Records the state before a run in `.state/` | No |
| `list [text]` | Where our tagged messages are: folder role, flags, a hash of the `Message-ID` | No |
| `clean` | Moves tagged messages to Trash; exit 1 while one of them is in Spam, which a person moves | Yes, tagged messages only |
| `compare` | State now against the snapshot; exit 1 on any unexplained difference | No |

**The tag rule.** A message is ours only when all of this holds; every other message is refused:

1. the subject, after RFC 2047 decoding and unfolding, starts with `[ToWhom test]`. Leading reply or forward prefixes
   are removed first with the same set as `PREFIX` in `apps/client/src/composer/reply.ts`, because replies in a run are
   called `Re: [ToWhom test] …`;
2. `From` is exactly one address: the live account or the peer.

The tag in the middle of a subject does not count. A missing or undecodable subject does not count.

**Writing.** `clean` reads the header again directly before each `UID MOVE <one uid> <Trash>`. The script contains no
`EXPUNGE`, no `\Deleted`, no `STORE`, no UID ranges in a write, and no write in Trash or Spam. Reading uses `EXAMINE` and
`BODY.PEEK`; folders are found by their special-use attribute, never by name, because names are localized.

**Snapshot and comparison.** Counts alone hide one message read and another unread, so the script compares messages.

- Snapshot: per role `MESSAGES`, `UNSEEN`, `UIDVALIDITY`; for each untagged message in All Mail, Trash and Spam its
  `X-GM-MSGID`, `\Seen`, `\Flagged` and a hash of its labels without `\Important` (Gmail may set that one itself);
  for those in Trash and Spam also the earliest time they can have come in there. No subject, address or label name. At most 500 messages per `FETCH`.
- `compare` prints the counts before and after, and fails when an untagged message of the snapshot changed its flags or
  labels, or left All Mail. It also fails when an untagged message that is new since the snapshot is in Drafts or Sent:
  the app, not the tester, made it.
- New untagged mail elsewhere is normal and is counted as "arrived".
- An untagged message missing from Trash or Spam is `lost` (exit 1) unless Gmail can have deleted it itself, which it does
  after 30 days in the folder. IMAP does not tell when a message came in, but UIDs grow in that order: it came in no earlier
  than the newest `INTERNALDATE` among itself and the messages with a lower UID. Under 30 days since then is a loss; a snapshot
  without these times counts as a loss too. From 30 days on it is reported as "old enough to have expired" and does not
  fail. **Limit:** an old message moved to the folder lately, with no recent one before it, is in that second group although
  it cannot have expired. When that number is not 0, look at it before step 32 is recorded as PASS.
- The account's owner must not use the mailbox during a run; otherwise a real difference cannot be told from theirs.

**Errors.** A refused login, a quota answer or "too many connections" ends the script at once with exit 3 and no retry.
It prints the error kind only: server texts can contain the address.

**First red tests** — `infra/scripts/test_live_kit.py`, with an in-memory fake of the IMAP connection

| Scenario | Expected value |
|---|---|
| Subjects: `[ToWhom test] A`, its RFC 2047 form with Turkish letters, folded over two lines, `Re: [ToWhom test] A`, `YNT: İLT: [ToWhom test] A` | Ours |
| `about [ToWhom test]`, `[ToWhom test`, `[towhom test] A`, empty, missing, broken encoding | Not ours |
| Tagged subject from a third address; two `From` addresses | Not ours |
| `clean` with 2 tagged and 3 untagged messages | Exactly 2 `UID MOVE`, each with one UID; no other writing command |
| `clean` with a tagged message in Spam | No write in Spam, "still in Spam 1", exit 1; exit 0 once it is in Trash |
| The subject changes between search and move (fake answers differently the second time) | 0 moves for that UID, exit 1 |
| `compare` after no change | Exit 0 |
| One untagged message became read while another became unread (equal counts) | Exit 1, 2 changed messages |
| 3 untagged messages arrived in the inbox | Exit 0, "arrived 3" |
| 1 untagged message appeared in Drafts | Exit 1 |
| An untagged message gone from Trash or Spam: arrived 2 or 29.9 days ago; or 400 days ago, but came in after one that arrived 2 days ago; or the snapshot has no times | Exit 1, "lost from Trash or Spam 1" |
| The same, arrived 30.1 or 400 days ago with nothing newer before it | Exit 0, "old enough to have expired there 1" |
| Login refused | Exit 3 after exactly 1 login command; address and password are not in the output |

**Acceptance**

- `probe`, `snapshot`, then `compare` on the live account report no difference, and the unread count in Gmail is the same.
- After `clean`, `list` shows our messages in Trash only.
- **Both points above are open:** proven offline only, never run on the live account. P23.02 closes them, in condition 3
  before the run and in step 32.
- Failure case: `UIDVALIDITY` changed between the two states → exit 1 with that reason, no guess.

#### P23.01c — Browser driver, mark-on-open guard and hiding screenshots

**Scope**

- `apps/client/e2e/live-support.ts` (new):
  - `openWeb()`: Chromium through `launchPersistentContext` with a profile in `.state/`. No remote-debugging port: any
    local process could use it to read the mailbox. `openDesktop()`: the real shell through `launchShell`, `shellEnv` and
    `virtualDisplay` of `electron-support.ts`, with the certificate exception for the stack's host only and the deep-link
    sign-in, both as in `selfhost.spec.ts`;
  - `requireManualMarkOnOpen(page)`: opens the setting in the app, sets it to `manual`, reads it back. `openMessage()`
    throws until this has succeeded **for the current profile**. The default is `open` (`DEFAULT_MARK_READ` in
    `apps/client/src/features/mail/mailActions.ts`), and the setting is stored per device, so web and desktop each need it;
  - `act(page, action)`: the only way to archive, delete, star, move or mark. It checks directly before the action that
    the target is one message whose subject passes the tag rule. This matters because archiving opens the **next**
    message, which is usually somebody's real mail; a second key press would archive that one;
  - `send(page)`: refuses unless every address in To, Cc and Bcc is the live account or the peer and the subject starts
    with the tag;
  - `compose(page)`: fills the subject **first**. Autosave starts 2 s after a change (`AUTOSAVE_DELAY_MS`,
    `apps/client/src/composer/autosave.ts`), so a body typed first can store an untagged draft at the provider;
  - `shot(page, name)`: hides, then checks, then writes. Hidden by default: every list row, search result, conversation
    message, contact suggestion, notice, folder label and account label. Shown: elements proven tagged, and the app's own
    controls. The two addresses are masked everywhere. If one visible row or open message is not proven tagged, or the
    page does not match the expected structure, **no file is written** and the step fails.
- `apps/client/e2e/live.spec.ts` (new, empty except for one sign-in check) and `apps/client/playwright.live.config.ts`
  (new), modelled on `playwright.selfhost.config.ts`: one worker, no retries, `trace`, `video` and `screenshot` off, output in
  `.state/`. Playwright writes the page text of a failed test to `error-context.md` and prints the text of a failed
  locator check. Both can hold real mail: the reporter shows the step number and pass or fail, everything else stays in
  `.state/`.
- `infra/compose/live/live.sh walk [web|desktop]`: starts that config through `live_env.py exec`; refuses without a
  running stack or a snapshot.
- `apps/client/playwright.config.ts` `testIgnore`: add `live.spec.ts`. `apps/client/tsconfig.json` `include`: add the new
  config. `infra/scripts/affected.py`: `live.spec.ts`, `live-support.ts` and `playwright.live.config.ts` → no smoke scenario.

**First red tests** — `apps/client/tests/live-support.test.tsx` (new). It renders the real `<App/>` through
`apps/client/tests/app-support.tsx` (P21.01), because `shot()` photographs the whole app: the outgoing notice, Settings,
approvals and devices are outside `MailWorkspace`. A design change that renames an element turns this test red instead of
leaking a screenshot.

| Scenario | Expected value |
|---|---|
| List with one tagged and two other messages, prepared for a screenshot | The two other rows, their senders and snippets are hidden; the tagged row is visible |
| An untagged message is open | Subject, sender and body are hidden |
| The tag stands only in the snippet of an untagged message | Hidden: the decision uses the subject element, not the row's text |
| A row without the expected subject element | Refused, no file |
| An outgoing notice with an untagged subject; the account address in Settings; an approval row | Each hidden or masked, otherwise refused, no file |
| `openMessage` before the setting was made `manual` | Throws; the store received no action |
| `act('archive')` twice after the list moved on to an untagged message | One archive; the second call throws |
| `send` with a third address in Bcc | Throws; no send request |

Add to `test_live_kit.py`: the default Playwright config ignores `live.spec.ts`; the live config has trace, video and
screenshot off.

**Acceptance**

- `live.sh walk web` and `live.sh walk desktop` sign in on a fresh stack and end with one screenshot each, in which nothing
  but tagged mail and the app itself is readable. A person looks at both pictures.
- Failure case: a step fails while real mail is on screen → the terminal shows the step number only. Proven with
  the real Playwright and synthetic text in `apps/client/tests/live-reporter.test.ts`.

**Out of scope (P23.01).** Reaching the kit from another device: the identity provider admits everyone, so the owner's
trial over a private network needs its own decision about sign-in and must not be made by changing the bind address.
A permanent installation. Other providers. Mobile apps. Measuring speed.

**Depends on.** a: none. b: P23.01a (`live_env.py`). c: P23.01a, P21.01 (test harness), P21.02 (actions and the setting in the real app), P21.06, and the
final list, reader and settings structure (P22.03, P22.04, P22.07).

**Critical path rules.** No path of the kit is in the critical-path table. It handles a real mail credential, so
[credentials.md](../../../.claude/rules/credentials.md) (never log or echo) and
[sync-send.md](../../../.claude/rules/sync-send.md) (no global `EXPUNGE`, no sequence numbers) apply. c does not change the
desktop shell; if it must, read [shells.md](../../../.claude/rules/shells.md) first.

**Docs to update.** `docs/quality/testing.md` (live kit: purpose, commands, the three names, what is never automatic) ·
`docs/development/setup.md` (`.env.live`, one line) · `docs/development/verification.md` (`test_live_kit.py` in the gate
table; the kit belongs to K4, not K2) · `docs/README.md` (map row for `docs/development/live-mvp/`, if missing) · `RUNLOG.md`.

---

### P23.02 — The acceptance checklist and its run on web and desktop

**Why.** The first live run found 20 defects that every automated test had missed. The round is finished only when a real
mailbox can be connected, read, searched, sorted and answered from start to end, on the web and on the desktop.

**Scope**

- **P23.02a — local-server part.** `live.sh up --local`: production compose with `infra/compose/e2e/compose.e2e.yaml` instead
  of the live overlay, project `towhom-live-local`, provisioned with `infra/compose/e2e/provision.py`. It needs no
  `.env.live` and must not read it. All guards of P23.01a apply. Move the shared steps out of
  `infra/compose/e2e/run.sh` (certificates, Stalwart provisioning) into a sourced file instead of copying them; the
  self-host e2e must behave as before. Then implement and run steps 1–8.
  As built (P23.05): `infra/compose/live/compose.local.yaml` puts labels and `restart: "no"` over the e2e overlay; the state is
  in `.state-local/`, the images are `:live-local`; `walk --local [web|desktop [STEP]]` runs steps 1–8, whose server side is
  `apps/client/e2e/live-local.ts`; the shared shell steps are in `infra/compose/e2e/mail-server.sh`.
- **P23.02b — live part.** Implement steps 9–32 in `apps/client/e2e/live.spec.ts`, one test per number, in order, stopping at
  the first failure of a step marked **stop**. Run them on web and desktop. Steps that need the peer's side wait for a
  message from the peer and never read the peer's mailbox.
- The result goes to `docs/quality/live-acceptance.md` (new): date, commit, client version, and per step and surface `PASS`,
  `FAIL` + finding number, or `NOT RUN` + reason. No step may be left out silently. The step texts stay in this file.

**Before a live run (all required)**

1. P20.08 is done. In the first live run Gmail reported `THROTTLED` while the old client downloaded every message.
2. Steps 1–8 passed on the same commit. P23.06 closed F1 and F2, the findings of the first run; step 4 cannot run
   there by design ([record](../../quality/live-acceptance.md)).
3. `gmail_audit.py probe` reports no `THROTTLED`; `snapshot` is written; the account's owner is not using the mailbox.
   Then, before the app is connected, `compare` exits 0 with equal unread counts (open acceptance of P23.01b).
4. The peer has sent four tagged messages: **A** plain text with Turkish letters, an emoji and ₺; **B** HTML with a table and a
   list; **C** a question to answer; **D** two attachments (a PDF and a file with Turkish letters in its name). Their exact
   subjects, texts and files are fixed, so that the steps can compare: `live.sh walk web 0` writes them to
   `.state/for-the-peer/` (P23.09).

**Stop at once**, take the account off the stack and do not retry: login refused, quota or connection-limit answer,
`THROTTLED` after P20.08, a change to an untagged message, a mail to a third address.

#### Checklist

Surface: W = web, D = desktop. "Provider" means checked outside the app: `gmail_audit.py list` for the live account, IMAP for
the local server. Times are recorded, and are pass criteria only where a value is given.

**Part 1 — local server only.** These steps could lock, train or bulk-change a real account.

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 1 | W | Connect with a wrong password | After **one** attempt the app says that the password was refused; the form keeps the other values; the right password then connects | One refused login on the local server |
| 2 | W | Change the mailbox password on the server while connected, wait 3 minutes, then enter the new one | The account shows that it needs a new password; the server log has 1 refused login, not a series; afterwards the same account goes on with its mail, no second account | None beyond the test user |
| 3 | W | Default setting: open an unread message. Then set "manual" and open another | First: `\Seen` at the provider. Second: no flag change | `\Seen` on one synthetic message |
| 4 | W | Open a message with a remote image, then allow images | Before: no request for the image. After: one, made by the server, never by the browser | One request to the test image host. If the image proxy refuses the test network by design: `NOT RUN` + reason |
| 5 | W, D | Select 3 messages: archive, undo; delete, undo; move to a folder, undo. Report one as spam, take it back | Each undo restores all 3; the notice names the true number; the spam message returns to the inbox | Synthetic messages only |
| 6 | W | Search for a message dated two years ago that is not on the device | Found through the server, shown once, opens with its text | None |
| 7 | W, D | Stop the mail server, press Send, start it again after 1 minute | The app shows that the provider is unreachable; no list becomes empty; the message arrives exactly once | One synthetic mail |
| 8 | W | Make the server refuse a recipient for good | The message is listed as not sent, with the reason; its text can be edited and sent again | None |

**Part 2 — live account: connect and first look**

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 9 | W | Open the address, sign in with the setup code, connect Gmail with the app password | No required screen after the password is accepted; the inbox appears by itself, without a reload | One Gmail session of ToWhom |
| 10 | D | Enter the server address, sign in through the system browser | The mailbox connected in step 9 is there; nothing has to be connected again | None |
| 11 | W, D | **Stop step.** Before opening anything, set mark-on-open to "manual" and read it back | The setting shows "manual", also after a reload or restart | A setting on this device |
| 12 | W, D | Look at the first screen | All Inboxes is open; rows have sender name, subject and date; the account is shown by its address; the state is connected; no "[Gmail]/…", no empty "Important", no button that does nothing | None |
| 13 | W | Wait for the end of the first sync, compare totals | Messages in ToWhom = different messages in Gmail (All Mail + Trash + Spam), one row per message; 0 notifications during the first sync; in the first two minutes at most 5 requests each to `/v1/reminders`, `/v1/sends/scheduled` and `/v1/me/working-hours`; the time to the last sender name and to the last preview is recorded (open acceptance of P21.18) | None |
| 33 | W | Right after step 13 (P24.08): open Archive and count its messages; no message is opened, no name or subject is recorded | On Gmail the number of All Mail without the messages that are also labelled Inbox, Sent, Draft, Spam or Trash (`gmail_audit.py archived`); on the local server the number of the Archive folder. A difference is a defect of P24.01, not a tolerance. New mail during the step: repeat it | None |

**Part 3 — live account: read and find** (tagged messages only)

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 14 | W, D | Open A, then B, then B again | All characters correct; B looks the same both times, table included; provider: both still unread | None |
| 15 | W, D | Preview and save both attachments of D | SHA-256 equal to the files the peer sent; the Turkish file name is intact | Two files in `.state/` |
| 16 | W, D | Search a word with Turkish letters from A, in capital letters | A is found, once; the rest of the result list is not opened | None |

**Part 4 — live account: sort and undo** (tagged messages only, one message at a time)

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 17 | W, D | Star and unstar A; mark it read and unread | The row changes at once; provider: flag set, then removed | Flags on A |
| 18 | W, D | Archive A, press Undo | A is back in its place; provider: in the inbox and All Mail | A moves and returns |
| 19 | W, D | Archive A, no undo, wait 90 s, then move it back to the inbox | Provider after 90 s: not in the inbox, still in All Mail, not in Trash; afterwards in the inbox; never two rows | A moves and returns |
| 20 | W, D | Delete B, press Undo. Delete it again, wait 90 s, restore it from Trash | Provider: in Trash only, then in the inbox; the app never says "undone" when it was not | B moves and returns |
| 21 | W | Turkish Q keyboard: `/`, the archive key and `#` on tagged messages; open the command palette | Focus goes to search; archive and delete act on the tagged message only; both undone | A and B move and return |

**Part 5 — live account: write** (recipient is the peer only)

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 22 | W, D | First (once, on W) set a synthetic "Name shown to recipients" in Settings → Sender addresses and look at the preview. New message to the peer: tagged subject, Turkish text, a list, one attachment. Send, then Undo | The preview shows the name; From is visible and is the viewed account; nothing leaves; the full text is back in the composer | The sender name in ToWhom; one tagged draft |
| 23 | W, D | Send it | The composer closes; the app reports sent; provider: Sent 1, Drafts 0; the peer confirms one mail, the content, and the sender name set in step 22 | One mail to the peer per surface |
| 24 | W, D | Reply to C | Provider: `Re:` once, same conversation as C; in the app each message of the conversation appears once | One mail to the peer per surface |
| 25 | W, D | Write a tagged draft, open another tagged message, reload or restart, continue from Drafts, then discard | The text is complete each time; provider: at most 1 draft, 0 after discarding | One tagged draft, removed |

**Part 6 — live account: interruptions and new mail**

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 26 | W, D | Go offline, archive A, send one tagged mail to the peer, reload or restart while offline, go online. At the end move A back to the inbox, so the next surface has something to archive | Signed in and readable offline; waiting work is shown; afterwards archived once and sent once; at the end the provider shows A in the inbox again | A moves and returns; one mail to the peer |
| 27 | W | Stop the ToWhom `api` for 2 minutes with a draft open, start it again | Still signed in; draft and mail are there; the state returns to connected without help | None |
| 28 | W, D | Scroll down; the peer sends one tagged mail | The mail appears without a reload within 60 s of sending [PROPOSED] (server to screen ≤ 5 s [TARGET], recorded); the scroll position stays; one notification, a click opens the mail. On W the peer then sends five more, at least 20 s apart: each is on the screen within 15 s of sending [TARGET], every time recorded (open acceptance of P21.17) | One incoming tagged mail per surface, five more on W |

**Part 7 — live account: settings and leaving**

| # | Surface | Step | Expected result | Allowed side effects |
|---|---|---|---|---|
| 29 | W, D | Switch English/Turkish, light/dark and the density; reload | Choices stay; no text in the other language; mail unchanged | Settings on this device |
| 30 | W | 360 px width: list, reader, composer, settings | No sideways scrolling, no covered button | None |
| 31 | W, then D | With an unsent draft, choose Sign out and cancel. Send or discard it. On D, remove the account | Sign-out warns about waiting work and cancelling loses nothing; removal asks for a recent sign-in, the mailbox disappears on both surfaces, the stored credential is gone, Gmail is unchanged | The ToWhom account is removed |
| 32 | — | `gmail_audit.py clean`, `list`, `compare`, then `live.sh down` | `compare` exits 0: every untagged message has the same flags and labels as before; `list` shows our messages in Trash only (open acceptance of P23.01b); no container, volume, image or `.state/` is left | Our tagged messages in Trash |

Outgoing mail for one full run on both surfaces: at most 8, all to the peer.

**First red tests**

- `infra/scripts/test_live_kit.py`: `live.sh up --local` with a planted `.env.live` that cannot be read → starts anyway, and the
  file was not opened; project name `towhom-live-local`; `up --local` followed by `up` → two separate projects, `down --local`
  touches only its own.
- `infra/scripts/test_live_kit.py`: `docs/quality/live-acceptance.md` has a result for every checklist number and surface;
  an empty cell, or `NOT RUN` without a reason → red.
- `apps/client/e2e/live.spec.ts` steps 1–8 on the local server. Expected values are the ones in the table. To prove that a
  step can fail, run step 2 once against a server where the password was **not** changed: it must be red.
- Steps 9–32 are the acceptance itself. A red step is a finding for P23.03, never a reason to weaken the step.

**Acceptance**

- All 32 steps have a recorded result on their surfaces for **one** commit, all `PASS`; a `NOT RUN` has a reason the owner accepted.
- `compare` exits 0, and the inbox and unread counts equal the counts before the run plus the mail that arrived.
- After a fix, repeat the failed step, the steps of the same part, and step 32. A change in sync, send or session code
  repeats parts 2–7.
- Failure cases: the run is interrupted → `clean`, `compare` and `down` still work from the saved snapshot; the stop rule
  fires → the record says which condition, and the next run needs a cause first.

**Out of scope.** Wrong passwords, spam reports, bulk actions, remote images and moves to a user label on the live account.
Opening links in any mail. Mobile apps, Firefox, WebKit, Windows and macOS. Speed percentiles: single observations are
recorded as such. The peer's client.

**Depends on.** P23.01; all of P20, above all P20.08 (live part) and P20.13 (steps 1, 2); all of P21; P22.02–P22.08. A step
whose task was parked is `NOT RUN` with that task's number, and the round stays open.

**Critical path rules.** No product code should change here. A shared provisioning file used by the self-host e2e keeps the
behaviour described in [verification.md](../verification.md#run-test-verifysmoke). Read
[credentials.md](../../../.claude/rules/credentials.md) and [sync-send.md](../../../.claude/rules/sync-send.md) before the run.

**Docs to update.** `docs/quality/live-acceptance.md` (new) · `docs/quality/testing.md` (link) ·
`docs/quality/acceptance-matrix.md` (E01, E02: web and desktop evidence for Gmail only; a partial result does not close
them) · `docs/README.md` (map row) · `docs/development/verification.md` if the self-host script is split · `RUNLOG.md`.

---

### P23.09 — Steps 9–32 written and tried on the local server

**Why.** Steps 9–32 run on a real mailbox, where a mistake in a test costs somebody's mail. They are written and tried first
where nothing can be lost.

**Scope**

- Implement steps 9–32 of the [checklist](#checklist) in `apps/client/e2e/live.spec.ts`, web and desktop, with the guards of
  P23.02b. What the peer does is behind one interface with two implementations: on the live account a wait for the peer's
  tagged message, on the local server a script that sends from the second local mailbox.
- `live.sh walk --local` runs all of them. A step that only Gmail can show (labels, All Mail, the Sent copy of the provider) has
  a local form that is named as such, or is skipped with a reason.
- Every action on a message asks the guard first: the subject starts with the tag, the recipient is the peer or the account
  itself. A test proves that the guard stops an untagged message and a third address.
- Nothing of a real account is needed, read or written in this task.

**Acceptance**

- `live.sh walk --local` is green on web and desktop, twice in a row on one stack.
- The record names the commit and says "local" for these results; the live cells stay `NOT RUN` until P23.02.

**As built.**

- `apps/client/e2e/live-run.ts` holds what differs between the two runs. The mailbox seen from outside: `gmail_audit.py` or its
  twin `infra/compose/live/local_audit.py` (same commands and output; `count` is new in both). The peer: a person, or bob's
  mailbox, which sends over SMTP and is read. On the live account a step prints `the peer sends now: …` or
  `the peer confirms now: …`, the only sentences the reporter lets through. After a mail to the peer (23, 24, 26) the step passes
  only when a person has confirmed it ([how](../../quality/testing.md#live-test-kit-real-mailbox-started-by-a-person)).
- New guards in `live-support.ts`: `pressKey`, `reply`, `pressFile`, `openDraft`, `attach`, `discard`, `openNotified` (step 28: the notification of the tagged message, never the newest one). `test_live_kit.py` fails when a
  step from 9 on presses an action on a message itself.
- Step 11 is the stop step: until it has passed, no later step of that surface runs. A refusal of the provider,
  also one that made the step fail or came while it waited for the peer, ends steps 9–32 on both surfaces until `live.sh down`.
- Step 32 is the project `end` of the walk. It ends with `compare`; `live.sh down` stays a command of its own.
- Local forms: 9 connects through "Other" and not through the Gmail screens; 13 counts folders, not labels; 18–20 and 26 use
  an Archive folder, not All Mail; 23 and 24 see the Sent copy that ToWhom files itself; 32 compares by `Message-ID`. Before
  step 9 `local_audit.py prepare` puts 16 untagged messages into the inbox, as somebody's real mail.

**Depends on.** P23.05, P23.06.

### P23.03 — Fix findings, update docs and the record

**Why.** A finding that is only written down still hits the user. This task closes what the run found and makes the
documents say what the product does now.

**Scope**

- **Findings.** Give each `FAIL` a number in `docs/quality/live-acceptance.md` with severity, step, surface, expected, seen
  and owning file. Describe it without mail content.

| Severity | Meaning | In this round |
|---|---|---|
| Blocker | Mail or text lost, a second copy sent, an untagged message changed, a secret or mail content exposed | Fixed; the live run stops until then |
| Major | A checklist step cannot be finished, or the app states something false | Fixed |
| Minor | The step works, something is ugly, slow or unclear | Fixed if local to one place; otherwise a `TODO.md` task with an owner phase |

- **One finding, one change:** test first, fix, repeat the step, `RUNLOG.md` row, commit. A finding whose fix would break an
  invariant or an accepted ADR stops: write an ADR proposal.
- **Known item from the first run (L17).** Before a mailbox exists, the client asks for reminders and gets 404. That answer is
  the contract (`listReminders` in `contracts/openapi.yaml`; `any_grant` in `backend/crates/service/src/reminders.rs`), so the
  client changes: `useReminders` (`apps/client/src/features/reminders/Reminders.tsx`) calls `list`, `scheduledSends` and
  `workingHours` only when at least one mailbox account exists, and loads them once when the first account appears.
- **P23.03z — closing change.** Update the documents below, compare them with the running app, and write the final record.

**First red tests**

- L17: `apps/client/tests/reminders-ui.test.tsx`. No account → 0 calls to `list`, `scheduledSends` and `workingHours`, and no
  error text. An account is added → 1 call each, and the panel is ready without a reload.
- Every other finding: a test in the file that owns the behaviour, reproducing the step with synthetic mail. If Gmail
  behaved differently from the test server, teach the fake server in `backend/crates/provider-imap/tests/support` the
  observed answer first; otherwise the fix is proven only once, by hand. The expected value is the checklist's.
- A finding that cannot be reproduced offline is recorded with the reason and the live step as its only proof.

**Acceptance**

- No open blocker or major finding. Each closed one names its commit and test, and its step is `PASS` in a repeated run.
- Each minor finding is fixed or has a `TODO.md` task.
- With no mailbox connected, the browser console of a fresh sign-in shows no 404 or 503.
- Every defect L1–L20 in [live-gmail-2026-12-24.md](../../quality/live-gmail-2026-12-24.md#defects) has its current state in
  `docs/quality/live-acceptance.md`. The old record itself stays as it was: it describes that day.
- Phase gate green: `npm run verify:batch -- --since <phase base>` and `npm run verify:smoke -- --since <phase base>`.
- `git log -p <phase base>..HEAD` contains no address, name, credential or mail content of the two accounts. Check with
  the values from `live_env.py exec`, print only the number of hits, and expect 0.
- Failure case: a fix cannot be finished in this round → the finding stays open, P23 stays `IN_PROGRESS`, and the owner
  gets the exact step and its effect. The record never says "passed with exceptions" without the owner's answer.

**Out of scope.** New features and wishes from the run (→ `TODO.md`). A permanent installation, its sign-in, backup and
monitoring. The decision model and AI features. Publishing.

**Depends on.** P23.02.

**Critical path rules.** The rule file of each touched path, from the table in [AGENTS.md](../../../AGENTS.md#critical-paths),
plus its extra gate in K1. L17 touches none.

**Docs to update.** Per finding: [doc-protocol.md](../doc-protocol.md). Closing change: `docs/quality/live-acceptance.md` ·
`docs/product/ux.md` and `docs/architecture/{client,sync,providers}.md` where they differ from the app · `README.md` status ·
`TODO.md` status summary and phase P23 · `RUNLOG.md` phase row.

---

### P23.04 — The owner's trial address

**Why.** The owner decided on 2026-12-24 to try the finished app on this machine, from their own devices, before a permanent
installation. The live test kit cannot serve that: it listens on loopback only, and its test identity provider signs in every
visitor without a password, which would open the mailbox to anyone who can reach the address.

**Scope**

- `infra/compose/trial/`: the production compose with its own project name and data volumes, kept until `down --purge`, and a
  sign-in that asks for a passphrase. The trial identity provider is a separate small service derived from
  `infra/compose/e2e/idp.mjs`: it checks a passphrase given as a secret file (scrypt hash, constant-time comparison, at most
  5 attempts per 15 minutes, then a wait), and never signs anyone in without it. It is not part of the product images.
- New users closed: `TOWHOM_SIGNIN_NEW_USERS=open|closed` in the API (default `open` = today's behaviour; the trial sets
  `closed`). With `closed`, an unknown identity on a claimed server gets `access_denied` and no user, organization or code row
  is created; the first sign-in with the bootstrap code still works. New setting: write the ADR first (next free number).
- Address: TLS ends at Tailscale Serve, which proxies to a loopback port; no container publishes on another interface and
  Funnel is never used. The proxy must pass `WS /v1/live`, the sign-in callback and attachment uploads.
  Tailscale Serve is shared: other projects of the machine have entries of their own. The trial takes one free HTTPS port,
  adds and removes only that entry (`tailscale serve --https=<port> … off`), never `serve reset`, and `up` refuses a port that
  is taken. Building and testing add no entry: the tests replace the `tailscale` command; the first real `up` is the owner's
  handover.
- The live kit and the trial can exist side by side: own project name, own subnet, own lock, own image tags.
- One command up, one down, one status. `down --purge` removes volumes, secrets and images. The guide says plainly that this
  machine is a development machine: other processes of the same user can read the trial's secrets, there is no backup, and it
  is not a permanent installation.

**First red tests**

- `backend/crates/server-api/tests/sign_in.rs`: `closed` + unknown identity on a claimed server → `access_denied`, row counts
  of `users`, `organizations`, `auth_codes` unchanged; a known identity signs in; the first claim with the code works; a wrong
  value of the variable stops the process with exit 2.
- `infra/scripts/test_trial.py`: wrong passphrase → no code; the 6th attempt within the window → refused even when right; an
  empty or missing secret file → the service does not start; the composed configuration publishes only `127.0.0.1` ports.

**Acceptance**

- From a second device on the private network the page opens with a valid certificate, asks for the passphrase, and the
  mailbox works, live updates included. From outside that network the address does not answer.
- After a reboot of the containers the session and the mailbox are still there.
- The owner connects the mailbox themselves, with a new app password typed only into the app.

**Out of scope.** Google sign-in, backup, monitoring, updates, a separate machine: the permanent installation round.

**Depends on.** P23.05. It is built and tested before the live run ends, and handed to the owner after P23.03, when no serious
finding is open.

**Critical path rules.** [credentials.md](../../../.claude/rules/credentials.md) for the API setting; security review of the
passphrase service and of the published ports.

**Built (2026-12-28).** `infra/compose/trial/trial.sh`, guide: [Trial on one machine](../../self-hosting/deployment.md#trial-on-one-machine);
[ADR-0036](../../adr/0036-closed-registration.md). The passphrase page is on the address of the app (`/trial-signin`), because the trial
has one Serve port. The first real `up`, a second device and the owner's mailbox are the handover after P23.03: `NOT RUN` until then.

**Docs to update.** `docs/self-hosting/deployment.md` (the new setting, a "Trial on one machine" section) ·
`docs/security/threat-model.md` · `infra/compose/config.schema.json` + `check-config.py` tests.
