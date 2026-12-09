// SPDX-License-Identifier: AGPL-3.0-only
// Mail workspace (P11.02, UX-02; docs/product/ux.md design system): one component tree for every surface.
//   - sidebar: the mailbox tree (virtual views vs provider folders, each mailbox under its identity);
//   - list: the selected view (Important, Needs review, All Inbox; account filter) or provider folder, with the kind of
//     list and, for a folder, its mailbox in the header;
//   - reader / composer.
// Width decides the layout (layout.ts): three panes with a collapsible sidebar, two adaptive panes, or a one-pane
// navigation stack with Back buttons (no gesture needed). Everything here reads the local store; the only writes are
// the reader's explicit Archive and the composer, as in the basic mail screen (I-07, I-08).
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { InboxCounts, MailboxAccount } from '../../store/importance';
import type { StoredMessage } from '../../store/localStore';
import type { MailboxFolder } from '../../store/mailboxes';
import { type BodySource, type MailStoreCaller, MessagePager } from '../../store/mailbox';
import { Composer } from './Composer';
import { WhyImportant, mailboxLabels } from './ImportantInbox';
import { InboxList } from './InboxList';
import { MailboxTree, type MailboxSelection, VIEW_TITLE, buildMailboxTree } from './MailboxTree';
import { MessageReader } from './MessageReader';
import { type PaneStage, paneLayout, visiblePanes } from './layout';

export interface MailWorkspaceProps {
  store: MailStoreCaller;
  bodySource: BodySource;
  /** Archives one message (the mail runtime's archive); without it the reader shows no Archive button. */
  onArchive?(message: StoredMessage): Promise<void>;
  /** A new value reloads lists, counts and folders (the store changed underneath). */
  refreshKey?: number;
  /** Fixed width in px (tests, embedding); omitted = the window width, following resizes. */
  width?: number;
}

const NO_COUNTS: InboxCounts = { importantUnread: 0, review: 0 };
const IMPORTANT: MailboxSelection = { kind: 'view', view: 'important' };

function useWidth(fixed: number | undefined): number {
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

export function MailWorkspace({ store, bodySource, onArchive, refreshKey, width: fixedWidth }: MailWorkspaceProps) {
  const t = useT();
  const layout = paneLayout(useWidth(fixedWidth));
  const [selection, setSelection] = useState<MailboxSelection>(IMPORTANT);
  const [filter, setFilter] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<MailboxAccount[] | null>(null);
  const [folders, setFolders] = useState<MailboxFolder[]>([]);
  const [counts, setCounts] = useState<InboxCounts>(NO_COUNTS);
  const [open, setOpen] = useState<StoredMessage | null>(null);
  const [why, setWhy] = useState<StoredMessage | null>(null);
  const [composing, setComposing] = useState(false);
  const [stage, setStage] = useState<PaneStage>('list');
  const [collapsed, setCollapsed] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [metaKey, setMetaKey] = useState(0);

  // A selection or filter whose mailbox is no longer active (disabled, removed) falls back.
  const known = (id: string) => accounts === null || accounts.some((a) => a.accountId === id);
  const current: MailboxSelection = selection.kind === 'folder' && !known(selection.accountId) ? IMPORTANT : selection;
  const active = filter !== null && !known(filter) ? null : filter;

  const pager = useMemo(() => current.kind === 'view'
    ? new MessagePager(store, { inbox: active === null ? { view: current.view } : { view: current.view, accountId: active } })
    : new MessagePager(store, { accountId: current.accountId, folderId: current.folderId }),
  // `current` is the selection state or the IMPORTANT constant: its identity changes only on a new selection.
  [store, current, active]);
  const state = useSyncExternalStore(pager.subscribe, pager.snapshot);
  const loadMore = useCallback(() => void pager.loadMore(), [pager]);

  useEffect(() => {
    let live = true;
    Promise.all([store.call('listAccounts'), store.call('listMailboxFolders'), store.call('inboxCounts')]).then(([a, f, c]) => {
      if (!live) return;
      setAccounts(a);
      setFolders(f);
      setCounts(c);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, refreshKey, metaKey]);

  const shownKey = useRef(refreshKey);
  useEffect(() => {
    if (shownKey.current === refreshKey) return;
    shownKey.current = refreshKey;
    void pager.refresh();
  }, [pager, refreshKey]);

  // One-pane stack: after a navigation, focus moves to the heading of the pane that came in.
  const [navigated, setNavigated] = useState(false);
  const listHeading = useRef<HTMLHeadingElement>(null);
  const readerHeading = useRef<HTMLHeadingElement>(null);
  const treePane = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!navigated || layout !== 'one') return;
    if (stage === 'list') listHeading.current?.focus();
    else if (stage === 'reader') readerHeading.current?.focus();
    else treePane.current?.querySelector<HTMLElement>('.tree-item[aria-current="page"]')?.focus();
  }, [stage, layout, navigated]);
  const go = (next: PaneStage) => {
    setNavigated(true);
    setStage(next);
  };

  const labels = useMemo(() => mailboxLabels(accounts ?? [], t), [accounts, t]);
  const tree = useMemo(() => buildMailboxTree(accounts ?? [], folders, counts, labels), [accounts, folders, counts, labels]);
  const panes = visiblePanes(layout, stage, layout === 'three' ? !collapsed : drawer);
  const sendFrom = (current.kind === 'folder' ? current.accountId : active) ?? accounts?.[0]?.accountId ?? null;

  const select = (s: MailboxSelection) => {
    setSelection(s);
    setOpen(null);
    setWhy(null);
    setComposing(false);
    setDrawer(false);
    go('list');
  };
  const archive = onArchive && open ? () => {
    const m = open;
    setOpen(null);
    setWhy(null);
    go('list');
    void onArchive(m).then(() => {
      setMetaKey((n) => n + 1);
      return pager.refresh();
    });
  } : undefined;

  if (accounts !== null && accounts.length === 0) {
    return <p className="unified-empty" data-unified="no-accounts">{t('mail.unified.noAccounts')}</p>;
  }

  const folder = current.kind === 'folder' ? folders.find((f) => f.accountId === current.accountId && f.folderId === current.folderId) : undefined;
  const title = current.kind === 'view' ? t(VIEW_TITLE[current.view]) : folder?.name ?? '';
  const explains = current.kind === 'view' && current.view !== 'all';
  const emptyText = current.kind === 'folder' ? t('mail.workspace.folderEmpty')
    : current.view === 'important' ? t('mail.unified.importantEmpty')
      : current.view === 'review' ? t('mail.unified.reviewEmpty') : t('mail.workspace.allEmpty');
  const sidebarShown = layout === 'three' ? !collapsed : drawer;

  return (
    <div className="workspace mail" data-mail="ready" data-layout={layout} data-stage={stage}
      data-sidebar={panes.sidebar ? 'open' : 'closed'}
      data-selection={current.kind === 'view' ? `view:${current.view}` : `folder:${current.folderId}`} data-filter={active ?? 'all'}>
      {panes.sidebar ? (
        <aside className="workspace-pane workspace-sidebar" ref={treePane}>
          <MailboxTree tree={tree} selected={current} onSelect={select} />
        </aside>
      ) : null}
      {panes.list ? (
        <section className="workspace-pane mail-list" aria-labelledby="workspace-list-title">
          <header className="pane-header">
            {layout === 'one' ? (
              <button type="button" data-action="back" onClick={() => go('nav')}>{t('mail.workspace.back')}</button>
            ) : (
              <button type="button" data-action="toggle-sidebar" aria-expanded={sidebarShown}
                onClick={() => (layout === 'three' ? setCollapsed((c) => !c) : setDrawer((d) => !d))}>
                {sidebarShown ? t('mail.workspace.hideSidebar') : t('mail.workspace.showSidebar')}
              </button>
            )}
            <h2 id="workspace-list-title" className="pane-title" tabIndex={-1} ref={listHeading} dir="auto">{title}</h2>
            <span className="pane-kind" data-kind={current.kind}>
              {current.kind === 'view' ? t('mail.workspace.viewKind') : t('mail.workspace.folderKind', { mailbox: labels.get(current.accountId) ?? '' })}
            </span>
            <span className="pane-spacer" />
            {current.kind === 'view' && (accounts?.length ?? 0) > 1 ? (
              <label className="unified-filter">
                <span>{t('mail.unified.accountFilter')}</span>
                <select id="workspace-account-filter" value={active ?? ''} onChange={(e) => {
                  setFilter(e.currentTarget.value === '' ? null : e.currentTarget.value);
                  setWhy(null);
                }}>
                  <option value="">{t('mail.unified.allAccounts')}</option>
                  {(accounts ?? []).map((a) => <option key={a.accountId} value={a.accountId}>{labels.get(a.accountId) ?? a.providerPreset}</option>)}
                </select>
              </label>
            ) : null}
            {sendFrom ? (
              <button type="button" data-action="compose" onClick={() => {
                setComposing(true);
                go('reader');
              }}>{t('mail.compose.new')}</button>
            ) : null}
          </header>
          {why && explains && current.kind === 'view' ? <WhyImportant message={why} view={current.view} onClose={() => setWhy(null)} /> : null}
          <InboxList state={state} selectedId={open?.messageId ?? null} onLoadMore={loadMore}
            onOpen={(m) => {
              setOpen(m);
              setComposing(false);
              go('reader');
            }}
            {...(current.kind === 'view' && active === null && (accounts?.length ?? 0) > 1 ? { accountLabel: (id: string) => labels.get(id) ?? '' } : {})}
            showImportance={current.kind === 'view' && current.view !== 'important'}
            emptyText={emptyText}
            {...(explains && current.kind === 'view' ? {
              rowAside: (m: StoredMessage) => (
                <button type="button" className="inbox-why" data-action="why" data-message-id={m.messageId}
                  aria-expanded={why?.messageId === m.messageId} onClick={() => setWhy(why?.messageId === m.messageId ? null : m)}>
                  {current.view === 'important' ? t('mail.why.open') : t('mail.why.openReview')}
                </button>
              ),
            } : {})} />
        </section>
      ) : null}
      {panes.reader ? (
        <section className="workspace-pane mail-detail workspace-reader" aria-labelledby={layout === 'one' ? 'workspace-reader-back' : undefined}>
          {layout === 'one' ? (
            <header className="pane-header">
              <button type="button" data-action="back" onClick={() => go('list')}>{t('mail.workspace.back')}</button>
              <h2 id="workspace-reader-back" className="pane-title" tabIndex={-1} ref={readerHeading} dir="auto">{title}</h2>
            </header>
          ) : null}
          {composing && sendFrom ? (
            <Composer store={store} accountId={sendFrom} />
          ) : open ? (
            <MessageReader key={open.messageId} message={open} store={store} bodySource={bodySource} {...(archive ? { onArchive: archive } : {})} />
          ) : (
            <p className="pane-empty">{t('mail.reader.none')}</p>
          )}
        </section>
      ) : null}
    </div>
  );
}
