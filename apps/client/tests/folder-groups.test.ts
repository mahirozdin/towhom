// SPDX-License-Identifier: AGPL-3.0-only
// P24.03 — the merge key of provider folders (docs/development/folders/p24-shared-boxes.md, "Merge key"). Every row of its table is
// one case here; the expected values come from there. Accounts: A = IMAP, G = Gmail, J = JMAP.
import { describe, expect, it } from 'vitest';
import type { FolderRole } from '../src/generated/api';
import { type FolderGroup, groupFolders } from '../src/store/folderGroups';
import type { MailboxFolder } from '../src/store/mailboxes';

const A = { accountId: 'a', address: 'deniz@kuzeyatolye.example' };
const G = { accountId: 'g', address: 'deniz.aksoy@posta.example' };
const J = { accountId: 'j', address: 'iletisim@kiyidernegi.example' };
const ALL = [A, G, J];

/** A folder by its path; a string = the path is not known, only the name. */
function f(accountId: string, folderId: string, path: string[] | string, role: FolderRole | null = null, unread = 0): MailboxFolder {
  const known = Array.isArray(path);
  return { accountId, folderId, name: known ? path.at(-1) ?? '' : path, ...(known ? { path } : {}), role, unread, total: unread };
}
/** Each row as its sorted members, "account:folder". */
const members = (groups: readonly FolderGroup[]) => groups.map((g) => g.members.map((m) => `${m.accountId}:${m.folderId}`).sort());
const rows = (...folders: MailboxFolder[]) => members(groupFolders(folders, ALL)).sort();
const names = (...folders: MailboxFolder[]) => groupFolders(folders, ALL).map((g) => g.name);

describe('merge key: the table', () => {
  it('case does not count: Faturalar and FATURALAR are one row', () => {
    expect(rows(f('a', '1', ['Faturalar']), f('g', '2', ['FATURALAR']))).toEqual([['a:1', 'g:2']]);
  });

  it('İŞ, iş, Iş and ış are one row', () => {
    const accounts = ['w', 'x', 'y', 'z'].map((accountId) => ({ accountId, address: `${accountId}@posta.example` }));
    const groups = groupFolders([f('w', '1', ['İŞ']), f('x', '2', ['iş']), f('y', '3', ['Iş']), f('z', '4', ['ış'])], accounts);
    expect(members(groups)).toEqual([['w:1', 'x:2', 'y:3', 'z:4']]);
  });

  it('accents count: Ödeme and Odeme are two rows', () => {
    expect(rows(f('a', '1', ['Ödeme']), f('g', '2', ['Odeme']))).toEqual([['a:1'], ['g:2']]);
  });

  it('the Unicode form does not count: ödeme in NFC and NFD is one row', () => {
    expect(rows(f('a', '1', ['ödeme'.normalize('NFC')]), f('g', '2', ['ödeme'.normalize('NFD')]))).toEqual([['a:1', 'g:2']]);
    expect(rows(f('a', '1', ['İş'.normalize('NFC')]), f('g', '2', ['İş'.normalize('NFD')]))).toEqual([['a:1', 'g:2']]);
  });

  it('Kır and Kir are one row', () => {
    expect(rows(f('a', '1', ['Kır']), f('g', '2', ['Kir']))).toEqual([['a:1', 'g:2']]);
  });

  it('white space: one blank, trimmed', () => {
    expect(rows(f('a', '1', [' Eski  işler ']), f('g', '2', ['Eski\u00a0işler']))).toEqual([['a:1', 'g:2']]);
  });

  it('U+0085 is no white space here: names that differ by it are two rows, each with its account', () => {
    const pairs: [string[], string[]][] = [
      [['Eski işler'], ['Eski\u0085işler']], [['Eski işler'], ['Eski \u0085işler']], [['Eski'], ['Eski\u0085']], [['Eski'], ['\u0085Eski']],
    ];
    for (const [one, other] of pairs) {
      const folders = [f('a', '1', one), f('g', '2', other)];
      expect(rows(...folders), JSON.stringify(other)).toEqual([['a:1'], ['g:2']]);
      // They read the same, so the address tells them apart.
      expect(names(...folders).sort()).toEqual([`${one.join('/')} · ${A.address}`, `${other.join('/')} · ${G.address}`].sort());
    }
    expect(rows(f('a', '1', ['İş', 'Fatura']), f('g', '2', ['İş\u0085', 'Fatura']))).toEqual([['a:1'], ['g:2']]);
    expect(rows(f('a', '1', ['Eski\u0085']), f('g', '2', ['ESKİ\u0085']))).toEqual([['a:1', 'g:2']]);
  });

  it('a second folder with U+0085 in one mailbox does not keep the first from its row', () => {
    expect(rows(f('a', '1', ['Eski']), f('a', '2', ['Eski\u0085']), f('g', '3', ['Eski']))).toEqual([['a:1', 'g:3'], ['a:2']]);
  });

  it('the whole path counts: İş/Fatura and Kişisel/Fatura are two rows', () => {
    const folders = [f('a', '1', ['İş', 'Fatura']), f('j', '2', ['Kişisel', 'Fatura'])];
    expect(rows(...folders)).toEqual([['a:1'], ['j:2']]);
    expect(names(...folders)).toEqual(['İş/Fatura', 'Kişisel/Fatura']);
  });

  it('the separator of the server does not count: İş/Fatura, İş.Fatura and Fatura under İş are one row', () => {
    const imap = { ...f('a', '1', ['İş', 'Fatura']), name: 'İş/Fatura' };
    const dots = { ...f('g', '2', ['İş', 'Fatura']), name: 'İş.Fatura' };
    expect(rows(imap, dots, f('j', '3', ['İş', 'Fatura']))).toEqual([['a:1', 'g:2', 'j:3']]);
  });

  it('a part with a slash in it is not two parts', () => {
    expect(rows(f('a', '1', ['İş', 'Fatura']), f('j', '2', ['İş/Fatura']))).toEqual([['a:1'], ['j:2']]);
  });

  it('Fatura and Fatura under İş are two rows', () => {
    expect(rows(f('a', '1', ['Fatura']), f('j', '2', ['İş', 'Fatura']))).toEqual([['a:1'], ['j:2']]);
  });

  it('INBOX.Faturalar merges with Faturalar where every folder is under INBOX', () => {
    const prefixed = [f('a', 'in', ['INBOX'], 'inbox'), f('a', 's', ['INBOX', 'Sent'], 'sent'), f('a', '1', ['INBOX', 'Faturalar'])];
    expect(rows(...prefixed, f('g', '2', ['Faturalar']))).toEqual([['a:1', 'g:2']]);
    expect(names(...prefixed)).toEqual(['Faturalar']);
  });

  it('INBOX/Projeler beside folders at the top is a folder the user made there', () => {
    const own = [f('a', 'in', ['INBOX'], 'inbox'), f('a', 's', ['Sent'], 'sent'), f('a', 't', ['Trash'], 'trash'), f('a', '1', ['INBOX', 'Projeler'])];
    expect(rows(...own, f('g', '2', ['Projeler']))).toEqual([['a:1'], ['g:2']]);
    expect(names(...own)).toEqual(['INBOX/Projeler']);
  });

  it('a leading [Gmail] or [Google Mail] is dropped', () => {
    expect(rows(f('g', '1', ['[Gmail]', 'Notlar']), f('a', '2', ['[Google Mail]', 'Notlar']), f('j', '3', ['Notlar']))).toEqual([['a:2', 'g:1', 'j:3']]);
  });

  it('Projeler twice in A: two rows for A, one for G and J', () => {
    const groups = groupFolders([f('a', '1', ['Projeler']), f('a', '2', ['projeler']), f('g', '3', ['Projeler']), f('j', '4', ['PROJELER'])], ALL);
    expect(members(groups).sort()).toEqual([['a:1'], ['a:2'], ['g:3', 'j:4']]);
    expect(groups.find((g) => g.members[0]?.folderId === '1')?.key).toBe('id:1');
    expect(groups.find((g) => g.members[0]?.folderId === '2')?.key).toBe('id:2');
    expect(new Set(groups.map((g) => g.name))).toEqual(new Set([
      'Projeler · deniz@kuzeyatolye.example', 'projeler · deniz@kuzeyatolye.example', 'Projeler · deniz.aksoy@posta.example, iletisim@kiyidernegi.example',
    ]));
  });

  it('Arşiv without a role is a row of its own, named with its account where the shared box reads the same', () => {
    const folders = [f('a', '1', ['Arşiv']), f('g', 'ar', ['Arşiv'], 'archive')];
    expect(groupFolders(folders, ALL).map((g) => [g.name, g.role])).toEqual([['Arşiv', null]]);
    expect(members(groupFolders(folders, ALL))).toEqual([['a:1']]);
    expect(groupFolders(folders, ALL, { archive: 'Arşiv' }).map((g) => g.name)).toEqual(['Arşiv · deniz@kuzeyatolye.example']);
  });

  it('a folder without a readable name has the provider ID as name and stands alone', () => {
    const groups = groupFolders([f('a', 'x1', ''), f('g', 'x2', ' \u0000'), f('j', 'x3', [' '])], ALL);
    expect(groups.map((g) => [g.key, g.name])).toEqual([['id:x1', 'x1'], ['id:x2', 'x2'], ['id:x3', 'x3']]);
  });
});

describe('merge key: roles and unknown paths', () => {
  it('a role comes before the path; the shared boxes have no row', () => {
    const roles: FolderRole[] = ['inbox', 'flagged', 'sent', 'archive', 'junk', 'trash', 'all', 'drafts', 'important'];
    const folders = roles.flatMap((r) => [f('a', `a-${r}`, [`${r} A`], r, 1), f('g', `g-${r}`, ['[Gmail]', `${r} G`], r, 2)]);
    const groups = groupFolders([f('a', '1', ['Aile']), ...folders], ALL, { drafts: 'Taslaklar' });
    expect(groups.map((g) => [g.key, g.role, g.unread])).toEqual([
      ['role:important', 'important', 3], ['role:drafts', 'drafts', 3], ['role:all', 'all', 3], ['path:["aile"]', null, 0],
    ]);
    expect(groups.map((g) => g.name)).toEqual(['important A', 'Taslaklar', 'all A', 'Aile']);
  });

  it('two folders of one role in one account stand alone', () => {
    expect(rows(f('a', '1', ['Drafts'], 'drafts'), f('a', '2', ['Taslaklar'], 'drafts'), f('g', '3', ['Drafts'], 'drafts'))).toEqual([['a:1'], ['a:2'], ['g:3']]);
  });

  it('a folder whose path is not known never merges, whatever its name says', () => {
    const folders = [f('a', '1', 'Faturalar'), f('g', '2', ['Faturalar']), f('j', '3', 'Faturalar')];
    expect(rows(...folders)).toEqual([['a:1'], ['g:2'], ['j:3']]);
    expect(names(...folders).sort()).toEqual([G, A, J].map((x) => `Faturalar · ${x.address}`).sort());
  });

  it('one account with the same key by its prefix keeps both provider names', () => {
    expect(names(f('g', '1', ['[Gmail]', 'Notlar']), f('g', '2', ['Notlar'])).sort()).toEqual(['Notlar', '[Gmail]/Notlar'].sort());
  });
});

describe('groups', () => {
  const folders = [
    f('a', '1', ['faturalar'], null, 1), f('g', '2', ['Faturalar'], null, 2), f('j', '3', ['FATURALAR'], null, 4), f('a', '4', ['Vergi'], null, 8), f('a', '5', ['Klasör 10']), f('a', '6', ['Klasör 9']),
  ];

  it('the name is that of the first account, the count the sum, the order by name (cases 2, 3)', () => {
    const groups = groupFolders(folders, ALL);
    expect(groups.map((g) => [g.name, g.unread])).toEqual([['faturalar', 7], ['Klasör 9', 0], ['Klasör 10', 0], ['Vergi', 8]]);
    expect(groups[0]?.members).toEqual([{ accountId: 'a', folderId: '1' }, { accountId: 'g', folderId: '2' }, { accountId: 'j', folderId: '3' }]);
    const turned = groupFolders([...folders].reverse(), [J, G, A]);
    expect(turned.map((g) => g.key)).toEqual(groups.map((g) => g.key));
    expect(members(turned)).toEqual(members(groups));
    expect(turned[0]?.name).toBe('FATURALAR');
  });

  it('a folder or an account that goes takes only its member (cases 4, 5)', () => {
    const at = (list: readonly MailboxFolder[], accounts = ALL) => groupFolders(list, accounts).find((g) => g.key === 'path:["faturalar"]');
    expect(at(folders.filter((x) => x.folderId !== '2'))).toMatchObject({ unread: 5, members: [{ folderId: '1' }, { folderId: '3' }] });
    expect(at(folders, [A, J])).toMatchObject({ unread: 5, members: [{ folderId: '1' }, { folderId: '3' }] });
    expect(at(folders, [])).toBeUndefined();
    expect(at(folders.map((x) => (x.folderId === '2' ? f('g', '2', ['Makbuzlar'], null, 2) : x)))?.members).toHaveLength(2);
  });

  it('unusual names have a stable key and are kept as they are (case 7)', () => {
    for (const name of ['🧾 Fişler', 'فواتير', 'חשבוניות', 'x'.repeat(300), 'Satır\nsonu', '<b>Kalın</b>', '__proto__', '\ud800']) {
      const groups = groupFolders([f('a', '1', [name]), f('g', '2', [name])], ALL);
      expect(groups.map((g) => [g.key, g.name, g.members.length])).toEqual([[groupFolders([f('j', '9', [name])], ALL)[0]?.key, name, 2]]);
    }
  });

  it('no folder: no rows (case 8)', () => {
    expect(groupFolders([], ALL)).toEqual([]);
    expect(groupFolders([], [])).toEqual([]);
  });
});
