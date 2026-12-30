// SPDX-License-Identifier: AGPL-3.0-only
// The strip over list and reader (P26.03, docs/development/folders/p26-primary-strip-drag.md): Primary, then the pinned folders in the
// user's order, each with its unread number. From 640 px what does not fit goes behind "{n} more", from the end, and the open folder is
// always in view; a phone has one row that scrolls sideways, with Primary standing still. No tab list: the arrow keys do nothing here.
//   - Every item stays in the document, `hidden` while it does not fit: so all of them can be measured in one step before the screen is
//     drawn, and the order never changes.
//   - The menu of a pinned folder (P26.04) has its place in the strip: the right button, the menu key or Shift+F10, or a finger that rests.
//   - P26.08: messages are dropped on an item, or on a folder behind "{n} more" after the pointer rested there; an item is dragged among the others.
//   - Nothing moves under the pointer: an item has the width of its bold name from the start (css), and while the mouse is over the strip
//     no item becomes narrower because its number went.
import { type FocusEvent, type KeyboardEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Menu } from '../../design/controls/Menu';
import { Icon } from '../../design/Icon';
import { chevronDown, inbox } from '../../design/icons/mail';
import { useT } from '../../i18n/I18nProvider';
import type { MailboxSelection } from '../mail/MailboxTree';
import { useGestures } from '../commands/useGestures';
import { MOST_SHOWN } from '../mail/TreeCount';
import { amount } from './counts';
import { MORE, dropProps, useDrag, useDrop, useSorted } from './dragStore';
import { ownTarget, sortedPlace } from './dropTargets';
import type { TreeFolder } from './FolderList';
import { folderShape } from './folderLook';
import { type FolderCommands, stripMenu } from './folderMenu';
import { overflowing, shortName } from './stripFit';

const PRIMARY = 'primary';
const NONE: readonly string[] = [];

export interface FolderStripProps {
  /** The pinned folders in the order of their pins, at least one. */
  folders: readonly TreeFolder[];
  primaryUnread: number;
  /** What the list pane shows: `primary`, the ID of a folder, or null for anything else. */
  current: string | null;
  /** One row that scrolls, without "{n} more". */
  phone: boolean;
  /** The drawer lies over it. */
  behind: boolean;
  onOpen(selection: MailboxSelection): void;
  commands: Pick<FolderCommands, 'pin' | 'movePin'>;
}

/** How long a finger rests on an item for its menu, and how far it may move meanwhile, in px. */
const REST_MS = 500;
const REST_PX = 10;

/** How long messages rest on "{n} more" until it opens [PROPOSED]. */
const OPEN_MS = 500;

const widthOf = (x: Element) => x.getBoundingClientRect().width;

/** Brings an item of the scrolling row into view, beside Primary, which stands still over its start. */
function reveal(li: Element | null | undefined): void {
  const row = li?.parentElement;
  const still = row?.firstElementChild;
  if (!li || !row || !still || li === still) return;
  const [box, own, first] = [row.getBoundingClientRect(), li.getBoundingClientRect(), still.getBoundingClientRect()];
  const rtl = getComputedStyle(row).direction === 'rtl';
  const [from, to] = rtl ? [box.left, first.left] : [first.right, box.right];
  // the start of one that is wider than the room counts
  const [over, under] = [own.right - to, from - own.left];
  if (rtl ? under > 0 && over <= 0 : under > 0) row.scrollLeft -= rtl ? Math.min(under, -over) : under;
  else if (over > 0) row.scrollLeft += rtl ? over : Math.min(over, -under);
}

/** The place of an item: what is dragged can be dropped on it, or beside it. */
function StripPlace({ id, children, ...item }: { id: string; hidden: boolean; style?: React.CSSProperties; children(drop: ReturnType<typeof useDrop>): React.ReactNode }) {
  const target = ownTarget(id);
  const drop = useDrop(target, 'strip');
  const sorted = useSorted(id, 'strip');
  return (
    <li data-item={id} {...item} {...dropProps(target, 'strip', null)} {...(id === PRIMARY ? {} : { 'data-sort': 'strip', 'data-sort-id': id })}
      {...(sorted === null ? {} : sorted === 'dragged' ? { 'data-sorted': '' } : { 'data-line': sorted })}>
      {children(drop)}
    </li>
  );
}

/** A folder behind "{n} more" while messages are dragged. */
function DropRow({ item: { folder, unread, partial }, written }: { item: TreeFolder; written(unread: number, partial: boolean): string }) {
  const target = ownTarget(folder.folderId);
  return (
    <li className="menu-item" {...dropProps(target, 'more', useDrop(target, 'more'))}>
      <span className="folder-ink" data-ink={folder.color}><Icon of={folderShape(folder.icon)} /></span>
      <span className="menu-text" dir="auto">{folder.name}</span>
      {unread > 0 ? <><span className="spacer" /><span className="menu-detail">{written(unread, partial)}</span></> : null}
    </li>
  );
}

export function FolderStrip({ folders, primaryUnread, current, phone, behind, onOpen, commands }: FolderStripProps) {
  const t = useT();
  const strip = useRef<HTMLElement>(null);
  const row = useRef<HTMLUListElement>(null);
  const tail = useRef<HTMLSpanElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState(false);
  /** The folders that do not fit, as last measured. */
  const [measured, setMeasured] = useState(NONE);
  /** The widths the items keep while the mouse is over the strip. */
  const [held, setHeld] = useState<Readonly<Record<string, number>> | null>(null);

  const measure = useCallback(() => {
    if (!strip.current || !row.current || !tail.current || widthOf(strip.current) === 0) return; // not on the screen
    const items = [...row.current.children] as HTMLElement[];
    const all = [...items, tail.current];
    const was = all.map((x) => x.hidden);
    row.current.dataset['measuring'] = '';
    for (const x of all) x.hidden = false;
    const widths = items.map(widthOf);
    const style = getComputedStyle(strip.current);
    const room = widthOf(strip.current) - (Number.parseFloat(style.paddingLeft) || 0) - (Number.parseFloat(style.paddingRight) || 0);
    const out = overflowing(widths, widthOf(tail.current), room, items.findIndex((x) => x.querySelector('[aria-current]') !== null)).map((i) => items[i]?.dataset['item'] ?? '');
    all.forEach((x, i) => { x.hidden = was[i] ?? false; });
    delete row.current.dataset['measuring'];
    setMeasured((now) => (now.join() === out.join() ? now : out));
  }, []);
  // before the screen is drawn, whenever something that has a width may have changed
  useLayoutEffect(() => {
    if (!phone) measure();
  }, [phone, measure, folders, primaryUnread, current, held, t]);
  const showCurrent = useCallback(() => reveal(row.current?.querySelector('[aria-current]')?.parentElement), []);
  // the room, and the size of the text
  useEffect(() => {
    const first = row.current?.firstElementChild;
    if (!strip.current || !first || typeof ResizeObserver === 'undefined') return undefined;
    const seen = new ResizeObserver(phone ? showCurrent : measure);
    seen.observe(strip.current);
    seen.observe(first);
    return () => seen.disconnect();
  }, [phone, measure, showCurrent]);
  const hidden = phone ? NONE : measured;
  const out = folders.filter((f) => hidden.includes(f.folder.folderId));
  // an item that no longer fits gives the focus to the button it went behind, and the button to the last item
  useLayoutEffect(() => {
    const at = document.activeElement;
    if (!at || !strip.current?.contains(at) || at.closest('[hidden]') === null) return;
    const shown = strip.current.querySelectorAll<HTMLElement>('li:not([hidden]) > button, .strip-more:not([hidden]) > button');
    shown[shown.length - 1]?.focus();
  }, [hidden]);
  useLayoutEffect(() => {
    if (phone) showCurrent();
  }, [phone, current, showCurrent]);

  /** The folder whose menu is open, and where its item is. */
  const [own, setOwn] = useState<{ id: string; from: number; end: boolean } | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const owner = folders.find((f) => f.folder.folderId === own?.id)?.folder;
  const openMenu = (id: string, button: HTMLButtonElement) => {
    const nav = strip.current?.getBoundingClientRect();
    if (id === PRIMARY || !nav) return;
    const box = button.getBoundingClientRect();
    const rtl = getComputedStyle(button).direction === 'rtl';
    const [from, to] = rtl ? [nav.right - box.right, nav.right - box.left] : [box.left - nav.left, box.right - nav.left];
    const end = from + to > nav.width; // past the middle it ends where the item ends
    opener.current = button;
    button.focus();
    setOwn({ id, from: Math.max(0, end ? to : from), end });
  };
  /** A finger on an item: `done` once its menu came, and then lifting it is no press. */
  const rest = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout>; done: boolean } | null>(null);
  const endRest = () => clearTimeout(rest.current?.timer);
  useEffect(() => () => clearTimeout(rest.current?.timer), []);
  const hold = (id: string) => (id === PRIMARY ? {} : {
    'aria-keyshortcuts': 'Shift+F10',
    onContextMenu: (e: React.MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      openMenu(id, e.currentTarget);
    },
    onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => {
      if (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey)) return;
      e.preventDefault(); // not every system makes a menu of it
      openMenu(id, e.currentTarget);
    },
    onPointerDown: (e: PointerEvent<HTMLButtonElement>) => {
      endRest();
      rest.current = null;
      if (e.pointerType !== 'touch') return;
      const button = e.currentTarget;
      const mine = { x: e.clientX, y: e.clientY, done: false, timer: setTimeout(() => {
        mine.done = true;
        openMenu(id, button);
      }, REST_MS) };
      rest.current = mine;
    },
    onPointerMove: (e: PointerEvent<HTMLButtonElement>) => {
      if (rest.current && Math.hypot(e.clientX - rest.current.x, e.clientY - rest.current.y) > REST_PX) endRest();
    },
    onPointerUp: endRest,
    onPointerCancel: endRest,
    onTouchEnd: (e: React.TouchEvent) => {
      if (rest.current?.done) e.preventDefault(); // no press on what lies under the finger now
    },
  });

  const spoken = (unread: number, partial: boolean) => t('folders.strip.unread', { count: amount(t, unread, partial) });
  const written = (unread: number, partial: boolean) => (unread > MOST_SHOWN ? `${MOST_SHOWN}+` : amount(t, unread, partial));
  const item = (id: string, name: string, unread: number, partial: boolean, icon: React.ReactNode, to: MailboxSelection) => {
    const short = shortName(name);
    return (
      <StripPlace key={id} id={id} hidden={hidden.includes(id) && id !== current} {...(held?.[id] === undefined ? {} : { style: { minInlineSize: held[id] } })}>{(drop) => (
        <button type="button" className="strip-item" data-strip={id} {...(drop === null ? {} : { 'data-drop': drop })} title={name} {...(id === current ? { 'aria-current': 'page' as const } : {})}
          {...hold(id)}
          onClick={() => {
            const rested = rest.current?.done === true;
            rest.current = null;
            if (rested) return;
            setOwn(null);
            onOpen(to);
          }}>
          {icon}
          <span className="strip-name" dir="auto" data-bold={short} aria-hidden={short !== name}>{short}</span>
          {short === name ? null : <span className="visually-hidden">{name}</span>}
          {unread > 0 ? <span className="strip-count" aria-hidden="true">{written(unread, partial)}</span> : null}
          {unread > 0 ? <>{' '}<span className="visually-hidden">{spoken(unread, partial)}</span></> : null}
        </button>
      )}</StripPlace>
    );
  };
  const n = out.length;
  const { drag, over } = useDrag();
  /** "{n} more" opened for what is dragged: until that is over, and without taking the focus. */
  const [opened, setOpened] = useState(false);
  const resting = over?.target === MORE;
  useEffect(() => {
    if (!resting) return undefined;
    const timer = setTimeout(() => setOpened(true), OPEN_MS);
    return () => clearTimeout(timer);
  }, [resting]);
  if (opened && drag === null) setOpened(false);
  const order = useRef(folders);
  useEffect(() => {
    order.current = folders;
  });
  const gestures = useGestures({
    row: (at) => {
      const row = at.closest<HTMLElement>('[data-strip]');
      return row && { row, drag: row.dataset['strip'] !== PRIMARY };
    },
    plan: (row) => {
      const folderId = row.dataset['strip'] ?? '';
      return {
        drag: { kind: 'sort', list: 'strip', folderId, place: (beside, after) => sortedPlace(order.current.map((f) => f.folder.folderId), folderId, beside, after) },
        onPlace: (place) => {
          const moved = order.current.find((f) => f.folder.folderId === folderId);
          if (moved) commands.movePin(moved.folder, place);
        },
      };
    },
  });
  const unreadOut = out.some((f) => f.unread > 0);
  const label = t('folders.strip.label');
  return (
    <nav ref={strip} className="folder-strip" aria-label={label} inert={behind} {...(phone ? { 'data-phone': '' } : {})} {...gestures}
      onPointerEnter={(e) => {
        if (e.pointerType === 'mouse' && !phone) setHeld(Object.fromEntries([...(row.current?.querySelectorAll<HTMLElement>('li:not([hidden])') ?? [])].map((li) => [li.dataset['item'] ?? '', widthOf(li)])));
      }}
      onPointerLeave={() => setHeld(null)}>
      <ul ref={row} className="strip-items" onFocus={(e: FocusEvent<HTMLElement>) => { if (phone) reveal(e.target.closest('li')); }}>
        {item(PRIMARY, t('mail.tree.primary'), primaryUnread, false, <Icon of={inbox} />, { kind: 'view', view: 'primary' })}
        {folders.map(({ folder, unread, partial }) => item(folder.folderId, folder.name, unread, partial,
          <span className="folder-ink" data-ink={folder.color}><Icon of={folderShape(folder.icon)} /></span>, { kind: 'user-folder', folderId: folder.folderId }))}
      </ul>
      {own && owner ? (
        <span className="menu-layer strip-menu" style={{ insetInlineStart: own.from }}>
          <Menu open onClose={() => setOwn(null)} opener={opener} label={t('folders.more', { folder: owner.name })} placement={own.end ? 'end' : 'start'} entries={stripMenu(t, owner, folders.length, commands)} />
        </span>
      ) : null}
      {phone ? null : (
        <span ref={tail} className="menu-layer strip-more" hidden={n === 0}>
          <button ref={more} type="button" className="strip-item" data-action="strip-more" data-drop-more="" aria-haspopup="menu" aria-expanded={menu && n > 0} {...(unreadOut ? { 'data-unread': '', 'aria-label': t('folders.strip.moreUnread', { n }) } : {})}
            onClick={() => setMenu((open) => !open)}>
            <span>{t('folders.strip.more', { n })}</span>
            <span className="strip-dot" aria-hidden="true" />
            <Icon of={chevronDown} small />
          </button>
          {opened && n > 0 ? <ul className="menu menu-end drop-menu" aria-label={label}>{out.map((f) => <DropRow key={f.folder.folderId} item={f} written={written} />)}</ul> : null}
          <Menu open={menu && n > 0} onClose={() => setMenu(false)} opener={more} label={label} placement="end"
            entries={out.map(({ folder, unread, partial }) => ({
              key: folder.folderId, label: folder.name, icon: folderShape(folder.icon), ink: folder.color,
              ...(unread > 0 ? { detail: written(unread, partial), spokenDetail: spoken(unread, partial) } : {}), onSelect: () => onOpen({ kind: 'user-folder', folderId: folder.folderId }),
            }))} />
        </span>
      )}
    </nav>
  );
}
