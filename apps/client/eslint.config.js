// SPDX-License-Identifier: AGPL-3.0-only
// Baseline lint for the client workspace (P4.02); verify:batch runs it with --max-warnings 0 and
// tests/lint-gate.test.ts proves it rejects planted errors (P4.04). P4.08 (I-14) adds the no-literal-UI-string
// rule below; tests/i18n.test.tsx proves it rejects planted JSX text, string/template expressions and attributes.
// P6.02 (I-01, ADR-0001) adds "features never branch on platform"; tests/platform-lint.test.ts proves it.
// P6.03 (I-03) adds "only the network layer (src/sync) opens connections"; tests/network-boundary.test.ts proves it.
import js from '@eslint/js';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

// I-14: user-facing text comes from the EN/TR catalogues (src/i18n) through useT(), never from a literal.
const UI_ATTRS = '/^(alt|title|placeholder|label|aria-label|aria-description|aria-placeholder|aria-roledescription|aria-valuetext)$/';
const LITERAL_MSG = 'User-facing text must come from the EN/TR catalogues via useT() (I-14), not a literal.';
const noLiteralUiStrings = [
  { selector: 'JSXText[value=/\\S/]', message: LITERAL_MSG },
  { selector: 'JSXExpressionContainer[parent.type=/^JSX(Element|Fragment)$/] > Literal[value=/\\S/]', message: LITERAL_MSG },
  { selector: 'JSXExpressionContainer[parent.type=/^JSX(Element|Fragment)$/] > TemplateLiteral', message: LITERAL_MSG },
  { selector: `JSXAttribute[name.name=${UI_ATTRS}] > Literal`, message: LITERAL_MSG },
  { selector: `JSXAttribute[name.name=${UI_ATTRS}] > JSXExpressionContainer > Literal`, message: LITERAL_MSG },
  { selector: `JSXAttribute[name.name=${UI_ATTRS}] > JSXExpressionContainer > TemplateLiteral`, message: LITERAL_MSG },
];

// I-01: surfaces differ only inside the PlatformAdapter (src/platform) and LocalStore (src/store). Everywhere else
// code branches on platform().capabilities, never on a user agent, a shell global, a shell package or a raw browser
// API the adapter wraps.
const PLATFORM_MSG = 'Do not branch on platform: use platform().capabilities from the PlatformAdapter (src/platform) (I-01).';
const SCOPES = '/^(navigator|window|globalThis|self|process)$/';
const noPlatformBranching = [
  {
    selector: `MemberExpression[object.name=${SCOPES}][property.name=/^(userAgent|userAgentData|platform|vendor|oscpu|appVersion|serviceWorker|versions|Capacitor|electron|showSaveFilePicker|showOpenFilePicker|showDirectoryPicker)$/]`,
    message: PLATFORM_MSG,
  },
  { selector: `BinaryExpression[operator='in'][right.name=${SCOPES}]`, message: PLATFORM_MSG },
];
const PLATFORM_GLOBALS = [
  'Capacitor', 'electron', 'PushManager', 'Notification', 'ServiceWorkerRegistration', 'showSaveFilePicker',
  'showOpenFilePicker', 'showDirectoryPicker',
].map((name) => ({ name, message: PLATFORM_MSG }));
const PLATFORM_ONLY = ['src/platform/**', 'src/store/**'];

// I-03: the client talks only to its backend, and every connection leaves through the network layer in src/sync
// (backend-bound fetch + live channel, CSP connect-src). No other module calls a raw network API.
const NETWORK_MSG = 'Do not open connections directly: use the backend network layer in src/sync (I-03).';
const NETWORK_GLOBALS = ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'WebTransport']
  .map((name) => ({ name, message: NETWORK_MSG }));
const NETWORK_PROPS = ['window', 'globalThis', 'self'].flatMap((object) =>
  ['fetch', 'WebSocket', 'EventSource', 'XMLHttpRequest', 'WebTransport'].map((property) => ({ object, property, message: NETWORK_MSG })),
).concat([{ object: 'navigator', property: 'sendBeacon', message: NETWORK_MSG }]);
const NETWORK_ONLY = ['src/sync/**'];

export default tseslint.config(
  { ignores: ['dist/**', 'src/generated/**', 'test-results/**', 'playwright-report/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: { ...reactHooks.configs.recommended.rules },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: NETWORK_ONLY,
    rules: { 'no-restricted-properties': ['error', ...NETWORK_PROPS] },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: [...PLATFORM_ONLY, ...NETWORK_ONLY],
    rules: { 'no-restricted-globals': ['error', ...PLATFORM_GLOBALS, ...NETWORK_GLOBALS] },
  },
  {
    files: PLATFORM_ONLY,
    rules: { 'no-restricted-globals': ['error', ...NETWORK_GLOBALS] },
  },
  {
    files: NETWORK_ONLY,
    rules: { 'no-restricted-globals': ['error', ...PLATFORM_GLOBALS] },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: PLATFORM_ONLY,
    rules: {
      'no-restricted-syntax': ['error', ...noPlatformBranching],
      'no-restricted-imports': ['error', {
        patterns: [{ group: ['electron', 'electron/*', '@capacitor/*', '@capacitor-community/*'], message: PLATFORM_MSG }],
      }],
    },
  },
  {
    files: ['src/**/*.tsx'],
    ignores: PLATFORM_ONLY,
    rules: { 'no-restricted-syntax': ['error', ...noLiteralUiStrings, ...noPlatformBranching] },
  },
  {
    files: ['src/platform/**/*.tsx', 'src/store/**/*.tsx'],
    rules: { 'no-restricted-syntax': ['error', ...noLiteralUiStrings] },
  },
  {
    files: ['*.config.{js,ts}', 'tests/**', 'e2e/**'],
    languageOptions: { globals: { ...globals.node } },
  },
);
