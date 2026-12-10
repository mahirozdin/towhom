// SPDX-License-Identifier: AGPL-3.0-only
// G-08 strings: English and Turkish carry the same keys and placeholders (I-14), every screen has a title, every
// error code has a message, and the storage note says what the backend keeps and what it never does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { STRINGS, LINKS } from '../web/strings.mjs';
import { STEPS, ERRORS } from '../web/flow.mjs';

const placeholders = (s) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test('en and tr have the same keys, all non-empty, with the same placeholders', () => {
  const en = STRINGS.en;
  const tr = STRINGS.tr;
  assert.deepEqual(Object.keys(tr).sort(), Object.keys(en).sort());
  for (const k of Object.keys(en)) {
    assert.ok(en[k].trim() && tr[k].trim(), k);
    assert.deepEqual(placeholders(tr[k]), placeholders(en[k]), k);
  }
});

test('every screen has a title and every error a message in both languages', () => {
  for (const lang of ['en', 'tr']) {
    for (const s of STEPS) assert.ok(STRINGS[lang][`${s}.title`], `${lang} ${s}.title`);
    for (const e of ERRORS) assert.ok(STRINGS[lang][`error.${e}`], `${lang} error.${e}`);
  }
});

test('Turkish is really Turkish (not a copy of English)', () => {
  const same = Object.keys(STRINGS.en).filter((k) => STRINGS.en[k] === STRINGS.tr[k]);
  assert.deepEqual(same, []);
  assert.match(STRINGS.tr['storageNote.body'], /şifrel/);
});

test('storage note: encrypted on the chosen backend, never on the device, never logged, revocable', () => {
  const body = STRINGS.en['storageNote.body'] + ' ' + STRINGS.en['storageNote.points'];
  for (const must of [/encrypted/i, /backend/i, /never.*(device|this device)/i, /never.*log/i, /revoke/i, /full access/i]) {
    assert.match(body, must);
  }
});

test('links point only to Google account/help pages a person opens, never an API host', () => {
  for (const [k, url] of Object.entries(LINKS)) {
    const u = new URL(url);
    assert.equal(u.protocol, 'https:', k);
    assert.ok(['myaccount.google.com', 'support.google.com', 'landing.google.com'].includes(u.hostname), `${k} ${u.hostname}`);
  }
});
