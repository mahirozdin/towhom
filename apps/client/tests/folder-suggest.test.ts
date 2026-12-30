// SPDX-License-Identifier: AGPL-3.0-only
// P25.07 rows 5 to 7 (docs/development/folders/p25-folders-and-filters.md): what a folder's name suggests, from the senders of the
// mail in a real store.
import { describe, expect, it } from 'vitest';
import { suggestDomain, suggestionText } from '../src/features/folders/suggest';
import { translate } from '../src/i18n';
import '../src/i18n/all';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore } from '../src/store/localStore';
import publicDomains from '../../../contracts/folder-schema/public-mail-domains.v1.json';
import { PROFILE } from './folder-support';
import { account, folder, memDb, message } from './store-support';

/** Mail in the inbox (or in `at`) from these addresses, each so many times. */
async function senders(from: Record<string, number>, at = 'in') {
  const store = await LocalStore.open({ db: await memDb(), profile: PROFILE, keyStore: new MemoryKeyStore() });
  await store.upsertAccount(account('acc'));
  await store.upsertFolders('acc', [folder('in', 'INBOX', 'inbox'), folder('spam', 'Spam', 'junk')]);
  const mails = Object.entries(from).flatMap(([address, n]) => Array.from({ length: n }, () => address)).map((address, i) => ({ id: `m${i}`, address }));
  await store.upsertMessages('acc', mails.map(({ id }) => message(id, '2026-12-01T10:00:00Z', [at])));
  for (const { id, address } of mails) await store.putEnvelope(id, { sender: `Biri <${address}>`, subject: 'Konu', snippet: '' });
  return store.listSenders();
}

describe('the suggestion from the name of a folder', () => {
  it('5: the one company of that name, with its subdomains; never another one', async () => {
    const from = await senders({ 'a@firma.example': 3, 'b@mail.firma.example': 2, 'c@firmaplus.example': 4 });
    for (const name of ['Firma', ' FİRMA ', 'fir ma']) expect(suggestDomain(name, from, true), name).toEqual({ domain: 'firma.example', count: 5, partial: false });
    for (const name of ['Fir', 'Mail', 'firma.example', '', '   ', '🎉', 'Faturalar']) expect(suggestDomain(name, from, true), name).toBeNull();
  });

  it('5: mail only from a subdomain, a shared ending, an international name; two domains of one name give the one with more mail', async () => {
    expect(suggestDomain('Firma', await senders({ 'b@mail.firma.example': 2 }), true)?.domain).toBe('firma.example');
    expect(suggestDomain('Firma', await senders({ 'b@posta.firma.com.tr': 1 }), true)?.domain).toBe('firma.com.tr');
    expect(suggestDomain('Şirket', await senders({ 'b@xn--irket-idb.example': 1 }), true)?.count).toBe(1);
    expect(suggestDomain('Firma', await senders({ 'a@firma.org': 1, 'a@firma.example': 2 }), true)).toMatchObject({ domain: 'firma.example', count: 2 });
  });

  it('5: what a folder cannot hold is not counted', async () => {
    expect(await senders({ 'a@firma.example': 2 }, 'spam')).toEqual([]);
  });

  it('6: no public mail service and no shared ending', async () => {
    const known = publicDomains.public_mail_domains.domains.find((d) => d.startsWith('posta.')) ?? 'gmail.com';
    const from = await senders({ [`a@${known}`]: 2, 'b@firma.com': 1, 'c@com.tr': 1 });
    expect(suggestDomain(known.split('.')[0] ?? '', from, true)).toBeNull();
    expect(suggestDomain('Com', from, true)).toBeNull();
  });

  it('7: while headers still arrive it says "at least"', async () => {
    const from = await senders({ 'a@firma.example': 5 });
    const say = (locale: 'en' | 'tr', complete: boolean) => {
      const s = suggestDomain('Firma', from, complete);
      return s && suggestionText((key, params) => translate(locale, key, params), s);
    };
    expect(say('en', false)).toBe('Mail from firma.example · at least 5 messages');
    expect(say('en', true)).toBe('Mail from firma.example · 5 messages');
    expect(say('tr', false)).toBe('firma.example adresinden gelenler · en az 5 ileti');
  });
});
