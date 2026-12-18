// SPDX-License-Identifier: AGPL-3.0-only
// A lazily started async value that remembers a success but never a failure (P8 review r1). The store Worker installs
// its OPFS pool this way: another same-origin tab may hold the pool's lock, so one attempt can fail; caching that
// rejection would make every later persistent open fail until the page reloads.

/**
 * Returns a getter that runs `make` on first use and shares that attempt with every caller while it is pending. A
 * success is kept for good; a failure (rejection or synchronous throw) is handed to the callers of that attempt and
 * forgotten, so the next call starts a new attempt.
 */
export function retryingLazy<T>(make: () => Promise<T>): () => Promise<T> {
  let current: Promise<T> | null = null;
  return () => {
    if (current) return current;
    let attempt: Promise<T>;
    try {
      attempt = make();
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    current = attempt;
    attempt.catch(() => {
      if (current === attempt) current = null;
    });
    return attempt;
  };
}
