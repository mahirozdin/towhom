// SPDX-License-Identifier: AGPL-3.0-only
// A part of the folders with a chunk of its own (P26.12). `React.lazy` in a `Suspense` waits once even for a chunk that is there, and
// React shows such a part about 0.3 s later: in that time nothing on the page had the focus, and a letter was a command on mail. Here the
// loaded component is at hand, so a press draws it in the same turn. Until it is there `OpeningPart` stands in its place, at once and with
// the focus: what is typed into it goes on in the part.
import { type ComponentType, type KeyboardEvent, type RefObject, useEffect, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { useBack } from '../../design/back';
import { Dialog } from '../../design/controls/Dialog';
import { Field } from '../../design/controls/Field';
import { Notice } from '../../design/controls/Notice';
import { useT } from '../../i18n/I18nProvider';

export interface LazyPart<P> {
  /** Fetches the chunk, again after it failed. Never rejects: `state` says how it went. */
  load(): void;
  state(): PartState<P>;
  subscribe(changed: () => void): () => void;
}
export interface PartState<P> {
  /** The component; null: its chunk is not there. */
  readonly part: ComponentType<P> | null;
  readonly failed: boolean;
}

export function lazyPart<P>(bring: () => Promise<ComponentType<P>>): LazyPart<P> {
  let state: PartState<P> = { part: null, failed: false };
  let running = false;
  const listeners = new Set<() => void>();
  const set = (next: PartState<P>) => {
    state = next;
    for (const tell of listeners) tell();
  };
  return {
    load() {
      if (running || state.part) return;
      running = true;
      if (state.failed) set({ part: null, failed: false });
      bring().then((part) => set({ part, failed: false }), () => set({ part: null, failed: true })).finally(() => {
        running = false;
      });
    },
    state: () => state,
    subscribe(changed) {
      listeners.add(changed);
      return () => void listeners.delete(changed);
    },
  };
}

/** The part as it is now. `wanted`: it is to stand on the screen, so its chunk is fetched if it is not there. */
export function useLazyPart<P>(of: LazyPart<P>, wanted: boolean): PartState<P> {
  const state = useSyncExternalStore(of.subscribe, of.state);
  useEffect(() => {
    if (wanted) of.load();
  }, [of, wanted]);
  return state;
}

/** Where the caret or the selection of a field is. */
export type Caret = readonly [start: number, end: number];

/** A name that is typed before the part is there. */
export interface EarlyName {
  readonly value: string;
  /** Where the caret was when the field went. */
  readonly caret: RefObject<Caret | null>;
  onChange(value: string): void;
  /** An input method is in the middle of a letter: the field must stay. */
  onComposing(composing: boolean, value: string): void;
}

export interface OpeningPartProps {
  title: string;
  failed: boolean;
  onRetry(): void;
  onClose(): void;
  /** Its name field, which the part takes over. */
  name?: EarlyName;
  /** Where it stands: as a dialog, in `slot`, or nowhere because the user went on (then it closes). */
  frame?: 'dialog' | 'place' | 'away';
  slot?: HTMLElement | null;
}

/** What stands on the screen until the chunk of a part is there. */
export function OpeningPart({ title, failed, onRetry, onClose, name, frame = 'dialog', slot = null }: OpeningPartProps) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  const line = useRef<HTMLDivElement>(null);
  const at = frame === 'away' && name && name.value !== '' ? 'dialog' : frame; // what was typed is not thrown away
  const inPlace = at === 'place' && slot !== null;
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (at === 'away') close.current();
  }, [at]);
  useBack(inPlace, onClose);
  useLayoutEffect(() => {
    if (inPlace) line.current?.focus();
  }, [inPlace]);
  const caret = name?.caret;
  useLayoutEffect(() => {
    const input = field.current;
    return () => {
      if (input && caret) caret.current = [input.selectionStart ?? input.value.length, input.selectionEnd ?? input.value.length];
    };
  }, [caret]);
  const body = (
    <div ref={line} className="part-opening" tabIndex={-1} {...(name ? {} : { 'data-autofocus': '' })}>
      {failed ? (
        <Notice tone="danger" action={(
          <button type="button" className="btn btn-link" data-action="part-again" onClick={() => {
            (field.current ?? line.current)?.focus(); // the button goes
            onRetry();
          }}>{t('folders.wrong.again')}</button>
        )}>{t('folders.opening.failed')}</Notice>
      ) : <p className="muted" role="status">{t('folders.opening')}</p>}
    </div>
  );
  const cancel = <button type="button" className="btn btn-secondary" data-action="part-cancel" onClick={onClose}>{t('folders.form.cancel')}</button>;
  if (at === 'away') return null;
  if (at === 'place') {
    return slot && createPortal(
      <section className="part-opening-place" aria-label={title} onKeyDown={(e: KeyboardEvent<HTMLElement>) => {
        if (e.key !== 'Escape' || e.defaultPrevented) return;
        e.preventDefault();
        onClose();
      }}>{body}{cancel}</section>, slot,
    );
  }
  return (
    <Dialog title={title} described={false} onClose={onClose} actions={cancel}>
      <div className="folder-fields">
        {name ? (
          <Field label={t('folders.form.name')} id="folder-name">
            {(input) => (
              <input {...input} ref={field} className="input" type="text" dir="auto" autoComplete="off" value={name.value} onChange={(e) => name.onChange(e.currentTarget.value)}
                onCompositionStart={(e) => name.onComposing(true, e.currentTarget.value)} onCompositionEnd={(e) => name.onComposing(false, e.currentTarget.value)} />
            )}
          </Field>
        ) : null}
        {body}
      </div>
    </Dialog>
  );
}
