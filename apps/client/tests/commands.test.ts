// SPDX-License-Identifier: AGPL-3.0-only
// P12.03 acceptance — UX-06 command palette, shortcuts, gestures: the pure rules. Expected behaviour from
// docs/product/ux.md (design system: "Platform-appropriate shortcuts (Cmd on macOS, Ctrl elsewhere), user-remappable,
// with collision detection against browser and OS shortcuts on web"; "a non-gesture alternative for every gesture";
// IME composition; UX-06: switch account, search, compose, archive, snooze, filter, navigate; shortcut remapping):
//   * Cmd is the main modifier on macOS/iOS and Ctrl elsewhere; the other platform's modifier, key repeat, IME
//     composition and bare modifiers are no shortcut; the Turkish layout's ı/İ give the same chord as I;
//   * (P21.10) a symbol is the character typed, however the layout types it (Turkish Q: / = Shift+7, # = AltGr+3), unless
//     Mod is held; the defaults are Gmail's keys, and Delete also deletes as long as Delete has a shortcut;
//   * a remap is refused when another command holds the chord, when the browser keeps it (web only: new tab, close
//     tab, tab 1–9, reload, zoom, devtools) or when the OS / editing / focus keys keep it (every surface);
//   * stored remaps from a damaged setting never break the bindings: garbage is ignored, duplicates resolve to one
//     command, a reserved chord falls back to the default;
//   * the palette finds commands without case and accents, Turkish i forms folded ("arsiv" → "Arşivle");
//   * only a fast, mostly horizontal touch/pen move is a swipe, mirrored in right-to-left layouts; every gesture's
//     command has a default shortcut, or the pair of commands it switches between has (P21.10: read / unread).
import { describe, expect, it } from 'vitest';
import { GESTURES, SWIPE_MAX_MS, detectSwipe } from '../src/features/commands/gestures';
import { type PaletteCommand, filterCommands, foldText } from '../src/features/commands/palette';
import {
  COMMAND_IDS, type CommandId, DEFAULT_BINDINGS, type KeyLike, type ShortcutEnv, absentCommands, aliasOf, checkBinding, chordFromEvent, commandFor, formatChord, isTypingTarget,
  normalizeChord, remapsToStore, reservedChords, resolveBindings, shortcutEnv,
} from '../src/features/commands/shortcuts';

const key = (over: Partial<KeyLike> & { key: string }): KeyLike => ({ metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over });
const WEB_WIN: ShortcutEnv = shortcutEnv('web');
const WEB_MAC: ShortcutEnv = { keys: 'mac', web: true };
const DESKTOP_WIN: ShortcutEnv = shortcutEnv('windows');
const DESKTOP_MAC: ShortcutEnv = shortcutEnv('macos');
const ENVS = [WEB_WIN, WEB_MAC, DESKTOP_WIN, DESKTOP_MAC, shortcutEnv('android'), shortcutEnv('ios')];

describe('shortcut environment', () => {
  it('uses Cmd on macOS and iOS, Ctrl elsewhere; only the web surface is a browser tab', () => {
    expect(shortcutEnv('macos')).toEqual({ keys: 'mac', web: false });
    expect(shortcutEnv('ios')).toEqual({ keys: 'mac', web: false });
    expect(shortcutEnv('linux')).toEqual({ keys: 'other', web: false });
    expect(shortcutEnv('web')).toEqual({ keys: 'other', web: true });
    expect(shortcutEnv('macos', true)).toEqual({ keys: 'mac', web: true });
  });
});

describe('chordFromEvent', () => {
  it('maps Ctrl+K elsewhere and Cmd+K on macOS to Mod+K', () => {
    expect(chordFromEvent(key({ key: 'k', code: 'KeyK', ctrlKey: true }), 'other')).toBe('Mod+K');
    expect(chordFromEvent(key({ key: 'k', code: 'KeyK', metaKey: true }), 'mac')).toBe('Mod+K');
  });

  it('ignores the other platform modifier (Ctrl on macOS, Windows/Super key elsewhere)', () => {
    expect(chordFromEvent(key({ key: 'k', code: 'KeyK', ctrlKey: true }), 'mac')).toBeNull();
    expect(chordFromEvent(key({ key: 'k', code: 'KeyK', metaKey: true }), 'other')).toBeNull();
  });

  it('gives single keys and Shift chords from the physical key, whatever the layout or Caps Lock', () => {
    expect(chordFromEvent(key({ key: 'e', code: 'KeyE' }), 'other')).toBe('E');
    expect(chordFromEvent(key({ key: 'E', code: 'KeyE' }), 'other')).toBe('E');
    // Turkish Q layout: the I key types dotless ı, Shift gives I; Turkish F/other layouts may put ı elsewhere
    expect(chordFromEvent(key({ key: 'ı', code: 'KeyI' }), 'other')).toBe('I');
    expect(chordFromEvent(key({ key: 'I', code: 'KeyI', shiftKey: true }), 'other')).toBe('Shift+I');
    expect(chordFromEvent(key({ key: 'İ', shiftKey: true }), 'other')).toBe('Shift+I');
    expect(chordFromEvent(key({ key: 'ş', code: 'Semicolon' }), 'other')).toBe('ş');
    // Option+H on macOS types "˙": the chord is still Alt+H
    expect(chordFromEvent(key({ key: '˙', code: 'KeyH', altKey: true }), 'mac')).toBe('Alt+H');
    expect(chordFromEvent(key({ key: '1', code: 'Digit1', shiftKey: true }), 'other')).toBe('Shift+1');
    expect(chordFromEvent(key({ key: '/', code: 'Slash' }), 'other')).toBe('/');
    expect(chordFromEvent(key({ key: ' ', code: 'Space' }), 'other')).toBe('Space');
  });

  it('takes a symbol as typed, without Shift and AltGr (Turkish Q), and leaves chords with Mod alone', () => {
    expect(chordFromEvent(key({ key: '/', code: 'Digit7', shiftKey: true }), 'other')).toBe('/');
    expect(chordFromEvent(key({ key: '/', code: 'Digit7', shiftKey: true }), 'mac')).toBe('/');
    // AltGr: Ctrl+Alt on Windows, no modifier flag on Linux, Option on macOS
    expect(chordFromEvent(key({ key: '#', code: 'Digit3', ctrlKey: true, altKey: true }), 'other')).toBe('#');
    expect(chordFromEvent(key({ key: '#', code: 'Digit3' }), 'other')).toBe('#');
    expect(chordFromEvent(key({ key: '#', code: 'Digit3', altKey: true }), 'mac')).toBe('#');
    expect(chordFromEvent(key({ key: '#', code: 'Digit3', shiftKey: true }), 'other')).toBe('#');
    expect(chordFromEvent(key({ key: '?', code: 'Minus', shiftKey: true }), 'other')).toBe('?');
    expect(chordFromEvent(key({ key: '?', code: 'Slash', shiftKey: true }), 'other')).toBe('?');
    // Mod held: the physical key, so the reserved chords still match
    expect(chordFromEvent(key({ key: '/', code: 'Digit7', shiftKey: true, ctrlKey: true }), 'other')).toBe('Mod+Shift+7');
    expect(chordFromEvent(key({ key: '#', code: 'Digit3', altKey: true, metaKey: true }), 'mac')).toBe('Mod+Alt+3');
    // a letter typed with AltGr stays the physical key and is no single key; Alt alone is no AltGr outside macOS
    expect(chordFromEvent(key({ key: '€', code: 'KeyE', ctrlKey: true, altKey: true }), 'other')).toBe('Mod+Alt+E');
    expect(chordFromEvent(key({ key: '/', code: 'Slash', altKey: true }), 'other')).toBe('Alt+/');
    expect(chordFromEvent(key({ key: '7', code: 'Digit7' }), 'other')).toBe('7');
  });

  it('is no chord for a repeat, an IME composition or a bare modifier', () => {
    expect(chordFromEvent(key({ key: 'j', code: 'KeyJ', repeat: true }), 'other')).toBeNull();
    expect(chordFromEvent(key({ key: 'Process', code: 'KeyJ', isComposing: true }), 'other')).toBeNull();
    expect(chordFromEvent(key({ key: 'Shift', code: 'ShiftLeft', shiftKey: true }), 'other')).toBeNull();
    expect(chordFromEvent(key({ key: 'Meta', code: 'MetaLeft', metaKey: true }), 'mac')).toBeNull();
    expect(chordFromEvent(key({ key: '' }), 'other')).toBeNull();
  });
});

describe('formatChord', () => {
  it('writes chords the way each platform does', () => {
    expect(formatChord('Mod+K', 'mac')).toBe('⌘K');
    expect(formatChord('Mod+K', 'other')).toBe('Ctrl+K');
    expect(formatChord('Shift+I', 'mac')).toBe('⇧I');
    expect(formatChord('Mod+Alt+Shift+ArrowDown', 'other')).toBe('Ctrl+Alt+Shift+↓');
    expect(formatChord('E', 'mac')).toBe('E');
  });
});

describe('the digits (P26.03)', () => {
  const PINNED = Array.from({ length: 8 }, (_, i) => `nav.pinned${i + 2}` as CommandId);
  it('1 is Primary, 2 to 9 are the pinned folders, on every surface', () => {
    for (const env of ENVS) {
      const b = resolveBindings(null, env);
      expect(commandFor(b, '1')).toBe('nav.primary');
      expect(PINNED.map((c) => b[c])).toEqual(['2', '3', '4', '5', '6', '7', '8', '9']);
      for (let n = 2; n <= 9; n++) expect(commandFor(b, String(n))).toBe(`nav.pinned${n}`);
    }
  });
  it("a digit the user gave to another command stays that command's, and the folder has no key", () => {
    const b = resolveBindings({ 'mail.archive': '3' }, WEB_WIN);
    expect([commandFor(b, '3'), b['nav.pinned3'], b['nav.pinned4'], commandFor(b, 'E')]).toEqual(['mail.archive', null, '4', undefined]);
  });
  it('the shortcuts of a server without folders do not have them', () => {
    expect(absentCommands(true, true)).toEqual([]);
    expect(absentCommands(true, false)).toEqual(['folders.new', 'folders.makePermanent', ...PINNED]);
    expect(absentCommands(false, true)).toEqual(['nav.important', 'nav.review']);
    expect(absentCommands(false, false)).toEqual(['nav.important', 'nav.review', 'folders.new', 'folders.makePermanent', ...PINNED]);
  });
});

describe('normalizeChord', () => {
  it.each([
    ['Mod+K', 'Mod+K'], ['Shift+Mod+k', 'Mod+Shift+K'], ['e', 'E'], ['Alt+Shift+Mod+1', 'Mod+Alt+Shift+1'],
  ])('%s -> %s', (raw, want) => expect(normalizeChord(raw)).toBe(want));

  it.each([[''], ['Shift'], ['Mod+'], ['Ctrl+K'], ['Mod+Mod+K'], [42], [null], [{}], ['Mod+ThisKeyNameIsTooLong']])('rejects %j', (raw) => {
    expect(normalizeChord(raw)).toBeNull();
  });
});

describe('checkBinding (collision check)', () => {
  it('refuses browser-kept chords on the web only', () => {
    for (const c of ['Mod+T', 'Mod+W', 'Mod+N', 'Mod+Shift+T', 'Mod+1', 'Mod+9', 'Mod+R', 'Mod+L', 'Mod+=', 'Mod+0', 'F5', 'Mod+Shift+I', 'Alt+1']) {
      expect(checkBinding(DEFAULT_BINDINGS, 'compose.new', c, WEB_WIN), c).toEqual({ ok: false, reason: 'reserved' });
    }
    expect(checkBinding(DEFAULT_BINDINGS, 'compose.new', 'Mod+T', WEB_MAC)).toEqual({ ok: false, reason: 'reserved' });
    expect(checkBinding(DEFAULT_BINDINGS, 'compose.new', 'Mod+T', DESKTOP_WIN)).toEqual({ ok: true });
    expect(checkBinding(DEFAULT_BINDINGS, 'compose.new', 'Mod+N', DESKTOP_MAC)).toEqual({ ok: true });
  });

  it('refuses OS, editing and focus keys on every surface', () => {
    for (const env of ENVS) {
      for (const c of ['Mod+C', 'Mod+V', 'Mod+X', 'Mod+Z', 'Mod+A', 'Tab', 'Shift+Tab', 'Escape', 'Enter', 'Space']) {
        expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', c, env), `${c} ${JSON.stringify(env)}`).toEqual({ ok: false, reason: 'reserved' });
      }
    }
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'Mod+Q', DESKTOP_MAC)).toEqual({ ok: false, reason: 'reserved' });
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'Mod+H', DESKTOP_MAC)).toEqual({ ok: false, reason: 'reserved' });
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'Alt+F4', DESKTOP_WIN)).toEqual({ ok: false, reason: 'reserved' });
  });

  it('names the command that already holds the chord', () => {
    expect(checkBinding(DEFAULT_BINDINGS, 'compose.new', 'E', WEB_WIN)).toEqual({ ok: false, reason: 'conflict', with: 'mail.archive' });
    expect(checkBinding(DEFAULT_BINDINGS, 'search.focus', 'mod+k', WEB_WIN)).toEqual({ ok: false, reason: 'conflict', with: 'palette.open' });
    // its own chord is no conflict
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'E', WEB_WIN)).toEqual({ ok: true });
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'Y', WEB_WIN)).toEqual({ ok: true });
  });

  it('refuses what is not a chord', () => {
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', null, WEB_WIN)).toEqual({ ok: false, reason: 'invalid' });
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'Shift', WEB_WIN)).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('default bindings', () => {
  it('cover the UX-06 commands, are unique and free on every surface', () => {
    expect([...COMMAND_IDS]).toEqual(expect.arrayContaining(['palette.open', 'compose.new', 'search.focus', 'mail.archive', 'mail.snooze', 'nav.next', 'nav.important']));
    const chords = Object.values(DEFAULT_BINDINGS).filter((c): c is string => c !== null);
    expect(new Set(chords).size).toBe(chords.length);
    for (const env of ENVS) {
      const reserved = reservedChords(env);
      // P22.02: a browser on a Mac keeps Cmd+, for itself; there Settings has no key, everywhere else it has one
      const kept = env.web && env.keys === 'mac';
      expect(chords.filter((c) => reserved.has(c)), JSON.stringify(env)).toEqual(kept ? ['Mod+,'] : []);
      expect(resolveBindings(null, env)).toEqual(kept ? { ...DEFAULT_BINDINGS, 'settings.open': null } : DEFAULT_BINDINGS);
    }
  });

  it('are the keys a Gmail user knows (P21.10)', () => {
    expect(DEFAULT_BINDINGS).toMatchObject({
      'compose.new': 'C', 'search.focus': '/', 'nav.next': 'J', 'nav.previous': 'K', 'nav.open': 'O', 'nav.back': 'U',
      'mail.archive': 'E', 'mail.trash': '#', 'mail.reply': 'R', 'mail.replyAll': 'A', 'mail.forward': 'F', 'mail.star': 'S',
      'mail.select': 'X', 'mail.undo': 'Z', 'mail.markRead': 'Shift+I', 'mail.markUnread': 'Shift+U', 'mail.snooze': 'B',
      'compose.send': 'Mod+Enter', 'palette.open': 'Mod+K', 'shortcuts.open': '?', 'nav.all': null, 'nav.important': null, 'mail.toggleRead': null,
    });
  });

  it('P22.02: V moves, Mod+, opens Settings where the app may have it, Drafts has no key', () => {
    expect(DEFAULT_BINDINGS).toMatchObject({ 'mail.move': 'V', 'settings.open': 'Mod+,', 'nav.drafts': null });
    const macWeb = shortcutEnv('macos', true);
    const electron = shortcutEnv('macos', false);
    expect(checkBinding(DEFAULT_BINDINGS, 'settings.open', 'Mod+,', macWeb)).toEqual({ ok: false, reason: 'reserved' });
    expect(checkBinding(DEFAULT_BINDINGS, 'settings.open', 'Mod+,', electron)).toEqual({ ok: true });
    // what the browser keeps is no choice of the user: nothing is stored for it
    expect(remapsToStore(resolveBindings(null, macWeb), macWeb)).toEqual({});
  });

  it('give every gesture command a shortcut (non-gesture alternative); a toggle has one for each direction', () => {
    const pair: Partial<Record<CommandId, CommandId[]>> = { 'mail.toggleRead': ['mail.markRead', 'mail.markUnread'] };
    for (const command of Object.values(GESTURES)) {
      for (const c of pair[command] ?? [command]) expect(DEFAULT_BINDINGS[c], c).not.toBeNull();
    }
  });

  it('Delete also deletes while Delete has a shortcut, and another command cannot take it then', () => {
    expect(commandFor(DEFAULT_BINDINGS, 'Delete')).toBe('mail.trash');
    expect(aliasOf(DEFAULT_BINDINGS, 'mail.trash')).toBe('Delete');
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.archive', 'Delete', WEB_WIN)).toEqual({ ok: false, reason: 'conflict', with: 'mail.trash' });
    expect(checkBinding(DEFAULT_BINDINGS, 'mail.trash', 'Delete', WEB_WIN)).toEqual({ ok: true });
    const moved = { ...DEFAULT_BINDINGS, 'mail.trash': 'Y' };
    expect(commandFor(moved, 'Delete')).toBe('mail.trash');
    const removed = { ...DEFAULT_BINDINGS, 'mail.trash': null };
    expect(commandFor(removed, 'Delete')).toBeUndefined();
    expect(checkBinding(removed, 'mail.archive', 'Delete', WEB_WIN)).toEqual({ ok: true });
    // a command that took it meanwhile keeps it
    const taken = { ...DEFAULT_BINDINGS, 'mail.archive': 'Delete' };
    expect(commandFor(taken, 'Delete')).toBe('mail.archive');
    expect(aliasOf(taken, 'mail.trash')).toBeNull();
  });
});

describe('resolveBindings (stored remaps)', () => {
  it.each([[null], [undefined], ['Mod+K'], [42], [['E']], [{ 'no.such.command': 'X' }], [{ 'mail.archive': 7 }], [{ 'mail.archive': 'Ctrl+E' }]])(
    'falls back to the defaults for damaged setting %j', (stored) => {
      expect(resolveBindings(stored, WEB_WIN)).toEqual(DEFAULT_BINDINGS);
    },
  );

  it('applies remaps, unbinds on null and lets the remap win over a default holding the same chord', () => {
    const b = resolveBindings({ 'mail.archive': 'y', 'mail.snooze': null, 'compose.new': 'E' }, WEB_WIN);
    expect(b['mail.archive']).toBe('Y');
    expect(b['mail.snooze']).toBeNull();
    expect(b['compose.new']).toBe('E');
  });

  it('1 opens Primary; a command the user put on 1 before keeps it, and Primary has no key then (P26.02)', () => {
    expect(resolveBindings(null, WEB_WIN)).toMatchObject({ 'nav.primary': '1', 'nav.all': null });
    expect(resolveBindings({ 'nav.all': '1' }, WEB_WIN)).toMatchObject({ 'nav.all': '1', 'nav.primary': null });
  });

  it('keeps one command per chord when the setting holds a duplicate', () => {
    const b = resolveBindings({ 'compose.new': 'Y', 'search.focus': 'Y' }, WEB_WIN);
    expect(b['compose.new']).toBe('Y');
    expect(b['search.focus']).toBe('/');
    const chords = Object.values(b).filter((c) => c !== null);
    expect(new Set(chords).size).toBe(chords.length);
  });

  it('ignores a remap the surface reserves (a desktop remap opened in a browser tab) and keeps the default', () => {
    expect(resolveBindings({ 'compose.new': 'Mod+N' }, DESKTOP_WIN)['compose.new']).toBe('Mod+N');
    expect(resolveBindings({ 'compose.new': 'Mod+N' }, WEB_WIN)['compose.new']).toBe('C');
  });

  it('never leaves the palette without a shortcut', () => {
    expect(resolveBindings({ 'palette.open': null }, WEB_WIN)['palette.open']).toBe('Mod+K');
  });

  it('stores only the differences from the defaults', () => {
    expect(remapsToStore(DEFAULT_BINDINGS, WEB_WIN)).toEqual({});
    expect(remapsToStore({ ...DEFAULT_BINDINGS, 'mail.archive': 'Y', 'mail.snooze': null }, WEB_WIN)).toEqual({ 'mail.archive': 'Y', 'mail.snooze': null });
  });
});

describe('isTypingTarget', () => {
  it('is true for text fields and editable content, false for buttons and checkboxes', () => {
    expect(isTypingTarget({ tagName: 'INPUT', type: 'search' })).toBe(true);
    expect(isTypingTarget({ tagName: 'input' })).toBe(true);
    expect(isTypingTarget({ tagName: 'TEXTAREA' })).toBe(true);
    expect(isTypingTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isTypingTarget({ tagName: 'INPUT', type: 'checkbox' })).toBe(false);
    expect(isTypingTarget({ tagName: 'BUTTON' })).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
});

describe('palette matching', () => {
  const cmd = (key: string, label: string, keywords?: string[]): PaletteCommand => ({ key, label, ...(keywords ? { keywords } : {}), run: () => undefined });
  const list = [
    cmd('compose', 'Yeni ileti', ['New message']), cmd('archive', 'Arşivle', ['Archive']), cmd('imp', 'Git: Önemli', ['Go to Important']),
    cmd('review', 'Git: İnceleme bekliyor'), cmd('acc', 'Yalnız ayşe@örnek.com göster'),
  ];
  const keys = (q: string) => filterCommands(list, q).map((c) => c.key);

  it('folds case, accents and Turkish i forms', () => {
    expect(foldText('  İNCELEME  Iı ')).toBe('inceleme ii');
    expect(keys('arsiv')).toEqual(['archive']);
    expect(keys('ARŞİV')).toEqual(['archive']);
    expect(keys('inceleme')).toEqual(['review']);
    expect(keys('INCELEME')).toEqual(['review']);
    expect(keys('ayse')).toEqual(['acc']);
  });

  it('matches the other language keyword and needs every word', () => {
    expect(keys('archive')).toEqual(['archive']);
    expect(keys('go important')).toEqual(['imp']);
    expect(keys('go nothing')).toEqual([]);
  });

  it('lists everything for an empty query and ranks label prefixes first', () => {
    expect(keys('   ')).toEqual(['compose', 'archive', 'imp', 'review', 'acc']);
    expect(keys('git')).toEqual(['imp', 'review']);
    const ranked = filterCommands([cmd('a', 'Show all mailboxes'), cmd('b', 'Mailbox health')], 'mailbox').map((c) => c.key);
    expect(ranked).toEqual(['b', 'a']);
  });
});

describe('detectSwipe', () => {
  const at = (x: number, y = 0, t = 0, pointerType = 'touch') => ({ x, y, t, pointerType });

  it('recognises a fast horizontal touch or pen swipe in both directions', () => {
    expect(detectSwipe(at(200), { x: 100, y: 10, t: 200 }, 360)).toBe('toStart');
    expect(detectSwipe(at(100), { x: 200, y: -10, t: 200 }, 360)).toBe('toEnd');
    expect(detectSwipe(at(200, 0, 0, 'pen'), { x: 100, y: 0, t: 200 }, 360)).toBe('toStart');
  });

  it('mirrors directions in a right-to-left layout', () => {
    expect(detectSwipe(at(100), { x: 200, y: 0, t: 200 }, 360, true)).toBe('toStart');
    expect(detectSwipe(at(200), { x: 100, y: 0, t: 200 }, 360, true)).toBe('toEnd');
  });

  it('is no swipe for a mouse, a scroll, a short or slow move', () => {
    expect(detectSwipe(at(200, 0, 0, 'mouse'), { x: 0, y: 0, t: 100 }, 360)).toBeNull();
    expect(detectSwipe(at(200), { x: 120, y: 60, t: 200 }, 360)).toBeNull();
    expect(detectSwipe(at(200), { x: 150, y: 0, t: 200 }, 360)).toBeNull();
    expect(detectSwipe(at(200), { x: 0, y: 0, t: SWIPE_MAX_MS + 1 }, 360)).toBeNull();
    expect(detectSwipe(at(200, 0, 100), { x: 0, y: 0, t: 50 }, 360)).toBeNull();
    expect(detectSwipe(at(Number.NaN), { x: 0, y: 0, t: 50 }, 360)).toBeNull();
  });

  it('needs less distance on a narrow row (40 % of its width)', () => {
    expect(detectSwipe(at(100), { x: 55, y: 0, t: 100 }, 100)).toBe('toStart');
    expect(detectSwipe(at(100), { x: 65, y: 0, t: 100 }, 100)).toBeNull();
  });
});
