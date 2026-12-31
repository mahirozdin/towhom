// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// The waits of a test over the whole app (app-support.tsx) are for what comes in the end: a machine that shares its processors
// takes several seconds for a step that takes 100 ms alone, and that is no fault of the app.
import { useEffect, useState } from 'react';
import { expect, it } from 'vitest';
import { cleanUpApps, mount } from './app-support';

cleanUpApps();

function Late() {
  const [there, setThere] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setThere(true), 4_500);
    return () => clearTimeout(timer);
  }, []);
  return there ? <p id="late">late</p> : null;
}

it('what comes after 4.5 s is waited for', async () => {
  const a = await mount(<Late />);
  await a.until(() => a.el.querySelector('#late') !== null);
  expect(a.el.textContent).toBe('late');
});
