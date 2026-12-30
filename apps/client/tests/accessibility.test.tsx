// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P12.08 acceptance (component layer) — accessibility and Turkish (docs/product/ux.md: screen readers, focus order,
// RTL; I-14 English + Turkish). The browser layer (axe on every mail screen, Tab order, OS contrast/motion/
// transparency, text scale) is e2e/a11y.spec.ts. Expected:
//   * <html lang> is the UI language and dir follows its script: tr/en → ltr; Arabic, Hebrew, Persian, Urdu and any
//     Arabic/Hebrew-script tag → rtl; a Latin-script tag of an RTL language → ltr; empty/unknown → ltr;
//   * the Turkish catalogue is complete: a Turkish text equal to the English one is allowed only for brand and
//     product names, pure {placeholder} formats and words that are the same in Turkish (reviewed list below);
//   * axe-core (WCAG A/AA, structure rules; colour contrast is the browser layer's job) finds no serious or critical
//     violation on the sign-in screen in every state, the onboarding provider step, the workspace with the command
//     palette open, the composer and (P12.13) Settings with every delivered section, in English and Turkish.
import axe from 'axe-core';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Composer } from '../src/features/mail/Composer';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { RemainingBoxes } from '../src/features/boxes/RemainingBoxes';
import { InboxIntro, Onboarding } from '../src/features/onboarding/Onboarding';
import { Settings } from '../src/features/settings/Settings';
import type { DeveloperSource } from '../src/features/developer/developerSettings';
import type { OnboardingApi } from '../src/features/onboarding/mailboxConnect';
import { SignInView, type SignInState } from '../src/features/signin/SignInScreen';
import { type Locale, catalogues } from '../src/i18n';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { applyDocumentLanguage, textDirection } from '../src/i18n/document';
import type { ServerIdentity } from '../src/session/handshake';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import { MemoryKeyStore } from '../src/store/keyStore';
import { LocalStore, type StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';
import { account, memDb, wrapDb } from './store-support';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('document language and direction', () => {
  it('maps language tags to their writing direction', () => {
    const cases: [string, 'ltr' | 'rtl'][] = [
      ['tr', 'ltr'], ['en', 'ltr'], ['tr-TR', 'ltr'], ['en-GB', 'ltr'], ['de', 'ltr'], ['ja', 'ltr'],
      ['ar', 'rtl'], ['ar-EG', 'rtl'], ['he', 'rtl'], ['he-IL', 'rtl'], ['iw', 'rtl'], ['fa-IR', 'rtl'], ['ur', 'rtl'],
      ['ckb', 'rtl'], ['AR_sa', 'rtl'], ['az-Arab', 'rtl'], ['pa-Arab-PK', 'rtl'], ['ku-Latn', 'ltr'], ['ar-Latn', 'ltr'],
      ['', 'ltr'], ['  ', 'ltr'], ['x-unknown', 'ltr'],
    ];
    for (const [tag, dir] of cases) expect([tag, textDirection(tag)]).toEqual([tag, dir]);
  });

  it('writes lang and dir on the root element', () => {
    const root = document.createElement('html');
    applyDocumentLanguage(root, 'tr');
    expect([root.getAttribute('lang'), root.getAttribute('dir')]).toEqual(['tr', 'ltr']);
    applyDocumentLanguage(root, 'ar');
    expect([root.getAttribute('lang'), root.getAttribute('dir')]).toEqual(['ar', 'rtl']);
    applyDocumentLanguage(root, 'en');
    expect([root.getAttribute('lang'), root.getAttribute('dir')]).toEqual(['en', 'ltr']);
  });
});

// Reviewed: brand/product names, pure placeholder formats, and words Turkish shares with English.
const SAME_IN_TURKISH = new Set([
  'app.name', 'plan.name.pro', 'plan.name.ai',
  'onboarding.preset.gmail', 'onboarding.preset.google_workspace', 'onboarding.preset.outlook_com',
  'onboarding.preset.icloud', 'onboarding.preset.yahoo', 'onboarding.preset.fastmail', 'onboarding.preset.thundermail',
  'mail.unified.account', 'commands.shortcuts.saved', 'mail.attachments.kindSize', 'mail.attachments.where',
  'mail.attachments.whereMailbox',
  'mail.attachments.kind.pdf', 'mail.attachments.kind.video', 'mail.attachments.kind.executable', 'ai.model',
  'security.platform.windows', 'security.platform.macos', 'security.platform.linux', 'security.platform.android',
  'developer.audience.mcp', 'developer.audience.rest', 'developer.none',
  'mail.folder.role.junk',
  // P12.12: protocol names.
  'onboarding.other.protocol.jmap', 'onboarding.other.security.implicit_tls', 'onboarding.other.security.starttls',
  // P12.19: a size with its unit symbol.
  // P25.08: a unit symbol, and a word of the user between its quotation marks.
  'folders.value.megabytes', 'folders.sentence.word',
  // P22.07: a language by its own name; "Normal" is the Turkish word too.
  'settings.language.en', 'settings.language.tr', 'settings.textSize.normal',
]);

describe('Turkish catalogue is complete', () => {
  it('has no English text left in Turkish outside the reviewed list', () => {
    const untranslated = Object.entries(catalogues.en)
      .filter(([k, v]) => catalogues.tr[k] === v && !SAME_IN_TURKISH.has(k))
      .map(([k]) => k);
    expect(untranslated).toEqual([]);
  });

  it('keeps the reviewed list honest: every entry still exists and is still the same text', () => {
    for (const k of SAME_IN_TURKISH) expect([k, catalogues.tr[k]]).toEqual([k, catalogues.en[k]]);
  });
});

let root: ReturnType<typeof createRoot> | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const settle = () => act(async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
});

async function mount(node: React.ReactNode, locale: Locale): Promise<HTMLElement> {
  document.documentElement.lang = locale;
  host = document.createElement('main');
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  return host;
}

async function serious(el: HTMLElement): Promise<string[]> {
  const r = await axe.run(el, {
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

const server: ServerIdentity = {
  address: { kind: 'custom', address: 'https://mail.example.org' },
  endpoint: { httpBase: 'https://mail.example.org/v1', wsBase: 'wss://mail.example.org/v1' } as ServerIdentity['endpoint'],
  instanceId: 'https://mail.example.org/v1', name: 'Örnek Posta', official: false, apiVersion: '1',
  features: ['classification', 'ai'], webPush: false, mobilePush: 'none' as ServerIdentity['mobilePush'],
};

describe('axe on the component screens', { timeout: 30_000 }, () => {
  it('the audit is live: a planted unnamed button and an unlabelled field are flagged', async () => {
    const el = await mount(<form><button type="button" /><input type="text" /></form>, 'en');
    expect((await serious(el)).map((v) => v.split(':')[0]).sort()).toEqual(['button-name', 'label']);
  });

  const states: SignInState[] = [
    { step: 'idle' }, { step: 'checking' }, { step: 'verified', server }, { step: 'error', message: 'signin.error.unreachable' },
  ];
  for (const locale of ['en', 'tr'] as const) {
    for (const state of states) {
      it(`sign-in (${state.step}, ${locale})`, async () => {
        const el = await mount(
            <SignInView state={state} address="mail.example.org" onAddressChange={() => {}} onConnect={() => {}} onContinue={() => {}}
              onPublicComputerChange={() => {}} onSetupCodeChange={() => {}} notice={state.step === 'idle' ? 'signin.expired.body' : undefined} />, locale);
        expect(await serious(el)).toEqual([]);
        await act(async () => root?.render(<I18nProvider locale={locale}>
          <SignInView state={state} address="mail.example.org" editing onAddressChange={() => {}} onConnect={() => {}} onContinue={() => {}} /></I18nProvider>));
        expect(await serious(el)).toEqual([]);
      });
    }

    it(`onboarding provider step (${locale})`, async () => {
      const pending = () => new Promise<never>(() => {});
      const api = Object.fromEntries(
        ['connectAccount', 'authorizeAccountOAuth', 'getAccountSnapshot', 'getBackfill', 'getAiConsent', 'setAiConsent', 'getEntitlements', 'listSenderAddresses', 'setSenderName']
          .map((k) => [k, vi.fn(pending)]),
      ) as unknown as OnboardingApi;
      const el = await mount(
        <Onboarding api={api} classification ai openExternal={vi.fn(async () => true)} redirectUri="https://app.example/auth/callback"
          onFinish={vi.fn()} />, locale);
      expect(el.querySelectorAll('button').length).toBeGreaterThan(1);
      expect(await serious(el)).toEqual([]);
    });

    it(`the introduction, and the boxes from before a server without a decision model (P21.11, ${locale})`, async () => {
      const box = { id: 'b-1', name: 'Faturalar', version: 1, status: 'active' as const, labels: [], definition: {} };
      const el = await mount(
        <>
          <InboxIntro back={{ go: vi.fn() }} onOpen={vi.fn()} />
          <RemainingBoxes boxes={[box, { ...box, id: 'b-2', name: 'Okul' }]} remove={vi.fn(async () => undefined)} />
        </>, locale);
      expect(el.querySelectorAll('button')).toHaveLength(4);
      expect(await serious(el)).toEqual([]);
    });

    it(`workspace with the command palette open (${locale})`, async () => {
      const el = await mount(
        <MailWorkspace classification store={workspaceStore()} bodySource={body} width={1280} actions={{}} search={{}} commands={{ device: 'web' }} />, locale);
      await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true })));
      await settle();
      expect(el.querySelector('[role="dialog"].command-palette')).not.toBeNull();
      expect(await serious(el)).toEqual([]);
    });

    it(`composer (${locale})`, async () => {
      const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
      await store.upsertAccount(account('acc-1'));
      const caller = { call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a) } as unknown as MailStoreCaller;
      const el = await mount(<Composer store={caller} accountId="acc-1" own={['ayse@example.org']} newId={() => '00000000-0000-4000-8000-0000000000d1'} />, locale);
      expect(el.querySelector('form, [role="form"], textarea, [contenteditable]')).not.toBeNull();
      expect(await serious(el)).toEqual([]);
    });

    it(`settings with every delivered section (${locale})`, async () => {
      const store = await LocalStore.open({ db: await jsdomDb(), profile: { instanceId: 'https://mail.example.org', organizationId: 'org-1' }, keyStore: new MemoryKeyStore() });
      await store.upsertAccount(account('acc-1'));
      const caller = { call: (m: string, ...a: unknown[]) => (store as unknown as Record<string, (...x: unknown[]) => Promise<unknown>>)[m]?.(...a) } as unknown as MailStoreCaller;
      const developer = {
        listGrants: vi.fn(async () => []), listWebhooks: vi.fn(async () => []), deliveries: vi.fn(async () => []),
      } as unknown as DeveloperSource;
      const el = await mount(
        <Settings store={caller} server={server} checkServer={vi.fn(async () => server)} onSwitchServer={vi.fn()}
          disconnect={vi.fn()} surface={{ webPush: true, nativePush: false, tray: false }}
          notifications={{ get: vi.fn(async () => false), set: vi.fn(async (v: boolean) => v) }}
          newMail={{ get: vi.fn(async () => true), set: vi.fn(async (v: boolean) => v) }}
          ai={{ consent: vi.fn(async () => ({ granted: false, version: 'v1' })), setConsent: vi.fn(), listModels: vi.fn(async () => ({ revision: 1, models: [] })) }}
          byok={{ list: vi.fn(async () => []), add: vi.fn(), remove: vi.fn() }}
          developer={developer}
          senders={{
            list: vi.fn(async () => ({ declarable: true, addresses: [{ address: 'ayse@example.org', name: 'Ayşe', source: 'account' as const, status: 'verified' as const, usable: true }] })),
            add: vi.fn(), verify: vi.fn(), remove: vi.fn(), setName: vi.fn(),
          }}
          accountData={{ exportData: vi.fn(), requestDeletion: vi.fn() }}
          plan={{
            entitlements: vi.fn(async () => ({
              organization_id: 'org-1', plan: 'free', status: 'active', source: 'default', config_version: 1, provisional: true,
              classification: true, mailboxes: { unlimited: false, max: 2 }, custom_smart_boxes: { unlimited: false, max: 3 },
              byok_ai: true, managed_ai_credits: false, api_tier: 'low',
            }) as never),
            credits: vi.fn(async () => ({ available: 0, reserved: 0 })),
          }} />, locale);
      const seen: (string | null)[] = [];
      for (const page of [...el.querySelectorAll<HTMLElement>('[data-settings-page]')]) {
        await act(async () => page.click());
        await settle();
        seen.push(...[...el.querySelectorAll('[data-section]')].map((x) => x.getAttribute('data-section')));
        expect(await serious(el), page.dataset['settingsPage']).toEqual([]);
      }
      expect(seen).toEqual(['mailboxes', 'appearance', 'reading', 'signature', 'notifications', 'privacy', 'ai', 'data', 'developer', 'server']);
      await act(async () => el.querySelector<HTMLElement>('[data-settings-page="accounts"]')?.click());
      await act(async () => el.querySelector<HTMLElement>('[data-action="account-manage"]')?.click());
      await settle();
      expect([...el.querySelectorAll('[data-section]')].map((x) => x.getAttribute('data-section'))).toEqual(['mailboxes', 'offline', 'senders']);
      expect(await serious(el)).toEqual([]);
    });
  }
});

const msg = (n: number, subject: string): StoredMessage => ({
  messageId: `m${n}`, accountId: 'acc-a', threadId: `t-m${n}`, receivedAt: `2026-12-0${n}T09:00:00Z`,
  flags: { seen: n !== 1, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['acc-a-in'],
  envelope: { sender: `Gönderen ${n} <g${n}@example.org>`, subject, snippet: 'özet' }, pending: false, importance: pendingImportance(),
});
const body: BodySource = () => Promise.resolve({ kind: 'text', content: 'gövde', headers: [] });

function workspaceStore(): MailStoreCaller {
  const messages = [msg(2, 'İkinci'), msg(1, 'Birinci')];
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [{ accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' }],
    listMailboxFolders: (): MailboxFolder[] => [{ accountId: 'acc-a', folderId: 'acc-a-in', name: 'Inbox', role: 'inbox', unread: 1, total: 2 }],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => messages,
    listMessages: () => messages,
    getSetting: () => null,
    setSetting: () => undefined,
    getBody: () => ({ kind: 'text', text: 'gövde' }),
    putBody: () => undefined,
    getParticipants: () => [],
    listFolders: () => [],
    listThread: () => [],
    listAttachments: () => [],
    enqueueAction: () => undefined,
  };
  return {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
}

/** jsdom swaps the typed-array constructors; re-wrap bound bytes for SQLite WASM (test plumbing, as in composer-safety). */
async function jsdomDb() {
  const real = await memDb();
  const fix = (bind: unknown) => (Array.isArray(bind)
    ? bind.map((v) => (ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : v)) : bind);
  return wrapDb(real, {
    exec: ((sql: string, opts?: { bind?: unknown }) => (opts ? real.exec(sql, { ...opts, bind: fix(opts.bind) } as never) : real.exec(sql))) as never,
  });
}
