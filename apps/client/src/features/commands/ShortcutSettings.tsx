// SPDX-License-Identifier: AGPL-3.0-only
// Shortcut remapping (P12.03, UX-06; rules in shortcuts.ts). A dialog listing every command with its shortcut:
// "Change" records the next chord (Escape cancels), which is checked against the other bindings and the shortcuts
// the browser/OS keeps before it is saved; a refused chord says why and which command holds it. "Remove" leaves a
// command without a shortcut (it stays in the palette), "Restore default" and "Restore all defaults" undo remaps.
// P22.02: a wide dialog with the commands in three groups.
// Every change is handed to `onChange` with the full bindings; the workspace stores the remaps on the device.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { useT } from '../../i18n/I18nProvider';
import type { MessageKey } from '../../i18n';
import {
  type BindingCheck, type Bindings, aliasOf, COMMAND_IDS, type CommandId, DEFAULT_BINDINGS, type ShortcutEnv, checkBinding, chordFromEvent,
  formatChord, isSingleKey, PINNED_COMMANDS, resolveBindings,
} from './shortcuts';

const COMMAND_LABEL: Readonly<Record<Exclude<CommandId, PinnedCommand>, MessageKey>> = {
  'palette.open': 'commands.cmd.paletteOpen',
  'compose.new': 'commands.cmd.composeNew',
  'compose.send': 'mail.compose.send',
  'search.focus': 'commands.cmd.searchFocus',
  'mail.archive': 'commands.cmd.archive',
  'mail.trash': 'mail.actions.trash',
  'mail.move': 'commands.cmd.move',
  'folders.makePermanent': 'commands.cmd.makePermanent',
  'mail.reply': 'mail.compose.reply',
  'mail.replyAll': 'mail.compose.replyAll',
  'mail.forward': 'mail.compose.forward',
  'mail.star': 'commands.cmd.star',
  'mail.select': 'commands.cmd.select',
  'mail.markRead': 'mail.actions.read',
  'mail.markUnread': 'mail.actions.unread',
  'mail.undo': 'commands.cmd.undo',
  'mail.toggleRead': 'commands.cmd.toggleRead',
  'mail.snooze': 'commands.cmd.snooze',
  'nav.next': 'commands.cmd.next',
  'nav.previous': 'commands.cmd.previous',
  'nav.open': 'commands.cmd.open',
  'nav.back': 'commands.cmd.back',
  'nav.primary': 'commands.cmd.primary',
  'nav.important': 'commands.cmd.important',
  'nav.review': 'commands.cmd.review',
  'nav.all': 'commands.cmd.all',
  'nav.drafts': 'commands.cmd.drafts',
  'settings.open': 'commands.cmd.settings',
  'filter.allAccounts': 'commands.cmd.allAccounts',
  'folders.new': 'folders.new',
  'shortcuts.open': 'commands.cmd.shortcuts',
};

type PinnedCommand = (typeof PINNED_COMMANDS)[number];
const pinnedAt = (c: CommandId) => (PINNED_COMMANDS as readonly CommandId[]).indexOf(c) + 1;
/** How a command is called; `say` translates. */
export function commandLabel(say: (key: MessageKey, params?: Record<string, string | number>) => string, c: CommandId): string {
  const n = pinnedAt(c);
  return n > 0 ? say('commands.cmd.pinned', { n }) : say(COMMAND_LABEL[c as Exclude<CommandId, PinnedCommand>]);
}

type Group = 'navigation' | 'writing' | 'message';
const GROUPS: readonly Group[] = ['navigation', 'writing', 'message'];
const WRITING: readonly CommandId[] = ['compose.new', 'compose.send', 'mail.reply', 'mail.replyAll', 'mail.forward'];
const groupOf = (c: CommandId): Group => (WRITING.includes(c) ? 'writing' : c.startsWith('mail.') || c === 'folders.makePermanent' ? 'message' : 'navigation');

export interface ShortcutSettingsProps {
  bindings: Bindings;
  env: ShortcutEnv;
  /** Commands that do not exist here: not listed, and their keys can be taken. */
  absent?: readonly CommandId[];
  onChange(next: Bindings): void;
  onClose(): void;
}

type Status = { kind: 'saved'; command: CommandId; chord: string | null } | { kind: 'refused'; check: Exclude<BindingCheck, { ok: true }>; chord: string | null };

export function ShortcutSettings({ bindings, env, absent = [], onChange, onClose }: ShortcutSettingsProps) {
  const t = useT();
  const [recording, setRecording] = useState<CommandId | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  // the row that asks for the keys may be a line higher now (P22.47)
  const table = useRef<HTMLTableElement>(null);
  useEffect(() => {
    if (recording !== null) table.current?.querySelector(`[data-shortcut="${recording}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [recording]);
  const keys = env.keys;
  const shown = (chord: string | null) => (chord === null ? t('commands.shortcuts.none') : formatChord(chord, keys));
  const label = (c: CommandId) => commandLabel(t, c);
  const check = (c: CommandId, chord: string | null) =>
    checkBinding({ ...bindings, ...Object.fromEntries(absent.map((a) => [a, null])) }, c, chord, env);

  const defaults = resolveBindings(null, env);
  const listed = GROUPS.map((group) => ({ group, commands: COMMAND_IDS.filter((c) => !absent.includes(c) && groupOf(c) === group) }));
  const first = listed[0]?.commands[0];

  const set = (command: CommandId, chord: string | null) => {
    onChange({ ...bindings, [command]: chord });
    setStatus({ kind: 'saved', command, chord });
  };
  const record = (command: CommandId, e: KeyboardEvent<HTMLButtonElement>) => {
    // Tab leaves the recording button through the dialog's focus trap (P17.07); every other key is the recording
    // button's: nothing reaches the workspace shortcuts or the dialog
    if (e.key === 'Tab') return;
    e.stopPropagation();
    e.preventDefault();
    if (e.key === 'Escape') {
      setRecording(null);
      return;
    }
    const chord = chordFromEvent(e, keys);
    if (chord === null && ['Shift', 'Control', 'Alt', 'Meta', 'AltGraph'].includes(e.key)) return; // still holding modifiers
    const result = check(command, chord);
    setRecording(null);
    if (result.ok) set(command, chord);
    else setStatus({ kind: 'refused', check: result, chord });
  };
  const statusText = (s: Status): string => {
    if (s.kind === 'saved') {
      return s.chord === null ? t('commands.shortcuts.removed', { command: label(s.command) })
        : t('commands.shortcuts.saved', { command: label(s.command), keys: shown(s.chord) });
    }
    const keysText = s.chord === null ? '' : formatChord(s.chord, keys);
    if (s.check.reason === 'reserved') return t('commands.shortcuts.error.reserved', { keys: keysText });
    if (s.check.reason === 'conflict') return t('commands.shortcuts.error.conflict', { keys: keysText, command: label(s.check.with) });
    return t('commands.shortcuts.error.invalid');
  };

  const row = (c: CommandId) => {
    const chord = bindings[c];
    const alias = aliasOf(bindings, c);
    return (
      <tr key={c} data-shortcut={c} data-keys={chord ?? ''}>
        <th scope="row">{label(c)}</th>
        <td>
          {recording === c ? (
            <span role="status">{t('commands.shortcuts.recording')}</span>
          ) : (
            <>
              <kbd className="shortcut-keys" data-single={chord !== null && isSingleKey(chord)}>{shown(chord)}</kbd>
              {alias ? <>{' '}<kbd className="shortcut-keys" data-alias={alias}>{shown(alias)}</kbd></> : null}
            </>
          )}
        </td>
        <td className="shortcut-actions">
          <button type="button" className="btn btn-link" data-action="record" {...(c === first ? { 'data-autofocus': '' } : {})} aria-pressed={recording === c}
            aria-label={t('commands.shortcuts.change', { command: label(c) })}
            onClick={() => {
              setStatus(null);
              setRecording(recording === c ? null : c);
            }}
            onKeyDown={(e) => recording === c && record(c, e)} onBlur={() => recording === c && setRecording(null)}>
            {t('commands.shortcuts.changeShort')}
          </button>
          {/* the palette keeps a shortcut: it is the keyboard way to every other command, this dialog included */}
          {chord !== null && c !== 'palette.open' ? (
            <button type="button" className="btn btn-link" data-action="remove" aria-label={t('commands.shortcuts.remove', { command: label(c) })}
              onClick={() => set(c, null)}>{t('commands.shortcuts.removeShort')}</button>
          ) : null}
          {chord !== defaults[c] ? (
            <button type="button" className="btn btn-link" data-action="reset" aria-label={t('commands.shortcuts.reset', { command: label(c) })}
              onClick={() => {
                const d = DEFAULT_BINDINGS[c];
                const result = d === null ? ({ ok: true } as const) : check(c, d);
                if (result.ok) set(c, d);
                else setStatus({ kind: 'refused', check: result, chord: d });
              }}>{t('commands.shortcuts.resetShort')}</button>
          ) : null}
        </td>
      </tr>
    );
  };

  return (
    <Dialog title={t('commands.shortcuts.title')} onClose={onClose} wide className="shortcut-settings" described={false} actions={
      <>
        <button type="button" className="btn btn-secondary" data-action="reset-all" onClick={() => {
          onChange({ ...defaults });
          setStatus(null);
        }}>{t('commands.shortcuts.resetAll')}</button>
        <button type="button" className="btn btn-primary" data-action="close" onClick={onClose}>{t('commands.shortcuts.close')}</button>
      </>
    }>
      <p className="shortcut-settings-hint">{t('commands.shortcuts.hint')}</p>
      <p className="shortcut-settings-status" role="status" aria-live="polite" data-status={status?.kind ?? 'none'}>{status ? statusText(status) : ''}</p>
      <table ref={table} className="shortcut-settings-table">
        <thead className="visually-hidden">
          <tr>
            <th scope="col">{t('commands.shortcuts.command')}</th>
            <th scope="col">{t('commands.shortcuts.keys')}</th>
            <th scope="col">{t('commands.shortcuts.actions')}</th>
          </tr>
        </thead>
        {listed.map(({ group, commands }) => (
          <tbody key={group}>
            <tr><th scope="rowgroup" colSpan={3} className="shortcut-group">{t(`commands.shortcuts.group.${group}`)}</th></tr>
            {commands.map(row)}
          </tbody>
        ))}
      </table>
    </Dialog>
  );
}
