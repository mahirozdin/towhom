// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.12a — mailboxes by address, system folders by localized names, in the shipped app
// (docs/development/live-mvp/p21-wiring.md, docs/product/ux.md UX-02). The real <App/> with two Gmail mailboxes against a
// fake server; expected values from the spec:
//   * tree, filter, rows, search and Settings name a mailbox by its own address, also offline after one load; while the
//     address is not known, by its provider preset, numbered;
//   * the agent consent page does the same for the mailboxes of the chosen organization;
//   * a folder with a role has a localized name everywhere; two folders of one mailbox with the same role keep the
//     provider's names; "[Gmail]/" is shown nowhere; the stored name does not change.
import { act } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FolderMeta } from '../src/generated/api';
import { displayFolders } from '../src/features/mail/folderNames';
import type { MailboxFolder } from '../src/store/mailboxes';
import { translate } from '../src/i18n';
import { MCP_CONSENT_STORAGE_KEY } from '../src/features/mcp/mcpConsent';
import {
  ACC, ACC2, ORG, cleanUpApps, connectivity, mailbox, openApp, signedIn, storeDevice, unmount, type Mail, type MountedApp, type Net, type Seen,
} from './app-support';
import { account, folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const OWN: Record<string, string> = { [ACC]: 'birinci@gmail.com', [ACC2]: 'ikinci@gmail.com' };
const mail = (id: string, minute: number, box: string): Mail => ({
  id, receivedAt: `2026-12-20T09:${minute}:00Z`, folders: [box], from: { name: 'Ayşe', address: 'ayse@example.com' }, subject: `Konu ${id}`,
});
const GMAIL: FolderMeta[] = [
  folder('in', 'INBOX', 'inbox'), folder('sent', '[Gmail]/Gönderilmiş Postalar', 'sent'), folder('all', '[Gmail]/Tüm Postalar', 'all'),
  folder('star', '[Gmail]/Yıldızlı', 'flagged'), folder('own', 'Faturalar'), folder('odd', '[Gmail]/Notlar'),
];

function world() {
  const net: Net = { online: true, accounts: [ACC, ACC2] };
  const senders = { down: false };
  const boxes: ReturnType<typeof mailbox>[] = [];
  const gmail = (id: string) => ({ ...account(id), provider_preset: 'gmail' });
  for (const [id, folders, mails] of [
    [ACC, GMAIL, [mail('m-1', 30, 'in')]],
    [ACC2, [folder('in2', 'INBOX', 'inbox'), folder('s1', '[Gmail]/Sent Mail', 'sent'), folder('s2', 'Sent Items', 'sent')], [mail('m-2', 20, 'in2')]],
  ] as const) {
    const box = mailbox(net, id, { folders: [...folders], mails: [...mails] });
    box.feed.account = gmail(id);
    boxes.push(box);
  }
  net.routes?.push(
    { method: 'GET', path: '/v1/accounts', answer: () => ({ accounts: [gmail(ACC), gmail(ACC2)] }) },
    { method: 'GET', path: /^\/v1\/accounts\/[^/]+\/sender-addresses/, answer: (s) => (senders.down ? new Response('{}', { status: 503 }) : {
      declarable: true, addresses: [{ address: OWN[s.path.split('/')[3] ?? ''] ?? '', source: 'account', status: 'verified', usable: true }],
    }) },
  );
  return { net, senders, boxes };
}

const texts = (app: Pick<MountedApp, 'el'>, selector: string) => [...app.el.querySelectorAll(selector)].map((x) => x.textContent);
const names = (app: Pick<MountedApp, 'el'>) => texts(app, '.tree-mailbox-name');
const folderNames = (app: Pick<MountedApp, 'el'>) => texts(app, '[data-section="provider-folders"] .tree-name');
const both = [OWN[ACC], OWN[ACC2]];
const ready = async (app: Pick<MountedApp, 'el' | 'until' | 'settle'>) => {
  await app.until(() => app.el.querySelectorAll('.inbox-row').length === 2 && app.el.querySelectorAll('[data-section="provider-folders"] .tree-item').length === 3);
  await app.settle();
};

describe('mailboxes are named by address (P21.12a)', () => {
  it('in the tree, the filter, the rows, the search and Settings', async () => {
    const app = await openApp(world().net);
    await ready(app);
    expect(names(app)).toEqual(both);
    expect(texts(app, '#workspace-account-filter option')).toEqual(['All mailboxes', ...both]);
    // a row has room for what stands before the @; the whole address is its title (P22.03)
    const inRow = app.el.querySelector('.inbox-row[data-message-id="m-1"] .inbox-account');
    expect([inRow?.textContent, inRow?.getAttribute('title')]).toEqual(['birinci', OWN[ACC]]);
    await app.openSearch();
    await app.press('[data-action="search-filters"]');
    expect(texts(app, 'select[name="accountId"] option')).toEqual(['All mailboxes', ...both]);
    await app.openSettings();
    await app.until(() => app.el.querySelector('#settings-mailboxes li') !== null);
    await app.settle();
    const mailboxes = app.el.querySelector('#settings-mailboxes')?.textContent;
    for (const address of both) expect(mailboxes).toContain(address);
    expect(mailboxes).not.toMatch(/gmail 1/);
  }, TIMEOUT);

  it('from this device after one load, when the addresses cannot be asked for', async () => {
    const w = world();
    const app = await openApp(w.net);
    await ready(app);
    // with the connection gone the names stay
    w.net.online = false;
    await act(async () => app.c.online());
    await app.settle();
    expect(names(app)).toEqual(both);
    await unmount();
    w.net.online = true;
    w.senders.down = true;
    const again = await openApp(w.net, { store: () => app.store });
    await ready(again);
    expect(names(again)).toEqual(both);
  }, TIMEOUT);

  it('by the provider while the address is not known, and by address once it is', async () => {
    const w = world();
    w.senders.down = true;
    const app = await openApp(w.net);
    await ready(app);
    expect(names(app)).toEqual(['gmail 1', 'gmail 2']);
    w.senders.down = false;
    w.boxes[0]?.deliver(mail('m-3', 40, 'in'));
    await act(async () => app.c.online());
    await app.until(() => names(app)[0] === OWN[ACC]);
    expect(names(app)).toEqual(both);
  }, TIMEOUT);
});

describe('the agent consent page names mailboxes by address (P21.12a)', () => {
  const COMPANY = '01900000-0000-7000-8000-00000000c0c0';
  const ACC_CO = '01900000-0000-7000-8000-00000000acc0';
  /** The app with a pending consent request; `refused` = the server refuses the addresses of that mailbox. */
  async function openConsent(refused?: string) {
    const { net } = world();
    const seen: Seen[] = [];
    net.routes?.unshift(
      { method: 'GET', path: '/v1/mcp-authorizations/req-1', answer: () => ({
        client_name: 'Agent', redirect_uri: 'https://agent.example/cb', requested_scopes: ['mail:search'], grantable_scopes: ['mail:search'],
        expires_at: '2099-01-01T00:00:00Z',
      }) },
      { method: 'GET', path: '/v1/organizations', answer: () => ({ organizations: [
        { organization_id: ORG, kind: 'personal', name: 'Ayşe', role: 'owner' }, { organization_id: COMPANY, kind: 'company', name: 'Örnek A.Ş.', role: 'member' },
      ] }) },
      { method: 'GET', path: '/v1/accounts', answer: (s) => ({
        accounts: (s.org === COMPANY ? [ACC_CO] : [ACC, ACC2]).map((id) => ({ ...account(id), provider_preset: 'gmail' })),
      }) },
      { method: 'GET', path: `/v1/accounts/${ACC_CO}/sender-addresses`, answer: (s) => (s.org === COMPANY ? {
        declarable: true, addresses: [
          { address: 'takma@ornek.example', source: 'declared', status: 'verified', usable: true },
          { address: 'info@ornek.example', source: 'account', status: 'verified', usable: true },
        ],
      } : new Response('{}', { status: 404 })) },
    );
    if (refused) net.routes?.unshift({ method: 'GET', path: `/v1/accounts/${refused}/sender-addresses`, answer: () => new Response('{}', { status: 403 }) });
    sessionStorage.setItem(MCP_CONSENT_STORAGE_KEY, 'req-1');
    const app = await signedIn(await storeDevice(), seen, net, connectivity());
    await app.until(() => app.el.querySelector('input[name="consent-account"]') !== null);
    await app.settle();
    return app;
  }
  const offered = (app: Pick<MountedApp, 'el'>) => texts(app, '[data-mcp-consent="accounts"] label');

  it('in the organization the grant is for', async () => {
    const app = await openConsent();
    expect(offered(app)).toEqual(both);
    await act(async () => {
      const s = app.el.querySelector<HTMLSelectElement>('#mcp-consent-organization');
      if (!s) throw new Error('no organization choice');
      s.value = COMPANY;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await app.settle();
    expect(offered(app)).toEqual(['info@ornek.example']);
  }, TIMEOUT);

  it('by the provider only where the address is refused', async () => {
    expect(offered(await openConsent(ACC2))).toEqual([OWN[ACC], 'gmail']);
  }, TIMEOUT);
});

describe('system folders are named in the language of the user (P21.12a)', () => {
  it.each([
    ['en', ['Inbox', 'Starred', 'Sent', 'All Mail', 'Faturalar', 'Notlar']],
    ['tr', ['Gelen Kutusu', 'Yıldızlı', 'Gönderilmiş', 'Tüm Postalar', 'Faturalar', 'Notlar']],
  ])('%s', async (language, expected) => {
    const app = await openApp(world().net, { language });
    await ready(app);
    // Inbox, Starred and Sent are boxes over all mailboxes (P24.07)
    expect(folderNames(app)).toEqual(expected.slice(3));
    // list title, search filter and Move menu
    await app.press('[data-folder-id="all"]');
    expect(app.el.querySelector('#workspace-list-title')?.textContent).toBe(expected[3]);
    await app.press('[data-view="all"]');
    await app.until(() => app.el.querySelector('[data-select="m-1"]') !== null);
    await app.press('[data-select="m-1"]');
    await app.onTicked('move');
    expect(texts(app, '[data-folder-target]')).toEqual(expect.arrayContaining(['Faturalar', 'Notlar']));
    await app.openSearch();
    await app.press('[data-action="search-filters"]');
    await act(async () => {
      const s = app.el.querySelector<HTMLSelectElement>('select[name="accountId"]');
      if (!s) throw new Error('no mailbox filter');
      s.value = ACC;
      s.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(texts(app, 'select[name="folderId"] option').slice(1)).toEqual(expected);
    // two folders with the role "sent": which one is meant only the provider's names say
    await act(async () => {
      const x = app.el.querySelector('select[name="accountId"]') as HTMLSelectElement;
      x.value = ACC2;
      x.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(texts(app, 'select[name="folderId"] option').slice(2).sort()).toEqual(['Sent Items', 'Sent Mail']);
    expect(app.el.textContent).not.toContain('[Gmail]');
    // the stored names are the provider's
    const stored = await (app.store as unknown as { call(m: string): Promise<MailboxFolder[]> }).call('listMailboxFolders');
    expect(stored.map((f) => f.name)).toContain('[Gmail]/Gönderilmiş Postalar');
  }, TIMEOUT);
});

describe('folder names that would say the same twice', () => {
  const t = (key: Parameters<typeof translate>[1]) => translate('en', key);
  const row = (name: string, role: MailboxFolder['role'] = null, accountId = 'a'): MailboxFolder => ({ accountId, folderId: name, name, role, unread: 0, total: 0 });
  const shown = (...f: MailboxFolder[]) => displayFolders(f, t).map((x) => x.name).sort();

  it.each([
    ['a folder called like the localized name', [row('Sent Items', 'sent'), row('SENT')], ['Sent Items', 'SENT']],
    ['the same name with and without the prefix', [row('[Gmail]/Notes'), row('Notes')], ['[Gmail]/Notes', 'Notes']],
    ['the older Gmail prefix', [row('[Google Mail]/Sent Mail', 'sent'), row('[Google Mail]/Notes')], ['Sent', 'Notes']],
    ['the prefix alone, and inside a name', [row('[Gmail]'), row('Old [Gmail]/x')], ['[Gmail]', 'Old [Gmail]/x']],
    ['the same role in two mailboxes', [row('A', 'sent', 'a'), row('B', 'sent', 'b')], ['Sent', 'Sent']],
  ])('%s', (_name, folders, expected) => {
    expect(shown(...folders)).toEqual([...expected].sort());
  });

  const at = (path: string[], name = path.at(-1) ?? '', role: MailboxFolder['role'] = null, accountId = 'a'): MailboxFolder => ({ ...row(name, role, accountId), folderId: path.join('>'), path });
  it.each([
    ['one name under two parents', [at(['İş', 'Fatura']), at(['Kişisel', 'Fatura'])], ['İş/Fatura', 'Kişisel/Fatura']],
    ['another delimiter', [at(['İş', 'Fatura'], 'İş.Fatura')], ['İş/Fatura']],
    ['the Gmail prefix', [at(['[Gmail]', 'Notes'], '[Gmail]/Notes'), at(['[Gmail]'])], ['Notes', '[Gmail]']],
    ['the Gmail prefix beside the same name', [at(['[Gmail]', 'Notes'], '[Gmail]/Notes'), at(['Notes'])], ['[Gmail]/Notes', 'Notes']],
    ['INBOX as the root of everything', [at(['INBOX'], 'INBOX', 'inbox'), at(['INBOX', 'Sent'], 'INBOX.Sent', 'sent'), at(['INBOX', 'Faturalar'], 'INBOX.Faturalar')], ['Inbox', 'Sent', 'Faturalar']],
    ['INBOX as the parent of one folder', [at(['INBOX'], 'INBOX', 'inbox'), at(['Sent'], 'Sent', 'sent'), at(['INBOX', 'Projeler'], 'INBOX/Projeler')], ['Inbox', 'Sent', 'INBOX/Projeler']],
    ['INBOX beside a folder whose path is not known', [at(['INBOX', 'A'], 'INBOX.A'), row('B')], ['INBOX/A', 'B']],
    ['INBOX in another mailbox', [at(['INBOX', 'A'], 'INBOX.A'), at(['B'], 'B', null, 'b')], ['A', 'B']],
    ['paths that differ only in an accent', [at(['İş', 'Ödeme']), at(['İş', 'Odeme'])], ['İş/Ödeme', 'İş/Odeme']],
    ['a slash in a name', [at(['a', 'b']), at(['a/b'])], ['a/b', 'b']],
  ])('path: %s', (_name, folders, expected) => {
    expect(shown(...folders)).toEqual([...expected].sort());
  });
});

it('two folders called "Fatura" show their parents in the tree (P24.02)', async () => {
  const { net, boxes } = world();
  for (const [id, path] of [['w', ['İş']], ['w-f', ['İş', 'Fatura']], ['p-f', ['Kişisel', 'Fatura']]] as const) {
    boxes[0]?.feed.folders.set(id, { ...folder(id, path[path.length - 1] ?? ''), path: [...path] });
  }
  const app = await openApp(net, { language: 'tr' });
  await app.until(() => folderNames(app).length === 6);
  expect(folderNames(app).slice(1)).toEqual(['Faturalar', 'İş', 'İş/Fatura', 'Kişisel/Fatura', 'Notlar']);
}, TIMEOUT);
