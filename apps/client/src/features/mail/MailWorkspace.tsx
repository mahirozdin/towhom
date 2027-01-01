// SPDX-License-Identifier: AGPL-3.0-only
// Mail workspace (P11.02, UX-02; docs/product/ux.md design system): one component tree for every surface.
//   - sidebar: the mailbox tree (virtual views vs provider folders, and one row per mailbox);
//   - list: the selected view (Primary, where the app opens; All Inbox, Important, Needs review) or row of provider folders (P24.07), both with the account
//     filter, with the kind of list and, for folders, their mailboxes in the header;
//   - reader / composer.
// Width decides the layout (layout.ts): three panes with a collapsible sidebar, two panes with the sidebar as a drawer
// over them (P22.02: the panes behind it are inert, the focus goes in and comes back), or a one-pane navigation stack with Back buttons (no gesture needed). Everything here reads the local store; the only writes are
// the explicit mail actions and the composer (I-07, I-08).
// P11.06 (`actions`): optimistic archive / delete / move / star / read on the open message or a selection, shown at
// once from an optimistic layer over the pager, committed through the outbox (mailActions.ts), with a result notice
// (partial success) and Undo; the mark-read preference decides whether opening an unread message marks it read.
// P21.02: wired in the shipped app. Nothing is marked read before the stored preference is known, and an opening marks
// at most once: "Mark as unread" on the open message stays. When the open message leaves the list, the next older one
// opens in its place (else the newer one; one pane: the list) and is marked read only after the delay.
// P11.07 (`search`): a search form over the list (UX-05); while a search is active the list shows local results first,
// then what the server-side provider search added, under a coverage indicator (mailSearch.ts, MailSearch.tsx).
// P21.03: wired in the shipped app. A result this device does not hold (`remoteOnly`) opens and can be answered; its headers
// are read once, when it opens (`search.envelope`), and it has no action until it arrives by sync. Another mailbox, view
// or folder ends the search.
// P22.03: the search opens in place of the list head (`searchOpen`): by its icon, by its key or from the palette. Closing it
// brings back the list from before, a list of the tree too, at the place where it stood.
// P11.09 (`health`): the state of connection and sync (SyncHealth.tsx): a few words in the foot of the sidebar, which open the
// details, and a notice over the list while something is wrong (P22.03).
// P10.06 (`screener`, UX-10): while the Screener is on (its switch is in Settings since P22.03), the Screener and Screened out
// views list first-time senders' and denied senders' mail (the store keeps them out of the inbox views), each row with
// Allow / Deny. A decision goes to the backend override first and the store records the backend's answer; nothing is
// moved, deleted or queued at the provider (I-07).
// P13.06 (`ai`, UX-14): the AI panel beside the open message (summary, reply draft, translate over its thread) and in
// the composer (rewrite, translate the draft); a reply draft applies only on the user's action and opens the composer
// with the candidate as the body (recipients stay the user's); nothing is sent or changed by AI (I-08).
// P13.07: while a search is active, AI search over its results (`ai.search`, AiSearch.tsx): a read-only answer with
// sources, searched scope and coverage.
// P12.03 (`commands`, UX-06): the command palette (Mod+K), remappable shortcuts with a collision check and row swipes
// (useWorkspaceCommands.tsx); every command is also a button, so no action needs a shortcut or a gesture.
// P21.10: Gmail's keys. The current row (`lastRow`) is the row focused or opened last: O opens it, X selects it, and J / K go
// on from it after U closed the message. The composer opens with the focus in it, so what is typed next is text.
// P12.04 (`reminders`, UX-09): Snooze / Follow up on the open message (in its bar, and the palette's snooze on the open
// message or selection), live snoozes keep their rows out of the lists until their time, and the Snoozed / Scheduled /
// Follow-ups lists (P22.03: entries of the tree, shown in the list pane; features/reminders). View state only (I-07).
// P22.17: J, K and O also work in the lists of entries (`stepEntry`). Where a row is a message J opens it, as in the lists of
// mail; a draft, a scheduled or an unsent message only takes the focus.
// P21.07: a new message starts from the mailbox of the filter, of a folder only one has, of the open message, or the one that sent
// last (kept on this device); the composer can move its draft to another mailbox.
// P12.10: with `reminders` the composer offers Send later (suggestions from the working hours) and a scheduled send
// shows in the list Scheduled, first as waiting for sync while it is still on this device.
// P10.07 (`actionViews`, UX-08): Action Required, Awaiting Reply and Possibly missed in the tree, with a date filter;
// each action row has its one-action correction ("Doesn't need action" / "No reply needed"): the backend override
// first (`task_correction`), then the store records the backend's answer and the row leaves only that view
// (ActionViews.tsx). View state only (I-07).
// P21.05: the Library entry `drafts` shows the unfinished drafts of this device in the list pane (DraftsView.tsx); a click
// opens the composer with that draft. Whatever closes the composer, it saves its text first (Composer.tsx).
// P22.02: the sidebar has a head (name, collapse, search), "New message" and a foot with the way to Settings (`onSettings`).
// Settings and the custom boxes are other screens; the workspace is kept behind them (SignedInMail.tsx). A composer is not:
// hidden, it would give its draft free and later go on from an old revision. `leaveTo` closes it first, which saves it, and
// the way back opens the draft again, with the field that had the focus and the chosen send time.
// P22.05: the composer stands beside the open message instead of replacing it: a reply in the lower half of the pane, a new
// message in a window over it. What a command does while a composer is open depends on whether it covers the message
// (`covers`; the table in docs/product/ux.md "Compose"). Going on to another message or box minimizes the draft, which stays
// mounted; one pane has no place for that, so leaving it saves and closes it.
// P25.07 (`userFolders`): the user's own folders in the sidebar (features/folders). The list of one is a list like the others: its filter
// and what was moved there decide what is in it, the store leaves out what a live snooze hides, and while mail is still being tested an
// empty one says how far that is.
// P25.09: a folder has a page: its filter under the title, which turns into the editor in place of the line and the list; its states;
// and in its rows the other folders that have the message, or that the user put it there.
// P26.03: Primary and the pinned folders stand in a strip over list and reader (FolderStrip.tsx), with the keys 1 to 9; on a phone over the list.
// P26.06: a message goes to a folder of the user through the Move menu (`moveToFolder`). That is an operation of the folders and no mail action:
// it has its own queue and no command to the provider (I-07). One panel says what moved (MoveQuestion.tsx); it stands at the end of the reader
// pane, or of the list while a composer is there.
// P26.07: the panel asks about the next ones; its answer changes the filters in the same operation (moveChoices.ts, MoveAnswers.tsx).
// P26.08: rows are dragged with the mouse (`dragRow`, dragStore.ts): a drop does what the Move menu, `moveToFolder` or `act` would. This component
// says once what is dragged and what is dropped, and does not render in between.
// P17.07 (accessibility audit): the keyboard focus is never dropped. When the focused element leaves the tree (a view
// switched by a shortcut or the palette, an archived row), the focus moves to the heading of the list pane, so a
// keyboard or screen-reader user stays in the workspace instead of restarting from the top of the document.
import { type KeyboardEvent, memo, startTransition, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { IconButton } from '../../design/controls/IconButton';
import { Notice } from '../../design/controls/Notice';
import { StateView } from '../../design/controls/StateView';
import { useBack } from '../../design/back';
import { trapTab } from '../../design/focusTrap';
import { Icon } from '../../design/Icon';
import { x } from '../../design/icons/entry';
import { filePen, forward, inbox, listFilter, mail, menu, reply, replyAll, search as searchIcon, settings as settingsIcon, squarePen } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import {
  ACTION_VIEWS, type ActionView, type BoxCounts, categoryOf, type InboxCounts, type InboxView, type MailboxAccount, POSSIBLY_MISSED_DAYS, daysAgo, isActionView,
} from '../../store/importance';
import type { TaskCorrector } from '../../sync/taskCorrection';
import { ActionWindowFilter, TaskCorrectionButton, type TaskCorrectionNotice, TaskCorrectionNoticeBar } from './ActionViews';
import type { StoredMessage } from '../../store/localStore';
import type { FolderGroup } from '../../store/folderGroups';
import type { FolderRef, MailboxFolder } from '../../store/mailboxes';
import type { HiddenMail, MailSpot } from '../../store/folderMembers';
import { type BodySource, type MailStoreCaller, MessagePager, type PagerState } from '../../store/mailbox';
import { AiSearch } from '../ai/AiSearch';
import { MessageAi } from '../ai/MessageAi';
import type { AiSource } from '../ai/aiPanel';
import { Composer, type ComposerFields, type ComposerFrame, type ComposerHandle, type ComposerProps, type ComposerWindow, type FailedSend } from './Composer';
import type { ReplyContext, ReplyMode } from '../../composer/reply';
import { mailtoFields } from '../../reader/mailto';
import { DEFAULT_SENDER_SETTING, LAST_SENDER_SETTING, newMessageSender } from '../../composer/sendFrom';
import { newDraftId } from '../../composer/draftId';
import { OpenDraftsContext } from '../../composer/openDrafts';
import type { LocalDraft } from '../../store/drafts';
import { draftsOf } from './draftCopies';
import { DraftList } from './DraftsView';
import { EntryPlaceContext, EntryPlaces } from './EntryList';
import { UnsentList } from './UnsentList';
import { isNotSent } from './unsent';
import { type AttachmentLister, knownOriginal, loadReplyContext } from './replyContext';
import { counted } from '../folders/counts';
import { useHeldRows } from '../folders/heldRows';
import { FilterLine } from '../folders/FilterLine';
import { DragCard, type TargetNames } from '../folders/DragCard';
import { type DragPlan, currentDrag } from '../folders/dragStore';
import { type DropReason, dropJudge, dropRequest, groupTarget, ownOf, ownTarget, viewTarget } from '../folders/dropTargets';
import { FolderStrip } from '../folders/FolderStrip';
import { leavesPlace } from '../folders/folderMoves';
import type { Chosen } from '../folders/MoveAnswers';
import { MoveQuestion } from '../folders/MoveQuestion';
import { MoveSheet } from '../folders/MoveSheet';
import { useFolderMoves } from '../folders/useFolderMoves';
import { FolderInk, FolderPageMenu } from '../folders/FolderHead';
import { useLasting } from '../folders/useLasting';
import { useOwnFolders } from '../folders/useOwnFolders';
import { folderShape } from '../folders/folderLook';
import { PRIMARY as PRIMARY_PLACE } from '../../store/folderOperations';
import type { UserFolderView } from '../../store/userFolders';
import type { UserFolderSource } from '../../sync/userFolders';
import { ActionBar, BulkBar } from './MailActions';
import { SelectionBar, SelectionHead } from './PhoneSelection';
import { Notices } from '../shell/Notices';
import { type MailNotices, queuedAccounts, useMailNotices } from '../shell/useMailNotices';
import {
  type ActionRequest, MARK_READ_SETTING, type MarkReadPreference, isDraft, leavesSearch, leavesShown, markReadDelay,
  markReadPreference, moveTargets, movedBy, nextOpen, optimisticState, runBatch,
} from './mailActions';
import { displayFolders, roleNames } from './folderNames';
import { NothingFound } from './listStates';
import { folderIcon } from './MoveMenu';
import { WhyImportant, mailboxLabels } from './ImportantInbox';
import { InboxList, type ListPlace } from './InboxList';
import type { FolderTag } from './InboxRow';
import { rowMarks } from './markMatches';
import { CountReads } from './countReads';
import { ENTRY_TITLE, type LibraryEntry, type ListEntry, MailboxTree, type MailboxSelection, VIEW_ICON, VIEW_TITLE, buildMailboxTree, needsModel } from './MailboxTree';
import { EMPTY_FIELDS, SearchCoverageBar, type SearchFields, SearchForm, fieldsToQuery } from './MailSearch';
import { MailSearch, type RemoteEnvelope, type RemoteEnvelopeReader, type SearchView, type ServerSearchSource, unavailableServerSearch } from './mailSearch';
import type { SearchQuery } from '../../store/search';
import { rowAccounts } from './rowAccount';
import type { MessageTools } from './messageTools';
import { MessageReader, type RemoteContentSources } from './MessageReader';
import type { AttachmentServices } from './attachmentFiles';
import { type PaneStage, paneLayout, visiblePanes } from './layout';
import { useWidth } from './useWidth';
import { ReconnectNotices, SyncFoot, SyncHealthProvider, type SyncHealthProps, SyncProblem } from './SyncHealth';
import { ScreenerNoticeBar, ScreenerRowActions, type ScreenerNotice } from './Screener';
import type { ScreenerChoice } from '../../store/screener';
import type { ScreenerDecider } from '../../sync/screener';
import { type WorkspaceCommands, useWorkspaceCommands } from '../commands/useWorkspaceCommands';
import { type CommandId, PINNED_COMMANDS, absentCommands } from '../commands/shortcuts';
import { type WorkspaceReminders, useReminders } from '../reminders/Reminders';

export interface MailWorkspaceProps {
  store: MailStoreCaller;
  bodySource: BodySource;
  /**
   * P21.11: the server sorts mail (its `classification` flag, ADR-0030). Without it the workspace
   * has no view, command, label or explanation that only a decision model can fill.
   */
  classification: boolean;
  /** P20.05: runs the mail runtimes now (a queued or held Send, a deleted draft), or that mailbox's; omitted = it waits for their next run. */
  kick?(accountId?: string): void;
  /** P20.08: told which messages are on screen, the open one first (their previews are fetched first). */
  onVisible?(messageIds: readonly string[]): void;
  /** A new value reloads lists, counts and folders (the store changed underneath). */
  refreshKey?: number;
  /** Fixed width in px (tests, embedding); omitted = the window width, following resizes. */
  width?: number;
  /** P11.06: mail actions on (action bar, selection, undo, mark-read on open); omitted = read-only views. */
  actions?: WorkspaceActions;
  /** P11.07: search on (form, local-first results, coverage, server completion); omitted = no search form. */
  search?: WorkspaceSearch;
  /** P13.06: the AI panel (backend AI through `createAiSource`); omitted = no AI controls. */
  ai?: AiSource;
  /** P11.08: attachment bytes for the reader's preview/save; default: unavailable source, browser download. */
  attachmentFiles?: AttachmentServices;
  /** P21.04: the image proxy and one-click unsubscribe for the reader; omitted = both report unavailable. */
  remoteContent?: RemoteContentSources;
  /** Lists a message's attachments for a forward whose original is not known yet; omitted = the forward says so. */
  listAttachments?: AttachmentLister;
  /** P11.09: connection / sync health over the list (the mail runtimes, storage status); omitted = not shown. */
  health?: WorkspaceHealth;
  /** P10.06: the Screener on (switch, Allow / Deny); omitted = no Screener controls. */
  screener?: WorkspaceScreener;
  /** P12.03: palette, shortcuts and row swipes (`device` from the PlatformAdapter); omitted = none of them. */
  commands?: WorkspaceCommands;
  /** P12.04: snooze, follow-up, the scheduled view and working hours (`createRemindersSource`); omitted = none. */
  reminders?: WorkspaceReminders;
  /** P10.07: Action Required / Awaiting Reply / Possibly missed with the one-action correction; omitted = no such views. */
  actionViews?: WorkspaceActionViews;
  /** P12.01: provider draft autosave for the composer (the backend's draft endpoints); omitted = local drafts only. */
  drafts?: ComposerProps['autosave'];
  /**
   * P21.06: a draft to open in the composer now (Undo in the outgoing bar), or a `list` ("Not sent", P22.03; Scheduled, P22.15); `done`
   * once it was taken.
   */
  reopen?: { draftId: string | null; list?: 'unsent' | 'scheduled' | null; done(): void };
  /** Where it stood when the app lock took it off the screen (P22.47); it is written here when it goes. */
  stood?: { mail: object | null };
  /** P21.09: new mail notifications: what a click opens, and which inbox needs none; omitted = no notifications. */
  arrivals?: WorkspaceArrivals;
  /** P12.21: the composer's From choices; omitted = From is the account's own address. */
  senders?: ComposerProps['senders'];
  /** P21.12: the mailboxes' own addresses by account ID, their names here; omitted = the provider presets. */
  addresses?: ReadonlyMap<string, string>;
  /** P10.11: the Library group's entries: `drafts` is shown here (P21.05), the host opens the others; omitted = no group. */
  library?: WorkspaceLibrary;
  /** P25.07: the user's own folders (`createUserFolderSource`); omitted = no section, no request. */
  userFolders?: UserFolderSource;
  /** P22.02: what can be told and undone, kept by the host over its screens; omitted = the workspace shows its own notices. */
  notices?: MailNotices;
  /** P22.02: opens Settings, another screen; omitted = no way there. */
  onSettings?(): void;
  /** P22.19: another number = show the inbox ("Continue to your inbox"); the first one says nothing. */
  inboxTurn?: number;
  /** P22.07: agent requests that wait for the member's approval, on the way to Settings; 0 or null = nothing to say. */
  waiting?: number | null;
}

export type WorkspaceHealth = Omit<SyncHealthProps, 'store' | 'labels' | 'refreshKey' | 'onChanged'> & {
  /** P25.06: a fill or a scan of the user's folders runs, so the numbers change several times a second. */
  filling?(): boolean;
};

export interface WorkspaceArrivals {
  /** What a clicked notification asks for: that message, or (`messageId: null`) Primary; `done` once it was taken. */
  wanted: { messageId: string | null } | null;
  done(): void;
  /** Told which list is on screen; null = one that new mail does not come into (another view, a search). */
  showing(list: ListOnScreen | null): void;
}

/** P26.02: a list on screen that new mail comes into, and its account filter (null = every mailbox). */
export interface ListOnScreen {
  readonly list: 'all' | 'primary' | { readonly folderId: string };
  readonly accountId: string | null;
}

export interface WorkspaceLibrary {
  entries: readonly LibraryEntry[];
  open(entry: LibraryEntry): void;
}

export interface WorkspaceActionViews {
  /** Sends a task correction to the backend (`createTaskCorrector`); resolves to the user's priority it answered. */
  correct: TaskCorrector;
}

/** The date filter a view opens with: Possibly missed covers the last days, the action views any time. */
const defaultWindow = (view: InboxView): number | null => (view === 'possibly_missed' ? POSSIBLY_MISSED_DAYS : null);

export interface WorkspaceScreener {
  /** Sends a decision to the backend (`createScreenerDecider`); resolves to the choice the backend recorded. */
  decide: ScreenerDecider;
}

export interface WorkspaceSearch {
  /** Server-side provider search (`POST /v1/search`); default: unavailable until the backend serves it. */
  server?: ServerSearchSource;
  /** P21.03: the headers of a result this device does not hold; omitted = such a result cannot be answered. */
  envelope?: RemoteEnvelopeReader;
}

export interface WorkspaceActions {
  /** Called once actions were committed locally, with their mailboxes: the mail runtimes then send the outbox. */
  onQueued?(accountIds: readonly string[]): void;
  /** Delay of the "mark as read after a moment" preference (default MARK_READ_DELAY_MS). */
  markReadDelayMs?: number;
  /** How long a settled notice stays (default 10 s; 0 = until dismissed). */
  noticeMs?: number;
}

/** Optimistic layer entry: what the UI already shows for a message before the store's projection arrives. */
interface Optimistic {
  token: number;
  hide: boolean;
  seen?: boolean;
  flagged?: boolean;
}

function withOptimistic(state: PagerState, layer: ReadonlyMap<string, Optimistic>): PagerState {
  if (layer.size === 0) return state;
  const items = state.items.filter((m) => !layer.get(m.messageId)?.hide).map((m) => {
    const o = layer.get(m.messageId);
    if (!o || (o.seen === undefined && o.flagged === undefined)) return m;
    return { ...m, pending: true, flags: { ...m.flags, ...(o.seen === undefined ? {} : { seen: o.seen }), ...(o.flagged === undefined ? {} : { flagged: o.flagged }) } };
  });
  return { ...state, items };
}

const unreadIn = (rows: readonly StoredMessage[]) => rows.filter((m) => !m.flags.seen).length;

// An action's urgent update (the optimistic layer: rows leave, flags flip) must stay within the ≤ 50 ms feedback
// budget, so the panes it does not change skip that render: the mailbox tree and the open
// message's reader re-render only when their own props change (their callbacks are stable).
const Tree = memo(MailboxTree);
const Reader = memo(MessageReader);
const Strip = memo(FolderStrip);

const NO_COUNTS: InboxCounts | BoxCounts = { importantUnread: 0, review: 0 };
/** Device setting: "Folders in your accounts" is open in the tree (P24.07). */
const FOLDERS_OPEN_SETTING = 'tree.provider_folders';
/** Device setting: the sidebar of the three panes is collapsed (P22.17). */
const COLLAPSED_SETTING = 'sidebar.collapsed';
/** The lists of entries whose rows open something, and those whose rows are received messages. */
const OPENING: readonly ListEntry[] = ['snoozed', 'followups', 'drafts'];
const OF_MESSAGES: readonly ListEntry[] = ['snoozed', 'followups'];
/** The boxes over all mailboxes that are empty in their own words. */
const OWN_EMPTY = ['starred', 'sent', 'archive', 'junk', 'trash'] as const;
/** From this window width the bulk bar has room for "Move to" (p22-design.md, P22.03a). */
const WIDE_BAR_PX = 1280;
/** From this window width the reader's bar holds every one of its actions (P22.04a). */
const FULL_BAR_PX = 768;
/** Below this window width a composer that is a window fills the reader pane (P22.05). */
const WINDOW_PX = 1280;

/** The headers of new mail take a moment: a line for each of them would push the list of Primary down and up again (P26.02) [PROPOSED]. */
const SCAN_LINE_MS = 1500;

const NOTHING_HIDDEN: HiddenMail = { messages: [], threads: [] };
/** The start view, and where everything leads whose list is gone, on every server (P26.02, owner decision KR46). */
const PRIMARY: MailboxSelection = { kind: 'view', view: 'primary' };
const IMPORTANT: MailboxSelection = { kind: 'view', view: 'important' };
const ALL_INBOX: MailboxSelection = { kind: 'view', view: 'all' };

/** What the composer writes: a new message, an answer, or a draft opened again. */
interface Composing {
  /** One opening of the composer: its draft gets another ID when it moves to another mailbox (P21.07). */
  turn: number;
  draftId: string;
  accountId?: string;
  initial?: Partial<ComposerFields>;
  reply?: ReplyContext;
  /** The whole of `reply`, which holds only what the row knew (P22.15). */
  rest?: Promise<ReplyContext>;
  draft?: LocalDraft;
  sendAt?: Date | null;
  /** The send it was before did not go through. */
  failure?: FailedSend | undefined;
  /** An answer: the message it stands under while that one is open, else it is a window (P22.36). */
  under?: string | undefined;
  /** The user made it cover the pane. */
  full?: boolean;
  /** A bar with the subject; the composer stays behind it. */
  min?: boolean;
  /** One pane: what the user saw when it was opened; closing it goes back there (default: the message, else the list). */
  from?: PaneStage;
}

/** What had the focus in the composer: the field and where in its text. */
interface ComposerField { id: string; start: number | null; end: number | null }

/** What the workspace left for another screen (P22.02). */
interface Away {
  focus: HTMLElement | null;
  composer: { compose: Composing; changed: boolean; field: ComposerField | null } | null;
}

/** Where the workspace stood when the app lock took it off the screen (P22.47, `Shell.stood`). */
interface Stood {
  selection: MailboxSelection;
  /** The row of provider folders it is, shown until the folders are read again. */
  group: FolderGroup | null;
  /** The user's folder it is, shown until they are read again. */
  folder: UserFolderView | null;
  filter: string | null;
  open: StoredMessage | null;
  stage: PaneStage;
  away: Away;
}

/** What a composer that was closed for another screen has again. */
const sizeOf = ({ under, full = false, min = false, failure, from }: Composing) => ({ under, full, min, failure, ...(from ? { from } : {}) });

/**
 * Focuses a heading as a sign of where the user is, not as a place to scroll to: the message stays where it was read (P22.44).
 * WebKit scrolls to it all the same, a moment later, when the field that had the focus is gone: that one scroll is taken back.
 */
function focusInPlace(heading: HTMLElement | null): void {
  heading?.focus({ preventScroll: true });
  const text = heading?.closest('.reader-scroll');
  const top = text?.scrollTop ?? 0;
  if (!text || top === 0) return;
  const stay = () => {
    text.scrollTop = top;
  };
  text.addEventListener('scroll', stay, { once: true });
  setTimeout(() => text.removeEventListener('scroll', stay), 300);
}

/** A list by the name `data-selection` has for it. */
const listName = (s: MailboxSelection): string => (s.kind === 'view' ? `view:${s.view}` : s.kind === 'group' ? `group:${s.key}` : `user-folder:${s.folderId}`);
/** The entry of the open list in the tree, unless it is folded away. */
const CURRENT_ENTRY = '.tree-items:not([hidden]) .tree-item[aria-current="page"]';
/** The current box takes the focus; the first one, when the current one stands in the folded list. */
const focusTree = (pane: HTMLElement | null) => (pane?.querySelector<HTMLElement>(CURRENT_ENTRY) ?? pane?.querySelector<HTMLElement>('.tree-item'))?.focus();

function composerField(): ComposerField | null {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || el.id === '' || !el.closest('form.composer')) return null;
  const text = el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && el.type === 'text') ? el : null;
  return { id: el.id, start: text?.selectionStart ?? null, end: text?.selectionEnd ?? null };
}

export function MailWorkspace({ store, bodySource, classification, kick, onVisible, refreshKey, width: fixedWidth, actions, search, attachmentFiles, remoteContent, listAttachments, health, screener, ai, commands, reminders, actionViews: corrections, userFolders, drafts, reopen, arrivals, senders, addresses, library, notices: hostNotices, onSettings, waiting, inboxTurn, stood }: MailWorkspaceProps) {
  const t = useT();
  const locale = useLocale();
  const actionViews = classification ? corrections : undefined;
  const width = useWidth(fixedWidth);
  const layout = paneLayout(width);
  const [before] = useState(() => (stood?.mail ?? null) as Stood | null);
  const [selection, setSelection] = useState<MailboxSelection>(before?.selection ?? PRIMARY);
  const [filter, setFilter] = useState<string | null>(before?.filter ?? null);
  const [accounts, setAccounts] = useState<MailboxAccount[] | null>(null);
  const [providerFolders, setFolders] = useState<MailboxFolder[]>([]);
  /** P21.12: under the names shown on screen. */
  const folders = useMemo(() => displayFolders(providerFolders, t), [providerFolders, t]);
  const [counts, setCounts] = useState<InboxCounts | BoxCounts>(NO_COUNTS);
  const [open, setOpen] = useState<StoredMessage | null>(before?.open ?? null);
  const [why, setWhy] = useState<StoredMessage | null>(null);
  const [composing, setComposing] = useState(false);
  const [compose, setCompose] = useState<Composing>({ turn: 0, draftId: '' });
  /** The draft whose composer takes the focus once it is there, and the field, when it is known. */
  const focusComposer = useRef<string | null>(null);
  const focusField = useRef<ComposerField | null>(null);
  const composer = useRef<ComposerHandle>(null);
  /** A reply needs more room than its half of the pane. */
  const [roomy, setRoomy] = useState(false);
  /** Before a composer closes, or gives way to `next`: a message that only waited for its last check is told to be unsent (P22.44). */
  const leaveComposer = useRef<(next?: string) => void>(() => undefined);
  /** Opens the composer; the one before it closes and saves what it holds. */
  const startComposing = useCallback((c: Omit<Composing, 'draftId' | 'turn'> & { draftId?: string }) => {
    const draftId = c.draftId ?? newDraftId();
    leaveComposer.current(c.min ? undefined : draftId); // minimized, it does not show the message: its notice stays
    focusComposer.current = draftId;
    focusField.current = null;
    setCompose((before) => ({ ...c, draftId, turn: before.turn + 1 }));
    setRoomy(false);
    setComposing(true);
  }, []);
  const paneTurn = useRef(0);
  // P21.03: without its headers a message this device does not hold has nobody to answer; Reply asks for them again.
  const [answering, setAnswering] = useState<{ messageId: string; mode: ReplyMode; failed: boolean } | null>(null);
  /** The turn of an answer that waits for those headers; until its composer has the focus. */
  const awaited = useRef<number | null>(null);
  // P12.01, P22.15: Reply / Reply all / Forward of the open message. The composer opens at once, so what is typed next is in
  // it; the rest of the original follows. Only an answer that waits for headers opens later, unless the user went on to
  // something else meanwhile: it never replaces what is being written (P20 review r2).
  const newAnswer = (message: StoredMessage, mode: ReplyMode) => {
    const turn = ++paneTurn.current;
    // in a conversation the answered message may not be the open one (P22.40)
    const under = mode === 'forward' ? undefined : message.messageId;
    const begin = (remote?: RemoteEnvelope) => startComposing({
      under, accountId: message.accountId, reply: knownOriginal(remote ? { ...message, envelope: remote.envelope } : message, mode),
      rest: loadReplyContext(store, bodySource, message, mode, listAttachments, remote),
    });
    if (!message.remoteOnly) {
      setAnswering(null);
      begin();
      return;
    }
    const mine = { messageId: message.messageId, mode, failed: false };
    awaited.current = turn;
    setAnswering(mine);
    void readEnvelope(message).then((remote) => {
      const here = paneTurn.current === turn;
      if (here && !remote) awaited.current = null;
      setAnswering((a) => (a !== mine ? a : here && !remote ? { ...mine, failed: true } : null));
      if (here && remote) begin(remote);
    });
  };
  /** Headers of results this device does not hold, by message ID: read once, in memory only (P21.03). */
  const envelopes = useRef(new Map<string, Promise<RemoteEnvelope | null>>());
  const envelopeSource = search?.envelope;
  const readEnvelope = useCallback((m: Pick<StoredMessage, 'accountId' | 'messageId'>): Promise<RemoteEnvelope | null> => {
    const known = envelopes.current.get(m.messageId);
    if (known) return known;
    const read = (envelopeSource?.(m.accountId, m.messageId) ?? Promise.resolve(null)).catch(() => null).then((e) => {
      if (e) setOpen((o) => (o?.messageId === m.messageId && o.remoteOnly ? { ...o, envelope: e.envelope } : o));
      else envelopes.current.delete(m.messageId); // asked again next time
      return e;
    });
    envelopes.current.set(m.messageId, read);
    return read;
  }, [envelopeSource]);
  /** P22.04: what the open message offers in the bar over it. The bar follows a render later: it never delays the text. */
  const [tools, setTools] = useState<MessageTools | null>(null);
  const takeTools = useCallback((next: MessageTools | null) => startTransition(() => setTools(next)), []);
  const [chosenStage, setStage] = useState<PaneStage>(before?.stage ?? 'list');
  // one pane shows no empty reader (P22.04)
  const stage = layout === 'one' && chosenStage === 'reader' && !open && !composing ? 'list' : chosenStage;
  /** Null until the stored choice was read or the user made one. */
  const [chosenCollapsed, setCollapsed] = useState<boolean | null>(null);
  const collapsed = chosenCollapsed ?? false;
  useEffect(() => {
    let live = true;
    store.call('getSetting', COLLAPSED_SETTING).then((v) => live && setCollapsed((now) => now ?? v === true), () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  const collapse = (on: boolean) => {
    setCollapsed(on);
    void store.call('setSetting', COLLAPSED_SETTING, on).catch(() => undefined);
  };
  const [drawer, setDrawer] = useState(false);
  const [metaKey, setMetaKey] = useState(0);
  const [layer, setLayer] = useState<ReadonlyMap<string, Optimistic>>(new Map());
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  // P21.02: null until the stored choice was read; nothing is marked read before that
  const [markRead, setMarkRead] = useState<MarkReadPreference | null>(null);
  /** One opening of a message: the automatic mark-read belongs to it, not to the message. `byUser`: a row the user chose. */
  const [opening, setOpening] = useState({ turn: 0, byUser: true });
  /** The opening whose read state is decided: marked by itself once, or set by the user. */
  const readDecided = useRef(before?.open ? 0 : -1);
  /** The open message whose text is on the screen (P22.34). */
  const [bodyShown, setBodyShown] = useState<string | null>(null);
  const tokens = useRef(0);
  const [query, setQuery] = useState<SearchQuery | null>(null);
  const [found, setFound] = useState<SearchView | null>(null);
  const [searchFailed, setSearchFailed] = useState(false);
  /** What the search form starts with: the fields last searched, or empty after the search ended (a new `turn`). */
  const [searched, setSearched] = useState<{ turn: number; fields: SearchFields }>({ turn: 0, fields: EMPTY_FIELDS });
  const [screenerNotice, setScreenerNotice] = useState<ScreenerNotice | null>(null);
  const [deciding, setDeciding] = useState<ReadonlySet<string>>(new Set());
  // P10.07: the list's date filter (days, null = any time) and the moment it starts from, fixed when it is chosen
  const [dateWindow, setDateWindow] = useState<{ days: number | null; since?: string }>({ days: null });
  const [correcting, setCorrecting] = useState<ReadonlySet<string>>(new Set());
  const [taskNotice, setTaskNotice] = useState<TaskCorrectionNotice | null>(null);

  if (drawer && layout !== 'two') setDrawer(false);

  // P22.08: a window that became as narrow as a phone shows the composer alone, whatever its size was.
  const [laidOut, setLaidOut] = useState(layout);
  if (laidOut !== layout) {
    setLaidOut(layout);
    if (layout === 'one' && composing && !compose.min) setStage('reader');
  }
  // P22.05: where the composer stands. One pane shows it alone; leaving that pane closes it (below, before the screen is drawn).
  const homeless = laidOut === layout && composing && layout === 'one' && (compose.min || chosenStage !== 'reader');
  const frame: ComposerFrame | null = !composing ? null : compose.min ? 'min' : compose.full || layout === 'one' ? 'full' : compose.under !== undefined && compose.under === open?.messageId && !roomy ? 'reply' : 'window';
  /** Nothing of the open message can be seen: no key changes it. */
  const covers = frame === 'full' || (frame === 'window' && width < WINDOW_PX);
  /** The composer makes room for something else; in one pane, or with its message queued, it closes. */
  const tuck = useCallback(() => {
    if (layout === 'one' || composer.current?.queued()) {
      leaveComposer.current();
      setComposing(false);
    } else setCompose((c) => (c.min ? c : { ...c, min: true }));
  }, [layout]);
  const untuck = useCallback(() => setCompose((c) => (c.min ? { ...c, min: false } : c)), []);

  const labels = useMemo(() => mailboxLabels(accounts ?? [], t, addresses), [accounts, t, addresses]);
  /** The mailboxes in their order, by address (P24.04). */
  const named = useMemo(() => (accounts ?? []).map((a) => ({ accountId: a.accountId, address: labels.get(a.accountId) ?? a.providerPreset })), [accounts, labels]);
  const openDrafts = useContext(OpenDraftsContext);
  const ownNotices = useMailNotices({ store, openDrafts, onQueued: actions?.onQueued });
  const notices = hostNotices ?? ownNotices;
  /** Opens a folder of the user, or the start view in place of one that was just deleted; the list heading takes the focus. */
  const openOwn = useRef<(folderId: string | null) => void>(() => undefined);
  /** A row of the preview opens its message beside the editor. */
  const openPreviewed = useRef<(m: StoredMessage) => void>(() => undefined);
  const own = useOwnFolders({
    source: userFolders, store, tell: notices.folderTold, onPinned: notices.folderPinned, onNamed: notices.folderNamed, accounts: named, currentId: selection.kind === 'user-folder' ? selection.folderId : null,
    onOpen: (folderId) => openOwn.current(folderId), onChanged: () => setMetaKey((n) => n + 1),
    inPlace: layout !== 'one', counted: layout === 'one',
    onMessage: (messageId) => void store.call('getMessage', messageId).then((m) => { if (m) openPreviewed.current(m); }, () => undefined),
  });
  /** The names of the user's other folders, by ID and in their order: a new map only when one of them changed. */
  const otherFolders = JSON.stringify(selection.kind === 'user-folder' ? (own.list ?? []).filter((f) => f.folderId !== selection.folderId).map((f) => [f.folderId, f.name]) : []);
  const folderNames = useMemo(() => new Map(JSON.parse(otherFolders) as [string, string][]), [otherFolders]);
  // P26.01: what the rows of Primary name, and what decides which mail is in it
  const unpinned = JSON.stringify(selection.kind === 'view' && selection.view === 'primary' ? (own.list ?? []).filter((f) => f.pinPosition === null).map(({ folderId, name, icon, color }) => [folderId, { name, icon, color }]) : []);
  const folderTags = useMemo(() => new Map(JSON.parse(unpinned) as [string, FolderTag][]), [unpinned]);
  // P26.02: how far the filter is that has seen the least
  const slowestScan = (own.list ?? []).flatMap((f) => own.scanning(f) ?? []).reduce<{ done: number; total: number } | null>((a, b) => (a && a.done <= b.done ? a : b), null);
  const scanLasts = useLasting(slowestScan !== null, SCAN_LINE_MS);
  const pinKey = own.list === null ? null : JSON.stringify(own.list.map((f) => [f.folderId, f.pinPosition !== null]).sort());
  /** The pinned folders in the order of their pins (P26.03). */
  const ownItems = own.items;
  const pins = useMemo(() => (ownItems ?? []).filter((i) => i.folder.pinPosition !== null).sort((a, b) => (a.folder.pinPosition ?? 0) - (b.folder.pinPosition ?? 0)), [ownItems]);
  const libraryEntries = library?.entries;
  const wholeTree = useMemo(() => buildMailboxTree(accounts ?? [], folders, counts, labels, classification, actionViews !== undefined, libraryEntries ?? [], { ...roleNames(t), drafts: t('mail.tree.providerDrafts') }, own.items),
    [accounts, folders, counts, labels, classification, actionViews, libraryEntries, own.items, t]);
  // A selection or filter whose mailbox is no longer active (disabled, removed) falls back.
  const known = (id: string) => accounts === null || accounts.some((a) => a.accountId === id);
  // a Screener view falls back once the Screener is off (the store then counts no screener mail)
  const screenerGone = selection.kind === 'view' && (selection.view === 'screener' || selection.view === 'screened_out') && counts.screener === undefined;
  // a Smart box falls back while no categories are decided (the Smart group is not shown, P10.11)
  const smartGone = selection.kind === 'view' && categoryOf(selection.view) !== null && !('categories' in counts && counts.categories !== null);
  // P21.11: the server stopped sorting mail while such a view was open
  const modelGone = selection.kind === 'view' && !classification && needsModel(selection.view);
  // P24.07: a row of provider folders is there as long as one of its folders is; before the folders are read, as it was left
  const chosenGroup = selection.kind !== 'group' ? null : wholeTree.groups.find((g) => g.key === selection.key) ?? (accounts === null ? before?.group ?? null : null);
  const chosenOwn = selection.kind !== 'user-folder' ? null : own.list === null ? before?.folder ?? null : own.list.find((f) => f.folderId === selection.folderId) ?? null;
  // P25.07: another device deleted the open folder. Its Undo there does not bring this screen back to it.
  if (selection.kind === 'user-folder' && chosenOwn === null) setSelection(PRIMARY);
  const current: MailboxSelection = selection.kind === 'group' && chosenGroup === null || screenerGone || smartGone || modelGone ? PRIMARY : selection;
  /** The row of provider folders in the list pane; null = a view. */
  const group = current.kind === 'group' ? chosenGroup : null;
  /** The user's own folder in the list pane. */
  const ownFolder = current.kind === 'user-folder' ? chosenOwn : null;
  const wantedFilter = filter !== null && !known(filter) ? null : filter;
  // a mailbox without such a folder does not empty the row: the filter waits for the next list
  const active = group && !group.members.some((m) => m.accountId === wantedFilter) ? null : wantedFilter;
  const shownFolders = group?.members.filter((m) => active === null || m.accountId === active) ?? [];
  /** The same as text: the numbers of the row change with every sync, its folders seldom. */
  const foldersKey = JSON.stringify(shownFolders);

  const windowed = current.kind === 'view' && (isActionView(current.view) || current.view === 'possibly_missed') ? current.view : null;
  const since = windowed ? dateWindow.since : undefined;
  /** What the live snoozes hide: the store leaves it out of the list and number of Primary and of a folder, so that a page stays full. */
  const hiddenMail = useRef<HiddenMail>(NOTHING_HIDDEN);
  const pager = useMemo(() => current.kind === 'user-folder'
    ? new MessagePager(store, { userFolder: { folderId: current.folderId, ...(active === null ? {} : { accountId: active }), get snoozed() { return hiddenMail.current; } } })
    : current.kind === 'view' && current.view === 'primary'
    ? new MessagePager(store, { inbox: { view: current.view, ...(active === null ? {} : { accountId: active }), get snoozed() { return hiddenMail.current; } } })
    : current.kind === 'view'
    ? new MessagePager(store, {
      inbox: { view: current.view, ...(active === null ? {} : { accountId: active }), ...(since === undefined ? {} : { since }) },
    })
    : new MessagePager(store, { folders: JSON.parse(foldersKey) as FolderRef[] }),
  // `current` is the selection state or a constant (`PRIMARY`): its identity changes only on a new selection.
  [store, current, active, since, foldersKey]);
  const inPrimary = current.kind === 'view' && current.view === 'primary';
  // P26.21: new mail that a pinned folder can still take waits for its headers, in the list and in the number
  const { state: pagerState, held: heldMail, unread: heldNumber, counted: countedHeld, waits: rowsWait } = useHeldRows(pager, inPrimary, active, own.list);
  /** The list in the list pane that is not made of received mail; null = the selected view or folder (P22.03). */
  const [chosenEntry, setEntry] = useState<ListEntry | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  /** Where the list stood when the search, or in one pane another pane, took its place. */
  const [place, setPlace] = useState<(ListPlace & { list: string }) | null>(null);
  /** The same for the results of the search, in one pane. */
  const [foundPlace, setFoundPlace] = useState<ListPlace | null>(null);
  /** And for a list that is not made of received mail. */
  const [entryPlaces] = useState(() => new EntryPlaces());
  const entry = searchOpen ? null : chosenEntry;
  const searching = searchOpen && query !== null;
  const marks = useMemo(() => (query === null ? undefined : rowMarks(query)), [query]);
  const listState = useMemo<PagerState>(() => (searching
    ? { items: found ? [...found.local, ...found.server] : [], hasMore: false, loading: !searchFailed && (found === null || (found.serverPhase === 'searching' && found.local.length + found.server.length === 0)), error: searchFailed }
    : pagerState), [searching, found, searchFailed, pagerState]);
  const snoozed = useRef<(messageIds: readonly string[]) => void>(() => undefined);
  const { draftNotSent, dismissNotSent } = notices;
  useEffect(() => {
    leaveComposer.current = (next) => {
      if (next !== undefined) dismissNotSent(next);
      const left = composer.current?.notSent() ?? null;
      if (left !== null) draftNotSent(left);
    };
  }, [draftNotSent, dismissNotSent]);
  const leavePane = useRef(() => {
    leaveComposer.current();
    setComposing(false);
  });
  // an effect, not the render: the composer is asked what it holds while it is still there
  useLayoutEffect(() => {
    if (homeless) leavePane.current();
  }, [homeless]);
  // the message is on the screen again: nothing is left to tell
  const written = composing && !compose.min ? compose.draftId : null;
  useEffect(() => {
    if (written !== null) dismissNotSent(written);
  }, [written, dismissNotSent]);
  const rem = useReminders(reminders, store, refreshKey, () => setMetaKey((n) => n + 1), (ids) => snoozed.current(ids), notices);
  const hiddenKey = JSON.stringify({ messages: [...rem.hidden.messages].sort(), threads: [...rem.hidden.threads].sort() } satisfies HiddenMail);
  useLayoutEffect(() => {
    hiddenMail.current = JSON.parse(hiddenKey) as HiddenMail; // before the list asks for its first page
  }, [hiddenKey]);
  const optimistic = useMemo(() => withOptimistic(listState, layer), [listState, layer]);
  const shown = rem.visible(optimistic.items);
  // what the user did with the rows of Primary is in its number with the rows, before the list is read again
  const ownUnread = heldNumber === null ? null
    : Math.max(0, heldNumber - unreadIn(pagerState.items) + unreadIn(rem.visible((searching ? withOptimistic(pagerState, layer) : optimistic).items)));
  const tree = useMemo(() => (ownUnread === null || !wholeTree.views.some((v) => v.view === 'primary' && v.count !== ownUnread) ? wholeTree
    : { ...wholeTree, views: wholeTree.views.map((v) => (v.view === 'primary' ? { ...v, count: ownUnread } : v)) }), [wholeTree, ownUnread]);
  // Snoozed mail left the selection with its rows: a tick that came back hours later would be what the next key acts on (P22.44).
  const asleep = selected.size === 0 || shown.length === optimistic.items.length ? []
    : optimistic.items.filter((m) => selected.has(m.messageId) && !shown.includes(m)).map((m) => m.messageId);
  if (asleep.length > 0) setSelected(new Set([...selected].filter((id) => !asleep.includes(id))));
  // a live snooze keeps its rows out (only then is a new list object made)
  const state = shown.length === optimistic.items.length ? optimistic : { ...optimistic, items: shown };
  // The rows as last shown: while a list is read for the first time it is empty, and what comes next is still asked.
  const rows = useRef<readonly StoredMessage[]>([]);
  useEffect(() => {
    if (state.items.length > 0 || !state.loading) rows.current = state.items;
  });
  const serverSearch = search?.server ?? unavailableServerSearch;

  // A search starts on submit and ends the one before it; when the store changed (an action, a sync) this device is read
  // again, and the server is not (MailSearch).
  const running = useRef<MailSearch | null>(null);
  const searches = search !== undefined;
  const lastRun = useRef<{ query: SearchQuery; run: MailSearch } | null>(null);
  useEffect(() => {
    if (!searches || query === null) return undefined;
    const run = new MailSearch(store, serverSearch, query, (v) => {
      setSearchFailed(false);
      setFound(v);
    }, lastRun.current?.query === query ? lastRun.current.run : undefined);
    running.current = run;
    lastRun.current = { query, run };
    return () => {
      run.stop();
      running.current = null;
    };
  }, [store, searches, serverSearch, query]);
  useEffect(() => {
    const run = running.current;
    run?.refresh().catch(() => {
      if (running.current === run) setSearchFailed(true);
    });
  }, [store, searches, serverSearch, query, refreshKey, metaKey]);
  const startSearch = (q: SearchQuery) => {
    setFound(null);
    setFoundPlace(null);
    setSearchFailed(false);
    setSelected(new Set());
    setWhy(null);
    setQuery(q);
  };
  const endSearch = useCallback(() => {
    setQuery(null);
    setFound(null);
    setSearched((s) => ({ turn: s.turn + 1, fields: EMPTY_FIELDS }));
  }, []);
  // Try again and Dismiss of a refused change alter what the list shows, also without a connection (P21.02)
  const healthChanged = useCallback(() => {
    setMetaKey((n) => n + 1);
    void pager.refresh();
  }, [pager]);
  const loadMore = useCallback(() => void pager.loadMore(), [pager]);

  const filling = health?.filling;
  const countReads = useRef<CountReads | null>(null);
  const readOwn = own.read;
  useEffect(() => {
    let asked = 0;
    let shown = 0;
    let live = true;
    const reads = new CountReads(() => {
      const turn = ++asked;
      // P10.11: every Focus and Smart count from one store read
      Promise.all([store.call('listAccounts'), store.call('listMailboxFolders'), store.call('boxCounts', undefined, undefined, hiddenMail.current, true), readOwn(hiddenMail.current)]).then(([a, f, c, showOwn]) => {
        if (!live || turn < shown) return;
        shown = turn;
        setAccounts(a);
        setFolders(f);
        countedHeld(c);
        setCounts(c);
        showOwn();
      }, () => undefined);
    }, () => filling?.() === true);
    countReads.current = reads;
    return () => {
      live = false;
      reads.stop();
    };
  }, [store, filling, readOwn, countedHeld]);
  // P25.06: what the user did is counted at once (its rows left the list in the same event), a fill or a scan in its turn
  const countedMeta = useRef(-1);
  useEffect(() => {
    countReads.current?.changed(countedMeta.current !== metaKey || rowsWait());
    countedMeta.current = metaKey;
  }, [store, filling, readOwn, countedHeld, rowsWait, refreshKey, metaKey]);
  // P25.07, P26.01: a snooze that is new, over or undone changes the number of Primary and of a folder, and the rows that fill their page
  const countedHidden = useRef(hiddenKey);
  const refills = ownFolder !== null || inPrimary;
  useEffect(() => {
    if (countedHidden.current === hiddenKey) return;
    countedHidden.current = hiddenKey;
    countReads.current?.changed(true);
    if (refills) void pager.refresh();
  }, [hiddenKey, refills, pager]);
  // a pin that came or went, or a folder: other mail is in Primary, also without a connection
  const listedPins = useRef(pinKey);
  useEffect(() => {
    const before = listedPins.current;
    listedPins.current = pinKey;
    if (inPrimary && before !== null && before !== pinKey) void pager.refresh();
  }, [pinKey, inPrimary, pager]);

  useEffect(() => {
    if (!actions) return undefined;
    let live = true;
    // read again on the way back from Settings, where it is chosen; one that cannot be read never marks anything
    store.call('getSetting', MARK_READ_SETTING).then((v) => live && setMarkRead(markReadPreference(v)), () => live && setMarkRead((now) => now ?? 'manual'));
    return () => {
      live = false;
    };
  }, [store, actions, refreshKey]);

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
    if (stage === 'list') {
      if (!document.activeElement?.closest('.entry-list')) listHeading.current?.focus(); // else it is on its row already
    } else if (stage === 'reader') readerHeading.current?.focus();
    else focusTree(treePane.current);
  }, [stage, layout, navigated]);
  // P22.02: the drawer takes the focus to the current box and gives it back to its button.
  const drawerOpen = layout === 'two' && drawer;
  useEffect(() => {
    if (!drawerOpen) return undefined;
    const pane = treePane.current;
    const root = workspaceRoot.current;
    focusTree(pane);
    return () => {
      const now = document.activeElement;
      if (now === null || now === document.body || pane?.contains(now)) root?.querySelector<HTMLElement>('[data-action="toggle-sidebar"]')?.focus();
    };
  }, [drawerOpen]);
  // P17.07: focus rescue. The last focused element inside the workspace is remembered; after a render that removed it
  // while the document focus fell to <body>, the list heading (or, with no list pane, the reader heading) takes it.
  const workspaceRoot = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  /** P21.10: the current row, by message ID. */
  const lastRow = useRef<string | null>(null);
  /** The same in a list of entries: its row, and its place for when it is gone (P22.17). */
  const entryRow = useRef<{ row: Element; at: number } | null>(null);
  useEffect(() => {
    const root = workspaceRoot.current;
    if (!root) return undefined;
    const remember = (e: FocusEvent) => {
      if (!(e.target instanceof HTMLElement)) return;
      lastFocus.current = e.target;
      lastRow.current = e.target.closest('.mail-list li')?.querySelector<HTMLElement>('.inbox-row')?.dataset.messageId ?? lastRow.current;
      rememberEntry(e);
    };
    // a press too: not every browser gives a pressed button the focus
    const rememberEntry = (e: Event) => {
      const li = e.target instanceof Element ? e.target.closest('.entry-list > li') : null;
      if (li) entryRow.current = { row: li, at: [...(li.parentElement?.children ?? [])].indexOf(li) };
    };
    root.addEventListener('focusin', remember);
    root.addEventListener('click', rememberEntry);
    return () => {
      root.removeEventListener('focusin', remember);
      root.removeEventListener('click', rememberEntry);
    };
  }, []);
  useEffect(() => {
    const last = lastFocus.current;
    if (!last || last.isConnected) return;
    lastFocus.current = null;
    const now = document.activeElement;
    if (now !== null && now !== document.body) return;
    (listHeading.current ?? readerHeading.current)?.focus();
  });
  // only state setters inside: stable, so the memoized panes keep their props across an action
  const go = useCallback((next: PaneStage) => {
    const root = workspaceRoot.current;
    const box = root?.dataset['layout'] === 'one' && next !== 'list' ? root.querySelector('.inbox') : null;
    if (root && box) {
      const stood = { items: rows.current, top: box.scrollTop };
      if (root.dataset['search'] === 'active') setFoundPlace(stood);
      else setPlace({ ...stood, list: root.dataset['selection'] ?? '' });
    }
    setNavigated(true);
    setStage(next);
  }, []);

  const [chosenFolders, setChosenFolders] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    store.call('getSetting', FOLDERS_OPEN_SETTING).then((v) => {
      if (live && typeof v === 'boolean') setChosenFolders((now) => now ?? v);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  const foldersOpen = chosenFolders ?? true;
  const toggleFolders = useCallback(() => {
    setChosenFolders(!foldersOpen);
    void store.call('setSetting', FOLDERS_OPEN_SETTING, !foldersOpen).catch(() => undefined);
  }, [store, foldersOpen]);
  const panes = visiblePanes(layout, stage, layout === 'three' ? !collapsed : drawer);
  // P20.08: the open message's snippet and attachments are wanted before those of the rows around it.
  const openId = open?.messageId;
  useEffect(() => {
    if (openId !== undefined) lastRow.current = openId;
  }, [openId]);
  // P26.21: and the headers of a row that waits for them, which is not drawn
  const heldKey = JSON.stringify([...heldMail]);
  const showRows = useCallback((ids: readonly string[]) => onVisible?.([...(openId === undefined ? [] : [openId]), ...JSON.parse(heldKey) as string[], ...ids]), [onVisible, openId, heldKey]);
  const noRows = state.items.length === 0;
  useEffect(() => {
    if (noRows && heldKey !== '[]') showRows([]);
  }, [noRows, heldKey, showRows]);
  useEffect(() => {
    if (!panes.list && openId !== undefined) onVisible?.([openId]);
  }, [panes.list, openId, onVisible]);
  // The open message is a copy: when it was opened before its preview (or its headers) arrived, take it over.
  // One the device did not hold is an ordinary message once it is here (P21.03).
  const openWaits = open !== null && (open.remoteOnly === true || open.envelope?.attachments === undefined);
  useEffect(() => {
    if (openId === undefined || !openWaits) return undefined;
    let live = true;
    void Promise.resolve(store.call('getMessage', openId)).then((m) => {
      if (!live || !m) return;
      setOpen((o) => {
        if (o?.messageId !== openId) return o;
        if (o.remoteOnly) return { ...m, envelope: m.envelope?.attachments ? m.envelope : o.envelope };
        return m.envelope ? { ...o, envelope: m.envelope, ...(m.recipients ? { recipients: m.recipients } : {}) } : o;
      });
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, openId, openWaits, refreshKey]);
  const [lastSender, setLastSender] = useState<string | null>(null);
  const [defaultSender, setDefaultSender] = useState<unknown>(null);
  // read again on the way back from Settings, where the default is chosen
  useEffect(() => {
    let live = true;
    store.call('getSetting', LAST_SENDER_SETTING).then((v) => live && setLastSender((now) => now ?? (typeof v === 'string' ? v : null)), () => undefined);
    store.call('getSetting', DEFAULT_SENDER_SETTING).then((v) => live && setDefaultSender(v), () => undefined);
    return () => {
      live = false;
    };
  }, [store]);
  const sendFrom = newMessageSender({
    place: active ?? (group?.members.length === 1 ? group.members[0]?.accountId : undefined) ?? null, chosen: defaultSender, open: open?.accountId, last: lastSender, accounts: accounts?.map((a) => a.accountId) ?? null,
  });
  const mailboxes = useMemo(() => (accounts ?? []).map((a) => ({ accountId: a.accountId, label: labels.get(a.accountId) ?? a.providerPreset })), [accounts, labels]);

  const chooseWindow = useCallback((days: number | null) => setDateWindow(days === null ? { days } : { days, since: daysAgo(days) }), []);
  const isSearch = query !== null;
  const folderOpened = userFolders?.opened;
  const select = useCallback((s: MailboxSelection) => {
    paneTurn.current++;
    if (s.kind === 'user-folder') folderOpened?.();
    if (isSearch) endSearch();
    setSearchOpen(false);
    setPlace((p) => (p?.list === listName(s) ? p : null));
    setEntry(null);
    entryRow.current = null;
    // on a phone the same box is the way back to its list, at the place where it stood; elsewhere it is read anew, from its top
    setSelection((now) => (layout === 'one' && listName(now) === listName(s) ? now : s));
    chooseWindow(s.kind === 'view' ? defaultWindow(s.view) : null);
    setTaskNotice(null);
    setSelected(new Set());
    setOpen(null);
    setWhy(null);
    tuck();
    setDrawer(false);
    go('list');
  }, [go, layout, tuck, chooseWindow, isSearch, endSearch, folderOpened]);
  // P21.05: the drafts of this device, read again whenever one was saved, queued or deleted
  const [draftTurn, setDraftTurn] = useState(0);
  /** How often they changed, and the change `localDrafts` was read after. */
  const draftChanges = useRef({ all: 0, read: -1 });
  useEffect(() => openDrafts.subscribe(() => {
    draftChanges.current.all++;
    setDraftTurn((n) => n + 1);
  }), [openDrafts]);
  const listsDrafts = library?.entries.includes('drafts') === true;
  /** Null while they are read for the first time, or again for "Not sent". */
  const [localDrafts, setLocalDrafts] = useState<readonly LocalDraft[] | null>(null);
  const draftList = useMemo(() => localDrafts?.filter((d) => d.status === 'draft') ?? null, [localDrafts]);
  const unsent = useMemo(() => localDrafts?.filter(isNotSent) ?? null, [localDrafts]);
  useEffect(() => {
    if (!listsDrafts) return undefined;
    let live = true;
    const read = draftChanges.current.all;
    store.call('listDrafts').then((all) => {
      if (!live) return;
      draftChanges.current.read = read;
      setLocalDrafts(all);
    }, () => undefined);
    return () => {
      live = false;
    };
  }, [store, listsDrafts, draftTurn, refreshKey, metaKey]);
  if (chosenEntry === 'unsent' && unsent?.length === 0) setEntry(null); // the last one was edited or dismissed
  const { snoozed: snoozedCount, scheduled: scheduledCount, followups: followupCount } = rem.counts ?? {};
  const entries = useMemo<Partial<Record<ListEntry, number>>>(() => ({
    ...(listsDrafts ? { unsent: unsent?.length ?? 0, drafts: draftList?.length ?? 0 } : {}),
    ...(snoozedCount === undefined ? {} : { snoozed: snoozedCount }),
    ...(scheduledCount === undefined ? {} : { scheduled: scheduledCount }),
    ...(followupCount === undefined ? {} : { followups: followupCount }),
  }), [listsDrafts, unsent, draftList, snoozedCount, scheduledCount, followupCount]);
  const hostLibrary = library?.open;
  const leaveNow = useRef<(openScreen: () => void) => void>(() => undefined);
  const openEntry = useCallback((to: ListEntry | LibraryEntry) => {
    if (to === 'boxes') {
      if (hostLibrary) leaveNow.current(() => hostLibrary(to));
      return;
    }
    select(PRIMARY);
    setEntry(to);
  }, [hostLibrary, select]);
  const composeFrom = compose.accountId ?? sendFrom;
  const composeLimit = accounts?.find((a) => a.accountId === composeFrom)?.messageLimitBytes;
  const composedId = composing ? compose.draftId : null;
  const composedAs = compose.reply?.mode ?? compose.draft?.answers;
  const answers = composedAs !== undefined && composedAs !== 'forward';
  /** Ask in the turn the draft was read. */
  const continueDraft = (draft: LocalDraft, failure?: FailedSend) => {
    // an answer stands under its message, when that is the open one (P22.18)
    const under = draft.answers === 'reply' || draft.answers === 'replyAll' ? draft.originalMessageId : undefined;
    startComposing({ draftId: draft.draftId, accountId: draft.accountId, draft, ...openDrafts.lacking(draft), failure, under, from: stage });
    go('reader');
  };
  const openDraft = (draftId: string, failure?: FailedSend) => {
    const turn = ++paneTurn.current;
    if (draftId === composedId) {
      untuck();
      go('reader');
      return;
    }
    // a composer that just closed may still be saving this very draft
    void openDrafts.closed().then(() => store.call('getDraft', draftId)).then((draft) => {
      if (paneTurn.current !== turn) return;
      if (draft?.status !== 'draft') {
        setDraftTurn((n) => n + 1);
        return;
      }
      continueDraft(draft, failure);
    }, () => undefined);
  };
  /**
   * Reply, Reply all or Forward. An answer of this kind that was begun goes on (P22.44): the one in the composer, else the newest
   * draft. The drafts are read again only when one may have been saved since; until then no key is a command.
   */
  const answer = (message: StoredMessage, mode: ReplyMode) => {
    if (composing && composedAs === mode && (compose.reply?.original.messageId ?? compose.draft?.originalMessageId) === message.messageId) {
      paneTurn.current++;
      untuck();
      document.getElementById('composer-body')?.focus();
      return;
    }
    const begun = (all: readonly LocalDraft[] | null) => all?.find((d) => d.status === 'draft' && d.originalMessageId === message.messageId && d.answers === mode);
    if (!listsDrafts || (draftChanges.current.read === draftChanges.current.all && !openDrafts.closes() && !begun(localDrafts))) {
      newAnswer(message, mode);
      return;
    }
    const mine = { messageId: message.messageId, mode, failed: false };
    const turn = ++paneTurn.current;
    awaited.current = turn;
    setAnswering(mine);
    const goOn = (draft?: LocalDraft) => {
      setAnswering((a) => (a === mine ? null : a));
      if (paneTurn.current !== turn) return;
      if (draft) continueDraft(draft);
      else newAnswer(message, mode);
    };
    void openDrafts.closed().then(() => store.call('listDrafts')).then((all) => goOn(begun(all)), () => goOn());
  };
  const away = useRef<Away | null>(null);
  /** The composer was closed for another screen and opens again on the way back: for Back it is still open. */
  const [composerWaits, setComposerWaits] = useState(false);
  /** Opens another screen. The composer closes before it, in this turn, so that its last save is on its way. */
  const leaveTo = (openScreen: () => void) => {
    const field = composerField();
    const sendAt = composer.current?.sendAt() ?? null;
    const left: Away = {
      focus: document.activeElement instanceof HTMLElement && document.activeElement !== document.body ? document.activeElement : null,
      composer: composing ? { compose: { ...compose, sendAt }, changed: composer.current?.changed() ?? false, field } : null,
    };
    paneTurn.current++;
    if (composing) flushSync(() => {
      leaveComposer.current();
      setComposing(false);
      setComposerWaits(!compose.min);
    });
    away.current = left;
    openScreen();
  };
  const back = useRef<(from: Away) => void>(() => undefined);
  useEffect(() => {
    leaveNow.current = leaveTo;
    back.current = ({ focus, composer: left }) => {
      rem.refresh(); // what was told meanwhile was not heard here
      // an open drawer takes the focus itself
      if (focus?.isConnected && !focus.closest('[inert]')) focus.focus();
      else if (!drawer) (listHeading.current ?? readerHeading.current)?.focus();
      if (!left || (reopen?.draftId ?? null) !== null || reopen?.list || (arrivals?.wanted ?? null) !== null) {
        setComposerWaits(false);
        return;
      }
      const { compose: was, changed, field } = left;
      const turn = ++paneTurn.current;
      void openDrafts.closed().then(() => store.call('getDraft', was.draftId)).then((draft) => {
        setComposerWaits(false);
        if (paneTurn.current !== turn) return;
        const sendAt = was.sendAt ?? null;
        if (draft?.status === 'draft') startComposing({ draftId: was.draftId, accountId: draft.accountId, draft, ...openDrafts.lacking(draft), sendAt, ...sizeOf(was) });
        // nobody typed in it, so there is no draft: the same composer again
        else if (!draft && !changed && !was.draft) startComposing({ ...was, sendAt });
        else {
          if (!open) go('list');
          return;
        }
        if (was.min) focusComposer.current = null;
        else if (field) focusField.current = field;
        else focusComposer.current = null;
      }, () => setComposerWaits(false));
    };
  });
  // P22.19: "Continue to your inbox" after one more mailbox. Before the way back below, so that a composer still opens again.
  const inboxSeen = useRef(inboxTurn);
  const inboxFocus = useRef(false);
  useEffect(() => {
    if (!inboxFocus.current || !listHeading.current) return;
    inboxFocus.current = false;
    listHeading.current.focus();
  });
  const takeInbox = useRef<() => void>(() => undefined);
  useEffect(() => {
    takeInbox.current = () => {
      if (inboxSeen.current === inboxTurn) return;
      inboxSeen.current = inboxTurn;
      setFilter(null);
      select(PRIMARY);
      inboxFocus.current = true;
    };
  });
  useEffect(() => takeInbox.current(), [inboxTurn]);
  useEffect(() => {
    openOwn.current = (folderId) => {
      select(folderId === null ? PRIMARY : { kind: 'user-folder', folderId });
      if (folderId !== null) inboxFocus.current = true;
    };
  });
  // P22.47: the app lock takes the workspace away with its state. This cleanup runs while the composer still has its handle and its field.
  const standing = useRef<() => Stood>(() => ({ selection, group, folder: ownFolder, filter, open, stage: chosenStage, away: { focus: null, composer: null } }));
  useLayoutEffect(() => {
    standing.current = () => ({
      selection, group, folder: ownFolder, filter, open, stage: chosenStage,
      away: { focus: null, composer: away.current ? away.current.composer
        : composing ? { compose: { ...compose, sendAt: composer.current?.sendAt() ?? null }, changed: composer.current?.changed() ?? false, field: composerField() } : null },
    });
  });
  useLayoutEffect(() => () => {
    if (stood) stood.mail = standing.current();
  }, [stood]);
  const returns = useRef(before?.away ?? null);
  // The effects run again when the workspace is on screen again.
  useEffect(() => {
    const from = away.current ?? returns.current;
    returns.current = null;
    away.current = null;
    if (from) back.current(from);
  }, []);
  // P21.06: Undo in the outgoing bar: its draft opens, and the focus goes with it. P22.03: or "Not sent" is asked for.
  const wanted = reopen?.draftId ?? null;
  const wantedList = reopen?.list ?? null;
  const focusHeading = useRef<ListEntry | null>(null);
  /** Opens a list from a notice: the focus goes to its heading. */
  const showList = (name: ListEntry) => {
    openEntry(name);
    focusHeading.current = name;
  };
  const takeWanted = useRef<() => void>(() => undefined);
  useEffect(() => {
    takeWanted.current = () => {
      if (wantedList !== null) {
        if (wantedList === 'unsent') setLocalDrafts(null); // what was read before another screen showed may be old
        setDraftTurn((n) => n + 1);
        showList(wantedList);
        reopen?.done();
      }
      if (wanted === null) return;
      focusComposer.current = wanted; // also when this draft is open already
      openDraft(wanted);
      reopen?.done();
    };
  });
  useEffect(() => takeWanted.current(), [wanted, wantedList]);
  useEffect(() => {
    if (focusHeading.current === null || entry !== focusHeading.current) return;
    focusHeading.current = null;
    listHeading.current?.focus();
  });
  useEffect(() => {
    if (composedId === null || focusComposer.current !== composedId) return;
    focusComposer.current = null;
    awaited.current = null;
    const field = focusField.current;
    focusField.current = null;
    let el = (field && document.getElementById(field.id)) ?? document.getElementById(answers ? 'composer-body' : 'composer-to');
    if (!el) { // the rich editor is on its way: until then no key is a command
      composer.current?.focusText();
      el = document.getElementById('composer-to');
    }
    el?.focus();
    if (field?.start != null && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) el.setSelectionRange(field.start, field.end);
  }, [composedId, answers]);
  /** What shows once the composer is closed: one pane goes back to where it was opened. */
  const under: PaneStage = layout === 'one' && compose.from !== undefined && compose.from !== 'reader' ? compose.from : open ? 'reader' : 'list';
  /** Send was pressed (P21.06): the composer closes and what was there before is back. A notice says when a scheduled one goes (P22.15). */
  const sendQueued = (d: LocalDraft) => {
    setLastSender(d.accountId);
    void store.call('setSetting', LAST_SENDER_SETTING, d.accountId).catch(() => undefined);
    if (d.sendAt) notices.sendScheduled(Date.parse(d.sendAt));
    paneTurn.current++;
    setComposing(false);
    if (under !== 'reader') go(under);
  };
  /** P22.32: the open message is a draft: it is continued, not answered. The drafts of this device it can be a copy of: one = it is that one. */
  const openIsDraft = open !== null && isDraft(open, folders);
  const ownDrafts = openIsDraft ? draftsOf(open, draftList ?? []) : [];
  const ownDraft = ownDrafts.length === 1 ? ownDrafts[0] : undefined;
  const deleteDraft = async (d: Pick<LocalDraft, 'draftId'>) => {
    paneTurn.current++;
    // The composer goes first: its last save is what an Undo brings back.
    if (d.draftId === composedId) flushSync(() => setComposing(false));
    await openDrafts.closed();
    const gone = await store.call('discardDraft', d.draftId).catch(() => null);
    openDrafts.changed();
    if (!gone) return;
    notices.draftDeleted({
      draftId: gone.draftId, accountId: gone.accountId, until: Date.parse(gone.deleteAfter ?? ''), conflict: gone.provider?.conflict === true,
    });
    kick?.(gone.accountId); // sets its timer for the end of Undo
  };
  // Allow / Deny: the backend override first, then the store records the backend's answer; rows leave on refresh
  const decide = useCallback((m: StoredMessage, choice: ScreenerChoice) => {
    if (!screener) return;
    setDeciding((prev) => new Set(prev).add(m.messageId));
    const done = () => setDeciding((prev) => {
      const next = new Set(prev);
      next.delete(m.messageId);
      return next;
    });
    void screener.decide(m.messageId, choice)
      .then((recorded) => store.call('recordScreenerChoice', m.messageId, recorded).then(() => recorded))
      .then((recorded) => {
        setScreenerNotice(recorded === choice ? { kind: choice === 'allow' ? 'allowed' : 'denied' } : { kind: 'failed' });
        if (open?.messageId === m.messageId) setOpen(null);
        setMetaKey((n) => n + 1);
        return pager.refresh();
      }, () => setScreenerNotice({ kind: 'failed' }))
      .finally(done);
  }, [screener, store, pager, open]);
  // P10.07: the one-action correction — the backend override first, then the store records its answer; the row leaves
  // only this view on refresh (it keeps its importance)
  const correct = useCallback((m: StoredMessage, view: ActionView) => {
    if (!actionViews) return;
    setCorrecting((prev) => new Set(prev).add(m.messageId));
    const done = () => setCorrecting((prev) => {
      const next = new Set(prev);
      next.delete(m.messageId);
      return next;
    });
    void actionViews.correct(m.messageId, ACTION_VIEWS[view])
      .then((answer) => store.call('recordPriority', m.messageId, answer))
      .then(() => {
        setTaskNotice({ kind: 'corrected', view });
        if (open?.messageId === m.messageId) setOpen(null);
        setMetaKey((n) => n + 1);
        return pager.refresh();
      }, () => setTaskNotice({ kind: 'failed', view }))
      .finally(done);
  }, [actionViews, store, pager, open]);
  // the list rows are memoized (InboxRow.tsx): their callbacks change only when what they render changes
  const inReader = useRef<string | undefined>(undefined);
  useEffect(() => {
    inReader.current = panes.reader ? openId : undefined;
  }, [panes.reader, openId]);
  const openMessage = useCallback((m: StoredMessage) => {
    paneTurn.current++;
    // the open copy knows more than the row of a result that is not on this device
    setOpen((o) => (m.remoteOnly && o?.messageId === m.messageId ? o : m));
    setAnswering(null);
    if (m.messageId !== inReader.current) setOpening((o) => ({ turn: o.turn + 1, byUser: true }));
    tuck();
    go('reader');
  }, [go, tuck]);
  useEffect(() => {
    openPreviewed.current = openMessage;
  });
  // P21.09, P26.02: which list the user sees now, and what a clicked notification opens (the focus goes with it).
  const listOnScreen = !panes.list || searchOpen || entry !== null ? null
    : current.kind === 'view' ? (current.view === 'all' || current.view === 'primary' ? current.view : null)
      : current.kind === 'user-folder' && !own.editing ? { folderId: current.folderId } : null;
  const onScreen = listOnScreen === null ? null : JSON.stringify({ list: listOnScreen, accountId: active } satisfies ListOnScreen);
  const showing = arrivals?.showing;
  useEffect(() => {
    showing?.(onScreen === null ? null : JSON.parse(onScreen) as ListOnScreen);
    return () => showing?.(null);
  }, [showing, onScreen]);
  const arrival = arrivals?.wanted ?? null;
  // The message (or the list) takes the focus with the render that shows it. A flag in a ref could be taken by an effect of
  // the render before, while the message is still inert behind a composer (P23 review r1).
  const [arrivalFocus, setArrivalFocus] = useState(0);
  const arrivalFocused = useRef(0);
  const takeArrival = useRef<() => void>(() => undefined);
  useEffect(() => {
    takeArrival.current = () => {
      if (arrival === null) return;
      arrivals?.done();
      if (arrival.messageId === null) {
        setFilter(null);
        select(PRIMARY);
        setArrivalFocus((n) => n + 1);
        return;
      }
      const turn = ++paneTurn.current;
      void store.call('getMessage', arrival.messageId).then((m) => {
        if (paneTurn.current !== turn || !m) return;
        openMessage(m);
        setArrivalFocus((n) => n + 1);
      }, () => undefined);
    };
  });
  useEffect(() => takeArrival.current(), [arrival]);
  useEffect(() => {
    if (arrivalFocused.current === arrivalFocus) return; // also when the workspace is on screen again
    arrivalFocused.current = arrivalFocus;
    focusInPlace(document.getElementById('reader-subject') ?? listHeading.current);
  }, [arrivalFocus]);
  const rowNames = useMemo(() => rowAccounts(accounts ?? [], labels), [accounts, labels]);
  const account = useCallback((id: string) => rowNames.get(id), [rowNames]);
  /** The same for the reader, with the mailbox's own address: only that one is "you". */
  const readerAccounts = useMemo(() => new Map([...rowNames].map(([id, a]) => [id, { label: a.label, index: a.index, address: addresses?.get(id) }])), [rowNames, addresses]);
  const fromServer = useCallback((m: StoredMessage) => (found?.server.some((s) => s.messageId === m.messageId) ? t('mail.search.fromServer') : null), [found, t]);
  /** The row ticked or unticked last: with Shift the rows from there to the next one become what that one becomes (P22.17). */
  const lastTicked = useRef<string | null>(null);
  const toggleSelected = useCallback((m: StoredMessage, range = false) => {
    const from = range ? rows.current.findIndex((r) => r.messageId === lastTicked.current) : -1;
    const to = rows.current.findIndex((r) => r.messageId === m.messageId);
    const between = from === -1 || to === -1 ? [] : rows.current.slice(Math.min(from, to), Math.max(from, to) + 1).filter((r) => !r.remoteOnly);
    lastTicked.current = m.messageId;
    setSelected((prev) => {
      const next = new Set(prev);
      const on = !prev.has(m.messageId);
      // with nothing ticked there is no first row
      for (const { messageId } of prev.size > 0 ? [m, ...between] : [m]) {
        if (on) next.add(messageId);
        else next.delete(messageId);
      }
      return next;
    });
  }, []);
  /** P26.09: on one pane a press on a row ticks it too, as long as something is ticked. */
  const ticking = useRef(false);
  const pressRow = useCallback((m: StoredMessage) => {
    if (!ticking.current) openMessage(m);
    else if (!m.remoteOnly) toggleSelected(m);
  }, [openMessage, toggleSelected]);
  const whyView = current.kind === 'view' ? current.view : null;
  const screenerView = whyView === 'screener' || whyView === 'screened_out' ? whyView : null;
  const screenerButtons = useCallback((m: StoredMessage) => (
    <ScreenerRowActions message={m} denied={screenerView === 'screened_out'} busy={deciding.has(m.messageId)} onDecide={decide} />
  ), [screenerView, deciding, decide]);
  const actionView = isActionView(whyView) && actionViews ? whyView : null;
  const correctButton = useCallback((m: StoredMessage) => (actionView ? (
    <TaskCorrectionButton view={actionView} message={m} busy={correcting.has(m.messageId)} onCorrect={correct} />
  ) : null), [actionView, correcting, correct]);
  const whyButton = useCallback((m: StoredMessage) => (
    <button type="button" className="btn btn-link inbox-why" data-action="why" data-message-id={m.messageId}
      aria-expanded={why?.messageId === m.messageId} onClick={() => setWhy(why?.messageId === m.messageId ? null : m)}>
      {whyView === 'important' ? t('mail.why.open') : t('mail.why.openReview')}
    </button>
  ), [why, whyView, t]);
  /**
   * The open message left the list with `ids` (P21.02): the next row opens in its place, where the user sees it; in one
   * pane, behind a composer that covers it or without another row the workspace goes back to the list. Its reply is minimized.
   */
  const leave = (ids: ReadonlySet<string>) => {
    if (!open || !ids.has(open.messageId)) return;
    const hidden = new Set([...ids, ...[...layer].filter(([, o]) => o.hide).map(([id]) => id)]);
    const next = layout === 'one' || !panes.reader || covers || entry !== null ? null : nextOpen(rows.current, open.messageId, hidden);
    paneTurn.current++;
    setWhy(null);
    setOpen(next);
    if (frame === 'reply') tuck();
    if (next) setOpening((o) => ({ turn: o.turn + 1, byUser: false }));
    else if (!covers) go('list');
  };
  useEffect(() => {
    snoozed.current = (ids) => leave(new Set(ids));
  });

  /**
   * One action on `targets`: the optimistic layer shows the result in the same event (rows leave, flags flip), then
   * the batch commits through the store; once the pager re-read the store's projection the layer entries go, and a
   * chunk the store refused comes back (the notice says which part did not change). `keepTicks`: they are of other messages (P26.08).
   */
  const act = (request: ActionRequest, asked: readonly StoredMessage[], quiet = false, keepTicks = false) => {
    // a second click before the next message is there names one that already left; the outbox knows only stored messages
    const here = asked.filter((m) => !m.remoteOnly && !layer.get(m.messageId)?.hide);
    // what is there already is not reported as moved there (P22.17)
    const flags = request.kind === 'set_read' || request.kind === 'set_flagged';
    const targets = flags ? here : movedBy(request, here, folders);
    if (targets.length === 0) return;
    if (request.kind === 'set_read' && open && targets.some((m) => m.messageId === open.messageId)) readDecided.current = opening.turn;
    const token = ++tokens.current;
    const ids = targets.map((m) => m.messageId);
    // each message by itself: the mailboxes differ (P24.05)
    const list = current.kind === 'view' ? { view: current.view } : current.kind === 'user-folder' ? { userFolder: current.folderId } : { folders: shownFolders };
    const leaving = new Set(targets.filter((m) => (searching ? leavesSearch(request, query, m, folders) : leavesShown(request, list, m, folders))).map((m) => m.messageId));
    setLayer((prev) => {
      const next = new Map(prev);
      for (const id of ids) {
        const was = next.get(id);
        next.set(id, {
          ...was, token, hide: leaving.has(id) || (was?.hide ?? false),
          ...(request.kind === 'set_read' ? { seen: request.value === true } : {}),
          ...(request.kind === 'set_flagged' ? { flagged: request.value === true } : {}),
        });
      }
      return next;
    });
    if (open && ids.includes(open.messageId)) {
      if (leaving.has(open.messageId)) {
        // the row leaves in this event; the reader (a new frame) may follow a frame later
        startTransition(() => leave(leaving));
      } else {
        setOpen(optimisticState(open, request, folders));
      }
    }
    // only the rows are urgent; the selection bar and the notice follow in the next render. A quiet (automatic) action
    // leaves user-owned state alone: the automatic mark-read on open keeps the ticked rows (P11.12)
    if (!quiet) {
      notices.begin(request, new Set(ids).size, folders);
      if (!keepTicks) startTransition(() => setSelected(new Set()));
    }
    const settle = (accountIds: readonly string[], after: () => void) => {
      if (accountIds.length > 0) actions?.onQueued?.(accountIds);
      setMetaKey((n) => n + 1);
      void pager.refresh().then(() => {
        setLayer((prev) => {
          const next = new Map(prev);
          for (const id of ids) if (next.get(id)?.token === token) next.delete(id);
          return next;
        });
        // it stayed in the list, in other folders: what can be done with it is another thing now
        if (!flags) showStored(ids);
        after();
      });
    };
    void notices.save(request, ids, () => runBatch(store, request, targets)).then((saved) => settle(queuedAccounts(saved.result), () => {
      if (!quiet) notices.settled(request, saved);
    }), () => settle([], () => undefined));
  };
  /** P22.02: which bar has its folder menu open: over the list for ticked messages, else over the open one. */
  const [moveAt, setMoveAt] = useState<'list' | 'reader' | null>(null);
  /** The open message is a copy: after an undo or a move it takes the flags and folders the store has now. */
  const showStored = (ids: readonly string[]) => {
    if (openId === undefined || !ids.includes(openId)) return;
    void store.call('getMessage', openId).then((m) => {
      if (m) setOpen((o) => (o?.messageId === openId ? { ...o, flags: m.flags, pending: m.pending, folderIds: m.folderIds } : o));
    }, () => undefined);
  };
  // P22.02: an undo may come from the notice while another screen shows; the lists are read again all the same.
  const { onUndone } = notices;
  useEffect(() => {
    onUndone(async (ids) => {
      setMetaKey((n) => n + 1);
      showStored(ids);
      await pager.refresh();
    });
  });

  // Mark-read preference: opening an unread message marks it read at once, after a moment, or never; at most once per
  // opening, so a later "Mark as unread" stays (P21.02). Not before its text is there: a message that could not be shown
  // is not read (P22.34).
  const markOpenRead = useRef<() => void>(() => undefined);
  useEffect(() => {
    markOpenRead.current = () => {
      if (open) act({ kind: 'set_read', value: true }, [open], true);
    };
  });
  /** Unread messages the user opens inside a conversation follow the same choice (P22.35). */
  const readAfterMs = actions && markRead !== null ? markReadDelay(markRead, actions.markReadDelayMs) : null;
  // what a message of the open conversation asks for; stable, so the memoized reader keeps its props across an action
  const inConversation = useRef<{ answer: typeof answer; read(m: StoredMessage): void; write(url: string): void }>({ answer, read: () => undefined, write: () => undefined });
  useEffect(() => {
    inConversation.current = {
      answer,
      read: (m) => act({ kind: 'set_read', value: true }, [m], true),
      write: (url) => {
        if (!open) return;
        paneTurn.current++;
        startComposing({ accountId: open.accountId, initial: mailtoFields(url) });
      },
    };
  });
  const answerInside = useCallback((m: StoredMessage, mode: ReplyMode) => inConversation.current.answer(m, mode), []);
  const readInside = useCallback((m: StoredMessage) => inConversation.current.read(m), []);
  const writeTo = useCallback((url: string) => inConversation.current.write(url), []);
  const openUnread = open !== null && !open.remoteOnly && !open.flags.seen && bodyShown === open.messageId;
  useEffect(() => {
    if (!actions || !openUnread || markRead === null || readDecided.current === opening.turn) return undefined;
    // a message that opened by itself (the one before it left the list) is not read yet: never at once
    const delay = markReadDelay(markRead === 'open' && !opening.byUser ? 'delay' : markRead, actions.markReadDelayMs);
    if (delay === null) return undefined;
    const h = setTimeout(() => markOpenRead.current(), delay);
    return () => clearTimeout(h);
  }, [actions, openUnread, opening, markRead]);

  // P12.03: the commands available right now; the palette lists these and the shortcuts run them
  const [searchFocus, setSearchFocus] = useState(0);
  useEffect(() => {
    if (searchFocus > 0) document.getElementById('mail-search-text')?.focus();
  }, [searchFocus]);
  const newMessage = () => {
    paneTurn.current++;
    setDrawer(false);
    startComposing({ from: stage, ...(sendFrom === null ? {} : { accountId: sendFrom }) });
    go('reader');
  };
  const targets = (): StoredMessage[] => {
    const ticked = state.items.filter((m) => selected.has(m.messageId));
    return ticked.length > 0 ? ticked : open && !open.remoteOnly && !covers ? [open] : [];
  };
  /** The row that takes the focus once the list shows it; `orList`: else the list heading does. */
  const rowFocus = useRef<{ messageId: string | null; orList: boolean } | null>(null);
  useEffect(() => {
    const want = rowFocus.current;
    if (!want) return;
    rowFocus.current = null;
    if (document.activeElement?.closest('.entry-list')) return;
    const row = [...(workspaceRoot.current?.querySelectorAll<HTMLElement>('.inbox-row') ?? [])].find((r) => r.dataset.messageId === want.messageId);
    (row ?? (want.orList ? listHeading.current : null))?.focus();
  });
  /** P26.06: the list on screen when it is Primary or a folder of the user: only from there a move to a folder takes a row. */
  const placeList = searching || entry !== null ? null : inPrimary ? PRIMARY_PLACE : ownFolder?.folderId ?? null;
  const senderAliases = useMemo(() => (senders ? (accountId: string) => senders.list(accountId).then((l) => l.addresses.map((a) => a.address)) : undefined), [senders]);
  // P26.24: the bar over the list and the one of the open message each ask for theirs
  const stuck = (actions ? [targets(), open && !open.remoteOnly ? [open] : []] : []).filter((of) => of.length > 0
    && folders.some((f) => f.role === 'sent' && of.some((m) => m.accountId === f.accountId)) && moveTargets(of, folders).length === 0).flat();
  const moves = useFolderMoves({
    source: actions && own.movable ? userFolders ?? null : null, store, notices, own: own.list, folders, listed: placeList, version: `${refreshKey ?? ''} ${metaKey}`,
    lasting: own.lasting, addresses, aliases: senderAliases, stuck,
    asking: moveAt === null ? null : moveAt === 'list' ? state.items.filter((m) => selected.has(m.messageId)) : open ? [open] : [],
  });
  /** A move to a folder of the user, or to Primary: as `act` the rows leave in this event, and everything else follows. */
  const moveToFolder = (target: string, asked: readonly StoredMessage[], dragged?: { spots: ReadonlyMap<string, MailSpot>; keepTicks: boolean }) => {
    const targets = moves.taken(asked.filter((m) => !layer.get(m.messageId)?.hide), target, dragged?.spots);
    if (targets.length === 0) return;
    const token = ++tokens.current;
    const ids = new Set(targets.map((m) => m.messageId));
    const from = lastRow.current !== null && ids.has(lastRow.current) ? lastRow.current : [...ids][0] ?? '';
    if (leavesPlace(placeList, target)) {
      setLayer((prev) => {
        const next = new Map(prev);
        for (const id of ids) next.set(id, { ...next.get(id), token, hide: true });
        return next;
      });
      rowFocus.current = { messageId: nextOpen(rows.current, from, new Set([...ids, ...[...layer].filter(([, x]) => x.hide).map(([id]) => id)]))?.messageId ?? null, orList: true };
      if (layout !== 'one' && open && ids.has(open.messageId)) startTransition(() => leave(ids));
    } else if (moveAt === 'list') rowFocus.current = { messageId: from, orList: true }; // the bar with the button goes
    moves.begin(target, targets, () => {
      setMetaKey((n) => n + 1);
      void pager.refresh().then(() => setLayer((prev) => new Map([...prev].filter(([id, x]) => !(ids.has(id) && x.token === token)))));
    });
    startTransition(() => {
      if (!dragged?.keepTicks) setSelected(new Set());
      if (layout !== 'one') return;
      // P26.09: the list is on the screen, whether the message left it or not, and says where it is
      leave(ids);
      if (stage === 'reader') {
        if (entry !== null) entryPlaces.goBack();
        go('list');
      }
      setArrivalFocus((n) => n + 1);
    });
  };
  /** P26.09: a finger rested on a row: it is ticked. */
  const pressed = (messageId: string): boolean => {
    const m = state.items.find((x) => x.messageId === messageId);
    if (!actions || entry !== null || !m || m.remoteOnly) return false;
    if (!selected.has(messageId)) toggleSelected(m);
    return true;
  };
  /** The entry of the sidebar that is the list on screen: nothing is dropped where it lies. */
  const openTarget = searching || entry !== null ? null : current.kind === 'view' ? viewTarget(current.view) : current.kind === 'group' ? groupTarget(current.key) : ownTarget(current.folderId);
  const whyNot = (reason: DropReason): string => (typeof reason === 'object'
    ? t('mail.actions.notIn', { accounts: new Intl.ListFormat(locale, { type: 'conjunction' }).format(reason.missing.map((id) => labels.get(id) ?? id)) })
    : reason === 'there' ? t('folders.drag.there') : reason === 'notReceived' ? t('folders.drag.notReceived') : t(`folders.move.off.${reason}`));
  /** What a drop does: at that time, with the list as it is then. */
  const dropped = useRef<(target: string, messages: readonly StoredMessage[], spots: ReadonlyMap<string, MailSpot>, keepTicks: boolean) => void>(() => undefined);
  useEffect(() => {
    dropped.current = (target, messages, spots, keepTicks) => {
      const now = new Map(rows.current.map((m) => [m.messageId, m]));
      const all = messages.map((m) => now.get(m.messageId) ?? m);
      const own = ownOf(target);
      if (own !== null) moveToFolder(own, all, { spots, keepTicks });
      else {
        const real = dropRequest(target, { messages: all, folders, groups: tree.groups });
        // a mailbox can lose the folder during the drag: all of them move, or none
        if (real && real.missing.length === 0) act(real.request, all, false, keepTicks);
      }
    };
  });
  /** P26.08: a row is pulled: all ticked ones when it is one of them, else it alone. */
  const dragRow = (messageId: string): DragPlan | null => {
    const row = state.items.find((m) => m.messageId === messageId);
    if (!actions || entry !== null || !row || row.remoteOnly) return null;
    const keepTicks = !selected.has(messageId);
    const messages = keepTicks ? [row] : state.items.filter((m) => selected.has(m.messageId));
    let spots: ReadonlyMap<string, MailSpot> = new Map();
    const judge = () => dropJudge({ messages, folders, groups: tree.groups, spots, listed: placeList, open: openTarget, own: moves.offered, say: whyNot });
    if (moves.offered) store.call('mailSpots', messages.map((m) => m.messageId)).then((all) => {
      spots = new Map(Object.entries(all));
      currentDrag()?.judge(messages, judge());
    }, () => undefined);
    return { drag: { kind: 'mail', messages, judge: judge() }, onTarget: (target) => dropped.current(target, messages, spots, keepTicks) };
  };
  /** The names of the targets, for the card. */
  const targetNames: TargetNames = { own: (folderId) => own.list?.find((f) => f.folderId === folderId)?.name, group: (key) => tree.groups.find((g) => g.key === key)?.name };
  /** The panel ends; what had the focus in it gives it to the list. */
  const endMove = (how: () => void) => {
    if (document.activeElement?.closest('.move-question')) rowFocus.current = { messageId: lastRow.current, orList: true };
    how();
  };
  /** What was chosen in the panel, by the turn of its move. */
  const [keptAnswers] = useState(() => new Map<number, Chosen>());
  /** The ticked rows of the list on screen: the bulk bar acts on them. */
  const bulk = actions && entry === null ? state.items.filter((m) => selected.has(m.messageId)) : [];
  const clearSelection = () => setSelected(new Set());
  const selecting = bulk.length > 0;
  useLayoutEffect(() => {
    ticking.current = layout === 'one' && selecting;
  });
  // what was to move is gone meanwhile: the menu does not open by itself for the next one
  if (moveAt !== null && (moveAt === 'list' ? !selecting : open === null)) setMoveAt(null);
  useEffect(() => {
    if (!selecting) return undefined;
    // after every menu, dialog and field: they take their Escape themselves
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('[aria-modal="true"], [data-menu-open]')) return;
      const at = e.target;
      if (at instanceof HTMLElement && at.matches('input:not([type="checkbox"]), textarea, select, [contenteditable]')) return;
      setSelected(new Set());
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [selecting]);
  const currentRow = () => state.items.find((m) => m.messageId === lastRow.current) ?? state.items[0];
  /** Back to the list: closes what the reader pane shows (in one pane as its Back button does). */
  const closeReader = () => {
    rowFocus.current = { messageId: lastRow.current, orList: true };
    if (layout === 'one' && entry !== null) entryPlaces.goBack();
    if (layout !== 'one') {
      paneTurn.current++;
      setOpen(null);
    }
    go('list');
  };
  /** Saves and closes the composer; the message stays. */
  const closeComposer = () => {
    paneTurn.current++;
    leaveComposer.current();
    if (under === 'reader') setArrivalFocus((n) => n + 1);
    else {
      rowFocus.current = under === 'list' ? { messageId: lastRow.current, orList: true } : null;
      if (layout === 'one' && entry !== null) entryPlaces.goBack();
      go(under);
    }
    setComposing(false);
  };
  /** Back: what lies on top goes first. */
  const goBack = composing && !compose.min ? closeComposer : closeReader;
  const readerUsed = layout === 'one' ? stage === 'reader' : open !== null || (composing && !compose.min);
  const composerWindow: ComposerWindow | null = frame && {
    frame,
    phone: layout === 'one',
    onMinimize: layout === 'one' ? undefined : tuck,
    onOpen: untuck,
    onResize: layout === 'one' || (frame === 'window' && width < WINDOW_PX) ? undefined : () => setCompose((c) => ({ ...c, full: !c.full })),
    onClose: closeComposer,
    onDelete: () => {
      if (under === 'reader') setArrivalFocus((n) => n + 1);
      else {
        rowFocus.current = under === 'list' ? { messageId: lastRow.current, orList: true } : null;
        go(under);
      }
      void deleteDraft({ draftId: compose.draftId });
    },
    onRoom: setRoomy,
  };
  /** The text of the open message takes the focus once it is there, so that the keys that scroll reach it (P22.35). */
  const textFocus = useRef(false);
  const focusText = () => {
    const text = workspaceRoot.current?.querySelector<HTMLElement>('.reader-scroll');
    if (!text || text === document.activeElement) return;
    // no frame around the pane until it is reached with Tab (P22.47); a window that goes to the back blurs it, but keeps it the active element
    text.dataset['quiet'] = '';
    const left = () => {
      if (document.activeElement === text) return;
      delete text.dataset['quiet'];
      text.removeEventListener('blur', left);
    };
    text.addEventListener('blur', left);
    text.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!textFocus.current) return;
    textFocus.current = false;
    focusText();
  });
  /** The next or previous message. `byKey`: J or K, not the button of the bar, which keeps the focus. */
  const step = (by: number, byKey = false) => {
    const from = open?.messageId ?? lastRow.current;
    const at = state.items.findIndex((m) => m.messageId === from);
    const next = state.items[at === -1 ? (by > 0 ? 0 : state.items.length - 1) : at + by];
    if (!next) return;
    // a focused row hands the focus on, so Enter never opens the message before
    if (document.activeElement?.matches('.inbox-row')) rowFocus.current = { messageId: next.messageId, orList: false };
    else if (byKey) textFocus.current = true;
    openMessage(next);
  };
  /** The row is the open message already: opening it goes on into its text (P22.35). */
  const intoText = (row: Element) => {
    if (!open || !panes.reader || covers || row.getAttribute('aria-current') !== 'true' || (entry !== null && !OF_MESSAGES.includes(entry))) return false;
    focusText();
    return true;
  };
  /** The rows of the list of entries on screen; a row knows itself what it opens. */
  const entryRows = () => [...(workspaceRoot.current?.querySelectorAll('.entry-list > li') ?? [])];
  const stepEntry = (by: number) => {
    const all = entryRows();
    const was = entryRow.current;
    const at = was ? all.indexOf(was.row) : -1;
    // a row that is gone left its place to the next one
    const row = all[at !== -1 ? at + by : was ? (by > 0 ? was.at : was.at - 1) : by > 0 ? 0 : all.length - 1]?.querySelector<HTMLElement>('.inbox-row');
    if (!row) return;
    row.focus();
    if (entry !== null && OF_MESSAGES.includes(entry) && row.matches('button')) row.click();
  };
  const openEntryRow = () => {
    const all = entryRows();
    const row = (all.find((li) => li === entryRow.current?.row) ?? all[0])?.querySelector<HTMLElement>('button.inbox-row');
    if (row && !intoText(row)) row.click();
  };
  const hasEntries = panes.list && entry !== null && (entries[entry] ?? 0) > 0;
  /** What had the focus when the search opened. */
  const searchOpener = useRef<HTMLElement | null>(null);
  /** The search field has the focus. */
  const [inSearch, setInSearch] = useState(false);
  const intoResults = () => {
    const first = workspaceRoot.current?.querySelector<HTMLElement>('.mail-list .inbox-row');
    first?.focus();
    return first !== null && first !== undefined;
  };
  const showSearch = () => {
    setDrawer(false);
    go('list');
    if (searchOpen) return;
    const at = document.activeElement;
    searchOpener.current = at instanceof HTMLElement && !at.closest('[role="dialog"]') ? at : null;
    setPlace(entry === null && panes.list ? { list: listName(current), items: state.items, top: workspaceRoot.current?.querySelector('.inbox')?.scrollTop ?? 0 } : null);
    setSelected(new Set());
    setSearchOpen(true);
  };
  const openSearch = () => {
    showSearch();
    setSearchFocus((n) => n + 1);
  };
  const closeSearch = () => {
    endSearch();
    setSelected(new Set());
    flushSync(() => setSearchOpen(false));
    setPlace(null); // the list has it
    if (searchOpener.current?.isConnected && searchOpener.current !== document.body) searchOpener.current.focus();
    else listHeading.current?.focus();
  };
  // P22.30: what Back closes, the last one that opened first. Beside a list the composer becomes a bar, alone on the screen it
  // is saved and closed; Forward opens the message again while the same list still has it.
  const inTurn = useRef<(messageId: string) => void>(() => undefined);
  useEffect(() => {
    inTurn.current = (messageId) => {
      const m = rows.current.find((r) => r.messageId === messageId);
      if (!m) return;
      openMessage(m);
      setArrivalFocus((n) => n + 1);
    };
  });
  useBack(chosenEntry !== null || listName(current) !== listName(PRIMARY), () => {
    select(PRIMARY);
    inboxFocus.current = true;
  });
  useBack(layout === 'one' && stage === 'nav', () => go('list'));
  useBack(drawerOpen, () => setDrawer(false));
  useBack(searchOpen, closeSearch);
  useBack(layout === 'one' && moves.done !== null, () => endMove(moves.end));
  useBack(selecting, clearSelection);
  useBack(open !== null && (layout !== 'one' || (stage === 'reader' && (!composing || under === 'reader'))), closeReader,
    openId === undefined ? undefined : () => inTurn.current(openId));
  useBack((composing && !compose.min) || composerWaits, () => {
    if (!composing) {
      paneTurn.current++;
      setComposerWaits(false);
    } else if (layout === 'one') closeComposer();
    else {
      if (composerField() !== null || document.activeElement?.closest('form.composer')) setArrivalFocus((n) => n + 1);
      tuck();
    }
  });
  const moveMenu = (at: 'list' | 'reader') => ({ open: moveAt === at, onOpen: (on: boolean) => setMoveAt(on ? at : null) });
  /** The bar over what a command acts on now, brought on screen: its menu opens there. */
  const barFor = (): 'list' | 'reader' => {
    const at = state.items.some((m) => selected.has(m.messageId)) ? 'list' : 'reader';
    if (!panes[at]) go(at);
    return at;
  };
  const openMove = () => setMoveAt(barFor());
  /** The palette found no command: the text is searched for. */
  const searchFor = (text: string): (() => void) | null => {
    const fields = { ...EMPTY_FIELDS, text };
    let q: SearchQuery;
    try {
      q = fieldsToQuery(fields);
    } catch {
      return null;
    }
    return () => {
      showSearch();
      setSearched((s) => ({ turn: s.turn + 1, fields }));
      startSearch(q);
    };
  };
  const openPinned = (folderId: string) => select({ kind: 'user-folder', folderId });
  const handlers: Partial<Record<CommandId, () => void>> = {
    ...(sendFrom ? { 'compose.new': () => newMessage() } : {}),
    ...(search ? { 'search.focus': openSearch } : {}),
    ...(targets().length > 0 && actions ? {
      ...(movedBy({ kind: 'archive' }, targets(), folders).length > 0 ? { 'mail.archive': () => act({ kind: 'archive' }, targets()) } : {}),
      ...(movedBy({ kind: 'trash' }, targets(), folders).length > 0 ? { 'mail.trash': () => act({ kind: 'trash' }, targets()) } : {}),
      ...(moveTargets(targets(), folders, undefined, moves.ownAddresses).length + moves.offer(targets()).length > 0 ? { 'mail.move': openMove } : {}),
      'mail.star': () => {
        const list = targets();
        act({ kind: 'set_flagged', value: !list.every((m) => m.flags.flagged) }, list);
      },
      'mail.markRead': () => act({ kind: 'set_read', value: true }, targets()),
      'mail.markUnread': () => act({ kind: 'set_read', value: false }, targets()),
      'mail.toggleRead': () => {
        const list = targets();
        act({ kind: 'set_read', value: !list.every((m) => m.flags.seen) }, list);
      },
    } : {}),
    // the action first: a draft deleted before it may still be in the notice for a moment
    ...(notices.canUndo ? { 'mail.undo': () => notices.undo() }
      : actions && notices.deleted.length > 0 ? { 'mail.undo': notices.undoDrafts }
        : notices.folder?.phase === 'deleted' ? { 'mail.undo': notices.undoFolder } : {}),
    ...(open && !openIsDraft && panes.reader && !covers && frame !== 'reply' ? {
      'mail.reply': () => answer(open, 'reply'),
      'mail.replyAll': () => answer(open, 'replyAll'),
      'mail.forward': () => answer(open, 'forward'),
    } : {}),
    ...(composing && !compose.min && panes.reader ? {
      'compose.send': () => workspaceRoot.current?.querySelector<HTMLFormElement>('form.composer')?.requestSubmit(),
    } : {}),
    ...(readerUsed ? { 'nav.back': goBack } : {}),
    ...(panes.list && entry === null && state.items.length > 0 ? {
      'nav.open': () => {
        const m = currentRow();
        if (m && m.messageId === openId && panes.reader && !covers) focusText();
        else if (m) pressRow(m);
      },
      ...(actions ? { 'mail.select': () => {
        const m = currentRow();
        if (m && !m.remoteOnly) toggleSelected(m);
      } } : {}),
    } : {}),
    ...(targets().length > 0 && reminders ? { 'mail.snooze': () => rem.start('snooze', targets(), barFor()) }
      : targets().length > 0 && commands?.onSnooze ? { 'mail.snooze': () => commands.onSnooze?.(targets()) } : {}),
    ...(state.items.length > 0 && entry === null ? { 'nav.next': () => step(1, true), 'nav.previous': () => step(-1, true) } : {}),
    ...(hasEntries ? { 'nav.next': () => stepEntry(1), 'nav.previous': () => stepEntry(-1), ...(OPENING.includes(entry) ? { 'nav.open': openEntryRow } : {}) } : {}),
    ...(classification ? {
      'nav.important': () => select(IMPORTANT),
      'nav.review': () => select({ kind: 'view', view: 'review' }),
    } : {}),
    // the panel never takes the focus by itself: this is the way to it by keyboard
    ...(moves.ask ? { 'folders.makePermanent': () => workspaceRoot.current?.querySelector<HTMLElement>('.move-question input[type="radio"]:checked')?.focus() } : {}),
    ...(own.list ? { 'folders.new': own.commands.add } : {}),
    'nav.primary': () => select(PRIMARY),
    ...Object.fromEntries(pins.slice(0, PINNED_COMMANDS.length).map(({ folder }, i) => [PINNED_COMMANDS[i], () => openPinned(folder.folderId)])),
    'nav.all': () => select(ALL_INBOX),
    ...(listsDrafts ? { 'nav.drafts': () => openEntry('drafts') } : {}),
    ...(onSettings ? { 'settings.open': () => leaveTo(onSettings) } : {}),
    ...(active !== null ? { 'filter.allAccounts': () => setFilter(null) } : {}),
  };
  /** The mailboxes of the open row of provider folders; null = a view, over all of them. */
  const groupAccounts = group?.members.map((m) => m.accountId).join(' ') ?? null;
  const switchAccount = useCallback((accountId: string) => {
    setFilter(accountId);
    setWhy(null);
    if (groupAccounts !== null && !groupAccounts.split(' ').includes(accountId)) select(PRIMARY);
    else if (isSearch) endSearch();
  }, [groupAccounts, select, isSearch, endSearch]);
  const onGesture = (command: CommandId, messageId: string) => {
    const m = state.items.find((x) => x.messageId === messageId);
    if (!m || !actions) return;
    if (command === 'mail.archive') act({ kind: 'archive' }, [m]);
    else if (command === 'mail.toggleRead') act({ kind: 'set_read', value: !m.flags.seen }, [m]);
  };
  /** An answer is on its way, or its composer is and its field has the focus in a moment (P22.15); or the editor of a folder is (P26.12). */
  const typingSoon = () => own.opening() || (awaited.current !== null && awaited.current === paneTurn.current) || (composedId !== null && focusComposer.current === composedId);
  const busyAnswer = (mode: ReplyMode) => (answering && !answering.failed && answering.messageId === openId && answering.mode === mode ? { 'aria-busy': true } : {});
  const cmd = useWorkspaceCommands({
    store, config: commands, handlers, typingSoon, onAccount: switchAccount, onGesture, onPress: pressed, onDrag: dragRow, ...(search ? { onSearch: searchFor } : {}), absent: absentCommands(classification, userFolders !== undefined),
    folders: (own.list ?? []).map(({ folderId, name, icon }) => ({ folderId, name, icon: folderShape(icon), command: PINNED_COMMANDS[pins.findIndex((p) => p.folder.folderId === folderId)] })), onFolder: openPinned,
    accounts: (accounts ?? []).map((a) => ({ accountId: a.accountId, label: labels.get(a.accountId) ?? a.providerPreset })),
  });

  const nobody = accounts !== null && accounts.length === 0;
  const title = entry !== null ? t(ENTRY_TITLE[entry]) : searching ? t('mail.search.results') : searchOpen ? t('mail.search.label') : current.kind === 'view' ? t(VIEW_TITLE[current.view]) : ownFolder?.name ?? group?.name ?? '';
  const explains = current.kind === 'view' && (current.view === 'important' || current.view === 'review' || current.view === 'possibly_missed');
  const inInbox = current.kind === 'view' && (current.view === 'all' || current.view === 'primary');
  /** No mailbox of this inbox gets mail before a sign-in (the notice above asks for it): what is there now is not known. */
  const signedOut = inInbox && accounts !== null && accounts.every((a) => a.connectionState === 'auth_required');
  const ownEmpty = current.kind === 'view' ? OWN_EMPTY.find((v) => v === current.view) : undefined;
  /** The open folder of the user, while some mail was not tested yet: it is never called empty then. */
  const scanning = ownFolder ? own.scanning(ownFolder) : null;
  const scanLine = (p: { done: number; total: number }) => t('folders.scanning', { done: p.done.toLocaleString(locale), total: p.total.toLocaleString(locale), count: p.total });
  const scanText = scanning && scanLine(scanning);
  const temporaryText = own.temporary ? t('folders.temporary') : null;
  const emptyTitle = ownFolder ? (scanText !== null ? scanText : ownFolder.filtered ? t('folders.emptyFilter') : t('folders.empty', { folder: ownFolder.name })) : signedOut ? t('mail.empty.signedOut') : inInbox ? t('mail.empty.title') : current.kind !== 'view' ? t('mail.workspace.folderEmpty')
    : current.view === 'important' ? t('mail.unified.importantEmpty')
      : current.view === 'review' ? t('mail.unified.reviewEmpty')
        : ownEmpty !== undefined ? t(`mail.empty.${ownEmpty}`)
        : current.view === 'screener' ? t('mail.screener.empty')
          : current.view === 'screened_out' ? t('mail.screener.outEmpty')
            : current.view === 'action_required' ? t('mail.action.requiredEmpty')
              : current.view === 'awaiting_reply' ? t('mail.action.awaitingEmpty')
                : current.view === 'possibly_missed' ? t('mail.action.missedEmpty')
                  : categoryOf(current.view) !== null ? t('mail.box.categoryEmpty') : t('mail.empty.title');
  const emptyBody = ownFolder ? (scanning ? temporaryText : ownFolder.filtered ? null : t('folders.empty.body')) : signedOut ? t('mail.empty.signedOut.body') : inInbox ? t('mail.empty.body') : ownEmpty !== undefined ? t(`mail.empty.${ownEmpty}.body`) : null;
  const emptyIcon = ownFolder ? folderShape(ownFolder.icon) : group ? folderIcon(group.role) : (ownEmpty !== undefined && VIEW_ICON[ownEmpty]) || inbox;
  /** The list again, after it could not be read; the button goes with it. */
  const readAgain = () => {
    listHeading.current?.focus();
    if (searching) setMetaKey((n) => n + 1);
    else void pager.refresh();
  };
  const removeFilters = () => {
    const fields = { ...EMPTY_FIELDS, text: searched.fields.text };
    setSearched((s) => ({ turn: s.turn + 1, fields }));
    if (fields.text.trim() === '') {
      setQuery(null);
      setFound(null);
    } else startSearch(fieldsToQuery(fields));
    setSearchFocus((n) => n + 1);
  };
  const keysProp = (command: CommandId) => {
    const keys = cmd.keysOf(command);
    return keys === undefined ? {} : { keys };
  };
  const toggleSidebar = (
    <IconButton icon={menu} data-action="toggle-sidebar" label={panes.sidebar ? t('mail.workspace.hideSidebar') : t('mail.workspace.showSidebar')}
      aria-expanded={panes.sidebar} onClick={() => (layout === 'three' ? collapse(!collapsed) : setDrawer((d) => !d))} />
  );
  const openKeys = cmd.keysOf('nav.open');
  const stepKeys = [cmd.keysOf('nav.next'), cmd.keysOf('nav.previous')].filter((k) => k !== undefined).join(' / ');
  /** The keys that lead to a message, as they are set now; a command without one is not named. */
  const emptyHint = searchOpen && inSearch ? (searching && state.items.length > 0 ? t('mail.reader.emptyHint.results') : '') : [
    ...(stepKeys === '' ? [] : [t('mail.reader.emptyHint.move', { keys: stepKeys })]), ...(openKeys === undefined || (entry !== null && !OPENING.includes(entry)) ? [] : [t('mail.reader.emptyHint.open', { open: openKeys })]),
  ].join(', ');
  /** The folder or view whose mail the user wrote: Sent or Drafts, also searched on its own. */
  const listedRole = searching ? folders.find((f) => f.accountId === query.accountId && f.folderId === query.folderId)?.role : group?.role;
  const outgoing = listedRole === 'sent' || listedRole === 'drafts' || (!searching && current.kind === 'view' && current.view === 'sent');
  /** The mailboxes the filter offers: for provider folders those that have one of them (P24.07). */
  const filterable = (accounts ?? []).filter((a) => !group || group.members.some((m) => m.accountId === a.accountId));
  /** The place of the open message in the list on screen. */
  const at = open && entry === null ? state.items.findIndex((m) => m.messageId === open.messageId) : -1;
  /** Lists over every mailbox name the mailbox of a row when there are several. */
  const listAccount = (accounts?.length ?? 0) > 1 ? { account } : {};
  const behind = drawerOpen ? { inert: true } : {};
  /** The page of the user's folder is in the list pane, and its filter stands under the title. */
  const page = entry === null && !searching && !searchOpen ? ownFolder : null;
  const editing = page !== null && own.editing;
  /** Primary while a filter has not seen all mail: how far the last one is. */
  const primaryScan = inPrimary && scanLasts && entry === null && !searching && !searchOpen ? slowestScan : null;
  const editFilter = (folder: UserFolderView) => {
    setSelected(new Set());
    own.editHere(folder);
  };

  const questionAt = !moves.done ? null : panes.reader && (frame === null || frame === 'min' || !panes.list) ? 'reader' : 'list';
  const question = moves.done && (
    <MoveQuestion key={moves.done.turn} done={moves.done} sheet={layout === 'one'} kept={keptAnswers} closeAfterMs={actions?.noticeMs} onClose={() => endMove(moves.end)} onUndo={() => endMove(() => notices.undo(moves.done?.request))}
      ask={moves.ask} store={store} version={`${refreshKey ?? ''} ${metaKey}`} onDecide={(answer) => endMove(() => moves.decide(answer))} onFilter={(folderId) => {
        const folder = own.list?.find((f) => f.folderId === folderId);
        if (folder) own.commands.filter(folder);
      }} />
  );

  /** The bar of ticked rows, whatever it looks like. */
  const ticked = {
    targets: bulk, folders, accounts: named, ownAddresses: moves.ownAddresses, move: moveMenu('list'), ownTargets: moves.offer(bulk), onMoveTo: (target: string) => moveToFolder(target, bulk), keysOf: cmd.keysOf,
    onAction: (r: ActionRequest) => act(r, bulk), onSnooze: handlers['mail.snooze'], reminders: rem.menu('list', bulk),
  };
  /** What the sheet of a phone moves. */
  const sheetFor = moveAt === 'list' ? bulk : open ? [open] : [];
  const underSheet = layout === 'one' && questionAt === 'reader';

  const workspace = (
    <div ref={workspaceRoot} className="workspace mail" data-mail="ready" data-layout={layout} data-stage={stage}
      data-sidebar={panes.sidebar ? 'open' : 'closed'} {...(drawerOpen ? { 'data-drawer': 'open' } : {})}
      data-selection={entry !== null ? `library:${entry}` : listName(current)} data-filter={active ?? 'all'}
      data-search={searching ? 'active' : 'off'}>
      {drawerOpen ? <div className="drawer-scrim" onClick={() => setDrawer(false)} /> : null}
      {panes.sidebar ? (
        <aside className="workspace-pane workspace-sidebar" ref={treePane}
          {...(drawerOpen ? { role: 'dialog', 'aria-modal': true, 'aria-label': t('mail.tree.label'), onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
            if (trapTab(e, e.currentTarget) || e.key !== 'Escape' || e.defaultPrevented) return;
            e.preventDefault();
            setDrawer(false);
          } } : layout === 'one' ? { onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
            if (e.key !== 'Escape' || e.defaultPrevented) return;
            e.preventDefault();
            go('list');
          } } : {})}>
          <div className="sidebar-head">
            <span className="wordmark" title={t('app.name')}>{t('app.name')}</span>
            <span className="spacer" />
            {layout === 'three' ? toggleSidebar : null}
            {search ? <IconButton icon={searchIcon} data-action="search-open" label={t('mail.search.label')} tooltip="end" {...keysProp('search.focus')} onClick={openSearch} /> : null}
            {layout === 'one' ? (
              <>
                {sendFrom ? <IconButton icon={squarePen} className="btn-primary" data-action="compose" label={t('mail.compose.new')} tooltip="end" onClick={newMessage} /> : null}
                <IconButton icon={x} data-action="boxes-close" label={t('mail.bar.closeBoxes')} tooltip="end" onClick={() => go('list')} />
              </>
            ) : null}
          </div>
          {sendFrom && layout !== 'one' ? (
            <div className="sidebar-compose">
              <button type="button" className="btn btn-primary btn-block" data-action="compose" onClick={newMessage}><Icon of={squarePen} />{t('mail.compose.new')}</button>
            </div>
          ) : null}
          <div className="sidebar-scroll">
            <Tree tree={tree} selected={entry !== null ? null : current} openEntry={entry} entries={entries} onSelect={select}
              foldersOpen={foldersOpen} onToggleFolders={toggleFolders} folderCommands={own.commands} onEntry={openEntry} />
          </div>
          {onSettings || health ? (
            <div className="sidebar-foot">
              {health ? <SyncFoot /> : null}
              <span className="spacer" />
              {onSettings ? (
                <span className="settings-way">
                  <IconButton icon={settingsIcon} data-action="settings" tooltip="up-end" {...keysProp('settings.open')} onClick={() => leaveTo(onSettings)}
                    label={waiting ? `${t('shell.openSettings')}. ${t('approvals.pendingCount', { count: waiting })}` : t('shell.openSettings')} />
                  {waiting ? <span className="settings-waiting" data-waiting={waiting} aria-hidden="true">{waiting}</span> : null}
                </span>
              ) : null}
            </div>
          ) : null}
        </aside>
      ) : null}
      {pins.length > 0 && (layout !== 'one' || (panes.list && !searchOpen)) ? (
        <Strip folders={pins} primaryUnread={tree.views.find((v) => v.view === 'primary')?.count ?? 0} phone={layout === 'one'} behind={drawerOpen || (layout === 'one' && selecting)} onOpen={select} commands={own.commands}
          current={entry !== null ? null : current.kind === 'user-folder' ? current.folderId : inPrimary ? 'primary' : null} />
      ) : null}
      {panes.list ? (
        <section className="workspace-pane mail-list" aria-labelledby="workspace-list-title" {...cmd.gestures} {...behind} onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && e.target instanceof Element && e.target.matches('.inbox-row') && intoText(e.target)) e.preventDefault();
        }}>
          {bulk.length > 0 ? (
            <header>
              <h1 id="workspace-list-title" className="visually-hidden" tabIndex={-1} ref={listHeading}>{title}</h1>
              {layout === 'one' ? <SelectionHead count={bulk.length} onClear={clearSelection} />
                : <BulkBar {...ticked} wide={width >= WIDE_BAR_PX} narrow={width < WIDE_BAR_PX} onClear={clearSelection} />}
            </header>
          ) : searchOpen ? <h1 id="workspace-list-title" className="visually-hidden" tabIndex={-1} ref={listHeading}>{title}</h1> : (
          <header className="pane-header">
            {layout === 'two' || (layout === 'three' && collapsed) ? toggleSidebar : null}
            {page ? <FolderInk folder={page} /> : null}
            <h1 id="workspace-list-title" className="pane-title" tabIndex={-1} ref={listHeading} dir="auto" title={title}>{title}</h1>
            {searching || entry !== null ? null : (
              <span className="pane-kind visually-hidden" data-kind={current.kind}>
                {current.kind === 'view' ? t('mail.workspace.viewKind') : ownFolder ? t('folders.badge') : t('mail.workspace.folderKind', { mailbox: shownFolders.map((m) => labels.get(m.accountId)).join(', ') })}
              </span>
            )}
            <span className="spacer" />
            {!searching && entry === null && filterable.length > 1 ? (
              <label className="btn btn-quiet unified-filter">
                <Icon of={listFilter} />
                <span className="visually-hidden">{t('mail.unified.accountFilter')}</span>
                <span className="unified-filter-text" aria-hidden="true">{active === null ? t('mail.unified.allAccounts') : labels.get(active)}</span>
                <select id="workspace-account-filter" value={active ?? ''} onChange={(e) => {
                  setFilter(e.currentTarget.value === '' ? null : e.currentTarget.value);
                  setWhy(null);
                }}>
                  <option value="">{t('mail.unified.allAccounts')}</option>
                  {filterable.map((a) => <option key={a.accountId} value={a.accountId}>{labels.get(a.accountId) ?? a.providerPreset}</option>)}
                </select>
              </label>
            ) : null}
            {page ? <FolderPageMenu folder={page} last={own.list?.length ?? 0} commands={{ ...own.commands, filter: editFilter }} /> : null}
            {!searching && entry === null && windowed ? <ActionWindowFilter view={windowed} days={dateWindow.days} onChange={chooseWindow} /> : null}
            {sendFrom && !panes.sidebar && layout !== 'one' ? (
              <IconButton icon={squarePen} data-action="compose" label={t('mail.compose.new')} tooltip="end" onClick={newMessage} />
            ) : null}
          </header>
          )}
          {search && searchOpen ? (
            <SearchForm key={searched.turn} accounts={accounts ?? []} labels={labels} folders={folders} active={searching} initial={searched.fields}
              onSearch={(q, fields) => {
                setSearched((s) => ({ ...s, fields }));
                startSearch(q);
              }}
              onClear={(fields) => {
                setQuery(null);
                setFound(null);
                setSearched((s) => ({ ...s, fields }));
                setSelected(new Set());
              }}
              onIntoResults={intoResults} onTyping={setInSearch} onClose={closeSearch} />
          ) : null}
          {health ? <SyncProblem /> : null}
          <ReconnectNotices accounts={accounts ?? []} labels={labels} />
          {searching && found ? <SearchCoverageBar view={found} labels={labels} /> : null}
          {searching && found && ai?.search ? <AiSearch key={JSON.stringify(found.query)} source={ai} view={found} labels={labels} /> : null}
          {!searching && screenerView ? (
            <p className="reminder-hint" data-screener-hint={screenerView}>
              {screenerView === 'screener' ? t('mail.screener.hint') : t('mail.screener.outHint')}
            </p>
          ) : null}
          {screenerNotice ? <ScreenerNoticeBar notice={screenerNotice} onDismiss={() => setScreenerNotice(null)} /> : null}
          {!searching && windowed ? (
            <p className="reminder-hint" data-action-hint={windowed}>
              {windowed === 'possibly_missed' ? t('mail.action.missedHint') : t('mail.action.hint')}
            </p>
          ) : null}
          {taskNotice ? <TaskCorrectionNoticeBar notice={taskNotice} onDismiss={() => setTaskNotice(null)} /> : null}
          {why && explains && !searching && current.kind === 'view' ? <WhyImportant message={why} view={current.view} onClose={() => setWhy(null)} /> : null}
          {entry === null && state.error && state.items.length > 0 ? (
            <div className="list-notice"><Notice tone="danger" action={<button type="button" className="btn btn-link" data-action="list-retry" onClick={readAgain}>{t('mail.reader.retry')}</button>}>{t('mail.listError.body')}</Notice></div>
          ) : null}
          {primaryScan ? <p className="folder-scan">{[scanLine(primaryScan), ...(temporaryText === null ? [] : [temporaryText])].join(' · ')}</p> : null}
          {page ? (
            <FilterLine key={page.folderId} folder={page} accountName={(id) => named.find((a) => a.accountId === id)?.address} onEdit={() => editFilter(page)} onResume={own.commands.pause && (() => own.commands.pause?.(page))}
              count={own.count === null ? null : { n: own.count, partial: scanning !== null }} editing={editing} slot={own.slot} turn={own.turn}
              scan={scanText === null || state.items.length === 0 ? null : [counted(t, 'folders.suggest.count', state.items.length, true), scanText, ...(temporaryText === null ? [] : [temporaryText])].join(' · ')} />
          ) : null}
          {nobody ? (
            <StateView icon={mail} title={t('mail.empty.accounts')} data={{ 'data-unified': 'no-accounts' }}>{t('mail.empty.accounts.body')}</StateView>
          ) : entry === 'unsent' ? (
            <UnsentList store={store} sends={unsent ?? []} onEdit={openDraft} {...listAccount} />
          ) : entry !== null && entry !== 'drafts' ? rem.list(entry, { ...listAccount, currentId: openId ?? null, onOpen: openMessage }) : entry === 'drafts' ? (
            <DraftList drafts={draftList} currentId={composedId} onOpen={(id) => openDraft(id)} onDelete={(d) => void deleteDraft(d)} {...listAccount} />
          ) : searchOpen && !searching ? <p className="search-scope">{t('mail.search.scope')}</p> : editing ? null : (
          <InboxList key={searching ? 'search' : 'list'} state={state} {...(searching ? { start: foundPlace, ...(marks ? { marks } : {}) } : { start: place })} selectedId={open?.messageId ?? null} onLoadMore={loadMore} {...(onVisible ? { onVisible: showRows } : {})}
            onOpen={pressRow} outgoing={outgoing} {...(page ? { folderNames } : {})} {...(inPrimary && !searching ? { folderTags } : {})}
            {...((searching ? (accounts?.length ?? 0) > 1 : active === null && filterable.length > 1) ? { account } : {})}
            showImportance={classification && !searching && current.kind === 'view' && (inInbox || current.view === 'review' || windowed !== null)}
            {...(searching && found && found.server.length > 0 ? { rowBadge: fromServer } : {})}
            {...(actions ? { selection: { selected, onToggle: toggleSelected } } : {})}
            onRetry={readAgain}
            empty={searching ? <NothingFound fields={searched.fields} onRemoveFilters={removeFilters} />
              : <StateView icon={emptyIcon} title={emptyTitle} className={page ? 'inbox-empty folder-empty' : 'inbox-empty'} data={{ 'data-inbox': scanning ? 'scanning' : 'empty', ...(page ? { 'data-ink': String(page.color) } : {}) }}
                {...(page && !page.filtered && page.editable && !scanning ? { action: <button type="button" className="btn btn-primary" data-action="add-filter" onClick={() => editFilter(page)}>{t('folders.filter.add')}</button>, foot: t('folders.lives') } : {})}>{emptyBody}</StateView>}
            {...(explains && !searching && current.kind === 'view' ? { rowAside: whyButton }
              : !searching && screenerView && screener ? { rowAside: screenerButtons }
                : !searching && actionView ? { rowAside: correctButton } : {})} />
          )}
          {searching && found && query.folderId === undefined && !query.includeJunkTrash ? (
            <button type="button" className="btn btn-link search-more" data-action="search-junk-trash" onClick={() => startSearch({ ...query, includeJunkTrash: true })}>
              {t('mail.search.junkTrash')}
            </button>
          ) : null}
          {questionAt === 'list' ? question : null}
          {layout !== 'one' ? null : selecting ? <SelectionBar {...ticked} /> : (
            <nav className="list-bar" inert={questionAt === 'list'} aria-label={t('mail.bar.label')}>
              <button type="button" className="btn btn-quiet" data-action="boxes" onClick={() => go('nav')}><Icon of={menu} />{t('mail.bar.boxes')}</button>
              {search ? <button type="button" className="btn btn-quiet" data-action="search-open" onClick={openSearch}><Icon of={searchIcon} />{t('mail.bar.search')}</button> : null}
              {sendFrom ? <button type="button" className="btn btn-primary" data-action="compose" onClick={newMessage}><Icon of={squarePen} />{t('mail.compose.new')}</button> : null}
            </nav>
          )}
        </section>
      ) : null}
      {panes.reader ? (
        <section className="workspace-pane mail-detail workspace-reader" {...behind} aria-labelledby={layout !== 'one' ? undefined : composing ? 'composer-title' : 'workspace-reader-back'}>
          <div className="reader-behind" inert={covers}>
          {open ? (
            <ActionBar message={open} size={layout === 'one' ? 'phone' : width >= FULL_BAR_PX ? 'full' : 'short'} folders={folders}
              onAction={actions && !open.remoteOnly ? (r) => act(r, [open]) : undefined} move={moveMenu('reader')} ownTargets={moves.offer([open])} onMoveTo={(target) => moveToFolder(target, [open])} accounts={named} ownAddresses={moves.ownAddresses}
              reminders={rem.menu('reader', [open])} tools={tools} keysOf={cmd.keysOf} onBack={goBack}
              onPrevious={at > 0 ? () => step(-1) : null} onNext={entry === null && at < state.items.length - 1 ? () => step(1) : null}>
              {layout === 'one' ? <h2 id="workspace-reader-back" className="visually-hidden" tabIndex={-1} ref={readerHeading} dir="auto">{title}</h2> : null}
            </ActionBar>
          ) : null}
          {open ? (
            <>
              <div key={open.messageId} className="reader-scroll" role="region" aria-labelledby="reader-subject" tabIndex={0}>
                {open.remoteOnly ? <div className="reader-remote-only" data-remote-only="true"><Notice role="note">{t('mail.search.remoteOnly')}</Notice></div> : null}
                <Reader message={open} account={readerAccounts.get(open.accountId)} store={store} bodySource={bodySource} readEnvelope={readEnvelope} onTools={takeTools} onShown={setBodyShown}
                  refreshKey={`${refreshKey ?? ''} ${metaKey}`} onAnswer={answerInside} onRead={readInside} readAfterMs={readAfterMs} onMailto={writeTo}
                  {...(attachmentFiles ? { attachmentFiles } : {})} {...(remoteContent ? { remoteContent } : {})} />
                {ai && !open.remoteOnly ? (
                  <MessageAi source={ai} store={store} message={open} onReplyDraft={(body) => {
                    const subject = open.envelope?.subject ?? '';
                    paneTurn.current++;
                    startComposing({ accountId: open.accountId, initial: { subject: /^re:/i.test(subject) ? subject : `Re: ${subject}`, body } });
                  }} />
                ) : null}
              </div>
              {answering?.failed && answering.messageId === open.messageId ? <div className="reader-answer" data-answer="failed"><Notice tone="danger">{t('mail.search.remoteUnread')}</Notice></div> : null}
              {frame === 'reply' ? null : openIsDraft ? (
                <div className="reply-actions" inert={underSheet} data-draft={ownDraft ? 'own' : ownDrafts.length > 0 ? 'several' : 'elsewhere'}>
                  <p>{t(ownDraft ? 'mail.drafts.openOwn' : ownDrafts.length > 0 ? 'mail.drafts.openSeveral' : 'mail.drafts.openElsewhere')}</p>
                  {ownDraft ? <button type="button" className="btn btn-primary" data-action="continue-draft" onClick={() => openDraft(ownDraft.draftId)}><Icon of={squarePen} />{t('mail.drafts.continue')}</button> : null}
                  {ownDrafts.length > 1 && listsDrafts ? <button type="button" className="btn btn-primary" data-action="open-drafts" onClick={() => openEntry('drafts')}><Icon of={filePen} />{t('mail.drafts.title')}</button> : null}
                </div>
              ) : <div className="reply-actions" role="group" inert={underSheet} aria-label={t('mail.compose.reply')}>
                <button type="button" className="btn btn-primary" data-action="reply" {...busyAnswer('reply')} onClick={() => answer(open, 'reply')}><Icon of={reply} />{t('mail.compose.reply')}</button>
                <button type="button" className="btn btn-secondary" data-action="reply-all" {...busyAnswer('replyAll')} onClick={() => answer(open, 'replyAll')}><Icon of={replyAll} />{t('mail.compose.replyAll')}</button>
                <button type="button" className="btn btn-secondary" data-action="forward" {...busyAnswer('forward')} onClick={() => answer(open, 'forward')}><Icon of={forward} />{t('mail.compose.forward')}</button>
              </div>}
            </>
          ) : (
            <StateView icon={mail} title={selecting ? t('mail.reader.selected', { count: bulk.length }) : t('mail.reader.none')}>{selecting || emptyHint === '' ? null : emptyHint}</StateView>
          )}
          </div>
          {composing && composeFrom ? (
            <Composer key={compose.turn} handle={composer} window={composerWindow} failure={compose.failure} {...(compose.sendAt ? { sendAt: compose.sendAt } : {})} store={store} draftId={compose.draftId} accountId={composeFrom} {...(compose.initial ? { initial: compose.initial } : {})}
              {...(compose.reply ? { reply: compose.reply, rest: compose.rest } : {})} {...(compose.draft ? { draft: compose.draft } : {})} {...(drafts ? { autosave: drafts } : {})}
              mailboxes={mailboxes} onMoved={(to) => setCompose((c) => ({ ...c, ...to }))} onDiscarded={() => kick?.()}
              {...(senders ? { senders } : {})} {...(composeLimit === undefined ? {} : { messageLimitBytes: composeLimit })}
              {...(ai ? { ai } : {})} {...(reminders ? { schedule: { hours: rem.hours, ...(reminders.now ? { now: reminders.now } : {}) } } : {})}
              onHeld={(d) => {
                kick?.();
                sendQueued(d);
              }}
              onQueued={(d) => {
                kick?.();
                sendQueued(d);
                if (reminders) rem.refresh();
              }} />
          ) : null}
          {questionAt === 'reader' ? question : null}
        </section>
      ) : null}
      {hostNotices ? null : <Notices notices={notices} closeAfterMs={actions?.noticeMs} onScheduled={() => showList('scheduled')} onDraft={(id) => openDraft(id)} />}
      {cmd.overlay}
      {layout === 'one' && moveAt !== null ? (
        <MoveSheet messages={sheetFor} folders={moveTargets(sheetFor, folders, { accounts: named, roles: roleNames(t) }, moves.ownAddresses)} ownTargets={moves.offer(sheetFor)} onMoveTo={(target) => moveToFolder(target, sheetFor)}
          accounts={named} onMove={(to) => act({ kind: 'move', targets: to.targets }, sheetFor)} notIn={(ids) => whyNot({ missing: ids })} onClose={() => setMoveAt(null)} />
      ) : null}
      <DragCard names={targetNames} />
      {rem.dialog}
      {own.dialog}
    </div>
  );
  const placed = <EntryPlaceContext value={entryPlaces}>{workspace}</EntryPlaceContext>;
  return health ? <SyncHealthProvider {...health} store={store} labels={labels} onChanged={healthChanged} {...(refreshKey === undefined ? {} : { refreshKey })}>{placed}</SyncHealthProvider> : placed;
}
