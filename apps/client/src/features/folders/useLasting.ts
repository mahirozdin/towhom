// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';

/** True once `on` has held for `ms`; false as soon as it does not. What comes and goes in a moment is never shown. */
export function useLasting(on: boolean, ms: number): boolean {
  const [lasted, setLasted] = useState(false);
  useEffect(() => {
    if (!on) return undefined;
    const h = setTimeout(() => setLasted(true), ms);
    return () => {
      clearTimeout(h);
      setLasted(false);
    };
  }, [on, ms]);
  return on && lasted;
}
