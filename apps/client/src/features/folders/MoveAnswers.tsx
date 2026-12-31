// SPDX-License-Identifier: AGPL-3.0-only
// The question of the panel after a move (P26.07, docs/product/folders.md "Moving a message"): what becomes of the next ones. "Only this
// message" is chosen. A lasting choice opens the rest of the panel under it: the senders, how much earlier mail goes along with its last
// three, which other folders are concerned, the pin, and one button. Numbers come after the panel is drawn. Names, addresses and
// subjects are the sender's: text, nothing else.
import { type KeyboardEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { Icon } from '../../design/Icon';
import { info, pin as pinIcon } from '../../design/icons/mail';
import { useLocale, useT } from '../../i18n/I18nProvider';
import { FOLDER_LIMITS } from '../../store/folderFilter';
import { PRIMARY } from '../../store/folderOperations';
import type { MailStoreCaller } from '../../store/mailbox';
import type { SenderMail, SenderMailAsk, SenderQuestion } from '../../store/senderMail';
import { rowDate, useToday } from '../mail/rowDate';
import { counted } from './counts';
import { type Answer, type AlsoIn, alsoIn, chosenOf, messagesOf, numbered, questionsOf, showsInPrimary, sumOf } from './moveChoices';
import type { MoveAsk } from './useFolderMoves';

/** What was chosen so far. */
export interface Chosen {
  readonly kind: 'once' | Answer['kind'];
  /** The senders without a tick. */
  readonly off: ReadonlySet<string>;
  readonly earlier: boolean;
  readonly pin: boolean;
  readonly notes: ReadonlySet<string>;
}

const NOBODY: ReadonlySet<string> = new Set();
const START: Chosen = { kind: 'once', off: NOBODY, earlier: true, pin: false, notes: NOBODY };
const toggled = (all: ReadonlySet<string>, x: string) => new Set(all.has(x) ? [...all].filter((y) => y !== x) : [...all, x]);

/** Counts the mail of these senders, one read at a time; again when the mail changed. What an older question gave is no answer to a new one. */
function useSenderMail(store: MailStoreCaller, { scene }: MoveAsk, questions: readonly SenderQuestion[], version: string) {
  const [known, setKnown] = useState<{ mail: ReadonlyMap<string, SenderMail>; partial: boolean }>({ mail: new Map(), partial: true });
  const [turn, setTurn] = useState(0);
  const asked = useRef({ key: '', busy: false });
  const live = useRef(false);
  const ask = JSON.stringify({ target: scene.target, source: scene.source, questions, moved: scene.messages.map((m) => m.messageId) });
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    const key = `${version} ${ask}`;
    if (asked.current.busy || asked.current.key === key) return;
    asked.current = { key, busy: true };
    const wanted = JSON.parse(ask) as SenderMailAsk;
    const over = () => {
      asked.current.busy = false;
      if (live.current) setTurn((n) => n + 1);
    };
    store.call('senderMail', wanted).then(({ senders, partial }) => {
      if (live.current) setKnown({ mail: new Map(wanted.questions.map((q, i) => [JSON.stringify(q), senders[i] as SenderMail])), partial });
    }).then(over, over);
  }, [store, ask, version, turn]);
  return { of: (q: SenderQuestion): SenderMail | null => known.mail.get(JSON.stringify(q)) ?? null, partial: known.partial };
}

export function MoveAnswers({ ask, store, version, start = START, onChosen, onDone, onDecide }: {
  ask: MoveAsk;
  store: MailStoreCaller;
  version: string;
  /** What was chosen before, in another place. */
  start?: Chosen | undefined;
  onChosen(chosen: Chosen): void;
  /** Only the moved ones. */
  onDone(): void;
  onDecide(answer: Answer): void;
}) {
  const t = useT();
  const locale = useLocale();
  const today = useToday();
  const id = useId();
  const [now, setNow] = useState(start);
  const { kind: picked, off, earlier, pin, notes } = now;
  const change = (to: Partial<Chosen>) => {
    const next = { ...now, ...to };
    setNow(next);
    onChosen(next);
  };
  const { scene, choices } = ask;
  const kind = picked === 'domain' && choices.domain === null ? 'once' : picked;
  const ticked = new Set(choices.senders.map((s) => s.address).filter((a) => !off.has(a)));
  const answer = (k: Answer['kind']): Answer => ({ kind: k, senders: ticked, earlier, pin, notes });
  const everybody = chosenOf(choices, { kind: 'senders', senders: new Set(choices.senders.map((s) => s.address)) });
  const bySender = questionsOf(scene, everybody, { notes });
  const byDomain = choices.domain === null ? [] : questionsOf(scene, chosenOf(choices, answer('domain')), { notes });
  const mail = useSenderMail(store, ask, [...bySender, ...byDomain], version);
  const { partial } = mail;

  const [first] = choices.senders;
  if (!first) return null;
  const nameOf = (folderId: string | null) => scene.folders.find((f) => f.folderId === folderId)?.name ?? '';
  const toPrimary = scene.target === PRIMARY;
  const [target, source] = [nameOf(scene.target), nameOf(scene.source)];
  const several = choices.senders.length > 1;
  const count = scene.messages.length;
  const all = (found: readonly (SenderMail | null)[]) => (found.includes(null) ? null : sumOf(found as readonly SenderMail[]));
  const ofSenders = all(bySender.filter((_, i) => ticked.has(everybody[i]?.value ?? '')).map(mail.of));
  const ofDomain = all(byDomain.map(mail.of));
  const sum = kind === 'domain' ? ofDomain : ofSenders;
  const chosen = kind === 'once' ? [] : chosenOf(choices, answer(kind));
  const nobody = kind === 'senders' && ticked.size === 0;
  const past = sum === null ? 0 : Math.max(0, sum.messages - messagesOf(scene, chosen).length);

  // put into Primary by hand
  const byHand = sum === null ? 0 : sum.placed - sum.elsewhere;

  const finish = () => {
    if (kind === 'once') onDone();
    else if (!nobody) onDecide(answer(kind));
  };
  const onKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Enter' || e.defaultPrevented || !(e.target instanceof HTMLInputElement)) return;
    e.preventDefault();
    finish();
  };
  const option = (value: 'once' | Answer['kind'], label: string, under: string | null) => (
    <label className="move-option">
      <input type="radio" className="radio" name={`${id}-next`} value={value} checked={kind === value} onChange={() => change({ kind: value })} />
      <span><b>{label}</b>{under === null ? null : <small dir="auto">{under}</small>}</span>
    </label>
  );
  const box = (label: ReactNode, on: boolean, turn: () => void, data: string) => (
    <label className="check-row"><input type="checkbox" className="checkbox" data-action={data} checked={on} onChange={turn} /><span>{label}</span></label>
  );
  const sendersLabel = toPrimary ? (several ? numbered(t, 'folders.move.notAnymoreMany', ticked.size, false, { source }) : t('folders.move.notAnymore', { source }))
    : !several ? t('folders.move.sender') : off.size === 0 || ticked.size === 0 ? t('folders.move.senders', { count: choices.senders.length }) : t('folders.move.chosen', { count: ticked.size });
  const sendersUnder = several ? (ofSenders === null || nobody ? null : counted(t, 'folders.suggest.count', ofSenders.messages, partial))
    : ofSenders === null ? first.address : numbered(t, count === 1 ? 'folders.move.of' : 'folders.move.ofMany', ofSenders.messages, partial, { sender: first.address });
  const domain = choices.domain ?? '';
  const noteText = (x: AlsoIn) => (x.offer === 'out' && !several ? t('folders.move.alsoThis', { folder: x.name }) : t('folders.move.alsoIn', { sender: x.sender.value, folder: x.name }));
  const goal = scene.folders.find((f) => f.folderId === scene.target);
  const free = scene.folders.filter((f) => f.pinPosition !== null).length < FOLDER_LIMITS.max_pinned;
  const inPrimary = nobody || showsInPrimary(scene, chosen, now);
  return (
    <div className="move-choices" onKeyDown={onKey}>
      <fieldset>
        <legend>{t('folders.move.question')}</legend>
        {option('once', count === 1 ? t('folders.move.once') : t('folders.move.onceMany', { count }),
          choices.next === null ? null : choices.next === PRIMARY ? t('folders.move.next.primary') : t('folders.move.next.folder', { source: nameOf(choices.next) }))}
        {option('senders', sendersLabel, sendersUnder)}
        {choices.domain === null ? null : option('domain', t('folders.move.domain'), ofDomain === null ? t('folders.move.ofDomainOnly', { domain }) : numbered(t, 'folders.move.ofDomain', ofDomain.messages, partial, { domain }))}
        {choices.publicDomain === null ? null : <p className="move-option-note"><Icon of={info} /><span>{t('folders.move.publicDomain', { domain: choices.publicDomain })}</span></p>}
      </fieldset>
      {kind === 'once' ? null : (
        <div className="move-more">
          {kind !== 'senders' || !several ? null : (
            <div role="group" aria-label={sendersLabel}>
              {choices.senders.map((s, i) => {
                const n = mail.of(bySender[i] as SenderQuestion);
                return (
                  <label key={s.address} className="move-sender" {...(ticked.has(s.address) ? {} : { 'data-off': '' })}>
                    <input type="checkbox" className="checkbox" data-sender={s.address} checked={ticked.has(s.address)} onChange={() => change({ off: toggled(off, s.address) })} />
                    <span><b dir="auto">{s.name || s.address}</b>{s.name ? <small dir="auto">{s.address}</small> : null}</span>
                    {n === null ? null : <small className="move-sender-count">{counted(t, 'folders.suggest.count', n.messages, partial)}</small>}
                  </label>
                );
              })}
            </div>
          )}
          <div className="move-earlier">
            {box(past === 0 ? t('folders.move.earlierOnly') : numbered(t, 'folders.move.earlier', past, partial), earlier, () => change({ earlier: !earlier }), 'move-earlier')}
            {!earlier || sum === null || sum.latest.length === 0 ? null : (
              <ul>{sum.latest.map((m) => {
                const date = rowDate(m.receivedAt, today, locale, t);
                return <li key={m.messageId}><span dir="auto" title={m.subject}>{m.subject || t('mail.message.noSubject')}</span>{date === null ? null : <time dateTime={m.receivedAt} title={date.full}>{date.short}</time>}</li>;
              })}</ul>
            )}
            {!earlier || sum === null || sum.elsewhere === 0 ? null : <p>{numbered(t, 'folders.move.elsewhere', sum.elsewhere, partial)}</p>}
            {!earlier || sum === null || byHand === 0 ? null : <p>{numbered(t, 'folders.move.stayInPrimary', byHand, partial)}</p>}
          </div>
          {alsoIn(scene, chosen).map((x) => (
            <div key={x.key} className="move-also">
              <p dir="auto">{noteText(x)}</p>
              {box(x.offer === 'out' ? t('folders.move.takeOut') : t('folders.move.keepOnly', { folder: x.name }), notes.has(x.key), () => change({ notes: toggled(notes, x.key) }), 'move-also')}
            </div>
          ))}
          {goal === undefined || goal.pinPosition !== null || (!inPrimary && !free) ? null : (
            <div className="move-pin">
              <Icon of={pinIcon} />
              <div>
                {inPrimary ? <p>{t(pin ? 'folders.move.pinLeaves' : earlier ? 'folders.move.notPinned' : 'folders.move.notPinnedNew', { target })}</p> : null}
                {free ? box(t('folders.pin', { folder: target }), pin, () => change({ pin: !pin }), 'move-pin') : null}
              </div>
            </div>
          )}
        </div>
      )}
      <div className="move-apply">
        {nobody ? <p id={`${id}-nobody`}>{t('folders.move.chooseSender')}</p> : null}
        <button type="button" className="btn btn-primary" data-action="move-apply" {...(nobody ? { 'aria-disabled': true, 'aria-describedby': `${id}-nobody` } : {})} onClick={finish}>
          {kind === 'once' || toPrimary ? t('folders.move.finish') : !earlier || sum === null || (past === 0 && !partial) || nobody ? t('folders.move.addOnly') : numbered(t, 'folders.move.add', sum.messages, partial)}
        </button>
      </div>
    </div>
  );
}
