// SPDX-License-Identifier: AGPL-3.0-only
// Settings › Reading and writing: what the mail does on this device. All of it is read from the device and saved at once; what
// cannot be saved goes back and says so. The lists follow the Screener as soon as they are read again.
import { useEffect, useState } from 'react';
import { UNDO_SEND_CHOICES, UNDO_SEND_SETTING, undoSendSeconds } from '../../composer/undoSend';
import { useT } from '../../i18n/I18nProvider';
import type { MailStoreCaller } from '../../store/mailbox';
import { ShortcutSettings } from '../commands/ShortcutSettings';
import type { CommandId } from '../commands/shortcuts';
import { useShortcutBindings } from '../commands/useShortcutBindings';
import type { WorkspaceCommands } from '../commands/useWorkspaceCommands';
import { MARK_READ_PREFERENCES, MARK_READ_SETTING, type MarkReadPreference, markReadPreference } from '../mail/mailActions';
import { Row, SwitchRow } from './parts';

export interface ReadingOptions {
  markRead: boolean;
  screener: boolean;
  /** The keyboard of this surface; omitted = no shortcuts here. */
  commands?: WorkspaceCommands | undefined;
  /** Commands this server has no use for. */
  absent?: readonly CommandId[];
}

export function ReadingSettings({ store, markRead, screener, commands, absent, onChanged }: ReadingOptions & { store: MailStoreCaller; onChanged: (() => void) | undefined }) {
  const t = useT();
  const [choice, setChoice] = useState<MarkReadPreference | null>(null);
  const [on, setOn] = useState<boolean | null>(null);
  const [undo, setUndo] = useState<number | null>(null);
  const [failed, setFailed] = useState<'markRead' | 'screener' | 'undo' | null>(null);
  const [shortcuts, setShortcuts] = useState(false);
  const { env, bindings, change } = useShortcutBindings(store, commands);
  useEffect(() => {
    let live = true;
    store.call('getSetting', MARK_READ_SETTING).then((v) => live && setChoice(markReadPreference(v)), () => undefined);
    store.call('getSetting', UNDO_SEND_SETTING).then((v) => live && setUndo(undoSendSeconds(v)), () => undefined);
    store.call('getScreener').then((v) => live && setOn(v.enabled), () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  const problem = (of: typeof failed) => (failed === of ? t('settings.notSaved') : null);
  const alert = (of: typeof failed) => (failed === of ? <p role="alert" className="settings-problem">{t('settings.notSaved')}</p> : null);
  const chooseMarkRead = (v: MarkReadPreference) => {
    const before = choice;
    setChoice(v);
    setFailed(null);
    store.call('setSetting', MARK_READ_SETTING, v).catch(() => {
      setChoice(before);
      setFailed('markRead');
    });
  };
  const chooseUndo = (seconds: number) => {
    const before = undo;
    setUndo(seconds);
    setFailed(null);
    store.call('setSetting', UNDO_SEND_SETTING, seconds).catch(() => {
      setUndo(before);
      setFailed('undo');
    });
  };
  const turn = (next: boolean) => {
    setOn(next);
    setFailed(null);
    store.call('setScreener', next).then((v) => {
      setOn(v.enabled);
      onChanged?.();
    }, () => {
      setOn(!next);
      setFailed('screener');
    });
  };
  return (
    <div className="settings-page-body" data-section="reading">
      <section className="settings-group" aria-labelledby="settings-reading-title">
        <h2 id="settings-reading-title">{t('settings.group.reading')}</h2>
        {markRead && choice !== null ? (
          <Row title={t('mail.markRead.label')} htmlFor="mark-read-preference" after={alert('markRead')}>
            <select id="mark-read-preference" className="input" value={choice} onChange={(e) => chooseMarkRead(markReadPreference(e.currentTarget.value))}>
              {MARK_READ_PREFERENCES.map((p) => <option key={p} value={p}>{t(`mail.markRead.${p}`)}</option>)}
            </select>
          </Row>
        ) : null}
        {screener && on !== null ? (
          <SwitchRow id="screener-enabled" label={t('mail.screener.setting')} hint={t('mail.screener.settingHint')} on={on} onChange={turn} problem={problem('screener')} />
        ) : null}
      </section>
      <section className="settings-group" aria-labelledby="settings-writing-title">
        <h2 id="settings-writing-title">{t('commands.shortcuts.group.writing')}</h2>
        {undo !== null ? (
          <Row title={t('mail.compose.undoWindow')} hint={t('settings.undo.hint')} htmlFor="settings-undo-send" hintId="settings-undo-send-hint" after={alert('undo')}>
            <select id="settings-undo-send" className="input" aria-describedby="settings-undo-send-hint" value={undo} onChange={(e) => chooseUndo(undoSendSeconds(Number(e.currentTarget.value)))}>
              {[...new Set([...UNDO_SEND_CHOICES, undo])].sort((a, b) => a - b).map((s) => <option key={s} value={s}>{t('mail.compose.undoWindowOption', { seconds: s })}</option>)}
            </select>
          </Row>
        ) : null}
        {commands ? (
          <Row title={t('commands.cmd.shortcuts')} hint={t('commands.shortcuts.hint')}>
            <button type="button" className="btn btn-secondary" data-action="shortcuts" onClick={() => setShortcuts(true)}>{t('settings.shortcuts.change')}</button>
          </Row>
        ) : null}
      </section>
      {shortcuts ? <ShortcutSettings bindings={bindings} env={env} {...(absent ? { absent } : {})} onChange={change} onClose={() => setShortcuts(false)} /> : null}
    </div>
  );
}
