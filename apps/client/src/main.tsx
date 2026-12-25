// SPDX-License-Identifier: AGPL-3.0-only
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { entryCss } from './design/css/entry';
import { installStyles } from './design/install';
import { buildStylesheet } from './design/stylesheet';

const container = document.getElementById('root');
if (!container) throw new Error('#root element missing from index.html');

// Design tokens (P4.09): CSS custom properties; OS preferences apply until the user overrides them. The rules on top of
// them (P22.01) are the ones the page needs before the mail area, which brings its own (src/app/mailArea.tsx);
// ./design/index.ts leads to those too, so nothing in the entry imports it.
installStyles('tokens', buildStylesheet());
installStyles('entry', entryCss);

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
