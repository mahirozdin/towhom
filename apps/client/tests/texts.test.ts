// SPDX-License-Identifier: AGPL-3.0-only
// P22.21: the words themselves. One message is "1 message", a folder has one name in each language, "offline" has one
// spelling, and a button or note says what it does.
import { describe, expect, it } from 'vitest';
import { type MessageKey, type Params, catalogues, translate } from '../src/i18n';

const en = (key: MessageKey, params?: Params) => translate('en', key, params);
const tr = (key: MessageKey, params?: Params) => translate('tr', key, params);

describe('one of something', () => {
  const cats = { en: { x: '{count} rows', xOne: '1 row', y: '{count} left' }, tr: { x: '{count} satır' } };

  it('takes the text for one where there is one, also for a count written as text', () => {
    expect([0, 1, 2, '1', '11'].map((count) => translate('en', 'x', { count }, cats))).toEqual(['0 rows', '1 row', '2 rows', '1 row', '11 rows']);
    expect(translate('en', 'y', { count: 1 }, cats)).toBe('1 left');
  });

  it('stays in the language when only that language has no text for one', () => {
    expect(translate('tr', 'x', { count: 1 }, cats)).toBe('1 satır');
  });

  it.each<[MessageKey, Params, string]>([
    ['mail.actions.summary', { label: 'Archived' }, 'Archived: 1 message'],
    ['mail.actions.partial', { label: 'Archived', done: 0, failed: 1, reason: 'x' }, 'Archived: 0 of 1 message. 1 could not be changed: x.'],
    ['mail.actions.undoMovingPartial', { total: 3 }, '1 of 3 messages is being moved back.'],
    ['mail.tree.entries', {}, '1 message'],
    ['mail.reader.others', { names: 'Ayşe, Bora' }, 'Ayşe, Bora and 1 other'],
    ['mail.reader.moreMessages', {}, 'Show 1 more message'],
    ['mail.search.coverage.mailboxes', {}, 'in 1 mailbox'],
    ['mail.health.rolledBackItem', { action: 'Archive', mailbox: 'Gmail', reason: 'x' }, 'Archive (1 message, Gmail) was not made: x.'],
    ['mail.health.scopeSaved', {}, 'Saved. 1 message was removed from this device.'],
    ['reminders.actionPartial', { failed: 1 }, '1 of 1 message could not be changed. Try again.'],
    ['reminders.picker.snoozeTitle', {}, 'Snooze 1 message until'],
    ['reminders.picker.followupTitle', {}, 'Remind me if no reply to 1 message by'],
    ['folders.move.of', { sender: 'a@b.example' }, 'a@b.example · 1 message, this one included'],
    ['folders.move.ofDomain', { domain: 'b.example' }, 'b.example and its subdomains · 1 message'],
    ['folders.move.chosen', {}, 'Everything from 1 chosen sender'],
    ['folders.move.earlier', {}, 'Also apply to earlier mail: 1 message'],
    ['folders.move.elsewhere', {}, '1 message was put in another folder by hand and stays there.'],
    ['folders.move.result.moved', {}, '1 message moved.'],
    ['security.lock.wrong', {}, 'Wrong passcode. 1 try left before you are signed out.'],
  ])('%s', (key, params, text) => {
    expect(en(key, { ...params, count: 1 })).toBe(text);
  });

  it('no English text counts in the plural without a text for one', () => {
    // these counts are never 1: another text says it for one, fixed choices of days, a full page of results, and a notice
    // for more than a few messages, and a move of several messages (P26.06: one message has its own title and card),
    // and several mailboxes that need a sign-in (P26.18: one is named)
    const never = ['mail.drafts.deletedMany', 'mail.action.lastDays', 'mail.search.coverage.truncated', 'notify.newMailCount',
      'folders.move.many', 'folders.move.manyToPrimary', 'folders.move.ofSenders', 'folders.move.onceMany', 'folders.move.senders', 'mail.health.signInCount'];
    const plural = Object.entries(catalogues.en)
      .filter(([key, text]) => !key.endsWith('One') && /\{(count|total|messages|mailboxes)\} ([a-z]+ ){0,2}(?!this\b)[a-z]+s\b/.test(text)).map(([key]) => key);
    expect(plural.length).toBeGreaterThan(10);
    expect(plural.filter((key) => !never.includes(key) && !(`${key}One` in catalogues.en))).toEqual([]);
    expect(Object.entries(catalogues.en).filter(([, text]) => /\w\(s\)/.test(text))).toEqual([]);
  });
});

describe('one name for one thing in Turkish', () => {
  const texts = Object.values(catalogues.tr).join('\n');

  it('names Spam, Trash and Sent as the list of folders does', () => {
    expect(tr('mail.search.scope')).toBe(`Bütün hesaplarda aranır. ${tr('mail.folder.role.junk')} ve ${tr('mail.folder.role.trash')} dışarıda kalır.`);
    expect(tr('mail.outgoing.unknown')).toContain(`${tr('mail.folder.role.sent')} kutusuna bakın`);
    expect(texts).not.toMatch(/istenmeyen|gönderilenler/iu);
  });

  it('spells offline in one way', () => {
    expect(texts).toMatch(/çevrimdışı/iu);
    expect(texts).not.toMatch(/çevrim\s+(dışı|içi)/iu);
  });

  it('turns the app lock on with a word that cannot mean unlock', () => {
    expect(tr('security.lock.turnOn')).toBe('Uygulama kilidini etkinleştir');
  });
});

describe('a note says what it is about', () => {
  it('names the password that is deleted, and the mail that stays', () => {
    expect(en('onboarding.keep.disconnect')).toBe('When you disconnect the mailbox, your password is deleted from the server at once. Your mail stays at your provider.');
    expect(tr('onboarding.keep.disconnect')).toBe('Bağlantıyı kestiğinizde şifreniz sunucudan hemen silinir. Postalarınız sağlayıcınızda kalır.');
  });

  it('explains sender addresses without the name of a protocol', () => {
    for (const text of [en('settings.senders.intro'), tr('settings.senders.intro')]) expect(text).not.toMatch(/JMAP|IMAP|SMTP/);
  });
});
