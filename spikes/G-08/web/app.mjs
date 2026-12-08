// SPDX-License-Identifier: AGPL-3.0-only
// G-08 page: renders the current screen of flow.mjs with strings.mjs. No network: the only fetches are this page's
// own modules (serve.mjs sets a CSP of 'self'); Google pages open as plain links in a new tab.
import { initialState, step, sessionLog } from './flow.mjs';
import { LINKS, t } from './strings.mjs';

const params = new URLSearchParams(location.search);
const lang = params.get('lang') === 'tr' || (!params.get('lang') && navigator.language?.toLowerCase().startsWith('tr')) ? 'tr' : 'en';
document.documentElement.lang = lang;
document.title = t(lang, 'app.title');

// Numbered position on the main path; dead ends and the end screen show no counter.
const POSITION = { email: 1, advancedProtection: 2, twoStep: 3, enableTwoStep: 3, createPassword: 4, missingAppPasswords: 4, storageNote: 5, enterPassword: 6 };
const TOTAL = 6;

/** screen → [{answer, key, primary?}] buttons, and the help links shown on it. */
const ANSWERS = {
  advancedProtection: [{ answer: 'no', key: 'advancedProtection.no', primary: true }, { answer: 'yes', key: 'advancedProtection.yes' }],
  twoStep: [{ answer: 'yes', key: 'twoStep.yes', primary: true }, { answer: 'no', key: 'twoStep.no' }],
  enableTwoStep: [{ answer: 'done', key: 'enableTwoStep.done', primary: true }, { answer: 'cannot', key: 'enableTwoStep.cannot', workspaceOnly: true }],
  createPassword: [{ answer: 'created', key: 'createPassword.created', primary: true }, { answer: 'missing', key: 'createPassword.missing' }],
  missingAppPasswords: [{ answer: 'retry', key: 'missingAppPasswords.retry', primary: true }, { answer: 'restart', key: 'action.restart' }],
  storageNote: [{ answer: 'accept', key: 'storageNote.accept', primary: true }],
  blockedAdvancedProtection: [{ answer: 'restart', key: 'action.restart' }],
  blockedAdmin: [{ answer: 'restart', key: 'action.restart' }],
  done: [{ answer: 'restart', key: 'action.restart' }],
};
const HELP = {
  advancedProtection: ['security', 'advancedProtection'],
  twoStep: ['security'],
  enableTwoStep: ['twoStep'],
  createPassword: ['appPasswords'],
  missingAppPasswords: ['security', 'appPasswordsHelp'],
  blockedAdvancedProtection: ['advancedProtection'],
  storageNote: ['appPasswordsHelp'],
};
const LINK_LABEL = {
  en: { security: 'Google Account security page', advancedProtection: 'About Advanced Protection', twoStep: '2-Step Verification page', appPasswords: '“App passwords” page', appPasswordsHelp: 'Google help: app passwords' },
  tr: { security: 'Google Hesabı güvenlik sayfası', advancedProtection: 'Gelişmiş Koruma hakkında', twoStep: '2 Adımlı Doğrulama sayfası', appPasswords: '“Uygulama şifreleri” sayfası', appPasswordsHelp: 'Google yardımı: uygulama şifreleri' },
};

let state = initialState(performance.now());
const root = document.getElementById('app');

const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== false && v != null) n.setAttribute(k, v === true ? '' : v);
  }
  n.append(...kids.filter((k) => k != null));
  return n;
};
const s = (key, vars) => t(lang, key, vars);

function dispatch(event) {
  const next = step(state, event, performance.now());
  const moved = next.screen !== state.screen;
  state = next;
  render(moved);
}

function field(id, key, type) {
  return el('div', { class: 'field' },
    el('label', { for: id }, s(key)),
    el('input', { id, name: id, type, autocomplete: type === 'email' ? 'email' : 'off', spellcheck: 'false',
      autocapitalize: 'none', 'aria-invalid': state.error ? 'true' : 'false', 'aria-describedby': state.error ? 'error' : false }));
}

function body(screen) {
  const parts = [];
  const text = (key) => parts.push(el('p', {}, s(key)));
  if (screen === 'createPassword') {
    parts.push(el('ol', {}, ...s('createPassword.steps').split(/\s*\d\.\s+/).filter(Boolean).map((x) => el('li', {}, x))));
  } else if (screen === 'storageNote') {
    text('storageNote.body');
    parts.push(el('ul', {}, ...s('storageNote.points').split(/(?<=\.)\s+/).map((x) => el('li', {}, x))));
  } else if (screen === 'blockedAdmin') {
    text('blockedAdmin.body');
    parts.push(el('blockquote', { id: 'admin-message' }, s('blockedAdmin.message', { account: s('blockedAdmin.account') })));
  } else {
    text(`${screen}.body`);
  }
  return parts;
}

function render(moved) {
  const screen = state.screen;
  document.documentElement.dataset.screen = screen;
  root.replaceChildren();
  const pos = POSITION[screen];
  if (pos) root.append(el('p', { class: 'progress' }, s('app.step', { n: pos, total: TOTAL })));
  const h = el('h1', { tabindex: '-1' }, s(`${screen}.title`));
  root.append(h, ...body(screen));

  const form = el('form', { novalidate: true, onsubmit: (e) => {
    e.preventDefault();
    if (screen === 'email') dispatch({ type: 'email', value: document.getElementById('email').value });
    if (screen === 'enterPassword') dispatch({ type: 'submit', value: document.getElementById('app-password').value });
  } });
  if (screen === 'email') form.append(field('email', 'email.label', 'email'));
  if (screen === 'enterPassword') form.append(field('app-password', 'enterPassword.label', 'password'));
  if (state.error) form.append(el('p', { id: 'error', class: 'error', role: 'alert' }, s(`error.${state.error}`)));

  const buttons = el('div', { class: 'buttons' });
  if (screen === 'email' || screen === 'enterPassword') buttons.append(el('button', { type: 'submit', class: 'primary', 'data-action': 'continue' }, s('action.continue')));
  for (const b of ANSWERS[screen] ?? []) {
    if (b.workspaceOnly && state.kind !== 'workspace') continue;
    buttons.append(el('button', { type: 'button', class: b.primary ? 'primary' : '', 'data-answer': b.answer, onclick: () => dispatch({ type: 'answer', value: b.answer }) }, s(b.key)));
  }
  if (state.history.length && screen !== 'done') buttons.append(el('button', { type: 'button', 'data-action': 'back', onclick: () => dispatch({ type: 'back' }) }, s('action.back')));
  form.append(buttons);
  root.append(form);

  const links = HELP[screen];
  if (links) root.append(el('ul', { class: 'links' }, ...links.map((k) => el('li', {}, el('a', { href: LINKS[k], target: '_blank', rel: 'noopener noreferrer', 'data-link': k }, LINK_LABEL[lang][k])))));

  if (['done', 'blockedAdvancedProtection', 'blockedAdmin'].includes(screen)) {
    const pre = el('pre', { id: 'session-log', hidden: true });
    root.append(el('button', { type: 'button', 'data-action': 'copy-log', onclick: async (e) => {
      pre.textContent = JSON.stringify(sessionLog(state), null, 1);
      pre.hidden = false;
      try { await navigator.clipboard.writeText(pre.textContent); e.target.textContent = s('action.copied'); } catch { /* shown in <pre> */ }
    } }, s('action.copyLog')), pre);
  }

  if (moved) h.focus();
  else if (state.error) document.querySelector('input')?.focus();
}

document.getElementById('prototype-note').textContent = t(lang, 'app.prototype');
window.__g08 = { log: () => sessionLog(state), lang };
render(false);
