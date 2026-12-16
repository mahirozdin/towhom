// SPDX-License-Identifier: AGPL-3.0-only
// The signed-in app's mail area with its production sources (P10.14): the session's backend client builds the body
// source, the Screener decider, the task corrector and the custom box source, all acting in the organization the
// session's store was opened for; SignedInMail (features/mail) shows them. The app loads this module as its own chunk
// once the store is open, so the workspace stays out of the entry bundle (budget, blueprint §16.1).
import { useMemo } from 'react';
import type { ApiClient } from '../generated/api';
import { SignedInMail } from '../features/mail/SignedInMail';
import type { MailStoreCaller } from '../store/mailbox';
import { createScreenerDecider } from '../sync/screener';
import { createSmartBoxSource } from '../sync/smartBoxes';
import { createBodySource } from '../sync/streams';
import { createTaskCorrector } from '../sync/taskCorrection';

export interface MailAreaProps {
  /** The session's backend client. */
  api: ApiClient;
  /** The organization the session's store was opened for (`GET /v1/me`). */
  organizationId: string;
  /** The session's open local store. */
  store: MailStoreCaller;
  /** Bumped by the mail runtimes whenever a run changed what the lists show. */
  refreshKey: number;
}

export function MailArea({ api, organizationId, store, refreshKey }: MailAreaProps) {
  const sources = useMemo(() => {
    const o = { organizationId };
    return {
      bodySource: createBodySource(api, o),
      screener: { decide: createScreenerDecider(api, o) },
      actionViews: { correct: createTaskCorrector(api, o) },
      smartBoxes: createSmartBoxSource(api, o),
    };
  }, [api, organizationId]);
  return <SignedInMail store={store} refreshKey={refreshKey} {...sources} />;
}
