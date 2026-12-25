// SPDX-License-Identifier: AGPL-3.0-only
import type { ComponentPropsWithRef } from 'react';

export interface SwitchProps extends Omit<ComponentPropsWithRef<'input'>, 'type' | 'role' | 'checked' | 'onChange' | 'className'> {
  checked: boolean;
  onChange(checked: boolean): void;
}

/** On or off, at once. Its name comes from a `<label>`, `aria-labelledby` or `aria-label`. */
export function Switch({ checked, onChange, ...rest }: SwitchProps) {
  return <input {...rest} type="checkbox" role="switch" className="switch" checked={checked} onChange={(e) => onChange(e.currentTarget.checked)} />;
}
