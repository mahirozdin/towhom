// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentPropsWithRef } from 'react';

export interface SwitchProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'role' | 'checked' | 'onChange' | 'className'> {
  checked: boolean;
  onChange(checked: boolean): void;
  /** The last choice is being saved: it does nothing, and keeps the focus (P22.47). */
  busy?: boolean;
}

/** On or off, at once. Its name comes from a `<label>`, `aria-labelledby` or `aria-label`. */
export function Switch({ checked, onChange, busy = false, ...rest }: SwitchProps) {
  return (
    <input {...rest} type="checkbox" role="switch" className="switch" checked={checked} {...(busy ? { 'aria-disabled': true } : {})} onChange={(e) => {
      if (!busy) onChange(e.currentTarget.checked);
    }} />
  );
}
