// SPDX-License-Identifier: AGPL-3.0-only
// The command layer of the mail workspace (P12.03, UX-06): one place that turns key presses, palette choices and row
// swipes into the same commands.
//   - Bindings: defaults with the user's remaps (device setting SHORTCUTS_SETTING) resolved for the surface; a remap
//     made in the shortcut dialog is stored at once (only the differences from the defaults).
//   - Keys: a document keydown listener maps the chord to a command and runs it when the command is available now;
//     single-key chords stay off while the focus is in a text field or on its way to one (P22.15), and every key goes to the palette or the shortcut
//     dialog while one is open; any other open modal dialog (aria-modal, e.g. the reminder picker or the app lock)
//     keeps every key too, so a shortcut never moves the focus out of its trap (P17.16).
//   - Send in the composer (P21.10) is taken before the focused field or the rich editor sees the key, and only there. Any
//     other key the editor handles itself (`defaultPrevented`) is the editor's.
//   - Palette: the available commands plus one "Switch to <mailbox>" entry per active mailbox and one "Go to <folder>" per folder of the user (P26.03); entries carry the
//     other language's label as a keyword, so either word finds them.
//   - Gestures: swipe handlers for the inbox list (gestures.ts); a swipe runs its command on that row only.
// The workspace passes the commands available right now as `handlers`; a missing handler is an unavailable command
// (no shortcut effect, no palette entry).
import { type MouseEvent, type PointerEvent, type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { type Locale, translate } from '../../i18n';
import { useLocale, useT } from '../../i18n/I18nProvider';
import type { IconShape } from '../../design/Icon';
import type { DevicePlatform } from '../../platform/adapter';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import { CommandPalette } from './CommandPalette';
import { GESTURES, type PointerTrack, detectSwipe } from './gestures';
import type { PaletteCommand } from './palette';
import { ShortcutSettings, commandLabel } from './ShortcutSettings';
import {
  COMMAND_IDS, type CommandId, chordFromEvent, commandFor, formatChord, isSingleKey, isTypingTarget, PINNED_COMMANDS,
} from './shortcuts';
import { useShortcutBindings } from './useShortcutBindings';

export interface WorkspaceCommands {
  /** The device platform (PlatformAdapter.devicePlatform()): Cmd on macOS/iOS, Ctrl elsewhere. */
  device: DevicePlatform;
  /** Runs in a browser tab (browser shortcuts are reserved); default: device === 'web'. */
  web?: boolean;
  /** Snoozes the target messages (P12.04 supplies it); omitted = no snooze command. */
  onSnooze?(messages: readonly StoredMessage[]): void;
}

export interface CommandContext {
  store: MailStoreCaller;
  config: WorkspaceCommands | undefined;
  /** Commands available right now (palette.open and shortcuts.open are the layer's own). */
  handlers: Partial<Record<CommandId, () => void>>;
  /** P22.15: a text field is about to take the focus: a single key is text on its way there, not a command. */
  typingSoon?(): boolean;
  /** Commands this server has no use for (ADR-0030): also not listed among the shortcuts, and their keys are free. */
  absent?: readonly CommandId[];
  /** Active mailboxes for "Switch to …" (only offered with more than one). */
  accounts: readonly { accountId: string; label: string }[];
  onAccount(accountId: string): void;
  /** P26.03: the user's own folders for "Go to …", with the command of a pinned one. */
  folders: readonly { folderId: string; name: string; icon: IconShape; command?: CommandId | undefined }[];
  onFolder(folderId: string): void;
  /** P22.02: the palette searches the mail for a text that is no command; null = nothing to search for in it. */
  onSearch?: ((text: string) => (() => void) | null) | undefined;
  /** A swipe on a row: the gesture's command on that message only. */
  onGesture(command: CommandId, messageId: string): void;
}

export interface GestureHandlers {
  onPointerDown?(e: PointerEvent<HTMLElement>): void;
  onPointerUp?(e: PointerEvent<HTMLElement>): void;
  onPointerCancel?(): void;
  onClickCapture?(e: MouseEvent<HTMLElement>): void;
}

/** A modal dialog or a menu is open somewhere on the page: it owns the keyboard, the workspace gets no shortcut. */
function modalOpen(): boolean {
  return document.querySelector('[aria-modal="true"], [data-menu-open]') !== null;
}

const OTHER: Record<Locale, Locale> = { en: 'tr', tr: 'en' };

export function useWorkspaceCommands({ store, config, handlers, typingSoon, absent, accounts, onAccount, folders, onFolder, onSearch, onGesture }: CommandContext): {
  overlay: ReactNode; gestures: GestureHandlers; openPalette: (() => void) | null; keysOf(command: CommandId): string | undefined;
} {
  const t = useT();
  const locale = useLocale();
  const { env, bindings, change: changeBindings } = useShortcutBindings(store, config);
  const [overlay, setOverlay] = useState<'palette' | 'shortcuts' | null>(null);
  const enabled = config !== undefined;

  const all = useMemo<Partial<Record<CommandId, () => void>>>(() => ({
    ...handlers,
    'palette.open': () => setOverlay('palette'),
    'shortcuts.open': () => setOverlay('shortcuts'),
  }), [handlers]);
  const latest = useRef(all);
  const soon = useRef(typingSoon);
  useEffect(() => {
    latest.current = all;
    soon.current = typingSoon;
  });

  useEffect(() => {
    if (!enabled || overlay !== null) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || modalOpen()) return;
      const chord = chordFromEvent(e, env.keys);
      if (chord === null) return;
      if (isSingleKey(chord) && (isTypingTarget(e.target as HTMLElement | null) || soon.current?.())) return;
      const command = commandFor(bindings, chord);
      const run = command === undefined || command === 'compose.send' ? undefined : latest.current[command];
      if (!run) return;
      e.preventDefault();
      run();
    };
    const onSendKey = (e: KeyboardEvent) => {
      const at = e.target instanceof HTMLElement ? e.target : null;
      const run = latest.current['compose.send'];
      if (!run || !at?.closest('form.composer') || modalOpen()) return;
      const chord = chordFromEvent(e, env.keys);
      if (chord === null || commandFor(bindings, chord) !== 'compose.send' || (isSingleKey(chord) && isTypingTarget(at))) return;
      e.preventDefault();
      e.stopPropagation();
      run();
    };
    document.addEventListener('keydown', onSendKey, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onSendKey, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [enabled, overlay, bindings, env.keys]);

  const commands = useMemo<PaletteCommand[]>(() => {
    if (overlay !== 'palette') return [];
    const out: PaletteCommand[] = [];
    for (const id of COMMAND_IDS) {
      const run = all[id];
      if (!run || id === 'palette.open' || (PINNED_COMMANDS as readonly CommandId[]).includes(id)) continue; // a pinned folder is there by its name
      out.push({ key: id, command: id, label: commandLabel(t, id), keywords: [commandLabel((key, params) => translate(OTHER[locale], key, params), id)], run });
    }
    for (const { folderId, name, icon, command } of folders) {
      out.push({
        key: `folder:${folderId}`, ...(command ? { command } : {}), icon, label: t('commands.cmd.folder', { folder: name }),
        keywords: [translate(OTHER[locale], 'commands.cmd.folder', { folder: name })], run: () => onFolder(folderId),
      });
    }
    if (accounts.length > 1) {
      for (const a of accounts) {
        out.push({
          key: `account:${a.accountId}`, label: t('commands.cmd.account', { account: a.label }),
          keywords: [translate(OTHER[locale], 'commands.cmd.account', { account: a.label })], run: () => onAccount(a.accountId),
        });
      }
    }
    return out;
  }, [overlay, all, accounts, onAccount, folders, onFolder, t, locale]);

  const track = useRef<(PointerTrack & { id: string; row: HTMLElement }) | null>(null);
  const swiped = useRef(false);
  const gestures = useMemo<GestureHandlers>(() => (!enabled ? {} : {
    onPointerDown: (e) => {
      // a new gesture starts: touch fires no click after a long drag, so a stale swipe flag must not swallow this tap
      swiped.current = false;
      // the box of a row lies over its avatar: a finger that starts there swipes the same row (P22.20)
      const at = e.target as Element;
      const row = (at.closest('.inbox-select-hit')?.parentElement?.querySelector<HTMLElement>('.inbox-row[data-message-id]')) ?? at.closest<HTMLElement>('.inbox-row[data-message-id]');
      track.current = row ? { x: e.clientX, y: e.clientY, t: e.timeStamp, pointerType: e.pointerType, id: row.dataset.messageId ?? '', row } : null;
    },
    onPointerUp: (e) => {
      const s = track.current;
      track.current = null;
      if (!s) return;
      const rtl = getComputedStyle(s.row).direction === 'rtl';
      const swipe = detectSwipe(s, { x: e.clientX, y: e.clientY, t: e.timeStamp }, s.row.getBoundingClientRect().width, rtl);
      if (swipe === null) return;
      swiped.current = true;
      onGesture(GESTURES[swipe], s.id);
    },
    onPointerCancel: () => {
      track.current = null;
    },
    onClickCapture: (e) => {
      // the click that ends a swipe does not also open the row
      if (!swiped.current) return;
      swiped.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  }), [enabled, onGesture]);

  const node = !enabled ? null : overlay === 'palette' ? (
    <CommandPalette commands={commands} bindings={bindings} keys={env.keys} onClose={() => setOverlay(null)} onSearch={onSearch} />
  ) : overlay === 'shortcuts' ? (
    <ShortcutSettings bindings={bindings} env={env} {...(absent ? { absent } : {})} onChange={changeBindings} onClose={() => setOverlay(null)} />
  ) : null;
  /** The shortcut of a command as text, for the tooltip of its button. */
  const keysOf = (command: CommandId) => {
    const chord = enabled ? bindings[command] : null;
    return chord === null ? undefined : formatChord(chord, env.keys);
  };
  return { overlay: node, gestures, openPalette: enabled ? all['palette.open'] ?? null : null, keysOf };
}
