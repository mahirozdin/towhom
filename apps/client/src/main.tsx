// SPDX-License-Identifier: AGPL-3.0-only
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { readAppearance } from './design/appearance';
import { startBack } from './design/back';
import { entryCss } from './design/css/entry';
import { installStyles } from './design/install';
import { buildStylesheet } from './design/stylesheet';
import { loadLocale, resolveLocale } from './i18n';
import { webStorage } from './session/webStorage';

const container = document.getElementById('root');
if (!container) throw new Error('#root element missing from index.html');

// Design tokens (P4.09): CSS custom properties; OS preferences apply until the user overrides them. The rules on top of
// them (P22.01) are the ones the page needs before the mail area, which brings its own (src/app/mailArea.tsx);
// ./design/index.ts leads to those too, so nothing in the entry imports it.
installStyles('tokens', buildStylesheet());
installStyles('entry', entryCss);
startBack();

// The texts of the language first (P22.06): without them the first screen would show English for a moment.
const locale = readAppearance(webStorage('localStorage')).locale ?? resolveLocale(navigator.languages);
void loadLocale(locale).catch(() => undefined).then(() => createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
));
