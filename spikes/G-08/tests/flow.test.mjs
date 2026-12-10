// SPDX-License-Identifier: AGPL-3.0-only
// G-08 flow units: address classification, app-password format, every branch of the guided flow and the
// session log that the MV-02 facilitator copies (it must never hold the address or the password).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyAddress, normalizeAppPassword, initialState, step, sessionLog, STEPS } from '../web/flow.mjs';

test('classifyAddress: gmail.com and googlemail.com are personal, other domains are Workspace', () => {
  assert.deepEqual(classifyAddress('ada@gmail.com'), { ok: true, kind: 'personal' });
  assert.deepEqual(classifyAddress('  Ada.Lovelace@GMAIL.COM '), { ok: true, kind: 'personal' });
  assert.deepEqual(classifyAddress('ada@googlemail.com'), { ok: true, kind: 'personal' });
  assert.deepEqual(classifyAddress('ada@example.com.tr'), { ok: true, kind: 'workspace' });
  // A look-alike domain is not Gmail.
  assert.deepEqual(classifyAddress('ada@gmail.com.example.org'), { ok: true, kind: 'workspace' });
});

test('classifyAddress: empty, missing parts and spaces are rejected', () => {
  for (const bad of ['', '   ', 'ada', 'ada@', '@gmail.com', 'ada@gmail', 'a da@gmail.com', 'ada@@gmail.com', 'ada@gmail..com']) {
    assert.deepEqual(classifyAddress(bad), { ok: false, error: 'emailInvalid' }, bad);
  }
  assert.deepEqual(classifyAddress(undefined), { ok: false, error: 'emailInvalid' });
});

test('normalizeAppPassword: Google shows 16 letters in groups of four; spaces are ignored', () => {
  assert.deepEqual(normalizeAppPassword('abcd efgh ijkl mnop'), { ok: true, value: 'abcdefghijklmnop' });
  assert.deepEqual(normalizeAppPassword('abcdefghijklmnop'), { ok: true, value: 'abcdefghijklmnop' });
  // Copied with non-breaking / ideographic spaces and a trailing newline.
  assert.deepEqual(normalizeAppPassword('abcd efgh　ijkl mnop\n'), { ok: true, value: 'abcdefghijklmnop' });
  assert.deepEqual(normalizeAppPassword('ABCD EFGH IJKL MNOP'), { ok: true, value: 'ABCDEFGHIJKLMNOP' });
});

test('normalizeAppPassword: an ordinary password or a wrong length gets a specific hint', () => {
  assert.deepEqual(normalizeAppPassword(''), { ok: false, error: 'passwordEmpty' });
  assert.deepEqual(normalizeAppPassword('   '), { ok: false, error: 'passwordEmpty' });
  assert.deepEqual(normalizeAppPassword('abcd efgh ijkl'), { ok: false, error: 'passwordLength' });
  assert.deepEqual(normalizeAppPassword('abcd efgh ijkl mnopq'), { ok: false, error: 'passwordLength' });
  // Looks like an account password: digits, symbols, Turkish letters.
  assert.deepEqual(normalizeAppPassword('Sifre123!Sifre12'), { ok: false, error: 'passwordNotAppPassword' });
  assert.deepEqual(normalizeAppPassword('abcd efgh ijkl mnoı'), { ok: false, error: 'passwordNotAppPassword' });
});

function walk(events, start = initialState()) {
  return events.reduce((s, e) => step(s, e), start);
}

test('happy path, personal account with 2SV already on', () => {
  const s = walk([
    { type: 'email', value: 'ada@gmail.com' },
    { type: 'answer', value: 'no' },          // Advanced Protection?
    { type: 'answer', value: 'yes' },         // 2SV on?
    { type: 'answer', value: 'created' },     // App password page
    { type: 'answer', value: 'accept' },      // storage note
    { type: 'submit', value: 'abcd efgh ijkl mnop' },
  ]);
  assert.equal(s.screen, 'done');
  assert.equal(s.kind, 'personal');
  assert.deepEqual(s.trail, ['email', 'advancedProtection', 'twoStep', 'createPassword', 'storageNote', 'enterPassword', 'done']);
});

test('Advanced Protection blocks app passwords for good', () => {
  const s = walk([{ type: 'email', value: 'ada@gmail.com' }, { type: 'answer', value: 'yes' }]);
  assert.equal(s.screen, 'blockedAdvancedProtection');
  assert.equal(step(s, { type: 'answer', value: 'restart' }).screen, 'email');
});

test('2SV off: the flow sends the user to turn it on, then continues', () => {
  const s = walk([
    { type: 'email', value: 'ada@gmail.com' },
    { type: 'answer', value: 'no' },
    { type: 'answer', value: 'no' },
  ]);
  assert.equal(s.screen, 'enableTwoStep');
  assert.equal(step(s, { type: 'answer', value: 'done' }).screen, 'createPassword');
});

test('Workspace: cannot turn on 2SV or no App passwords page means the admin blocks it', () => {
  const ws = walk([{ type: 'email', value: 'ada@example.com' }, { type: 'answer', value: 'no' }]);
  assert.equal(ws.kind, 'workspace');
  assert.equal(walk([{ type: 'answer', value: 'no' }, { type: 'answer', value: 'cannot' }], ws).screen, 'blockedAdmin');
  assert.equal(walk([{ type: 'answer', value: 'yes' }, { type: 'answer', value: 'missing' }], ws).screen, 'blockedAdmin');
});

test('personal: a missing App passwords page leads to troubleshooting, not to an admin block', () => {
  const s = walk([
    { type: 'email', value: 'ada@gmail.com' },
    { type: 'answer', value: 'no' },
    { type: 'answer', value: 'yes' },
    { type: 'answer', value: 'missing' },
  ]);
  assert.equal(s.screen, 'missingAppPasswords');
  assert.equal(step(s, { type: 'answer', value: 'retry' }).screen, 'twoStep');
  // "cannot" is not an option for a personal account: the state does not change.
  const two = walk([{ type: 'email', value: 'ada@gmail.com' }, { type: 'answer', value: 'no' }, { type: 'answer', value: 'no' }]);
  assert.equal(step(two, { type: 'answer', value: 'cannot' }), two);
});

test('the storage note must be accepted before the password field appears', () => {
  const atNote = walk([
    { type: 'email', value: 'ada@gmail.com' },
    { type: 'answer', value: 'no' },
    { type: 'answer', value: 'yes' },
    { type: 'answer', value: 'created' },
  ]);
  assert.equal(atNote.screen, 'storageNote');
  assert.equal(step(atNote, { type: 'submit', value: 'abcdefghijklmnop' }), atNote);
});

test('invalid input stays on the step with an error; back returns to the previous step', () => {
  let s = step(initialState(), { type: 'email', value: 'ada@' });
  assert.equal(s.screen, 'email');
  assert.equal(s.error, 'emailInvalid');
  s = walk([{ type: 'email', value: 'ada@gmail.com' }, { type: 'answer', value: 'no' }, { type: 'answer', value: 'yes' },
    { type: 'answer', value: 'created' }, { type: 'answer', value: 'accept' }, { type: 'submit', value: 'MyGooglePassword1' }], s);
  assert.equal(s.screen, 'enterPassword');
  assert.equal(s.error, 'passwordNotAppPassword');
  assert.equal(s.errors, 2);
  const back = step(s, { type: 'back' });
  assert.equal(back.screen, 'storageNote');
  assert.equal(back.error, null);
  assert.equal(step(initialState(), { type: 'back' }).screen, 'email');
});

test('unknown events and answers do not change the state', () => {
  const s = initialState();
  assert.equal(step(s, { type: 'nope' }), s);
  assert.equal(step(s, { type: 'answer', value: 'yes' }), s);
});

test('every screen the flow can reach is listed in STEPS', () => {
  for (const name of ['email', 'advancedProtection', 'twoStep', 'enableTwoStep', 'createPassword', 'missingAppPasswords',
    'storageNote', 'enterPassword', 'done', 'blockedAdvancedProtection', 'blockedAdmin']) {
    assert.ok(STEPS.includes(name), name);
  }
});

test('session log: step order, durations and error count, never the address or the password', () => {
  let t = 1000;
  const clock = () => (t += 2500);
  let s = initialState(clock());
  for (const e of [
    { type: 'email', value: 'secret.person@gmail.com' }, { type: 'answer', value: 'no' }, { type: 'answer', value: 'yes' },
    { type: 'answer', value: 'created' }, { type: 'answer', value: 'accept' },
    { type: 'submit', value: 'wrong' }, { type: 'submit', value: 'qwer tyui asdf ghjk' },
  ]) s = step(s, e, clock());
  const log = sessionLog(s);
  assert.equal(log.result, 'done');
  assert.equal(log.kind, 'personal');
  assert.equal(log.errors, 1);
  assert.deepEqual(log.steps.map((x) => x.screen), ['email', 'advancedProtection', 'twoStep', 'createPassword', 'storageNote', 'enterPassword', 'done']);
  assert.equal(log.steps[0].ms, 2500);
  assert.equal(log.steps[5].ms, 5000); // two submits on the password step
  assert.equal(log.totalMs, 17500);
  const text = JSON.stringify(log);
  for (const leak of ['secret', 'gmail.com', 'qwer', 'tyui', 'wrong']) assert.ok(!text.includes(leak), leak);
});
