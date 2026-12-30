// SPDX-License-Identifier: AGPL-3.0-only
// P26.08, what a pointer does on a row, as a table of pointer events (docs/development/folders/p26-primary-strip-drag.md, rows 3, 4, 6, 16
// and 19): click, swipe or drag. The numbers are those of the specification: a drag starts at 6 px, with the main button of a mouse only.
import { describe, expect, it } from 'vitest';
import { PointerGesture, type PointerSample } from '../src/features/commands/gestures';

const at = (x: number, y = 0, over: Partial<PointerSample> = {}): PointerSample => ({ x, y, t: 0, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, ctrlKey: false, ...over });
type Step = ['down' | 'move' | 'up', PointerSample] | ['abort'];
/** What each event turned out to be, and whether the click after them (`detail`: 1 = by a pointer) is swallowed. */
function run(steps: Step[], { drag = true, detail = 1 } = {}) {
  const g = new PointerGesture();
  const out = steps.map(([type, e]) => (type === 'abort' ? g.abort() : type === 'down' ? g.down(e, drag) : type === 'move' ? g.move(e) : g.up(e, 400)));
  return [...out.slice(1), g.swallows(detail)];
}
const released = { buttons: 0 };
const touch = { pointerType: 'touch' };

describe('a mouse', () => {
  it.each<[string, Step[], unknown[]]>([
    ['40 px, then released', [['down', at(100)], ['move', at(140)], ['move', at(180)], ['up', at(180, 0, released)]], ['start', 'move', 'drop', true]],
    ['6 px start a drag', [['down', at(100)], ['move', at(106)]], ['start', true]],
    ['up or down as well', [['down', at(100, 50)], ['move', at(100, 44)]], ['start', true]],
    ['3: 3 px and released: a click', [['down', at(100)], ['move', at(103)], ['up', at(103, 0, released)]], [null, null, false]],
    ['4 px in both directions are less than 6', [['down', at(100)], ['move', at(104, 4)]], [null, false]],
    ['no way at all: a click, however far the release is', [['down', at(300)], ['up', at(100, 0, released)]], [null, false]],
    ['6: the right button comes to it', [['down', at(100)], ['move', at(140)], ['move', at(140, 0, { button: 2, buttons: 3 })], ['up', at(150, 0, released)]], ['start', 'cancel', null, true]],
    ['6: released where nobody saw it', [['down', at(100)], ['move', at(140)], ['move', at(150, 0, released)]], ['start', 'cancel', true]],
    ['6: the window loses the focus', [['down', at(100)], ['move', at(140)], ['abort'], ['move', at(180)], ['up', at(180, 0, released)]], ['start', 'cancel', null, null, true]],
    ['released outside before 6 px: nothing starts later', [['down', at(100)], ['move', at(180, 0, released)], ['move', at(200)]], [null, null, false]],
    ['the right button alone', [['down', at(100, 0, { button: 2, buttons: 2 })], ['move', at(140, 0, { button: -1, buttons: 2 })]], [null, false]],
    ['with Ctrl, which is the menu on a Mac', [['down', at(100, 0, { ctrlKey: true })], ['move', at(140)]], [null, false]],
    ['another pointer', [['down', at(100)], ['move', at(140, 0, { pointerId: 2 })]], [null, false]],
  ])('%s', (_, steps, expected) => expect(run(steps)).toEqual(expected));

  it('where nothing can be dragged it stays a click', () => {
    expect(run([['down', at(100)], ['move', at(140)], ['up', at(140, 0, released)]], { drag: false })).toEqual([null, null, false]);
  });
  it('a key that presses the row after a drag is no click of that drag', () => {
    expect(run([['down', at(100)], ['move', at(140)], ['up', at(140, 0, released)]], { detail: 0 })).toEqual(['start', 'drop', false]);
  });
  it('a drag nobody took is a click again', () => {
    const g = new PointerGesture();
    g.down(at(100), true);
    expect(g.move(at(140))).toBe('start');
    g.refuse();
    expect([g.move(at(180)), g.up(at(180, 0, released), 400), g.swallows(1)]).toEqual([null, null, false]);
  });
  it('only one click is swallowed, and none after the next press', () => {
    const g = new PointerGesture();
    const drag = () => {
      g.down(at(100), true);
      g.move(at(140));
      g.up(at(140, 0, released), 400);
    };
    drag();
    expect([g.swallows(1), g.swallows(1)]).toEqual([true, false]);
    drag();
    g.down(at(100), true);
    expect(g.swallows(1)).toBe(false);
  });
});

describe('16: a finger or a pen', () => {
  it.each(['touch', 'pen'])('%s: sideways it swipes, and no drag begins', (pointerType) => {
    const by = (x: number, over: Partial<PointerSample> = {}) => at(x, 0, { pointerType, ...over });
    expect(run([['down', by(300)], ['move', by(200)], ['up', by(100, released)]])).toEqual([null, 'toStart', true]);
    expect(run([['down', by(100)], ['move', by(200)], ['up', by(300, released)]])).toEqual([null, 'toEnd', true]);
  });
  it('a tap and a scroll are neither; a cancelled touch does nothing', () => {
    expect(run([['down', at(100, 0, touch)], ['up', at(101, 0, touch)]])).toEqual([null, false]);
    expect(run([['down', at(100, 0, touch)], ['move', at(100, 200, touch)], ['up', at(100, 200, touch)]])).toEqual([null, null, false]);
    expect(run([['down', at(300, 0, touch)], ['abort'], ['up', at(100, 0, touch)]])).toEqual([null, null, false]);
  });
});
