// SPDX-License-Identifier: AGPL-3.0-only
// Custom smart boxes screen (P10.05, UX-07; docs/product/smart-boxes.md, docs/product/ux.md, ADR-0019):
//   - create from natural language: a name and a description in the user's own words (one semantic label);
//   - preview on existing mail: the backend's scored matches (IDs only, I-06) resolved against this device's store,
//     with the coverage of the scoring (partial while the model is still scoring) — "Check again" asks again;
//   - explanation: what the box shows and, per matching message, the model's score as an estimate, never a certainty;
//   - clarification: a description that matches none or all of the scored mail asks the user to rephrase, with
//     localized examples;
//   - correction: the description and name can be changed (a new box version; stale edits reload);
//   - explicit confirmation turns the draft into a saved box; delete removes the box, never mail;
//   - drag reorder, with Move up / Move down buttons as the keyboard alternative; the order is a local setting.
// Network goes through the `SmartBoxSource` (src/sync/smartBoxes.ts), data through the store (I-11). Nothing here
// moves, deletes or flags mail at the provider (I-07).
import { type FormEvent, useCallback, useEffect, useId, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { SmartBoxPreview } from '../../generated/api';
import type { StoredMessage } from '../../store/localStore';
import type { MailStoreCaller } from '../../store/mailbox';
import {
  BOX_ORDER_SETTING, type BoxInput, DESCRIPTION_MAX, NAME_MAX, checkBoxInput, moveBox, orderBoxes, readBoxOrder,
} from '../../store/smartBoxes';
import type { BoxFailure, SmartBoxSource, SmartBoxView } from '../../sync/smartBoxes';

const failureKind = (e: unknown): BoxFailure => {
  const kind = (e as { kind?: unknown } | null)?.kind;
  return kind === 'label_unusable' || kind === 'invalid' || kind === 'stale' || kind === 'gone' ? kind : 'failed';
};

export type BoxNotice = { kind: 'created' | 'confirmed' | 'edited' | 'deleted' } | { kind: BoxFailure };

export interface SmartBoxesProps {
  source: SmartBoxSource;
  store: MailStoreCaller;
}

type Mode = { kind: 'list' } | { kind: 'create' } | { kind: 'edit'; box: SmartBoxView };

/** Preview state of the open box: the backend's answer and the matching messages found on this device. */
interface Shown {
  boxId: string;
  preview: SmartBoxPreview | null;
  failed: boolean;
  messages: ReadonlyMap<string, StoredMessage | null>;
}

export function SmartBoxes({ source, store }: SmartBoxesProps) {
  const t = useT();
  const [boxes, setBoxes] = useState<SmartBoxView[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [mode, setMode] = useState<Mode>({ kind: 'list' });
  const [openId, setOpenId] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<BoxNotice | null>(null);
  const dragged = useRef<string | null>(null);
  const previewRun = useRef(0);

  const load = useCallback(async () => {
    try {
      const [list, order] = await Promise.all([source.list(), store.call('getSetting', BOX_ORDER_SETTING)]);
      const ordered = orderBoxes(list, readBoxOrder(order));
      setLoadFailed(false);
      setBoxes(ordered);
      return ordered;
    } catch {
      setLoadFailed(true);
      return null;
    }
  }, [source, store]);

  useEffect(() => {
    let live = true;
    Promise.all([source.list(), store.call('getSetting', BOX_ORDER_SETTING)]).then(([list, order]) => {
      if (live) setBoxes(orderBoxes(list, readBoxOrder(order)));
    }, () => live && setLoadFailed(true));
    return () => {
      live = false;
    };
  }, [source, store]);

  const showPreview = useCallback(async (boxId: string) => {
    const run = ++previewRun.current;
    setShown((s) => (s?.boxId === boxId ? s : { boxId, preview: null, failed: false, messages: new Map() }));
    try {
      const preview = await source.preview(boxId);
      const found = await Promise.all(preview.matches.map((m) => store.call('getMessage', m.message_id).catch(() => null)));
      if (run !== previewRun.current) return;
      setShown({ boxId, preview, failed: false, messages: new Map(preview.matches.map((m, i) => [m.message_id, found[i] ?? null])) });
    } catch {
      if (run === previewRun.current) setShown({ boxId, preview: null, failed: true, messages: new Map() });
    }
  }, [source, store]);

  const open = (box: SmartBoxView) => {
    setOpenId(box.id);
    setMode({ kind: 'list' });
    void showPreview(box.id);
  };

  const replace = (box: SmartBoxView) => setBoxes((list) => (list ?? []).map((b) => (b.id === box.id ? box : b)));

  /** A refused request: says which; a stale or vanished box reloads the list. */
  const refused = async (e: unknown) => {
    const kind = failureKind(e);
    setNotice({ kind });
    if (kind === 'stale' || kind === 'gone') {
      const list = await load();
      if (kind === 'gone' || !list?.some((b) => b.id === openId)) {
        setOpenId(null);
        setShown(null);
        setMode({ kind: 'list' });
      } else {
        const fresh = list.find((b) => b.id === openId);
        if (fresh && mode.kind === 'edit') setMode({ kind: 'edit', box: fresh });
      }
    }
  };

  const submit = async (input: BoxInput) => {
    setBusy(true);
    try {
      if (mode.kind === 'edit') {
        const box = await source.edit(mode.box, input);
        replace(box);
        setNotice({ kind: 'edited' });
        setMode({ kind: 'list' });
        setOpenId(box.id);
        void showPreview(box.id);
      } else {
        const box = await source.create(input);
        setBoxes((list) => [...(list ?? []), box]);
        setNotice({ kind: 'created' });
        setMode({ kind: 'list' });
        setOpenId(box.id);
        void showPreview(box.id);
      }
    } catch (e) {
      await refused(e);
    } finally {
      setBusy(false);
    }
  };

  const confirm = async (box: SmartBoxView) => {
    setBusy(true);
    try {
      replace(await source.confirm(box));
      setNotice({ kind: 'confirmed' });
      void showPreview(box.id);
    } catch (e) {
      await refused(e);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (box: SmartBoxView) => {
    setBusy(true);
    try {
      await source.remove(box);
      const rest = (boxes ?? []).filter((b) => b.id !== box.id);
      setBoxes(rest);
      void store.call('setSetting', BOX_ORDER_SETTING, rest.map((b) => b.id)).catch(() => undefined);
      setOpenId(null);
      setShown(null);
      setNotice({ kind: 'deleted' });
    } catch (e) {
      await refused(e);
    } finally {
      setBusy(false);
    }
  };

  const reorder = (id: string, to: number) => {
    if (!boxes) return;
    const ids = moveBox(boxes.map((b) => b.id), id, to);
    setBoxes(orderBoxes(boxes, ids));
    void store.call('setSetting', BOX_ORDER_SETTING, ids).catch(() => undefined);
  };

  const openBox = boxes?.find((b) => b.id === openId) ?? null;

  return (
    <section className="smart-boxes" aria-labelledby="smart-boxes-title" data-boxes={boxes === null ? 'loading' : 'ready'}>
      <header className="pane-header">
        <h2 id="smart-boxes-title" className="pane-title">{t('boxes.title')}</h2>
        <span className="spacer" />
        <button type="button" className="btn btn-primary" data-action="box-new" disabled={busy || mode.kind !== 'list'}
          onClick={() => setMode({ kind: 'create' })}>{t('boxes.new')}</button>
      </header>
      <p className="box-text boxes-intro">{t('boxes.intro')}</p>
      {notice ? (
        <div className="notice" data-box-notice={notice.kind}>
          <p role="status" className="notice-text">{t(`boxes.notice.${notice.kind}`, { example: t('boxes.example.1') })}</p>
          <button type="button" className="btn btn-quiet" data-action="box-dismiss" onClick={() => setNotice(null)}>{t('boxes.notice.dismiss')}</button>
        </div>
      ) : null}
      {mode.kind !== 'list' ? (
        <BoxForm key={mode.kind === 'edit' ? `${mode.box.id}:${mode.box.version}` : 'new'} editing={mode.kind === 'edit' ? mode.box : null}
          busy={busy} onSubmit={(input) => void submit(input)} onCancel={() => setMode({ kind: 'list' })} />
      ) : null}
      {loadFailed ? (
        <p className="box-text" data-boxes-state="failed">
          {t('boxes.loadFailed')}{' '}
          <button type="button" className="btn btn-link" data-action="box-retry" onClick={() => void load()}>{t('boxes.retry')}</button>
        </p>
      ) : boxes === null ? (
        <p className="box-text" data-boxes-state="loading">{t('boxes.loading')}</p>
      ) : boxes.length === 0 ? (
        <p className="box-text" data-boxes-state="empty">{t('boxes.empty')}</p>
      ) : (
        <>
          <p className="box-text" id="box-order-hint">{t('boxes.order.hint')}</p>
          <ol className="box-list" aria-label={t('boxes.order.label')} aria-describedby="box-order-hint">
            {boxes.map((box, i) => (
              <li key={box.id} className="box-item" data-box-id={box.id} data-status={box.status} draggable
                onDragStart={(e) => {
                  dragged.current = box.id;
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', box.id);
                }}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const id = dragged.current ?? e.dataTransfer.getData('text/plain');
                  dragged.current = null;
                  if (id && id !== box.id) reorder(id, i);
                }}
                onDragEnd={() => {
                  dragged.current = null;
                }}>
                <button type="button" className="box-open" data-action="box-open" data-box-id={box.id}
                  aria-current={box.id === openId} onClick={() => open(box)}>
                  <span className="box-name" dir="auto">{box.name}</span>
                  <span className="box-status">{t(`boxes.status.${box.status}`)}</span>
                </button>
                <button type="button" className="btn btn-quiet" data-action="box-up" data-box-id={box.id} disabled={i === 0}
                  aria-label={t('boxes.order.upLabel', { name: box.name })} onClick={() => reorder(box.id, i - 1)}>{t('boxes.order.up')}</button>
                <button type="button" className="btn btn-quiet" data-action="box-down" data-box-id={box.id} disabled={i === boxes.length - 1}
                  aria-label={t('boxes.order.downLabel', { name: box.name })} onClick={() => reorder(box.id, i + 1)}>{t('boxes.order.down')}</button>
              </li>
            ))}
          </ol>
        </>
      )}
      {openBox && shown?.boxId === openBox.id && mode.kind === 'list' ? (
        <BoxPreviewPanel box={openBox} preview={shown.preview} failed={shown.failed} messages={shown.messages} busy={busy}
          onRefresh={() => void showPreview(openBox.id)} onConfirm={() => void confirm(openBox)}
          onEdit={() => setMode({ kind: 'edit', box: openBox })} onDelete={() => void remove(openBox)}
          onClose={() => {
            setOpenId(null);
            setShown(null);
          }} />
      ) : null}
    </section>
  );
}

export interface BoxFormProps {
  /** The box being corrected; null = a new box. */
  editing: SmartBoxView | null;
  busy: boolean;
  onSubmit(input: BoxInput): void;
  onCancel(): void;
}

export function BoxForm({ editing, busy, onSubmit, onCancel }: BoxFormProps) {
  const t = useT();
  const id = useId();
  const [name, setName] = useState(editing?.name ?? '');
  const [description, setDescription] = useState(editing?.labels[0]?.label ?? '');
  const [tried, setTried] = useState(false);
  const problems = checkBoxInput({ name, description });
  const shownProblems = tried ? problems : [];
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTried(true);
    if (problems.length === 0) onSubmit({ name, description });
  };
  const nameProblem = shownProblems.find((p) => p.startsWith('name_'));
  const descriptionProblem = shownProblems.find((p) => p.startsWith('description_'));
  return (
    <form className="box-form" data-box-form={editing ? 'edit' : 'create'} onSubmit={submit} noValidate>
      <h3>{editing ? t('boxes.form.editTitle') : t('boxes.form.createTitle')}</h3>
      <label htmlFor={`${id}-name`}>{t('boxes.form.name')}</label>
      <input id={`${id}-name`} className="input" name="box-name" value={name} dir="auto" autoComplete="off" disabled={busy}
        aria-invalid={nameProblem !== undefined} aria-describedby={nameProblem ? `${id}-name-problem` : undefined}
        onChange={(e) => setName(e.currentTarget.value)} />
      {nameProblem ? (
        <p className="settings-problem" id={`${id}-name-problem`} data-problem={nameProblem}>
          {t(`boxes.form.problem.${nameProblem}`, { max: NAME_MAX })}
        </p>
      ) : null}
      <label htmlFor={`${id}-description`}>{t('boxes.form.description')}</label>
      <textarea id={`${id}-description`} className="input" name="box-description" value={description} dir="auto" rows={3} disabled={busy}
        aria-invalid={descriptionProblem !== undefined} aria-describedby={`${id}-hint${descriptionProblem ? ` ${id}-description-problem` : ''}`}
        onChange={(e) => setDescription(e.currentTarget.value)} />
      <p className="field-hint" id={`${id}-hint`}>{t('boxes.form.descriptionHint', { example: t('boxes.example.1') })}</p>
      {descriptionProblem ? (
        <p className="settings-problem" id={`${id}-description-problem`} data-problem={descriptionProblem}>
          {t(`boxes.form.problem.${descriptionProblem}`, { max: DESCRIPTION_MAX })}
        </p>
      ) : null}
      <div className="page-actions">
        <button type="submit" className="btn btn-primary" data-action="box-submit" disabled={busy}>
          {editing ? t('boxes.form.submitEdit') : t('boxes.form.submitCreate')}
        </button>
        <button type="button" className="btn btn-quiet" data-action="box-cancel" disabled={busy} onClick={onCancel}>{t('boxes.form.cancel')}</button>
      </div>
    </form>
  );
}

export interface BoxPreviewPanelProps {
  box: SmartBoxView;
  /** null while loading or after a failure. */
  preview: SmartBoxPreview | null;
  failed: boolean;
  /** Matching message IDs → the message on this device (null = not synced here yet). */
  messages: ReadonlyMap<string, StoredMessage | null>;
  busy: boolean;
  onRefresh(): void;
  onConfirm(): void;
  onEdit(): void;
  onDelete(): void;
  onClose(): void;
}

const percent = (score: number) => Math.round(Math.min(1, Math.max(0, score)) * 100);

export function BoxPreviewPanel({ box, preview, failed, messages, busy, onRefresh, onConfirm, onEdit, onDelete, onClose }: BoxPreviewPanelProps) {
  const t = useT();
  const [why, setWhy] = useState<string | null>(null);
  const [first, ...more] = box.labels;
  const coverage = preview?.coverage;
  return (
    <section className="box-preview" aria-labelledby="box-preview-title" data-box-id={box.id} data-status={box.status}
      data-coverage={coverage ? (coverage.complete ? 'complete' : 'partial') : 'none'}>
      <header className="pane-header">
        <h3 id="box-preview-title" className="pane-title" dir="auto">{t('boxes.preview.title', { name: box.name })}</h3>
        <span className="box-status">{t(`boxes.status.${box.status}`)}</span>
        <span className="spacer" />
        <button type="button" className="btn btn-quiet" data-action="box-close" onClick={onClose}>{t('boxes.close')}</button>
      </header>
      <p className="box-text" data-box-explain>{t('boxes.explain', { description: first?.label ?? '' })}</p>
      {more.length > 0 ? (
        <p className="box-text" data-box-explain-more>{t('boxes.explainMore', { labels: more.map((l) => l.label).join(' · ') })}</p>
      ) : null}
      {failed ? (
        <p className="box-text" data-box-preview="failed">{t('boxes.previewFailed')}</p>
      ) : preview === null || coverage === undefined ? (
        <p className="box-text" data-box-preview="loading">{t('boxes.previewLoading')}</p>
      ) : (
        <>
          <p className="box-text" data-box-coverage={coverage.complete ? 'complete' : 'partial'}>
            {coverage.candidates === 0 ? t('boxes.coverage.none')
              : coverage.complete ? t('boxes.coverage.complete', { total: coverage.candidates })
                : t('boxes.coverage.partial', { scored: coverage.scored, total: coverage.candidates })}
          </p>
          {coverage.window_complete ? null : <p className="box-text" data-box-window="incomplete">{t('boxes.coverage.window')}</p>}
          {preview.clarification ? (
            <div className="notice box-clarify" data-tone="warning" data-box-clarify={preview.clarification} role="note">
              <p>{t(`boxes.clarify.${preview.clarification}`)}</p>
              <ul>
                <li dir="auto">{t('boxes.example.1')}</li>
                <li dir="auto">{t('boxes.example.2')}</li>
                <li dir="auto">{t('boxes.example.3')}</li>
              </ul>
              <button type="button" className="btn btn-secondary" data-action="box-rephrase" disabled={busy} onClick={onEdit}>{t('boxes.clarify.rephrase')}</button>
            </div>
          ) : null}
          <h4>{t('boxes.matches.title')}</h4>
          {preview.matches.length === 0 ? (
            <p className="box-text" data-box-matches="none">{coverage.complete ? t('boxes.matches.none') : t('boxes.matches.noneYet')}</p>
          ) : (
            <ul className="box-list">
              {preview.matches.map((m) => {
                const msg = messages.get(m.message_id) ?? null;
                return (
                  <li key={m.message_id} className="box-item box-match" data-message-id={m.message_id}>
                    {msg ? (
                      <>
                        <span className="inbox-sender" dir="auto">{msg.envelope?.sender || t('mail.message.noSender')}</span>
                        <span className="inbox-subject" dir="auto">{msg.envelope?.subject || t('mail.message.noSubject')}</span>
                      </>
                    ) : (
                      <span className="inbox-subject">{t('boxes.matches.notLocal')}</span>
                    )}
                    <button type="button" className="btn btn-link" data-action="box-why" data-message-id={m.message_id} aria-expanded={why === m.message_id}
                      onClick={() => setWhy(why === m.message_id ? null : m.message_id)}>{t('boxes.why.open')}</button>
                    {why === m.message_id ? (
                      <p className="box-text" data-box-why={m.message_id}>{t('boxes.why.text', { score: percent(m.score) })}</p>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      <div className="page-actions">
        <button type="button" className="btn btn-secondary" data-action="box-refresh" disabled={busy} onClick={onRefresh}>{t('boxes.refresh')}</button>
        {box.status === 'draft' ? (
          <button type="button" className="btn btn-primary" data-action="box-confirm" disabled={busy || preview === null} onClick={onConfirm}>{t('boxes.confirm')}</button>
        ) : null}
        <button type="button" className="btn btn-secondary" data-action="box-edit" disabled={busy} onClick={onEdit}>{t('boxes.edit')}</button>
        <button type="button" className="btn btn-danger" data-action="box-delete" disabled={busy} onClick={onDelete}>{t('boxes.delete')}</button>
      </div>
    </section>
  );
}
