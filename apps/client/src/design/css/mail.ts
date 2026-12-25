// SPDX-License-Identifier: AGPL-3.0-only
// The styles of the mail area; only its chunk imports them (src/app/mailArea.tsx).
import { legacyCss } from './legacy';
import { narrowCss } from './narrow';
import { settingsCss } from './settings';
import { workspaceCss } from './workspace';

export const mailCss = [legacyCss, workspaceCss, settingsCss, narrowCss].join('\n');
