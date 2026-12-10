# G-08 Gmail app password: guided flow and usability script

> Last updated: 2026-12-09 — P3.02
> Source: [ADR-0009](../adr/0009-provider-presets-and-auth.md) (pending evidence G-08), [providers → authentication](../architecture/providers.md#authentication-reality), [UX onboarding](../product/ux.md#onboarding-flow), blueprint §7.3, §19.1, TODO P3.02, MV-02 · Owner of: the G-08 Gmail guided-flow evidence (machine click-through, the MV-02 usability script and its results); the Microsoft half of G-08 is P3.01

**Question (G-08, Gmail part):** can a person connect Gmail with an app password through a guided, step-by-step
screen — including the cases where Google does not allow it (no 2-Step Verification, Advanced Protection, a
Workspace admin block) — and where do they get stuck? Fallback (blueprint §19.1): improved guidance.

## The flow

Prototype: [spikes/G-08](../../spikes/G-08/README.md), English and Turkish. Six numbered steps on the main path:

1. **Address** → `gmail.com` / `googlemail.com` is a personal account, any other domain is Google Workspace.
2. **Advanced Protection?** Yes → dead end: app passwords are unavailable, nothing else reaches Gmail in MVP
   (ADR-0009, no Google OAuth client), connect another mailbox.
3. **2-Step Verification on?** No → how to turn it on (link to Google's page). Workspace: "I am not allowed" → admin block.
4. **Create the app password** named "ToWhom" (link to Google's "App passwords" page; Google shows it once).
   "No App passwords page": personal → the reasons Google hides it, check again; Workspace → admin block with a
   ready-to-send message for the admin.
5. **Storage note** before any password field: full mailbox access; sent over TLS to the chosen backend and kept
   encrypted in its vault; never on the device, never logged; revocable at Google; deleted on disconnect
   ([ADR-0005](../adr/0005-server-side-sync-and-credential-vault.md), I-10).
6. **Paste** the 16 letters; spaces ignored; wrong length and account-password-looking input get separate hints.

End: the prototype stops ("the real app would now test the connection") and has sent nothing.

## Machine evidence (P3.02)

`npm --prefix spikes/G-08 test` (= K1 `npm run verify:task -- spikes/G-08`), 2026-12-09, Ubuntu dev machine,
Node 22.22.1, Chrome for Testing 156.0.8078.4 headless: 24/24 pass — flow and string units plus a CDP
click-through of the English happy path (two wrong inputs explained, focus on each new heading), the Advanced
Protection and Workspace admin branches, the Turkish page, and zero requests outside the loopback server. This
proves the flow is complete and clickable in both languages; it says nothing about how understandable it is.

## Usability script (MV-02)

Run by the owner with real people on their own Google accounts; the facilitator never sees or types a password.

- **Participants:** at least one person who has never created an app password. Cover, if available: a personal
  account with 2-Step Verification off, one with it on, a Turkish speaker (`?lang=tr`), a Workspace account.
- **Setup:** `npm --prefix spikes/G-08 run serve` on the participant's computer (or the facilitator's, shared
  screen), open `http://127.0.0.1:8088/` in the participant's language; Google pages open in new tabs.
- **Brief (read aloud):** "You want to read your Gmail in a new email app. Connect your Gmail account. Think aloud;
  I cannot help unless you are completely stuck." Do not mention app passwords or 2-Step Verification.
- **Observe per step:** hesitation (> 10 s without action), wrong button, re-reading, leaving Google's tab lost,
  questions asked, the moment they understand what an app password is, any distrust at the storage note.
- **After:** press "Copy session log" on the last screen (screens, time per screen, error count; no address or
  password) and ask: (1) What did you just give the app? (2) Where is it kept? (3) How would you take the access
  back? (4) Hardest step? (5) Ease 1–7 (single ease question).
- **Clean-up:** the participant revokes the "ToWhom" app password on Google's App passwords page; if they turned on
  2-Step Verification only for this session, they decide whether to keep it.
- **Record** one row per participant below (no names, no addresses) and the guidance fixes it implies.

**Pass `[TARGET]`:** every participant reaches the end (or the correct dead end) without facilitator help, and
answers questions 1–3 correctly. Any step that needed help is a guidance fix in the client connect screen (fallback:
improved guidance), not a gate failure.

## Results (MV-02)

| Date | Participant profile | Language | Result | Help needed at | Time | Ease 1–7 | Friction notes |
|---|---|---|---|---|---|---|---|
| — | NOT RUN: needs a real person (MV-02, owner) | | | | | | |
