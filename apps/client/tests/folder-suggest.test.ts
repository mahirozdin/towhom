// SPDX-License-Identifier: AGPL-3.0-only
// P25.07 rows 5 and 6 (docs/development/folders/p25-folders-and-filters.md; row 7, "at least", is on the screen: app-filter-editor.test.tsx): what a folder's name suggests, from the senders of the
// mail in a real store.
import { describe, expect, it } from 'vitest';
import { suggestDomain } from '../src/features/folders/suggest';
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
    for (const name of ['Firma', ' FİRMA ', 'fir ma']) expect(suggestDomain(name, from), name).toEqual({ domain: 'firma.example', count: 5 });
    for (const name of ['Fir', 'Mail', 'firma.example', '', '   ', '🎉', 'Faturalar']) expect(suggestDomain(name, from), name).toBeNull();
  });

  it('5: mail only from a subdomain, a shared ending, an international name; two domains of one name give the one with more mail', async () => {
    expect(suggestDomain('Firma', await senders({ 'b@mail.firma.example': 2 }))?.domain).toBe('firma.example');
    expect(suggestDomain('Firma', await senders({ 'b@posta.firma.com.tr': 1 }))?.domain).toBe('firma.com.tr');
    expect(suggestDomain('Şirket', await senders({ 'b@xn--irket-idb.example': 1 }))?.count).toBe(1);
    expect(suggestDomain('Firma', await senders({ 'a@firma.org': 1, 'a@firma.example': 2 }))).toMatchObject({ domain: 'firma.example', count: 2 });
  });

  it('P26.20, 1 and 2: the name counts without accents and with every Turkish i as one, composed or not', async () => {
    const from = await senders({ 'a@kitapcim.example': 3, 'b@isik.example': 2, 'c@gundem.example': 1 });
    for (const name of ['Kitapçım', 'KİTAPÇIM', 'kitapcim', 'Kitap çım']) expect(suggestDomain(name, from), name).toEqual({ domain: 'kitapcim.example', count: 3 });
    for (const name of ['Işık', 'IŞIK', 'ışık']) expect(suggestDomain(name, from), name).toEqual({ domain: 'isik.example', count: 2 });
    for (const name of ['Gündem'.normalize('NFC'), 'Gündem'.normalize('NFD')]) expect(suggestDomain(name, from), name).toEqual({ domain: 'gundem.example', count: 1 });
  });

  it('P26.20, 3: an international domain counts by its exact name and without accents; the one with more mail wins', async () => {
    const own = new URL('http://çınar.example').hostname;
    const from = await senders({ [`a@${own}`]: 2 });
    for (const name of ['Çınar', 'cinar']) expect(suggestDomain(name, from), name).toEqual({ domain: own, count: 2 });
    expect(suggestDomain('Çınar', await senders({ [`a@${own}`]: 1, 'b@cinar.example': 2 }))?.domain).toBe('cinar.example');
    expect(suggestDomain('Çınar', await senders({ [`a@${own}`]: 2, 'b@cinar.example': 1 }))?.domain).toBe(own);
  });

  it('P26.20, 4: a prefix, a public service, an empty name and accents alone give nothing', async () => {
    const from = await senders({ 'a@kitapcim.example': 3, 'b@gmail.com': 2 });
    for (const name of ['Kitap', 'Gmail', '', '\u0301\u0327', '´']) expect(suggestDomain(name, from), name).toBeNull();
  });

  it('5: what a folder cannot hold is not counted', async () => {
    expect(await senders({ 'a@firma.example': 2 }, 'spam')).toEqual([]);
  });

  it('6: no public mail service and no shared ending', async () => {
    const known = publicDomains.public_mail_domains.domains.find((d) => d.startsWith('posta.')) ?? 'gmail.com';
    const from = await senders({ [`a@${known}`]: 2, 'b@firma.com': 1, 'c@com.tr': 1 });
    expect(suggestDomain(known.split('.')[0] ?? '', from)).toBeNull();
    expect(suggestDomain('Com', from)).toBeNull();
  });
});
