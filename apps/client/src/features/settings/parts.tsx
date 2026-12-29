// SPDX-License-Identifier: AGPL-3.0-only
// The building blocks of the Settings pages (P22.07, docs/development/live-mvp/p22-design.md): a section under its heading, a
// row with a title, a hint and a control, and a row with a switch that saves at once.
import { type ReactNode, useId, useState } from 'react';
import { Switch } from '../../design/controls/Switch';
import { useT } from '../../i18n/I18nProvider';

export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="settings-group" id={`settings-${id}`} data-section={id} aria-labelledby={`settings-${id}-title`}>
      <h2 id={`settings-${id}-title`}>{title}</h2>
      {children}
    </section>
  );
}

export interface RowProps {
  title: ReactNode;
  hint?: ReactNode;
  /** The control at the end of the line. */
  children?: ReactNode;
  /** Present = the title is the label of this control. */
  htmlFor?: string;
  hintId?: string;
  /** Under the line, over its full width. */
  after?: ReactNode;
}

export function Row({ title, hint, children, htmlFor, hintId, after }: RowProps) {
  return (
    <div className="settings-row">
      <div>
        {htmlFor ? <label className="settings-row-title" htmlFor={htmlFor}>{title}</label> : <div className="settings-row-title">{title}</div>}
        {hint ? <div className="settings-row-hint" {...(hintId ? { id: hintId } : {})}>{hint}</div> : null}
      </div>
      {children ? <div className="settings-row-control">{children}</div> : null}
      {after ? <div className="settings-row-after">{after}</div> : null}
    </div>
  );
}

/** A button that does nothing now and keeps the focus: `disabled` would drop it to the page (P22.47). Its handler returns early. */
export const waits = (off: boolean) => (off ? { 'aria-disabled': true } as const : {});

export interface SwitchRowProps {
  label: string;
  hint?: ReactNode;
  /** null = not known yet: the switch waits. */
  on: boolean | null;
  busy?: boolean;
  onChange(on: boolean): void;
  /** Why it is as it was before the last click. */
  problem?: string | null | undefined;
  /** The choice could not be read: asks again, beside `problem`. */
  onReadAgain?: (() => void) | undefined;
  name?: string;
  id?: string;
}

export function SwitchRow({ label, hint, on, busy = false, onChange, problem, onReadAgain, name, id: given }: SwitchRowProps) {
  const t = useT();
  const generated = useId();
  const id = given ?? generated;
  return (
    <Row title={label} hint={hint} htmlFor={id} hintId={`${id}-hint`} after={problem ? <p role="alert" className="settings-problem">{problem}{onReadAgain ? <> <button type="button" className="btn btn-link" onClick={onReadAgain}>{t('security.retry')}</button></> : null}</p> : null}>
      <Switch id={id} checked={on === true} disabled={on === null} busy={busy} onChange={onChange} {...(name ? { name } : {})} {...(hint ? { 'aria-describedby': `${id}-hint` } : {})} />
    </Row>
  );
}

export type Loadable<T> = { readonly step: 'loading' } | { readonly step: 'failed' } | { readonly step: 'ready'; readonly value: T };

/** Runs one save at a time and keeps whether the last one failed. */
export function useSaving(): { saving: boolean; failed: boolean; run(work: Promise<unknown>): void } {
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  return {
    saving,
    failed,
    run(work) {
      setSaving(true);
      setFailed(false);
      work.then(() => undefined, () => setFailed(true)).finally(() => setSaving(false));
    },
  };
}
