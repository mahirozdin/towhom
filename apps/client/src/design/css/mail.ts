// SPDX-License-Identifier: AGPL-3.0-only
// The styles of the mail area; only its chunk imports them (src/app/mailArea.tsx).
import { composerCss } from './composer';
import { extrasCss } from './extras';
import { listCss } from './list';
import { dragCss } from './drag';
import { moveCss } from './move';
import { narrowCss } from './narrow';
import { readerCss } from './reader';
import { searchCss } from './search';
import { secretCss } from './secret';
import { settingsCss } from './settings';
import { sidebarCss } from './sidebar';
import { folderPageCss } from './folderPage';
import { stripCss } from './strip';
import { workspaceCss } from './workspace';

export const mailCss = [workspaceCss, sidebarCss, listCss, folderPageCss, stripCss, searchCss, settingsCss, secretCss, readerCss, composerCss, extrasCss, moveCss, dragCss, narrowCss].join('\n');
