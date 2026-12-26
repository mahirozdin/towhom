// SPDX-License-Identifier: AGPL-3.0-only
// Custom boxes on a server that does not sort mail (P21.11, ADR-0030): no box can be made or changed there, because
// nothing would fill it. Boxes that exist from before stay listed and can be deleted; deleting one never touches mail.
// The full screen is SmartBoxes.tsx.
import { useCallback, useEffect, useRef, useState } from 'react';
import { useT } from '../../i18n/I18nProvider';
import type { SmartBoxSource, SmartBoxView } from '../../sync/smartBoxes';

/**
 * The boxes the user still has; null = not known (yet), then nothing offers them. Read once; a list that could not be
 * read is asked for again with the next `refreshKey`. Nothing is read while the server sorts mail (`enabled` false).
 */
export function useRemainingBoxes(source: SmartBoxSource, enabled: boolean, refreshKey: number | undefined) {
  const [boxes, setBoxes] = useState<readonly SmartBoxView[] | null>(null);
  const attempt = boxes === null ? refreshKey : undefined;
  const wanted = enabled && boxes === null;
  useEffect(() => {
    if (!wanted) return undefined;
    let live = true;
    source.list().then((list) => live && setBoxes(list), () => undefined);
    return () => {
      live = false;
    };
  }, [source, wanted, attempt]);
  const remove = useCallback(async (box: SmartBoxView) => {
    try {
      await source.remove(box);
    } catch (e) {
      const kind = (e as { kind?: unknown } | null)?.kind;
      // changed on another device: read again, so that the next try is about the box as it is now
      if (kind === 'stale') setBoxes(await source.list());
      if (kind !== 'gone') throw e;
    }
    setBoxes((all) => (all ?? []).filter((b) => b.id !== box.id));
  }, [source]);
  return { boxes, remove };
}

export interface RemainingBoxesProps {
  boxes: readonly SmartBoxView[] | null;
  remove(box: SmartBoxView): Promise<void>;
}

export function RemainingBoxes({ boxes, remove }: RemainingBoxesProps) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<'deleted' | 'failed' | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const onDelete = (box: SmartBoxView) => {
    setBusy(true);
    setNotice(null);
    remove(box).then(() => {
      setNotice('deleted');
      heading.current?.focus(); // the button goes with its row
    }, () => setNotice('failed')).finally(() => setBusy(false));
  };
  return (
    <section className="smart-boxes" aria-labelledby="smart-boxes-title" data-boxes={boxes === null ? 'loading' : 'ready'}>
      <header className="pane-header">
        <h2 id="smart-boxes-title" className="pane-title" tabIndex={-1} ref={heading}>{t('boxes.title')}</h2>
      </header>
      <p className="box-text">{t('boxes.remaining.intro')}</p>
      {notice ? <p role="status" className="notice" data-box-notice={notice}>{t(`boxes.notice.${notice}`)}</p> : null}
      {boxes === null ? <p className="box-text">{t('boxes.loading')}</p>
        : boxes.length === 0 ? <p className="box-text">{t('boxes.empty')}</p> : (
          <ul className="box-list">
            {boxes.map((box) => (
              <li key={box.id} className="box-item" data-box-id={box.id}>
                <span className="box-name" dir="auto">{box.name}</span>{' '}
                <button type="button" className="btn btn-danger" data-action="box-delete" disabled={busy}
                  aria-label={t('boxes.remaining.deleteLabel', { name: box.name })} onClick={() => onDelete(box)}>{t('boxes.delete')}</button>
              </li>
            ))}
          </ul>
        )}
    </section>
  );
}
