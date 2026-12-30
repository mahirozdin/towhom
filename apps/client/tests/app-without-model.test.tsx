// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P21.11 acceptance (ADR-0030) — a server without a decision model or an AI provider, in the real app:
//   - the app opens Primary (P26.02) with the user's mail; no view, row label, box, onboarding step, plan row or key form
//     promises sorting or AI, and Settings says once each that this server has neither;
//   - what the user already has stays reachable: a custom box can be deleted, an AI consent withdrawn, a key removed;
//   - a missing or unknown flag is "not offered"; with the flags the documented screens are back.
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountDeletionInfo } from '../src/features/settings/AccountDeletionInfo';
import { I18nProvider } from '../src/i18n/I18nProvider';
import { ACC, cleanUpApps, mailbox, openApp, type Mail, type MountedApp, type Net, type Route } from './app-support';
import { folder } from './store-support';

cleanUpApps();
afterEach(() => vi.restoreAllMocks());

const TIMEOUT = 30_000;
const INBOX = 'f-inbox';
const PROMISES = [
  'Important', 'Needs review', 'Action Required', 'Awaiting Reply', 'Possibly missed', 'Not classified yet', 'VIP', 'Categories',
  'Custom boxes', 'Why important?', 'AI key', 'AI credits', 'AI features', 'AI processing', 'AI results', 'classification',
];
const PROMISES_TR = ['Önemli', 'İnceleme bekliyor', 'VIP', 'Kategoriler', 'Özel kutular', 'yapay zekâ anahtar', 'Yapay zekâ kredileri', 'sınıflandırma'];

const mail = (id: string, over: Partial<Mail> = {}): Mail => ({
  id, receivedAt: '2026-12-20T09:00:00Z', folders: [INBOX], from: { name: 'Ayşe Yılmaz', address: 'ayse@example.com' },
  subject: `Konu ${id}`, snippet: 'Merhaba', ...over,
});

async function open(over: Partial<Net> = {}, folders = [folder(INBOX, 'INBOX', 'inbox')], mails = [mail('m-1')]) {
  const { routes = [], ...rest } = over;
  const net: Net = { online: true, routes: [...routes], ...rest };
  mailbox(net, ACC, { folders, mails });
  const app = await openApp(net);
  await app.until(() => app.el.querySelector('.inbox-row') !== null || app.el.querySelector('[data-view="important"]') !== null);
  await app.settle();
  return app;
}

const text = (app: MountedApp) => app.el.textContent ?? '';
const title = (app: MountedApp) => app.el.querySelector('#workspace-list-title')?.textContent;
const views = (app: MountedApp) => [...app.el.querySelectorAll('.tree-item[data-kind="view"]')].map((x) => x.getAttribute('data-view'));
/** Any word about sorting is a promise too, except in the sentence that says sorting is off. */
const SORTING_OFF = /Automatic sorting is off on this server|Bu sunucuda otomatik sıralama kapalı/g;
const SORTING = /[^.]*(?:\bsort(?:s|ed|ing)?\b|sırala|ayırma)[^.]*/gi;
const promised = (app: MountedApp, words = PROMISES) => [
  ...words.filter((w) => text(app).includes(w)), ...(text(app).replace(SORTING_OFF, '').match(SORTING) ?? []),
];
const aiRequests = (app: MountedApp) => app.seen.filter((s) => /^\/v1\/(ai\/|models)/.test(s.path));

/** Every page of Settings in turn; returns the texts of all of them. */
async function allSettings(app: MountedApp): Promise<string> {
  await app.openSettings();
  const texts: string[] = [];
  for (const page of [...app.el.querySelectorAll('[data-settings-page]')].map((x) => x.getAttribute('data-settings-page'))) {
    await app.press(`[data-settings-page="${page}"]`);
    await app.settle();
    if (page === 'server') await app.until(() => app.el.querySelector('#plan-panel-title') !== null);
    texts.push(app.el.querySelector('.settings-content')?.textContent ?? '');
  }
  return texts.join('\n');
}

/** Connects a second mailbox, in the onboarding that is open; the next step is "first inbox". */
async function toIntro(app: MountedApp) {
  await app.click('iCloud Mail');
  await app.type('#password-email', 'ayse@icloud.com');
  await app.type('#password-secret', 'abcd-efgh-ijkl-mnop');
  await app.submit('#password-secret');
  await app.settle();
}

const entitlements: Route = { method: 'GET', path: '/v1/entitlements', answer: () => ({
  plan: 'free', status: 'active', source: 'default', provisional: false, mailboxes: { max: 3 }, custom_smart_boxes: { max: 3 },
  byok_ai: true, managed_ai_credits: true, ai_trial_days: 7, classification: true, api_tier: 'low',
}) };
const credits: Route = { method: 'GET', path: '/v1/credits', answer: () => ({ available: 0, reserved: 0 }) };
const consent = (granted: boolean): Route => ({ method: 'GET', path: '/v1/ai/consent', answer: () => ({ granted, version: '1' }) });
const box = (id: string, name: string) => ({
  id, name, version: 1, status: 'active',
  definition: JSON.stringify({ name, version: 1, semantic: [{ label: 'Ödenecek faturalar', min_score: 0.5 }] }),
});

describe('a server without a decision model and without AI (P21.11, ADR-0030)', () => {
  it('opens Primary with the mail, and nothing on the mail screen promises sorting or AI', async () => {
    const app = await open();
    expect(title(app)).toBe('Primary');
    expect(app.el.querySelector('.inbox-row[data-message-id="m-1"]')).not.toBeNull();
    expect(views(app)).toEqual(['primary', 'all', 'starred', 'sent', 'archive', 'junk', 'trash']);
    expect(app.el.querySelector('.inbox-importance')).toBeNull();
    expect(promised(app)).toEqual([]);
    expect(aiRequests(app)).toEqual([]);
    // the views that depend on the user stay
    await app.openSettings('reading');
    await app.settle();
    await app.press('#screener-enabled');
    await app.backToMail();
    await app.until(() => views(app).length > 7);
    expect(views(app)).toEqual(['primary', 'all', 'starred', 'sent', 'archive', 'junk', 'trash', 'screener', 'screened_out']);
  }, TIMEOUT);

  it('shows no result a model gave earlier', async () => {
    const app = await open({}, undefined, [mail('m-1', {
      classification: { decision: 'needs_review', reasons: ['action_required'], provenance: 'model', score: 0.4, model_version: 'old', message_revision: 1, categories: ['finance'] },
    })]);
    expect(views(app)).toEqual(['primary', 'all', 'starred', 'sent', 'archive', 'junk', 'trash']);
    expect(app.el.querySelector('[data-section="smart"]')).toBeNull();
    expect(app.el.querySelector('.inbox-importance')).toBeNull();
  }, TIMEOUT);

  it("the provider's own Important folder is only a provider folder", async () => {
    const app = await open({}, [folder(INBOX, 'INBOX', 'inbox'), folder('f-imp', 'Important', 'important')]);
    const named = [...app.el.querySelectorAll('.tree-item')].filter((x) => x.querySelector('.tree-name')?.textContent === 'Important');
    expect(named.map((x) => x.getAttribute('data-kind'))).toEqual(['group']);
  }, TIMEOUT);

  it('leaving Drafts or a folder comes back to All Inbox', async () => {
    const app = await open();
    await app.press('[data-library="drafts"]');
    expect(title(app)).toBe('Drafts');
    await app.press('.tree-item[data-view="all"]');
    expect(title(app)).toBe('All Inbox');
  }, TIMEOUT);

  it('Settings says once each that sorting is off and AI is not offered, and offers neither', async () => {
    const app = await open({ routes: [entitlements, credits, consent(false)] });
    const said = await allSettings(app);
    expect(said.split('Automatic sorting is off on this server. New mail is in Primary and in your folders.')).toHaveLength(2);
    expect(said.split('This server does not offer AI.')).toHaveLength(2);
    expect(said.replace(SORTING_OFF, '').match(SORTING)).toBeNull();
    expect(promised(app)).toEqual([]);
    await app.press('[data-settings-page="privacy"]');
    await app.settle();
    expect(app.el.querySelector('.settings-byok')).toBeNull();
    expect(app.el.querySelector('#settings-ai button')).toBeNull();
    // one look for something to withdraw, nothing else
    expect([...new Set(aiRequests(app).map((s) => `${s.method} ${s.path}`))].sort()).toEqual(['GET /v1/ai/byok-keys', 'GET /v1/ai/consent']);
  }, TIMEOUT);

  it('a recorded consent can be withdrawn and a stored key removed; no key can be added', async () => {
    let keys = [{ key_id: 'k-1', provider: 'own', consented_at: '2026-12-10T10:00:00Z', consent_version: 'v1' }];
    const app = await open({ routes: [
      entitlements, credits, consent(true),
      { method: 'PUT', path: '/v1/ai/consent', answer: (s) => ({ granted: (s.body as { granted: boolean }).granted, version: '1' }) },
      { method: 'GET', path: '/v1/ai/byok-keys', answer: () => ({ keys }) },
      { method: 'DELETE', path: '/v1/ai/byok-keys/own', answer: () => {
        keys = [];
        return { provider: 'own', revoked: true };
      } },
    ] });
    await app.openSettings('privacy');
    await app.settle();
    expect(app.el.querySelector('#settings-ai form')).toBeNull();
    expect(app.el.querySelector('[data-action="ai-allow"]')).toBeNull();
    await app.press('[data-action="ai-withdraw"]');
    await app.settle();
    expect(app.seen.find((s) => s.method === 'PUT' && s.path === '/v1/ai/consent')?.body).toEqual({ granted: false });
    expect(app.el.querySelector('#settings-ai [data-action="ai-withdraw"], #settings-ai [data-action="ai-allow"]')).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    await app.press('[data-action="byok-remove"]');
    await app.settle();
    expect(app.seen.some((s) => s.method === 'DELETE' && s.path === '/v1/ai/byok-keys/own')).toBe(true);
    expect(app.el.querySelector('[data-action="byok-remove"]')).toBeNull();
    expect(app.el.querySelector('[data-byok-notice="removed"]')).not.toBeNull();
    expect(document.activeElement).not.toBe(document.body);
  }, TIMEOUT);

  it('custom boxes that exist stay listed and removable; none can be made or changed', async () => {
    let boxes = [box('b-1', 'Faturalar'), box('b-2', 'Okul')];
    const app = await open({ routes: [
      { method: 'GET', path: '/v1/smart-boxes', answer: () => ({ boxes }) },
      { method: 'DELETE', path: /^\/v1\/smart-boxes\/b-\d$/, answer: (s) => {
        boxes = boxes.filter((b) => !s.path.endsWith(b.id));
        return { box_id: s.path.slice(-3), deleted: true };
      } },
    ] });
    await app.until(() => app.el.querySelector('[data-library="boxes"]') !== null);
    await app.press('[data-library="boxes"]');
    const listed = () => [...app.el.querySelectorAll('.box-item')].map((x) => x.getAttribute('data-box-id'));
    expect(listed()).toEqual(['b-1', 'b-2']);
    expect(text(app)).toContain('Automatic sorting is off on this server');
    expect(app.el.querySelector('[data-action="box-new"], [data-action="box-edit"], [data-action="box-open"]')).toBeNull();
    await app.press('[data-box-id="b-1"] [data-action="box-delete"]');
    await app.settle();
    expect(listed()).toEqual(['b-2']);
    expect(document.activeElement).not.toBe(document.body);
    await app.press('[data-box-id="b-2"] [data-action="box-delete"]');
    await app.settle();
    expect(listed()).toEqual([]);
    await app.press('[data-action="boxes-back"]');
    await app.settle();
    expect(app.el.querySelector('[data-library="boxes"]')).toBeNull();
  }, TIMEOUT);

  it('a box that could not be deleted stays, and the user is told', async () => {
    const app = await open({ routes: [
      { method: 'GET', path: '/v1/smart-boxes', answer: () => ({ boxes: [box('b-1', 'Faturalar')] }) },
      { method: 'DELETE', path: '/v1/smart-boxes/b-1', answer: () => new Response('{}', { status: 503 }) },
    ] });
    await app.until(() => app.el.querySelector('[data-library="boxes"]') !== null);
    await app.press('[data-library="boxes"]');
    await app.press('[data-action="box-delete"]');
    await app.settle();
    expect(app.el.querySelectorAll('.box-item')).toHaveLength(1);
    expect(app.el.querySelector('[data-box-notice="failed"]')).not.toBeNull();
  }, TIMEOUT);

  it('onboarding ends at the first sync: no introduction, no AI', async () => {
    const app = await open();
    await app.addAccount();
    app.seen.length = 0; // Settings looked for an earlier consent
    expect(text(app)).toContain('Step 3 of 4');
    await toIntro(app);
    expect(text(app)).toContain('Step 4 of 4');
    expect(text(app)).toContain('Your newest mail appears first. Older mail arrives while you work.');
    expect(promised(app)).toEqual([]);
    expect(app.el.querySelector('[data-action="onboarding-intro"], [data-action="onboarding-ai"]')).toBeNull();
    await app.click('Continue to your inbox');
    expect(app.el.querySelector('.onboarding')).toBeNull();
    expect(app.el.querySelector('[data-screen="mail"]')).not.toBeNull();
    expect(aiRequests(app)).toEqual([]);
  }, TIMEOUT);

  it.each([['en', PROMISES], ['tr', PROMISES_TR]] as const)('the public account-deletion page promises no sorting (%s)', (locale, words) => {
    const page = renderToStaticMarkup(<I18nProvider locale={locale}><AccountDeletionInfo /></I18nProvider>);
    expect([...words.filter((w) => page.includes(w)), ...(page.match(SORTING) ?? [])]).toEqual([]);
    expect(page).toContain(locale === 'en' ? 'such as sender and subject' : 'gönderen ve konu gibi');
  });

  it.each([['en', PROMISES], ['tr', PROMISES_TR]] as const)('the password note says what the server keeps, not that it sorts (%s)', async (language, words) => {
    const net: Net = { online: true, routes: [] };
    mailbox(net, ACC, { folders: [folder(INBOX, 'INBOX', 'inbox')], mails: [mail('m-1')] });
    const app = await openApp(net, { language });
    await app.until(() => app.el.querySelector('.inbox-row') !== null);
    await app.addAccount();
    await app.click('iCloud Mail');
    expect(app.el.querySelector('[data-note="credential"]')?.textContent).toContain(
      language === 'en' ? 'message details such as sender and subject, not the message text' : 'gönderen ve konu gibi ileti bilgilerini tutar, ileti metnini tutmaz',
    );
    expect(promised(app, [...words])).toEqual([]);
  }, TIMEOUT);

  it('says the same in Turkish', async () => {
    const net: Net = { online: true, routes: [entitlements, credits] };
    mailbox(net, ACC, { folders: [folder(INBOX, 'INBOX', 'inbox')], mails: [mail('m-1')] });
    const app = await openApp(net, { language: 'tr' });
    await app.until(() => app.el.querySelector('.inbox-row') !== null);
    expect(title(app)).toBe('Birincil');
    expect(promised(app, PROMISES_TR)).toEqual([]);
    const said = await allSettings(app);
    expect(said).toContain("Bu sunucuda otomatik sıralama kapalı. Yeni iletiler Birincil'de ve klasörlerinizde.");
    expect(said).toContain('Bu sunucu yapay zekâ sunmuyor.');
    expect(promised(app, PROMISES_TR)).toEqual([]);
  }, TIMEOUT);

  it.each([['missing', null], ['unknown', ['Classification', 'ai2', 'smart_boxes']]])('a %s feature list counts as off', async (_name, features) => {
    const app = await open({ features });
    expect(title(app)).toBe('Primary');
    expect(views(app)).toEqual(['primary', 'all', 'starred', 'sent', 'archive', 'junk', 'trash']);
    await app.addAccount();
    expect(text(app)).toContain('Step 3 of 4');
  }, TIMEOUT);
});

describe('a server that offers both (P21.11)', () => {
  it('starts on Primary too, with every view, the full onboarding and the key form', async () => {
    const app = await open({ features: ['classification', 'ai'], routes: [
      entitlements, credits, consent(false),
      { method: 'GET', path: '/v1/models', answer: () => ({ revision: 1, models: [] }) },
      { method: 'GET', path: '/v1/ai/byok-keys', answer: () => ({ keys: [] }) },
    ] });
    expect(title(app)).toBe('Primary');
    expect(views(app)).toEqual(['primary', 'all', 'starred', 'sent', 'archive', 'junk', 'trash', 'important', 'review', 'action_required', 'awaiting_reply', 'possibly_missed']);
    expect(app.el.querySelector('[data-library="boxes"]')).not.toBeNull();
    await app.addAccount();
    expect(text(app)).toContain('Step 3 of 4');
    await toIntro(app);
    await app.press('[data-action="onboarding-intro"]');
    expect(text(app)).toContain('Mark a sender as always important');
    expect(text(app)).toContain('PrimaryYou start here: new mail that is in none of your pinned folders. All Inbox always shows everything.');
    await app.press('[data-action="onboarding-back"]');
    await app.press('[data-action="onboarding-ai"]');
    expect(text(app)).toContain('AI features (optional)');
    await app.press('[data-step="ai"] [data-action="open-inbox"]');
    const said = await allSettings(app);
    expect(said).not.toContain('Automatic sorting is off');
    expect(said).not.toContain('This server does not offer AI.');
    expect(said).toContain('Add a key');
    expect(app.el.querySelector('[data-credits]')).not.toBeNull();
    expect(app.el.querySelector('[data-limit="custom_boxes"]')).not.toBeNull();
  }, TIMEOUT);

  it('each flag stands alone: AI without sorting does not mention Important', async () => {
    const app = await open({ features: ['ai'], routes: [entitlements, credits, consent(false)] });
    expect(title(app)).toBe('Primary');
    await app.addAccount();
    await toIntro(app);
    expect(app.el.querySelector('[data-action="onboarding-intro"]')).toBeNull();
    await app.press('[data-action="onboarding-ai"]');
    expect(text(app)).toContain('AI features (optional)');
    expect(text(app)).not.toContain('Important');
  }, TIMEOUT);
});
