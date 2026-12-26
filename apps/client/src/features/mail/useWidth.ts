// SPDX-License-Identifier: AGPL-3.0-only
import { useEffect, useState } from 'react';

/** The width of the window in px, following it; `fixed` (tests, embedding) wins. */
export function useWidth(fixed?: number): number {
  const [width, setWidth] = useState(() => fixed ?? (typeof window === 'undefined' ? 1280 : window.innerWidth));
  useEffect(() => {
    if (fixed !== undefined) return undefined;
    const update = () => setWidth(window.innerWidth);
    update();
    window.addEventListener('resize', update);
    return () => window.removeEventListener('resize', update);
  }, [fixed]);
  return fixed ?? width;
}
