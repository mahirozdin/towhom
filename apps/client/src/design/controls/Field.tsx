// SPDX-License-Identifier: AGPL-3.0-only
import { type ReactNode, useId } from 'react';
import { flushSync } from 'react-dom';
import { Icon } from '../Icon';
import { circleAlert } from '../icons/entry';

/** What the input of a field must carry. */
export interface FieldInput {
  id: string;
  'aria-describedby'?: string;
  'aria-invalid'?: true;
}

export interface FieldProps {
  label: string;
  /** Default: a generated one. */
  id?: string;
  hint?: ReactNode;
  error?: ReactNode;
  children(input: FieldInput): ReactNode;
}

/** A label over an input, with its hint and its error bound to it. */
export function Field({ label, id: given, hint, error, children }: FieldProps) {
  const generated = useId();
  const id = given ?? generated;
  const described = [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ');
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children({ id, ...(described ? { 'aria-describedby': described } : {}), ...(error ? { 'aria-invalid': true as const } : {}) })}
      {hint ? <p id={`${id}-hint`} className="field-hint">{hint}</p> : null}
      {error ? <FieldError id={`${id}-error`}>{error}</FieldError> : null}
    </div>
  );
}

/** A check on this device refused a form: `say` shows why, then the first field it is about takes the focus; it and its reason come into view. */
export function refuseForm(form: HTMLElement, say: () => void): void {
  flushSync(say);
  const field = form.querySelector<HTMLElement>('[aria-invalid="true"]');
  if (!field) return;
  field.focus();
  document.getElementById(`${field.id}-error`)?.scrollIntoView?.({ block: 'nearest' }); // jsdom has no such method
}

export function FieldError({ id, children }: { id: string; children: ReactNode }) {
  return <p id={id} className="field-error" role="alert"><Icon of={circleAlert} /><span>{children}</span></p>;
}
