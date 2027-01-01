// SPDX-License-Identifier: AGPL-3.0-only
// The small dialogs of a folder (P25.07): its name, its look, and the question before it is deleted. A new folder is made in the
// editor of its filter (P25.08, FilterEditor.tsx).
import { type FormEvent, useId, useRef, useState } from 'react';
import { Dialog } from '../../design/controls/Dialog';
import { Field, refuseForm } from '../../design/controls/Field';
import { Icon } from '../../design/Icon';
import { useT } from '../../i18n/I18nProvider';
import type { FolderRefusal } from '../../store/userFolders';
import { FOLDER_COLORS, FOLDER_ICONS, folderShape } from './folderLook';
import { nameProblem } from './refusals';

export interface FolderFields {
  name: string;
  icon: string;
  color: number;
}

/** The twelve icons and the colours, each a named choice. `focus`: the chosen icon takes the focus of the dialog. */
export function LookChoices({ icon: chosen, color: ink, focus, onChange }: { icon: string; color: number; focus: boolean; onChange(look: { icon: string } | { color: number }): void }) {
  const t = useT();
  const id = useId();
  return (
    <>
      <fieldset className="folder-choices" data-choice="icon">
        <legend>{t('folders.form.icon')}</legend>
        {FOLDER_ICONS.map((icon) => (
          <label key={icon} className="folder-choice" title={t(`folders.icon.${icon}`)}>
            <input type="radio" className="visually-hidden" name={`${id}-icon`} value={icon} aria-label={t(`folders.icon.${icon}`)} {...(focus && chosen === icon ? { 'data-autofocus': '' } : {})} checked={chosen === icon} onChange={() => onChange({ icon })} />
            <span className="folder-ink" data-ink={ink}><Icon of={folderShape(icon)} /></span>
          </label>
        ))}
      </fieldset>
      <fieldset className="folder-choices" data-choice="color">
        <legend>{t('folders.form.color')}</legend>
        {FOLDER_COLORS.map((color) => (
          <label key={color} className="folder-choice" title={t(`folders.color.${color}`)}>
            <input type="radio" className="visually-hidden" name={`${id}-color`} value={color} aria-label={t(`folders.color.${color}`)} checked={ink === color} onChange={() => onChange({ color })} />
            <span className="folder-ink folder-swatch" data-ink={color} />
          </label>
        ))}
      </fieldset>
    </>
  );
}

export interface FolderNameFormProps {
  /** `rename` has the name, `look` the icon and the colour. */
  mode: 'rename' | 'look';
  initial: FolderFields;
  /** Why it was refused; null closes the dialog (the caller does). */
  onSave(fields: FolderFields): Promise<FolderRefusal | null>;
  onClose(): void;
}

export function FolderNameForm({ mode, initial, onSave, onClose }: FolderNameFormProps) {
  const t = useT();
  const id = useId();
  const [fields, setFields] = useState(initial);
  const [problem, setProblem] = useState<string | null>(null);
  const saving = useRef(false);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (saving.current) return; // a second press of Enter makes no second folder
    saving.current = true;
    const form = e.currentTarget;
    const refuse = (code: FolderRefusal) => {
      saving.current = false;
      refuseForm(form, () => setProblem(nameProblem(t, code, fields.name)));
    };
    onSave({ ...fields, name: fields.name.trim() }).then((refused) => {
      if (refused !== null) refuse(refused);
    }, () => refuse('unavailable'));
  };
  const title = mode === 'rename' ? t('folders.form.rename', { folder: initial.name }) : t('folders.form.look', { folder: initial.name });
  return (
    <Dialog title={title} described={false} onClose={onClose} actions={(
      <>
        <button type="button" className="btn btn-secondary" data-action="folder-cancel" onClick={onClose}>{t('folders.form.cancel')}</button>
        <button type="submit" form={`${id}-form`} className="btn btn-primary" data-action="folder-save">{t('folders.form.save')}</button>
      </>
    )}>
      <form id={`${id}-form`} className="folder-fields" onSubmit={submit} noValidate>
        {mode === 'look' ? null : (
          <Field label={t('folders.form.name')} id="folder-name" error={problem}>
            {(input) => (
              <input {...input} className="input" type="text" dir="auto" autoComplete="off" value={fields.name} onChange={(e) => {
                setFields({ ...fields, name: e.currentTarget.value });
                setProblem(null);
              }} />
            )}
          </Field>
        )}
        {mode === 'rename' ? null : (
          <LookChoices icon={fields.icon} color={fields.color} focus={mode === 'look'} onChange={(look) => setFields({ ...fields, ...look })} />
        )}
        {mode === 'look' && problem ? <p className="field-error" role="alert">{problem}</p> : null}
      </form>
    </Dialog>
  );
}

export interface DeleteFolderProps {
  name: string;
  /** The messages in it; null = could not be counted. */
  count: number | null;
  /** More mail is still being read: the count is "at least". */
  partial: boolean;
  onDelete(): void;
  onClose(): void;
}

export function DeleteFolder({ name, count, partial, onDelete, onClose }: DeleteFolderProps) {
  const t = useT();
  return (
    <Dialog title={t('folders.delete.title', { folder: name })} role="alertdialog" onClose={onClose} actions={(
      <>
        <button type="button" className="btn btn-secondary" data-autofocus="" data-action="folder-cancel" onClick={onClose}>{t('folders.form.cancel')}</button>
        <button type="button" className="btn btn-danger" data-action="folder-delete" onClick={onDelete}>{t('folders.delete')}</button>
      </>
    )}>
      <p>{t('folders.delete.body')}{count ? ` ${t(partial ? 'folders.delete.messagesPartial' : 'folders.delete.messages', { count })}` : null}</p>
    </Dialog>
  );
}
