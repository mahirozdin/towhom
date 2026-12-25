// SPDX-License-Identifier: AGPL-3.0-only
// The styles of the mail area; only its chunk imports them (src/app/mailArea.tsx).
import { legacyCss } from './legacy';
import { listCss } from './list';
import { narrowCss } from './narrow';
import { searchCss } from './search';
import { settingsCss } from './settings';
import { sidebarCss } from './sidebar';
import { workspaceCss } from './workspace';

export const mailCss = [legacyCss, workspaceCss, sidebarCss, listCss, searchCss, settingsCss, narrowCss].join('\n');
