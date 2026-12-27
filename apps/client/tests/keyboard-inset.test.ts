// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.20 — the on-screen keyboard of a browser that lays it over the page (Safari on iOS): the app ends where the visible part
// of the page ends. Expected from the geometry of visualViewport: page height − (offsetTop + height). A browser that shrinks
// the page itself, a zoom by two fingers and the few px of a bar of the browser take nothing.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { followKeyboard } from '../src/app/keyboardInset';

function viewport(height: number) {
  const v = Object.assign(new EventTarget(), { height, offsetTop: 0, scale: 1 });
  vi.stubGlobal('visualViewport', v);
  vi.stubGlobal('innerHeight', 844);
  const move = (change: Partial<{ height: number; offsetTop: number; scale: number }>, event = 'resize') => {
    Object.assign(v, change);
    v.dispatchEvent(new Event(event));
  };
  return { move };
}
const inset = () => document.documentElement.style.getPropertyValue('--keyboard');

afterEach(() => {
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('style');
});

describe('followKeyboard', () => {
  it('the keyboard takes its height, less when the page was pushed up, and gives it back', () => {
    const { move } = viewport(844);
    const stop = followKeyboard();
    expect(inset()).toBe('');
    move({ height: 508 });
    expect(inset()).toBe('336px');
    move({ offsetTop: 100 }, 'scroll');
    expect(inset()).toBe('236px');
    move({ height: 844, offsetTop: 0 });
    expect(inset()).toBe('');
    move({ height: 508 });
    stop();
    expect(inset()).toBe('');
    move({ height: 400 });
    expect(inset()).toBe('');
  });

  it('a page that shrank itself, a zoom and a bar of the browser take nothing', () => {
    const { move } = viewport(844);
    followKeyboard();
    vi.stubGlobal('innerHeight', 508);
    move({ height: 508 });
    expect(inset()).toBe('');
    vi.stubGlobal('innerHeight', 844);
    move({ height: 422, scale: 2 });
    expect(inset()).toBe('');
    move({ height: 794, scale: 1 });
    expect(inset()).toBe('');
  });

  it('a browser without visualViewport is left alone', () => {
    vi.stubGlobal('visualViewport', undefined);
    expect(() => followKeyboard()()).not.toThrow();
    expect(inset()).toBe('');
  });
});
