// SPDX-License-Identifier: AGPL-3.0-only
// Keyboard shortcuts of the command layer (P12.03, UX-06; docs/product/ux.md design system): platform-appropriate
// chords ("Mod" = Cmd on macOS/iOS, Ctrl elsewhere), user-remappable, with a collision check against the other
// bindings and against shortcuts the browser or the OS keeps (on the web: tab/window/zoom/devtools chords; on every
// surface: editing chords, app quit/hide, focus keys). Pure logic: the workspace reads key events through
// `chordFromEvent` and the remap settings validate through `checkBinding`.
//   - A chord is a canonical string: modifiers in the order Mod, Alt, Shift, then the key ("Mod+K", "Shift+I", "E").
//   - Letters and digits come from the physical key (`code`), so a Turkish layout (ı/İ), Alt on macOS (which changes
//     `key`) and Caps Lock give the same chord; other keys use `key`.
//   - A symbol (P21.10) is the character typed, without the Shift, AltGr (Ctrl+Alt on Windows) or Option that typed it:
//     "/" is Shift+7 and "#" AltGr+3 on Turkish Q. With Mod held nothing changes, so the reserved chords still match.
//   - The defaults are Gmail's keys (P21.10). `ALIASES` holds the one second key: Delete beside "#".
//   - A key event with the platform's other modifier (Ctrl on macOS, the Windows/Super key elsewhere), a repeat, an IME
//     composition or a bare modifier is no chord.
//   - A chord without Mod/Alt ("single key") never fires while the focus is in a text field, so typing is never eaten.
import type { DevicePlatform } from '../../platform/adapter';

export type KeyPlatform = 'mac' | 'other';

/** What the collision check compares with: the key platform and whether the app runs in a browser tab. */
export interface ShortcutEnv {
  keys: KeyPlatform;
  web: boolean;
}

export function shortcutEnv(device: DevicePlatform, web: boolean = device === 'web'): ShortcutEnv {
  return { keys: device === 'macos' || device === 'ios' ? 'mac' : 'other', web };
}

/** The pinned folders by the key they have at first (P26.03): 2 is the first one. */
export const PINNED_COMMANDS = ['nav.pinned2', 'nav.pinned3', 'nav.pinned4', 'nav.pinned5', 'nav.pinned6', 'nav.pinned7', 'nav.pinned8', 'nav.pinned9'] as const;

/** Every command of the palette that can carry a shortcut (UX-06: switch account, search, compose, archive, snooze, filter, navigate). */
export const COMMAND_IDS = [
  'palette.open', 'compose.new', 'compose.send', 'search.focus',
  'mail.archive', 'mail.trash', 'mail.move', 'folders.makePermanent', 'mail.reply', 'mail.replyAll', 'mail.forward', 'mail.star',
  'mail.markRead', 'mail.markUnread', 'mail.toggleRead', 'mail.snooze', 'mail.undo',
  'nav.next', 'nav.previous', 'nav.open', 'mail.select', 'nav.back', 'nav.primary', ...PINNED_COMMANDS, 'nav.important', 'nav.review', 'nav.all', 'nav.drafts', 'filter.allAccounts', 'folders.new',
  'settings.open', 'shortcuts.open',
] as const;
export type CommandId = (typeof COMMAND_IDS)[number];

export const DEFAULT_BINDINGS: Readonly<Record<CommandId, string | null>> = {
  'palette.open': 'Mod+K',
  'compose.new': 'C',
  'compose.send': 'Mod+Enter',
  'search.focus': '/',
  'mail.archive': 'E',
  'mail.trash': '#',
  'mail.move': 'V',
  'folders.makePermanent': null,
  'mail.reply': 'R',
  'mail.replyAll': 'A',
  'mail.forward': 'F',
  'mail.star': 'S',
  'mail.select': 'X',
  'mail.markRead': 'Shift+I',
  'mail.markUnread': 'Shift+U',
  'mail.toggleRead': null,
  'mail.snooze': 'B',
  'mail.undo': 'Z',
  'nav.next': 'J',
  'nav.previous': 'K',
  'nav.open': 'O',
  'nav.back': 'U',
  'nav.primary': '1',
  'nav.pinned2': '2',
  'nav.pinned3': '3',
  'nav.pinned4': '4',
  'nav.pinned5': '5',
  'nav.pinned6': '6',
  'nav.pinned7': '7',
  'nav.pinned8': '8',
  'nav.pinned9': '9',
  'nav.important': null,
  'nav.review': 'Shift+R',
  'nav.all': null,
  'nav.drafts': null,
  'filter.allAccounts': null,
  'folders.new': null,
  'settings.open': 'Mod+,',
  'shortcuts.open': '?',
};

/** A fixed second key of a command. It counts while the command has a shortcut and no other command holds the key. */
const ALIASES: Readonly<Record<string, CommandId>> = { Delete: 'mail.trash' };

/** The device setting holding the user's remaps: `{ [CommandId]: chord | null }` (null = no shortcut). */
export const SHORTCUTS_SETTING = 'commands.shortcuts';

export interface KeyLike {
  key: string;
  code?: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

const MODIFIER_KEYS = new Set(['Meta', 'Control', 'Alt', 'AltGraph', 'Shift', 'OS', 'Super', 'Hyper', 'CapsLock', 'Fn', 'Dead', 'Process', 'Unidentified']);
const NAMED: Record<string, string> = { ' ': 'Space', Spacebar: 'Space', Esc: 'Escape', Del: 'Delete', Left: 'ArrowLeft', Right: 'ArrowRight', Up: 'ArrowUp', Down: 'ArrowDown' };

function keyName(e: KeyLike): string | null {
  const code = e.code ?? '';
  const letter = /^Key([A-Z])$/.exec(code);
  if (letter) return letter[1] ?? null;
  const digit = /^(?:Digit|Numpad)([0-9])$/.exec(code);
  if (digit) return digit[1] ?? null;
  if (MODIFIER_KEYS.has(e.key) || e.key === '') return null;
  const named = NAMED[e.key] ?? e.key;
  if (named.length === 1 && code === '') {
    // no physical code (synthetic events): letters by their base form, Turkish dotless/dotted i included
    const base = named.normalize('NFD').replace(/\p{M}/gu, '');
    if (base === 'ı' || base === 'i' || base === 'I') return 'I';
    return /^[a-z]$/i.test(base) ? base.toUpperCase() : named;
  }
  return named;
}

/** One character that is no letter, digit or space: what the user means is the character, not the key it is on. */
const SYMBOL = /^[^\p{L}\p{M}\p{N}\p{Z}\p{C}]$/u;

/** The chord of a key event, or null when it is none (see the module comment). */
export function chordFromEvent(e: KeyLike, keys: KeyPlatform): string | null {
  if (e.repeat || e.isComposing) return null;
  const mod = keys === 'mac' ? e.metaKey : e.ctrlKey;
  const foreign = keys === 'mac' ? e.ctrlKey : e.metaKey;
  if (foreign) return null;
  const altGr = e.altKey && (keys === 'mac' || e.ctrlKey);
  if (SYMBOL.test(e.key) && !/^Key[A-Z]$/.test(e.code ?? '') && (!mod || (keys === 'other' && altGr))) {
    return e.altKey && !altGr ? `Alt+${e.key}` : e.key;
  }
  const name = keyName(e);
  if (name === null) return null;
  return [mod ? 'Mod' : null, e.altKey ? 'Alt' : null, e.shiftKey ? 'Shift' : null, name].filter(Boolean).join('+');
}

/** Parses a stored chord into its canonical form; null when it is not a valid chord. */
export function normalizeChord(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const parts = raw.split('+');
  const key = parts.pop();
  if (key === undefined || key === '' || key.length > 12 || MODIFIER_KEYS.has(key)) return null;
  const canon: Record<string, string> = { mod: 'Mod', alt: 'Alt', shift: 'Shift' };
  const mods = new Set(parts.map((p) => canon[p.toLowerCase()] ?? p));
  if (parts.length !== mods.size || [...mods].some((m) => m !== 'Mod' && m !== 'Alt' && m !== 'Shift')) return null;
  const name = /^[a-z]$/.test(key) ? key.toUpperCase() : key;
  return [mods.has('Mod') ? 'Mod' : null, mods.has('Alt') ? 'Alt' : null, mods.has('Shift') ? 'Shift' : null, name].filter(Boolean).join('+');
}

/** A chord without Mod or Alt: typed text, so it never fires inside a text field. */
export function isSingleKey(chord: string): boolean {
  return !chord.startsWith('Mod+') && !chord.includes('Alt+');
}

const MAC_GLYPH: Record<string, string> = { Mod: '⌘', Alt: '⌥', Shift: '⇧' };
const KEY_GLYPH: Record<string, string> = { ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Escape: 'Esc', Delete: 'Del', Backspace: '⌫' };

/** How a chord is shown: "⌘K" / "⇧I" on macOS, "Ctrl+K" / "Shift+I" elsewhere (key-cap names, not translated). */
export function formatChord(chord: string, keys: KeyPlatform): string {
  const parts = chord.split('+');
  const key = parts.pop() ?? '';
  const shown = KEY_GLYPH[key] ?? key;
  if (keys === 'mac') return parts.map((p) => MAC_GLYPH[p] ?? p).join('') + shown;
  return [...parts.map((p) => (p === 'Mod' ? 'Ctrl' : p)), shown].join('+');
}

const range = (prefix: string, from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `${prefix}${from + i}`);

/** Kept by every surface: editing (text fields), focus movement and dialog keys (accessibility). */
const EVERYWHERE = ['Mod+A', 'Mod+C', 'Mod+V', 'Mod+X', 'Mod+Z', 'Mod+Shift+Z', 'Mod+Y', 'Tab', 'Shift+Tab', 'Escape', 'Enter', 'Space', 'Mod+Tab', 'Mod+Shift+Tab'];
/** Also Back and Forward, which the desktop shell has as a browser does (P22.30). */
const OS: Record<KeyPlatform, string[]> = {
  mac: ['Mod+Q', 'Mod+H', 'Mod+Alt+H', 'Mod+M', 'Mod+Space', 'Mod+Alt+Escape', 'Mod+`', 'Mod+Shift+3', 'Mod+Shift+4', 'Mod+Shift+5', 'Mod+[', 'Mod+]'],
  other: ['Alt+F4', 'Alt+Tab', 'Alt+Shift+Tab', 'Alt+Space', 'Mod+Alt+Delete', 'Mod+Escape', 'Mod+Shift+Escape', 'Alt+ArrowLeft', 'Alt+ArrowRight'],
};
/** A browser tab cannot take these (tabs, windows, address bar, history, zoom, find, print, save, devtools, reload). */
const BROWSER: Record<KeyPlatform, string[]> = {
  mac: [
    'Mod+T', 'Mod+W', 'Mod+N', 'Mod+Shift+N', 'Mod+Shift+T', 'Mod+Shift+W', 'Mod+L', 'Mod+R', 'Mod+Shift+R', 'Mod+F', 'Mod+G',
    'Mod+Shift+G', 'Mod+P', 'Mod+S', 'Mod+D', 'Mod+O', 'Mod+Y', 'Mod+Shift+J', 'Mod+Shift+B', 'Mod+Shift+Delete', 'Mod+=',
    'Mod+-', 'Mod+0', 'Mod+[', 'Mod+]', 'Mod+ArrowLeft', 'Mod+ArrowRight', 'Mod+Alt+I', 'Mod+Alt+J', 'Mod+Alt+C', 'Mod+Alt+U',
    'Mod+Shift+[', 'Mod+Shift+]', 'Mod+Shift+F', 'Mod+,', ...range('Mod+', 1, 9),
  ],
  other: [
    'Mod+T', 'Mod+W', 'Mod+N', 'Mod+Shift+N', 'Mod+Shift+T', 'Mod+Shift+W', 'Mod+Shift+Q', 'Mod+L', 'Mod+R', 'Mod+Shift+R',
    'Mod+F', 'Mod+G', 'Mod+Shift+G', 'Mod+P', 'Mod+S', 'Mod+D', 'Mod+O', 'Mod+H', 'Mod+J', 'Mod+U', 'Mod+E', 'Mod+Shift+I',
    'Mod+Shift+J', 'Mod+Shift+C', 'Mod+Shift+B', 'Mod+Shift+Delete', 'Mod+=', 'Mod+-', 'Mod+0', 'Mod+PageUp', 'Mod+PageDown',
    'Alt+ArrowLeft', 'Alt+ArrowRight', 'Alt+Home', 'Alt+D', 'Alt+F', 'Alt+E', ...range('Mod+', 1, 9), ...range('Alt+', 1, 9),
    'F1', 'F3', 'F5', 'F6', 'F7', 'F11', 'F12', 'Mod+F5', 'Shift+F5', 'Shift+F3',
  ],
};
/** The shortcuts the surface keeps for itself, which a command may not take. */
export function reservedChords(env: ShortcutEnv): ReadonlySet<string> {
  return new Set([...EVERYWHERE, ...OS[env.keys], ...(env.web ? BROWSER[env.keys] : [])]);
}

export type Bindings = Readonly<Record<CommandId, string | null>>;
export type BindingCheck =
  | { ok: true }
  | { ok: false; reason: 'invalid' }
  | { ok: false; reason: 'reserved' }
  | { ok: false; reason: 'conflict'; with: CommandId };

/** Whether `command` may take `chord` given the other bindings and the surface (the remap UI's collision check). */
export function checkBinding(bindings: Bindings, command: CommandId, chord: string | null, env: ShortcutEnv): BindingCheck {
  const c = normalizeChord(chord);
  if (c === null) return { ok: false, reason: 'invalid' };
  if (reservedChords(env).has(c)) return { ok: false, reason: 'reserved' };
  const holder = commandFor(bindings, c);
  const other = holder === command ? COMMAND_IDS.find((id) => id !== command && bindings[id] === c) : holder;
  return other === undefined ? { ok: true } : { ok: false, reason: 'conflict', with: other };
}

function isCommandId(k: string): k is CommandId {
  return (COMMAND_IDS as readonly string[]).includes(k);
}

/**
 * Effective bindings: the defaults with the user's stored remaps over them. A stored value that is malformed, reserved
 * on this surface or already taken is ignored (the command keeps its default if that is still free, else none);
 * unknown command ids are dropped; the palette cannot be left without one. A default the surface keeps for itself is dropped too
 * (P22.02: `Mod+,` in a browser on a Mac).
 */
export function resolveBindings(stored: unknown, env: ShortcutEnv): Bindings {
  const reserved = reservedChords(env);
  const remaps = new Map<CommandId, string | null>();
  if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
    for (const [k, v] of Object.entries(stored as Record<string, unknown>)) {
      if (!isCommandId(k)) continue;
      if (v === null) {
        // the palette always keeps a shortcut (it is the keyboard way to every command, the remap dialog included)
        if (k !== 'palette.open') remaps.set(k, null);
      }
      else {
        const c = normalizeChord(v);
        if (c !== null && !reserved.has(c)) remaps.set(k, c);
      }
    }
  }
  const out = {} as Record<CommandId, string | null>;
  const taken = new Set<string>();
  // remaps claim their chord first (the user's choice wins over a default)
  for (const id of COMMAND_IDS) {
    const r = remaps.get(id);
    if (r !== undefined && r !== null && !taken.has(r)) {
      out[id] = r;
      taken.add(r);
    }
  }
  for (const id of COMMAND_IDS) {
    if (id in out) continue;
    if (remaps.get(id) === null) {
      out[id] = null;
      continue;
    }
    const d = DEFAULT_BINDINGS[id];
    out[id] = d !== null && !taken.has(d) && !reserved.has(d) ? d : null;
    if (out[id] !== null) taken.add(d as string);
  }
  return out;
}

/** What to store: only the commands whose binding differs from the default on this surface. */
export function remapsToStore(bindings: Bindings, env: ShortcutEnv): Partial<Record<CommandId, string | null>> {
  const defaults = resolveBindings(null, env);
  const out: Partial<Record<CommandId, string | null>> = {};
  for (const id of COMMAND_IDS) if (bindings[id] !== defaults[id]) out[id] = bindings[id];
  return out;
}

/** The command `chord` runs, if any: the one bound to it, else the one it is a second key of. */
export function commandFor(bindings: Bindings, chord: string): CommandId | undefined {
  const alias = ALIASES[chord];
  return COMMAND_IDS.find((id) => bindings[id] === chord) ?? (alias !== undefined && bindings[alias] !== null ? alias : undefined);
}

/** The fixed second key of `command`, when it works now and is not its shortcut already. */
export function aliasOf(bindings: Bindings, command: CommandId): string | null {
  return Object.keys(ALIASES).find((k) => ALIASES[k] === command && bindings[command] !== k && commandFor(bindings, k) === command) ?? null;
}

export interface TargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  type?: string;
  getAttribute?(name: string): string | null;
}

const NON_TEXT_INPUTS = new Set(['checkbox', 'radio', 'button', 'submit', 'reset', 'range', 'color', 'file', 'image']);

/** The focus is in a field that takes typed text (single-key shortcuts then stay off). */
export function isTypingTarget(t: TargetLike | null | undefined): boolean {
  if (!t) return false;
  if (t.isContentEditable) return true;
  const tag = (t.tagName ?? '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') return !NON_TEXT_INPUTS.has((t.type ?? 'text').toLowerCase());
  return t.getAttribute?.('role') === 'textbox' || t.getAttribute?.('role') === 'combobox';
}

/** The commands of views only a decision model fills (ADR-0030). */
const MODEL_COMMANDS: readonly CommandId[] = ['nav.important', 'nav.review'];

/** The commands a server has no use for: not listed among the shortcuts, and their keys are free. `folders`: it keeps the user's folders. */
export const absentCommands = (classification: boolean, folders: boolean): readonly CommandId[] => [...(classification ? [] : MODEL_COMMANDS), ...(folders ? [] : ['folders.new' as const, 'folders.makePermanent' as const, ...PINNED_COMMANDS])];
