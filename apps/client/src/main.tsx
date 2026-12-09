// SPDX-License-Identifier: AGPL-3.0-only
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App';
import { buildStylesheet } from './design';

const container = document.getElementById('root');
if (!container) throw new Error('#root element missing from index.html');

// Design tokens (P4.09): one stylesheet of CSS custom properties; OS preferences apply until the user overrides them.
const tokenStyle = document.createElement('style');
tokenStyle.dataset['tokens'] = '';
tokenStyle.textContent = buildStylesheet();
document.head.append(tokenStyle);

createRoot(container).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
