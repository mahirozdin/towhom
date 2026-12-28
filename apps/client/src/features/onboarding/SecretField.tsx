// SPDX-License-Identifier: AGPL-3.0-only
// The one password field for a mailbox: in onboarding step 3 and where a refused mailbox is connected again.
import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { Field, type FieldInput } from '../../design/controls/Field';
import { eye, eyeOff } from '../../design/icons/entry';
import { useT } from '../../i18n/I18nProvider';

/** A password that can be shown. It is hidden again as soon as it was sent, and the field takes the focus when it was refused. */
export function SecretField({ id, label, hint, error, value, onChange, busy }: {
  id: string;
  label: string;
  hint?: string;
  error?: string | null;
  value: string;
  onChange(value: string): void;
  /** `error`: the server refused what was sent. A new object is a new answer. */
  busy: { readonly kind: 'idle' | 'busy' | 'error' };
}) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  const [asked, setAsked] = useState(false);
  const shown = asked && value !== '';
  useEffect(() => {
    if (busy.kind !== 'error') return undefined;
    field.current?.focus();
    // The answer above the field came with it: a small screen may have both only now, and the focus scrolled before (P22.37).
    const h = requestAnimationFrame(() => field.current?.scrollIntoView?.({ block: 'nearest' })); // jsdom has no such method
    return () => cancelAnimationFrame(h);
  }, [busy]);
  return (
    <Field id={id} label={label} hint={hint} error={error}>
      {(input: FieldInput) => (
        <div className="secret-field">
          <input {...input} ref={field} className="input" type={shown ? 'text' : 'password'} autoComplete="off" autoCapitalize="off" spellCheck={false}
            readOnly={busy.kind === 'busy'} value={value} onChange={(e) => onChange(e.target.value)} />
          <button type="button" className="btn-icon" aria-label={t(shown ? 'onboarding.secret.hide' : 'onboarding.secret.show')}
            onClick={() => setAsked(!shown)}><Icon of={shown ? eyeOff : eye} /></button>
        </div>
      )}
    </Field>
  );
}
