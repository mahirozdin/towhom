// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-only
// P22.01b — the control components (docs/development/live-mvp/p22-design.md). Expected:
//   * a menu or dialog takes the focus when it opens and gives it back to its opener, or to the list heading when the
//     opener is gone; Tab stays inside a dialog; Escape and the page behind close it, unless it is busy;
//   * Menu: arrow keys, Home, End and the first letter move, a disabled row is skipped; Tab closes;
//   * SearchMenu: a combobox over a listbox that compares without case, accents and dotted or dotless i;
//   * while one of them is open no workspace shortcut runs; a tooltip comes after 500 ms and is never the only name;
//   * hint and error of a field are bound to it; the colour of an avatar and an account dot follow the specification.
import { act, type ReactNode, StrictMode, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AccountDot, Avatar } from '../src/design/controls/Avatar';
import { DateTimeFields } from '../src/design/controls/DateTimeFields';
import { Dialog } from '../src/design/controls/Dialog';
import { Field } from '../src/design/controls/Field';
import { IconButton } from '../src/design/controls/IconButton';
import { Menu, type MenuEntry } from '../src/design/controls/Menu';
import { Badge, Notice } from '../src/design/controls/Notice';
import { SearchMenu } from '../src/design/controls/SearchMenu';
import { Skeleton } from '../src/design/controls/Skeleton';
import { Switch } from '../src/design/controls/Switch';
import { Icon } from '../src/design/Icon';
import * as entryIcons from '../src/design/icons/entry';
import * as mailIcons from '../src/design/icons/mail';
import { useWorkspaceCommands } from '../src/features/commands/useWorkspaceCommands';
import { I18nProvider } from '../src/i18n/I18nProvider';
import type { Locale } from '../src/i18n';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let host: HTMLElement | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
});
async function mount(node: ReactNode, locale: Locale = 'en'): Promise<HTMLElement> {
  host = document.createElement('main');
  document.body.append(host);
  const r = createRoot(host);
  root = r;
  await act(async () => r.render(<StrictMode><I18nProvider locale={locale}>{node}</I18nProvider></StrictMode>));
  return host;
}
const $ = (selector: string) => {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el) throw new Error(`no ${selector} in ${document.body.innerHTML}`);
  return el;
};
const focused = () => document.activeElement as HTMLElement;
const key = (k: string, o: KeyboardEventInit = {}) => act(async () => {
  focused().dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o }));
});
const click = (selector: string) => act(async () => {
  $(selector).focus();
  $(selector).click();
});
const mouseDown = (selector: string) => act(async () => {
  $(selector).dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
});
const type = (value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(focused(), value);
  focused().dispatchEvent(new Event('input', { bubbles: true }));
});

/** A page with a list heading, an opener that can go away, and one layer. */
function Page({ layer, drop = false }: { layer(o: { open: boolean; close(): void; opener: React.RefObject<HTMLButtonElement | null> }): ReactNode; drop?: boolean }) {
  const [open, setOpen] = useState(false);
  const [gone, setGone] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const close = () => {
    setOpen(false);
    if (drop) setGone(true);
  };
  return (
    <>
      <h1 id="workspace-list-title" tabIndex={-1}>Inbox</h1>
      {gone ? null : <button type="button" id="opener" ref={opener} onClick={() => setOpen((o) => !o)}>Open</button>}
      <p id="text">text</p>
      <button type="button" id="after">After</button>
      {layer({ open, close, opener })}
    </>
  );
}

const picked = vi.fn();
const ENTRIES: MenuEntry[] = [
  { key: 'read', label: 'Mark as read', onSelect: () => picked('read') },
  { key: 'move', label: 'Move', disabled: true, detail: 'Not in a@example.org', onSelect: () => picked('move') },
  'separator',
  { key: 'spam', label: 'Report spam', hint: 'Moves it', keys: '!', onSelect: () => picked('spam') },
  { key: 'mute', label: 'İzle', checked: true, onSelect: () => picked('mute') },
];
const menuPage = (drop = false) => <Page drop={drop} layer={(o) => <Menu {...o} onClose={o.close} label="More" entries={ENTRIES} />} />;

describe('Menu', () => {
  it('takes the focus, moves with the keys and skips a disabled row', async () => {
    await mount(menuPage());
    await click('#opener');
    expect($('[role="menu"]').getAttribute('aria-label')).toBe('More');
    expect($('[data-menu-item="move"]').textContent).toBe('Move Not in a@example.org'); // off, and it says why (P24.04)
    expect(focused().textContent).toBe('Mark as read');
    await key('ArrowDown');
    expect(focused().textContent).toContain('Report spam');
    await key('ArrowDown');
    await key('ArrowDown');
    expect(focused().textContent).toBe('Mark as read');
    await key('ArrowUp');
    expect(focused().textContent).toBe('İzle');
    await key('Home');
    expect(focused().textContent).toBe('Mark as read');
    await key('End');
    expect(focused().textContent).toBe('İzle');
    await key('r');
    expect(focused().textContent).toContain('Report spam');
    await key('i');
    expect(focused().textContent).toBe('İzle');
    expect(focused().getAttribute('aria-checked')).toBe('true');
  });

  it('Escape and a choice give the focus back to the opener', async () => {
    await mount(menuPage());
    await click('#opener');
    await key('Escape');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(focused().id).toBe('opener');
    picked.mockClear();
    await click('#opener');
    await act(async () => focused().click());
    expect(picked.mock.calls).toEqual([['read']]);
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(focused().id).toBe('opener');
  });

  it('the list heading takes the focus when the opener went away with the choice', async () => {
    await mount(menuPage(true));
    await click('#opener');
    await act(async () => focused().click());
    expect(document.querySelector('#opener')).toBeNull();
    expect(focused().id).toBe('workspace-list-title');
  });

  it('a click elsewhere closes it; one on the opener is the opener\'s own', async () => {
    await mount(menuPage());
    await click('#opener');
    await mouseDown('#text');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(focused().id).toBe('opener');
    await click('#opener');
    await mouseDown('#opener');
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    await act(async () => $('#opener').click());
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });

  it('Tab closes it and goes on from the opener', async () => {
    await mount(menuPage());
    await click('#opener');
    await key('Tab');
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(focused().id).toBe('opener');
  });
});

const FOLDERS = ['Gelen Kutusu', 'Teklifler', 'İstanbul', 'Şirket / Raporlar'].map((label, i) => ({ key: `f${i}`, label }));
const searchPage = <Page layer={(o) => (
  <SearchMenu {...o} onClose={o.close} label="Move to a folder" placeholder="Find a folder" empty="No folder with this name." options={FOLDERS} onSelect={(f) => picked(f)} />
)} />;
const options = () => [...document.querySelectorAll('[role="option"]')].map((x) => x.textContent);

describe('SearchMenu', () => {
  it.each([['te', 'Teklifler'], ['ISTAN', 'İstanbul'], ['istan', 'İstanbul'], ['ıstan', 'İstanbul'], ['sirket', 'Şirket / Raporlar'], ['rap şir', 'Şirket / Raporlar']])('"%s" finds "%s"', async (query, label) => {
    await mount(searchPage);
    await click('#opener');
    expect(focused().getAttribute('role')).toBe('combobox');
    expect(options()).toHaveLength(4);
    await type(query);
    expect(options()).toEqual([label]);
    picked.mockClear();
    await key('Enter');
    expect(picked.mock.calls).toEqual([[FOLDERS.find((f) => f.label === label)?.key]]);
    expect(focused().id).toBe('opener');
  });

  it('the arrows move the active option, which the field names; Escape closes', async () => {
    await mount(searchPage);
    await click('#opener');
    const active = () => document.getElementById(focused().getAttribute('aria-activedescendant') ?? '')?.textContent;
    expect(active()).toBe('Gelen Kutusu');
    await key('ArrowUp');
    expect(active()).toBe('Şirket / Raporlar');
    await key('ArrowDown');
    await key('ArrowDown');
    expect(active()).toBe('Teklifler');
    expect(document.querySelectorAll('[aria-selected="true"]')).toHaveLength(1);
    await key('Escape');
    expect(document.querySelector('[role="listbox"]')).toBeNull();
    expect(focused().id).toBe('opener');
  });

  it('an option that is off is found and says why, but neither the arrows, Enter nor a click take it (P24.04)', async () => {
    const some = FOLDERS.map((f, i) => (i === 0 || i === 2 ? { ...f, disabled: true, hint: 'Not in a@example.org' } : f));
    await mount(<Page layer={(o) => <SearchMenu {...o} onClose={o.close} label="Move" placeholder="Find" empty="None" options={some} onSelect={(f) => picked(f)} />} />);
    await click('#opener');
    const active = () => document.getElementById(focused().getAttribute('aria-activedescendant') ?? '')?.textContent;
    expect([...document.querySelectorAll('[role="option"]')].map((x) => x.getAttribute('aria-disabled'))).toEqual(['true', null, 'true', null]);
    expect(active()).toBe('Teklifler');
    await key('ArrowDown');
    expect(active()).toBe('Şirket / Raporlar');
    await key('ArrowDown');
    expect(active()).toBe('Teklifler');
    picked.mockClear();
    await type('istan');
    expect(options()).toEqual(['İstanbulNot in a@example.org']);
    expect(focused().hasAttribute('aria-activedescendant')).toBe(false);
    await key('ArrowDown');
    await key('Enter');
    await click('[role="option"]');
    expect(picked).not.toHaveBeenCalled();
    expect(focused().getAttribute('role')).toBe('combobox');
    await type('');
    await key('Enter');
    expect(picked.mock.calls).toEqual([['f1']]);
  });

  it('says that nothing matches, and Enter then chooses nothing', async () => {
    await mount(searchPage);
    await click('#opener');
    await type('zzz');
    expect($('[role="status"]').textContent).toBe('No folder with this name.');
    expect(focused().hasAttribute('aria-activedescendant')).toBe(false);
    picked.mockClear();
    await key('Enter');
    expect(picked).not.toHaveBeenCalled();
    expect(options()).toEqual([]);
  });
});

const dialogPage = (o: { busy?: boolean; field?: boolean; drop?: boolean; safe?: boolean } = {}) => (
  <Page drop={o.drop ?? false} layer={({ open, close }) => (open ? (
    <Dialog title="Remove the account?" onClose={close} busy={o.busy ?? false} actions={(
      <>
        <button type="button" id="remove" onClick={close}>Remove</button>
        <button type="button" id="cancel" {...(o.safe ? { 'data-autofocus': '' } : {})} onClick={close}>Cancel</button>
      </>
    )}>
      <p>It stays at the provider.</p>
      {o.field ? <input id="name" /> : null}
    </Dialog>
  ) : null)} />
);

describe('Dialog', () => {
  it('is a named modal dialog; the focus starts in its first field', async () => {
    await mount(dialogPage({ field: true }));
    await click('#opener');
    const d = $('[role="dialog"]');
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-labelledby') ?? '')?.textContent).toBe('Remove the account?');
    expect(focused().id).toBe('name');
  });

  it('the focus starts on the harmless choice when it is marked, and Tab stays inside', async () => {
    await mount(dialogPage({ safe: true }));
    await click('#opener');
    expect(focused().id).toBe('cancel');
    await key('Tab');
    expect(focused().id).toBe('remove');
    await key('Tab', { shiftKey: true });
    expect(focused().id).toBe('cancel');
  });

  it('without a field or a marked choice the focus starts on the title, and Shift+Tab stays inside', async () => {
    await mount(dialogPage());
    await click('#opener');
    expect(focused().textContent).toBe('Remove the account?');
    await key('Tab', { shiftKey: true });
    expect(focused().id).toBe('cancel');
  });

  it('Escape and the page behind close it; the focus goes back', async () => {
    await mount(dialogPage());
    await click('#opener');
    await key('Escape');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(focused().id).toBe('opener');
    await click('#opener');
    await mouseDown('.dialog p');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await mouseDown('.dialog-backdrop');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(focused().id).toBe('opener');
  });

  it('while it is busy neither of them closes it', async () => {
    await mount(dialogPage({ busy: true }));
    await click('#opener');
    await key('Escape');
    await mouseDown('.dialog-backdrop');
    expect($('[role="dialog"]').getAttribute('aria-busy')).toBe('true');
  });

  it('the list heading takes the focus when the opener is gone', async () => {
    await mount(dialogPage({ drop: true }));
    await click('#opener');
    await click('#remove');
    expect(focused().id).toBe('workspace-list-title');
  });

  it('a dialog opened from a menu gives the focus back to the opener of the menu', async () => {
    function Both() {
      const [menu, setMenu] = useState(false);
      const [dialog, setDialog] = useState(false);
      const opener = useRef<HTMLButtonElement>(null);
      return (
        <>
          <button type="button" id="opener" ref={opener} onClick={() => setMenu(true)}>Open</button>
          <Menu open={menu} onClose={() => setMenu(false)} opener={opener} label="More" entries={[{ key: 'd', label: 'Snooze', onSelect: () => setDialog(true) }]} />
          {dialog ? <Dialog title="Snooze" onClose={() => setDialog(false)} actions={<button type="button" data-autofocus="">OK</button>} /> : null}
        </>
      );
    }
    await mount(<Both />);
    await click('#opener');
    await act(async () => focused().click());
    expect(focused().textContent).toBe('OK');
    await key('Escape');
    expect(focused().id).toBe('opener');
  });
});

describe('shortcuts of the workspace', () => {
  it('do not run while a menu is open', async () => {
    const archive = vi.fn();
    const store = { call: async () => null } as never;
    const handlers = { 'mail.archive': archive };
    const config = { device: 'web' as const };
    const accounts: never[] = [];
    function Host() {
      const { overlay } = useWorkspaceCommands({ store, config, handlers, absent: {} as never, accounts, onAccount: () => undefined, folders: [], onFolder: () => undefined, onGesture: () => undefined });
      return <>{overlay}{menuPage()}</>;
    }
    await mount(<Host />);
    const press = () => act(async () => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', code: 'KeyE', bubbles: true, cancelable: true })); });
    await press();
    expect(archive).toHaveBeenCalledTimes(1);
    await click('#opener');
    await press();
    expect(archive).toHaveBeenCalledTimes(1);
    await key('Escape');
    await press();
    expect(archive).toHaveBeenCalledTimes(2);
  });
});

describe('IconButton', () => {
  const pass = (ms: number) => act(async () => void vi.advanceTimersByTime(ms));

  it('has its name without the tooltip, which comes after 500 ms with the shortcut; Escape hides it', async () => {
    vi.useFakeTimers();
    await mount(<IconButton icon={entryIcons.copy} label="Copy" keys="C" />);
    const button = $('button');
    expect(button.getAttribute('aria-label')).toBe('Copy');
    await act(async () => button.focus());
    await pass(499);
    expect(document.querySelector('.tooltip')).toBeNull();
    await pass(1);
    expect($('.tooltip').textContent).toBe('CopyC');
    await key('Escape');
    expect(document.querySelector('.tooltip')).toBeNull();
    await act(async () => button.blur());
    await act(async () => button.focus());
    await pass(200);
    await act(async () => button.click());
    await pass(1000);
    expect(document.querySelector('.tooltip')).toBeNull();
  });

  it('shows a pressed and a busy state', async () => {
    const run = vi.fn();
    await mount(<IconButton icon={entryIcons.copy} label="Copy" pressed busy onClick={run} />);
    expect($('button').getAttribute('aria-pressed')).toBe('true');
    expect($('button').getAttribute('aria-busy')).toBe('true');
    expect($('button .icon').classList.contains('spin')).toBe(true);
    await click('button');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('the other controls', () => {
  it('a field names its input and binds hint and error to it', async () => {
    const field = (error?: string) => <Field label="Server" hint="HTTPS only" {...(error ? { error } : {})}>{(p) => <input className="input" {...p} />}</Field>;
    await mount(field('Not reachable'));
    const input = $('input');
    expect($('label').getAttribute('for')).toBe(input.id);
    const described = (input.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent);
    expect(described).toEqual(['HTTPS only', 'Not reachable']);
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await act(async () => root?.render(<I18nProvider locale="en">{field()}</I18nProvider>));
    expect($('input').hasAttribute('aria-invalid')).toBe(false);
    expect($('input').getAttribute('aria-describedby')?.split(' ')).toHaveLength(1);
  });

  it('a switch is a switch and says what was chosen', async () => {
    const change = vi.fn();
    await mount(<Switch checked={false} onChange={change} aria-label="Screener" />);
    expect($('[role="switch"]').matches('input[type="checkbox"]')).toBe(true);
    await click('[role="switch"]');
    expect(change.mock.calls).toEqual([[true]]);
  });

  it.each([['en', 'Date', 'Time'], ['tr', 'Tarih', 'Saat']] as const)('date and time are two native fields (%s)', async (locale, date, clock) => {
    const change = vi.fn();
    await mount(<DateTimeFields id="snooze" value={{ date: '2026-12-26', clock: '09:00' }} onChange={change} error="Choose a time in the future." />, locale);
    expect([...document.querySelectorAll('label')].map((l) => l.textContent)).toEqual([date, clock]);
    expect($('#snooze-date').matches('[type="date"]')).toBe(true);
    expect($('#snooze-clock').matches('[type="time"][aria-invalid="true"]')).toBe(true);
    await act(async () => $('#snooze-clock').focus());
    await type('10:30');
    expect(change.mock.calls).toEqual([[{ date: '2026-12-26', clock: '10:30' }]]);
  });

  it('a danger notice is an alert, the others are a status; colour is never the only sign', async () => {
    await mount(<><Notice tone="danger">A</Notice><Notice tone="warning">B</Notice><Notice action={<button type="button">Do</button>}>C</Notice><Badge tone="success">D</Badge></>);
    expect([...document.querySelectorAll('.notice')].map((n) => [n.getAttribute('role'), n.querySelectorAll('.icon').length])).toEqual([['alert', 1], ['status', 1], ['status', 1]]);
    expect($('.badge').dataset['tone']).toBe('success');
  });

  it('an avatar has the number (sum of the code units) % 6 + 1 and at most two letters', async () => {
    // "Ada" = 65 + 100 + 97 = 262 → 262 % 6 + 1 = 5
    await mount(<><Avatar name="Ada" /><Avatar name="ilker  can öz" small /><Avatar name="" /><Avatar name="田中 太郎" /><Avatar name="<x@example.org>" /></>, 'tr');
    const all = [...document.querySelectorAll<HTMLElement>('.avatar')];
    expect(all.map((a) => a.textContent)).toEqual(['A', 'İC', '?', '田太', 'X']);
    expect(all[0]?.dataset['tint']).toBe('5');
    expect(all.every((a) => a.getAttribute('aria-hidden') === 'true')).toBe(true);
    expect(all[1]?.classList.contains('avatar-sm')).toBe(true);
  });

  it('accounts get the colours 1 to 6 in their order, then again from 1', async () => {
    await mount(<>{[0, 5, 6].map((i) => <AccountDot key={i} index={i} />)}</>);
    expect([...document.querySelectorAll<HTMLElement>('.account-dot')].map((d) => d.dataset['dot'])).toEqual(['1', '6', '1']);
  });

  it('a skeleton shows after 200 ms and says what it waits for', async () => {
    vi.useFakeTimers();
    await mount(<Skeleton label="Loading" lines={3} />);
    expect(document.querySelector('.skeleton-line')).toBeNull();
    await act(async () => void vi.advanceTimersByTime(200));
    expect(document.querySelectorAll('.skeleton-line')).toHaveLength(3);
    expect($('[role="status"]').textContent).toBe('Loading');
  });
});

describe('icons', () => {
  it('18 for the entry and 65 for the mail area, none in both', () => {
    const [a, b] = [Object.keys(entryIcons), Object.keys(mailIcons)];
    expect([a.length, b.length]).toEqual([18, 65]);
    expect(a.filter((n) => b.includes(n))).toEqual([]);
  });

  it('is hidden from screen readers; only icons that point somewhere are mirrored', async () => {
    await mount(<><Icon of={entryIcons.arrowLeft} /><Icon of={mailIcons.archive} small filled className="x" /></>);
    const [left, archive] = [...document.querySelectorAll('svg')];
    expect(left?.getAttribute('class')).toBe('icon icon-dir');
    expect(archive?.getAttribute('class')).toBe('icon icon-sm icon-filled x');
    expect(archive?.getAttribute('aria-hidden')).toBe('true');
    expect(archive?.childElementCount).toBeGreaterThan(0);
    const mirrored = Object.entries({ ...entryIcons, ...mailIcons }).filter(([, i]) => i.dir).map(([n]) => n).sort();
    expect(mirrored).toEqual(['arrowLeft', 'chevronLeft', 'chevronRight', 'forward', 'logIn', 'logOut', 'reply', 'replyAll', 'send', 'undo2']);
  });
});
