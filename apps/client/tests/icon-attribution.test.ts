// SPDX-License-Identifier: AGPL-3.0-only
// P22.01 — NOTICE carries every licence of the bundled icons (ADR-0014). The LICENSE of Lucide 1.96.0 puts the icons it
// took from the Feather project under MIT, whose copyright line and permission notice must be in every copy. Expected:
//   * NOTICE has the Feather copyright line and the whole MIT text;
//   * NOTICE names exactly the shipped icons that Lucide lists as derived from Feather;
//   * the header of an icon file names both licences.
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as entryIcons from '../src/design/icons/entry';
import * as mailIcons from '../src/design/icons/mail';

const clientRoot = resolve(import.meta.dirname, '..');
const oneLine = (text: string) => text.replace(/\s+/g, ' ');

/** The list in the LICENSE of Lucide 1.96.0. */
const FROM_FEATHER = new Set(
  `
  airplay alert-circle alert-octagon alert-triangle aperture arrow-down-circle arrow-down-left arrow-down-right
  arrow-down arrow-left-circle arrow-left arrow-right-circle arrow-right arrow-up-circle arrow-up-left
  arrow-up-right arrow-up at-sign calendar cast check chevron-down chevron-left chevron-right chevron-up
  chevrons-down chevrons-left chevrons-right chevrons-up circle clipboard clock code columns command compass
  corner-down-left corner-down-right corner-left-down corner-left-up corner-right-down corner-right-up
  corner-up-left corner-up-right crosshair database divide-circle divide-square dollar-sign download external-link
  feather frown hash headphones help-circle info italic key layout life-buoy link-2 link loader lock log-in log-out
  maximize meh minimize minimize-2 minus-circle minus-square minus monitor moon more-horizontal more-vertical move
  music navigation-2 navigation octagon pause-circle percent plus-circle plus-square plus power radio rss search
  server share shopping-bag sidebar smartphone smile square table-2 tablet target terminal trash-2 trash triangle
  tv type upload x-circle x-octagon x-square x zoom-in zoom-out
`
    .trim()
    .split(/\s+/),
);

/** Lucide's list uses the names that these icons had before Lucide renamed them. */
const FORMER_NAME: Readonly<Record<string, string>> = {
  'circle-alert': 'alert-circle',
  'circle-pause': 'pause-circle',
  'octagon-alert': 'alert-octagon',
  'triangle-alert': 'alert-triangle',
  ellipsis: 'more-horizontal',
};

const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`;

const lucideName = (name: string) => name.replace(/[A-Z]|\d+/g, (part) => `-${part.toLowerCase()}`);

describe('attribution of the bundled icons', () => {
  const notice = oneLine(readFileSync(join(clientRoot, '../../NOTICE'), 'utf8'));

  it('has the Feather copyright line and the MIT permission notice', () => {
    expect(notice).toContain('Copyright (c) 2013-present Cole Bemis');
    expect(notice).toContain(oneLine(MIT_TEXT));
  });

  it('names exactly the shipped icons that come from Feather', () => {
    const shipped = [...Object.keys(entryIcons), ...Object.keys(mailIcons)].map(lucideName);
    const derived = shipped.filter((name) => FROM_FEATHER.has(FORMER_NAME[name] ?? name)).sort();
    expect(derived).toEqual(expect.arrayContaining(['arrow-left', 'circle-alert', 'ellipsis', 'trash-2', 'x']));
    const listed = /derived from the Feather project: ([a-z0-9, -]+)\./.exec(notice)?.[1]?.split(', ');
    expect(listed).toEqual(derived);
  });

  it.each(['entry', 'mail'])('names both licences in the header of icons/%s.ts', (file) => {
    const header = readFileSync(join(clientRoot, `src/design/icons/${file}.ts`), 'utf8').split('import type')[0];
    expect(header).toContain('ISC License');
    expect(header).toContain('MIT License, Copyright (c) 2013-present Cole Bemis');
  });
});
