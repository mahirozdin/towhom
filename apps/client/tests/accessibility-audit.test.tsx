// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P17.07 acceptance — the accessibility audit (component layer). docs/product/ux.md makes accessibility mandatory:
// screen readers (ARIA), focus order, full keyboard operability. The browser layer (axe on every harness, the
// keyboard-only journey, modal dialogs keeping Tab inside) is e2e/a11y.spec.ts; the manual screen-reader pass
// (VoiceOver, TalkBack, NVDA — MV-04) follows docs/quality/accessibility-audit.md. Expected:
//   * full axe: every exported component and hook of src/features and src/app is reached by an axe audit — mounted
//     by tests/accessibility*.test.tsx, by a harness that e2e/a11y.spec.ts audits, by the start page (App), or
//     rendered by a component that is itself reached;
//   * the panels and dialogs that only appear on demand (approval review, MCP consent, device sessions and the app
//     lock, the command palette and shortcut dialog, reminder picker and working hours, smart-box form, AI panel,
//     search form, action bar and notice) have no serious or critical axe violation, in English and Turkish;
//   * keyboard only: no element reacts to the pointer alone — a click/mouse/pointer handler sits on a focusable
//     element, on an element that holds focusable ones (delegation, a backdrop), or on a listbox option driven from
//     its combobox (aria-activedescendant); no positive tabindex; the check flags a planted clickable <div>;
//   * a modal dialog keeps Tab inside: Tab on the last stop wraps to the first, Shift+Tab on the first to the last,
//     a dialog with one stop keeps it, and Tab between inner stops is left to the browser.
import axe from 'axe-core';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { tabStops, trapTab } from '../src/design/focusTrap';
import { AiPanel } from '../src/features/ai/AiPanel';
import type { AiSource } from '../src/features/ai/aiPanel';
import { ApprovalQueue } from '../src/features/approvals/ApprovalQueue';
import type { ApprovalsSource } from '../src/features/approvals/approvalQueue';
import { BoxForm } from '../src/features/boxes/SmartBoxes';
import { CommandPalette } from '../src/features/commands/CommandPalette';
import { ShortcutSettings } from '../src/features/commands/ShortcutSettings';
import { resolveBindings, shortcutEnv } from '../src/features/commands/shortcuts';
import { ActionBar, ActionNoticeBar, BulkBar } from '../src/features/mail/MailActions';
import { SearchForm } from '../src/features/mail/MailSearch';
import { MailWorkspace } from '../src/features/mail/MailWorkspace';
import { McpConsent, McpConsentSignIn } from '../src/features/mcp/McpConsent';
import type { McpConsentSource } from '../src/features/mcp/mcpConsent';
import { ReminderDialog } from '../src/features/reminders/Reminders';
import { WorkingHoursEditor } from '../src/features/settings/WorkingHours';
import { LeftBehindData } from '../src/features/signin/SignInScreen';
import { SignOutQuestion } from '../src/features/signin/SignOutQuestion';
import { AppLockGate } from '../src/features/security/AppLockGate';
import { DeviceSecurity } from '../src/features/security/DeviceSecurity';
import { AppLockStore, type SessionsSource } from '../src/features/security/deviceSecurity';
import { AccountDeletionInfo } from '../src/features/settings/AccountDeletionInfo';
import type { AccountSummary, AiRequest, AiResult, Approval, ApprovalPreview, DeviceSession, Model } from '../src/generated/api';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';
import { type MailboxAccount, pendingImportance } from '../src/store/importance';
import type { StoredMessage } from '../src/store/localStore';
import type { BodySource, MailStoreCaller } from '../src/store/mailbox';
import type { MailboxFolder } from '../src/store/mailboxes';
import type { WorkingHoursView } from '../src/sync/reminders';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const CLIENT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel: string) => readFileSync(join(CLIENT, rel), 'utf8');
const walk = (dir: string): string[] => readdirSync(join(CLIENT, dir), { withFileTypes: true })
  .flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]));

// ---------------------------------------------------------------------------------------------------------------
// Full axe: every component is reached by an audit.

/** Exported components (PascalCase) and hooks (`useX`) of the client's screens, by name → file. */
function screenParts(): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of [...walk('src/features'), ...walk('src/app')].filter((p) => p.endsWith('.tsx'))) {
    for (const m of read(f).matchAll(/^export function ([A-Z]\w*|use[A-Z]\w*)\s*[(<]/gm)) out.set(m[1] ?? '', f);
  }
  return out;
}

/** `name` is used by `source`: rendered as JSX, wrapped in memo(), or (a hook) called. */
const uses = (source: string, name: string) => (name.startsWith('use')
  ? new RegExp(`\\b${name}\\(`).test(source)
  : new RegExp(`<${name}[\\s/>]|\\bmemo\\(${name}\\)`).test(source));

/** The harnesses e2e/a11y.spec.ts runs axe on (its SCREENS table). */
function auditedHarnesses(): string[] {
  return [...new Set([...read('e2e/a11y.spec.ts').matchAll(/\['([a-z-]+)', '[^']*', \d+\]/g)].map((m) => m[1] ?? ''))];
}

describe('full axe: every screen part is reached by an audit', () => {
  it('finds the audited harnesses and they exist', () => {
    const harnesses = auditedHarnesses();
    expect(harnesses).toEqual(expect.arrayContaining(['workspace', 'reader', 'actions', 'search', 'health', 'box-groups', 'explorer']));
    for (const h of harnesses) expect(read(`e2e/harness/${h}.tsx`)).toContain('#app-root'.slice(1));
  });

  it('reaches every exported component and hook of src/features and src/app', () => {
    const parts = screenParts();
    expect(parts.size).toBeGreaterThan(60);
    const auditSources = [
      ...readdirSync(join(CLIENT, 'tests')).filter((f) => /^accessibility.*\.test\.tsx$/.test(f)).map((f) => read(`tests/${f}`)),
      ...auditedHarnesses().map((h) => read(`e2e/harness/${h}.tsx`)),
    ];
    // the start page is App itself (e2e/a11y.spec.ts "start page in …")
    const reached = new Set(['App']);
    for (const name of parts.keys()) if (auditSources.some((s) => uses(s, name))) reached.add(name);
    for (let grew = true; grew;) {
      grew = false;
      for (const [name, file] of parts) {
        if (!reached.has(name)) continue;
        const source = read(file);
        for (const other of parts.keys()) {
          if (!reached.has(other) && uses(source, other)) {
            reached.add(other);
            grew = true;
          }
        }
      }
    }
    const missing = [...parts].filter(([name]) => !reached.has(name)).map(([name, file]) => `${name} (${relative('.', file)})`);
    expect(missing).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Mounting, axe and the keyboard-only check.

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  localStorage.clear();
});

const settle = () => act(async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 5));
});

async function mount(node: ReactNode, locale: Locale): Promise<HTMLElement> {
  document.documentElement.lang = locale;
  host = document.createElement('main');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<I18nProvider locale={locale}>{node}</I18nProvider>));
  await settle();
  return host;
}

async function serious(el: HTMLElement): Promise<string[]> {
  // the reader's message body is a sandboxed frame: its own audit is the browser layer's (jsdom has no frame messaging)
  const r = await axe.run(el, {
    iframes: false,
    runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'] },
    rules: { 'color-contrast': { enabled: false } },
  });
  return r.violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

const POINTER = ['onClick', 'onDoubleClick', 'onMouseDown', 'onMouseUp', 'onPointerDown', 'onPointerUp'];
const where = (el: Element) => `${el.tagName.toLowerCase()}${el.className ? `.${String(el.className).split(' ').join('.')}` : ''}`;

/**
 * Elements a keyboard cannot operate: a pointer handler (React's props on the DOM node) on an element that is not a
 * tab stop, holds no tab stop and is not a listbox option driven from a combobox. Plus any positive tabindex.
 */
function mouseOnly(el: HTMLElement): string[] {
  const out: string[] = [];
  const stops = new Set(tabStops(el));
  const controlled = new Set([...el.querySelectorAll('[aria-controls]')].flatMap((c) => (c.getAttribute('aria-controls') ?? '').split(/\s+/)));
  for (const node of [el, ...el.querySelectorAll<HTMLElement>('*')]) {
    if (node.tabIndex > 0) out.push(`positive tabindex: ${where(node)}`);
    const key = Object.keys(node).find((k) => k.startsWith('__reactProps$'));
    const props = key ? (node as unknown as Record<string, Record<string, unknown>>)[key] : undefined;
    if (!props || !POINTER.some((h) => typeof props[h] === 'function')) continue;
    if (stops.has(node) || tabStops(node).length > 0 || node.matches(':disabled')) continue;
    const listbox = node.getAttribute('role') === 'option' ? node.closest('[role="listbox"]') : null;
    if (listbox?.id && controlled.has(listbox.id)) continue;
    out.push(`pointer only: ${where(node)}`);
  }
  return out;
}

async function audit(node: ReactNode, locale: Locale, ready?: (el: HTMLElement) => Promise<void> | void) {
  const el = await mount(node, locale);
  await ready?.(el);
  await settle();
  return { el, axe: await serious(el), keyboard: mouseOnly(el) };
}

describe('the audit checks are live', () => {
  it('flags a clickable div, a positive tabindex and an unnamed button; passes a button and a delegating list', async () => {
    const r = await audit(
      <>
        <div className="planted" onClick={() => undefined}>open</div>
        <span tabIndex={3}>x</span>
        <button type="button" onClick={() => undefined} />
        <ul className="delegating" onClick={() => undefined}><li><button type="button">ok</button></li></ul>
      </>, 'en');
    expect(r.keyboard).toEqual(['pointer only: div.planted', 'positive tabindex: span']);
    expect(r.axe.map((v) => v.split(':')[0])).toEqual(['button-name']);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Fixtures.

const NOW = Date.parse('2026-12-18T10:00:00.000Z');
const APPROVAL: Approval = {
  approval_id: '01900000-0000-7000-8000-0000000ea001', action: 'send', account_id: '01900000-0000-7000-8000-00000001a001',
  draft_id: '01900000-0000-7000-8000-0000000de001', draft_revision: 2, requester_name: 'Satış asistanı', payload_hash: 'a'.repeat(64),
  status: 'pending', expires_at: '2026-12-19T10:00:00.000Z', created_at: '2026-12-18T09:00:00.000Z', revision: 1,
};
const approvals: ApprovalsSource = {
  list: async () => [APPROVAL, { ...APPROVAL, approval_id: '01900000-0000-7000-8000-0000000ea002', status: 'used', requester_name: 'Bot B' }],
  preview: async (): Promise<ApprovalPreview> => ({
    approval: APPROVAL, from: 'gönderen@örnek.test',
    content: { to: ['müşteri@example.test'], cc: [], subject: 'Teklif — onay', body_text: 'Merhaba,\nteklifi onaylıyoruz.' },
  }),
  decide: async () => ({ ...APPROVAL, status: 'approved' }),
};

const ACC = (id: string, preset: string): AccountSummary => ({
  account_id: id, kind: 'personal', protocol: 'imap', provider_preset: preset, connection_state: 'connected', revision: 1,
});
const consent: McpConsentSource = {
  load: async () => ({
    client_name: 'Claude Desktop · Ayşe', redirect_uri: 'http://127.0.0.1:43117/callback',
    requested_scopes: ['mail:search', 'mail:draft', 'mail:send'], grantable_scopes: ['mail:search', 'mail:draft', 'mail:send'],
    resource: 'https://mail.example.org/mcp', expires_at: '2026-12-18T10:10:00.000Z',
  }),
  organizations: async () => [
    { organization_id: '01900000-0000-7000-8000-0000000000e1', kind: 'personal', name: 'Ayşe Yılmaz', role: 'owner' },
    { organization_id: '01900000-0000-7000-8000-0000000000c1', kind: 'company', name: 'Örnek Lojistik A.Ş.', role: 'member' },
  ],
  accounts: async () => [ACC('01900000-0000-7000-8000-00000001a001', 'gmail'), ACC('01900000-0000-7000-8000-00000001a002', 'fastmail')],
  address: async (id) => (id.endsWith('1') ? 'ayse@gmail.com' : null),
  approve: async () => 'http://127.0.0.1:43117/callback?code=c',
  deny: async () => 'http://127.0.0.1:43117/callback?error=access_denied',
};

const SESSION = (id: string, current: boolean, platform: string): DeviceSession => ({
  session_id: id, device_id: `dev-${id}`, platform, authenticated_at: '2026-12-01T09:00:00Z', last_used_at: '2026-12-18T09:30:00Z',
  expires_at: '2026-12-31T09:00:00Z', current,
});
const sessions: SessionsSource = {
  list: async () => [SESSION('current', true, 'web'), SESSION('phone', false, 'android')],
  revoke: async (id) => ({ session_id: id, current: id === 'current' }),
};

const HOURS: WorkingHoursView = {
  enabled: true, timeZone: 'Europe/Istanbul', days: [1, 2, 3, 4, 5], startMinute: 540, endMinute: 1080, insideNow: true,
};

const model = (id: string, source: 'managed' | 'byok'): Model => ({
  model_id: id, provider: id.split('/')[0] ?? id, display_name: id, source, available: true,
  capabilities: { complete: true, structured_output: false, rank: false, stream: false, max_context_tokens: 32000, max_output_tokens: 2000, languages: [] },
});
const ai: AiSource = {
  listModels: async () => ({ revision: 1, models: [model('m/managed', 'managed'), model('k/byok', 'byok')] }),
  consent: async () => ({ granted: true, version: 'ai-processing/1' }),
  setConsent: async (granted) => ({ granted, version: 'ai-processing/1' }),
  request: async (body: AiRequest): Promise<AiResult> => ({
    model_id: 'm/managed', provider: 'm', source: 'managed', selection: 'auto', provider_switched: false, finish: 'complete',
    sources: body.message_ids ?? ['draft'], usage: { input_tokens: 40, output_tokens: 12, estimated: true }, text: 'Yenileme cuma günü.',
    credits: { reserved: 20, charged: 20, reconcile: false },
  }),
};

const msg = (n: number, subject: string): StoredMessage => ({
  messageId: `m${n}`, accountId: 'acc-a', threadId: `t-m${n}`, receivedAt: `2026-12-0${n}T09:00:00Z`,
  flags: { seen: n !== 1, flagged: false, answered: false, draft: false }, size: 1, revision: 1, folderIds: ['acc-a-in'],
  envelope: { sender: `Gönderen ${n} <g${n}@example.org>`, subject, snippet: 'özet' }, pending: false, importance: pendingImportance(),
});
const ACCOUNTS: MailboxAccount[] = [
  { accountId: 'acc-a', providerPreset: 'gmail', connectionState: 'connected' },
  { accountId: 'acc-b', providerPreset: 'fastmail', connectionState: 'connected' },
];
const FOLDERS: MailboxFolder[] = [
  { accountId: 'acc-a', folderId: 'acc-a-in', name: 'Inbox', role: 'inbox', unread: 1, total: 2 },
  { accountId: 'acc-a', folderId: 'acc-a-ar', name: 'Arşiv', role: 'archive', unread: 0, total: 9 },
  { accountId: 'acc-a', folderId: 'acc-a-p', name: 'Projeler/2026', role: null, unread: 0, total: 3 },
];
const LABELS = new Map([['acc-a', 'Gmail (iş)'], ['acc-b', 'Fastmail']]);

const body: BodySource = () => Promise.resolve({ kind: 'text', content: 'gövde', headers: [] });
function workspaceStore(): MailStoreCaller {
  const messages = [msg(2, 'İkinci'), msg(1, 'Birinci')];
  const api: Record<string, (...a: never[]) => unknown> = {
    listAccounts: (): MailboxAccount[] => [ACCOUNTS[0] as MailboxAccount],
    listMailboxFolders: (): MailboxFolder[] => [FOLDERS[0] as MailboxFolder],
    inboxCounts: () => ({ importantUnread: 0, review: 0 }),
    boxCounts: () => ({ importantUnread: 0, review: 0, actionRequired: 0, awaitingReply: 0, possiblyMissed: 0, allUnread: 0, categories: null }),
    listInbox: () => messages, listMessages: () => messages, getSetting: () => null, setSetting: () => undefined,
    getBody: () => ({ kind: 'text', text: 'gövde' }), putBody: () => undefined, getParticipants: () => [], listFolders: () => [], listThread: () => [],
    listAttachments: () => [], enqueueAction: () => undefined,
  };
  return {
    call: (method: string, ...args: never[]) => {
      const f = api[method];
      return f ? Promise.resolve(f(...args)) : Promise.reject(new Error(`unexpected ${method}`));
    },
  } as unknown as MailStoreCaller;
}

async function click(el: HTMLElement, selector: string) {
  const b = el.querySelector<HTMLElement>(selector);
  expect(b, selector).not.toBeNull();
  await act(async () => b?.click());
  await settle();
}

const ENV = shortcutEnv('web');
const BINDINGS = resolveBindings(null, ENV);

// ---------------------------------------------------------------------------------------------------------------
// The on-demand panels and dialogs: axe + keyboard, EN and TR.

const readerBar = (kind: 'snooze' | 'followup' | null, size: 'full' | 'phone' = 'full') => (
  <ActionBar message={msg(1, 'Birinci')} size={size} folders={FOLDERS} onAction={vi.fn()} move={{ open: false, onOpen: vi.fn() }} keysOf={() => 'E'}
    reminders={{ kind, count: 1, hours: HOURS, from: new Date(NOW), start: vi.fn(), onPick: vi.fn(), onCustom: vi.fn(), onClose: vi.fn() }}
    tools={{ messageId: msg(1, '').messageId, unsubscribe: true, panel: 'headers', run: vi.fn() }} onPrevious={null} onNext={vi.fn()} onBack={vi.fn()} />
);

const SCREENS: [string, () => ReactNode, ((el: HTMLElement) => Promise<void>)?][] = [
  ['approval queue with a review open', () => <ApprovalQueue approvals={approvals} now={() => NOW} />,
    async (el) => {
      const review = [...el.querySelectorAll<HTMLElement>('button')].find((b) => b.closest('li[data-status="pending"]'));
      expect(review).toBeDefined();
      await act(async () => review?.click());
      await settle();
      expect(el.querySelector('[data-approvals="preview"]')).not.toBeNull();
    }],
  ['MCP consent', () => <McpConsent source={consent} navigate={vi.fn()} onClose={vi.fn()} now={() => new Date(NOW)} />,
    (el) => { expect(el.querySelector('input[type="checkbox"]')).not.toBeNull(); return Promise.resolve(); }],
  ['MCP consent sign-in', () => <McpConsentSignIn />],
  ['device sessions and app lock settings', () => <DeviceSecurity sessions={sessions} appLock={new AppLockStore(localStorage, 'srv', 1_000)} onSignedOut={vi.fn()} />,
    (el) => { expect(el.querySelectorAll('li').length).toBeGreaterThan(1); return Promise.resolve(); }],
  ['sign-out question (P20.02)', () => <SignOutQuestion work={{ drafts: 1, sends: 2, actions: 3 }} onAnswer={vi.fn()} />,
    (el) => { expect(el.querySelectorAll('[data-unsent]')).toHaveLength(3); return Promise.resolve(); }],
  ['data left on the device (P20.02)', () => <LeftBehindData available remove={vi.fn(async () => true)} />,
    (el) => click(el, '[data-action="local-data-remove"]')],
  ['command palette', () => (
    <CommandPalette bindings={BINDINGS} keys={ENV.keys} onClose={vi.fn()} commands={[
      { key: 'nav.important', command: 'nav.important', label: 'Go to Important', run: vi.fn() },
      { key: 'mail.archive', command: 'mail.archive', label: 'Archive', run: vi.fn() },
      { key: 'account:acc-b', label: 'Show only Fastmail', run: vi.fn() },
    ]} />)],
  ['shortcut dialog', () => <ShortcutSettings bindings={BINDINGS} env={ENV} onChange={vi.fn()} onClose={vi.fn()} />],
  ['snooze: a time of one\'s own', () => <ReminderDialog kind="snooze" hours={HOURS} from={new Date(NOW)} now={new Date(NOW)} onPick={vi.fn()} onClose={vi.fn()} />],
  ['follow up: a time of one\'s own', () => <ReminderDialog kind="followup" hours={null} from={new Date(NOW)} now={new Date(NOW)} onPick={vi.fn()} onClose={vi.fn()} />],
  ['the bar over a message with its More menu', () => readerBar(null), (el) => click(el, '[data-action="more"]')],
  ['the bar over a message with the snooze menu', () => readerBar('snooze')],
  ['the bar over a message with the follow-up menu, on a phone', () => readerBar('followup', 'phone')],
  ['working hours', () => <WorkingHoursEditor value={HOURS} onSave={vi.fn(async () => undefined)} />],
  ['new smart box form', () => <BoxForm editing={null} busy={false} onSubmit={vi.fn()} onCancel={vi.fn()} />],
  ['AI panel over a message', () => <AiPanel source={ai} subject={{ kind: 'messages', accountId: 'acc-a', messageIds: ['m1'] }}
    sourceLabels={new Map([['m1', 'Ayşe · Yenileme']])} defaultLanguage="tr" />],
  ['search form', () => <SearchForm accounts={ACCOUNTS} labels={LABELS} folders={FOLDERS} active={false} onSearch={vi.fn()} onClear={vi.fn()} onClose={vi.fn()} />, (el) => click(el, '[data-action="search-filters"]')],
  ['action bar on a selection with its notice', () => (
    <>
      <BulkBar targets={[msg(1, 'Birinci'), msg(2, 'İkinci')]} folders={FOLDERS} accounts={[]} wide={false} narrow move={{ open: false, onOpen: vi.fn() }} keysOf={() => 'E'}
        onClear={vi.fn()} onSnooze={vi.fn()} onAction={vi.fn()} />
      <ActionNoticeBar notice={{ phase: 'saving', request: { kind: 'archive' }, total: 2 }} folders={FOLDERS} onUndo={vi.fn()} onDismiss={vi.fn()} closeAfterMs={0} />
    </>), (el) => click(el, '[data-action="more"]')],
  ['account deletion info', () => <AccountDeletionInfo />],
];

describe('on-demand panels and dialogs: no serious axe violation, nothing pointer-only', { timeout: 30_000 }, () => {
  for (const locale of ['en', 'tr'] as const) {
    for (const [name, node, ready] of SCREENS) {
      it(`${name} (${locale})`, async () => {
        const r = await audit(node(), locale, ready);
        expect({ axe: r.axe, keyboard: r.keyboard }).toEqual({ axe: [], keyboard: [] });
      });
    }

    it(`app lock screen (${locale})`, async () => {
      const store = new AppLockStore(localStorage, 'srv', 1_000);
      await store.enable('2468', 1);
      let clock = 1_000_000;
      const el = await mount(
        <AppLockGate store={store} onLockout={vi.fn()} now={() => clock} tickMs={5}><p>inbox</p></AppLockGate>, locale);
      clock += 120_000;
      await settle();
      expect(el.querySelector('[data-app-lock="locked"]')).not.toBeNull();
      expect({ axe: await serious(el), keyboard: mouseOnly(el) }).toEqual({ axe: [], keyboard: [] });
    });

    it(`app lock screen with an unreadable record (${locale})`, async () => {
      localStorage.setItem('towhom.appLock.srv', '{not json');
      const el = await mount(
        <AppLockGate store={new AppLockStore(localStorage, 'srv', 1_000)} startLocked onLockout={vi.fn()}><p>inbox</p></AppLockGate>, locale);
      expect(el.querySelector('[data-app-lock="locked"]')).not.toBeNull();
      expect({ axe: await serious(el), keyboard: mouseOnly(el) }).toEqual({ axe: [], keyboard: [] });
      localStorage.removeItem('towhom.appLock.srv');
    });

    it(`workspace with a message open and the palette (${locale})`, async () => {
      const r = await audit(
        <MailWorkspace classification store={workspaceStore()} bodySource={body} width={1280} actions={{}} search={{}} commands={{ device: 'web' }} />,
        locale, async (el) => {
          await click(el, '.inbox-row[data-message-id="m1"]');
          await act(async () => void document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', code: 'KeyK', ctrlKey: true, bubbles: true })));
          await settle();
          expect(el.querySelector('[role="dialog"].command-palette')).not.toBeNull();
        });
      expect({ axe: r.axe, keyboard: r.keyboard }).toEqual({ axe: [], keyboard: [] });
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Modal dialogs keep Tab inside.

describe('focus trap of modal dialogs', () => {
  const key = (k: string, shiftKey = false) => ({ key: k, shiftKey, prevented: false, preventDefault() { this.prevented = true; } });
  const dialog = (html: string) => {
    const d = document.createElement('div');
    d.setAttribute('role', 'dialog');
    d.innerHTML = html;
    document.body.append(d);
    return d;
  };
  afterEach(() => { document.body.innerHTML = ''; });

  it('lists the tab stops in order, skipping disabled, hidden, inert and tabindex=-1 elements', () => {
    const d = dialog(`<input id="a"><button id="b" disabled>x</button><a id="c" href="#">c</a><span id="d" tabindex="-1">d</span>
      <div hidden><button id="e">e</button></div><div inert><button id="f">f</button></div><input id="g" type="hidden">
      <span id="h" tabindex="0">h</span><textarea id="i"></textarea>`);
    expect(tabStops(d).map((e) => e.id)).toEqual(['a', 'c', 'h', 'i']);
  });

  it('wraps Tab from the last stop and Shift+Tab from the first; leaves inner moves and other keys alone', () => {
    const d = dialog('<input id="a"><button id="b">b</button><button id="c">c</button>');
    const [a, b, c] = ['a', 'b', 'c'].map((id) => d.querySelector<HTMLElement>(`#${id}`) as HTMLElement);
    c?.focus();
    let e = key('Tab');
    expect(trapTab(e, d)).toBe(true);
    expect([e.prevented, document.activeElement]).toEqual([true, a]);
    e = key('Tab', true);
    expect(trapTab(e, d)).toBe(true);
    expect([e.prevented, document.activeElement]).toEqual([true, c]);
    b?.focus();
    e = key('Tab');
    expect([trapTab(e, d), e.prevented, document.activeElement]).toEqual([false, false, b]);
    e = key('Escape');
    expect([trapTab(e, d), e.prevented]).toEqual([false, false]);
    expect(trapTab(key('Tab'), null)).toBe(false);
  });

  it('holds the focus in a dialog with one stop, and pulls a focus that is outside back in', () => {
    const outside = document.createElement('button');
    document.body.append(outside);
    const d = dialog('<input id="only">');
    const only = d.querySelector<HTMLElement>('#only');
    only?.focus();
    for (const shift of [false, true]) {
      const e = key('Tab', shift);
      expect([trapTab(e, d), e.prevented, document.activeElement]).toEqual([true, true, only]);
    }
    outside.focus();
    const e = key('Tab', true);
    expect([trapTab(e, d), document.activeElement]).toEqual([true, only]);
    const empty = dialog('<p>nothing to focus</p>');
    const e2 = key('Tab');
    expect([trapTab(e2, empty), e2.prevented]).toEqual([true, true]);
  });
});
