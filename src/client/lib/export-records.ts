import type { ExportEntryView, ExportListResponse } from '../../shared/types.js';

/**
 * The export-records list as state transitions, so the awkward parts — a second click
 * while a page is in flight, a response that belongs to a list nobody wants any more, a
 * component that unmounted mid-request — are logic a test can drive directly.
 *
 * `tests/unit/exports-client.test.ts` runs this module in Node against fake fetchers;
 * `pages/portability/ExportRecords.tsx` is the thin screen over it. The alternative was
 * to put the guards in the component, which no test in this repository can render (there
 * is no DOM harness) — i.e. exactly the guards that matter would have been the ones
 * nothing verifies.
 *
 * ── What the list promises, and what it deliberately does not ───────────────
 *
 * - One request at a time. A repeated click is ignored, never queued: a queued second
 *   request for the same cursor is how a list ends up with every row twice.
 * - The server's `nextCursor` is carried verbatim into the next request. It is an opaque
 *   token; this module never decodes, edits or synthesises one.
 * - `hasMore: true` without a usable `nextCursor` is a **contract error**, never a false
 *   "end of list": stopping there would silently drop every record behind it.
 * - An error is an error, not an empty list. A failed first page is a failed list; a
 *   failed later page keeps the rows already shown and is retryable.
 * - Responses that arrive after a refresh, after another request displaced them, or
 *   after the screen went away are **dropped**, not applied: this is what keeps a stale
 *   page from being appended to a fresh list.
 *
 * ── Live view, not a snapshot ──────────────────────────────────────────────
 *
 * The keyset page is a window onto a table that keeps changing. A refresh starts a new
 * list; it does not reproduce the previous one. Nothing here claims a fixed snapshot
 * during concurrent changes, and nothing here tries to.
 */

/** One page fetch. The screen passes `listExports`; tests pass a fake. */
export type ExportPageFetcher = (cursor?: string) => Promise<ExportListResponse>;

export interface ExportListSnapshot {
  /** `idle` before the first request, `loading` only for a list's first page. */
  phase: 'idle' | 'loading' | 'ready' | 'error';
  /** Rows accepted so far, newest first. Cleared by a refresh, kept across a failed page. */
  entries: readonly ExportEntryView[];
  /** Whether the server said there is a next page. */
  hasMore: boolean;
  /** The server's opaque cursor for that page, or null at the end of the list. */
  nextCursor: string | null;
  /** `request`: the fetch failed. `contract`: a page arrived that the list cannot trust. */
  error: 'request' | 'contract' | null;
  /** Where the failure happened, so the retry retries the right thing. */
  errorAt: 'first' | 'more' | null;
  /** A request is in flight. The screen uses it to disable the buttons it would re-click. */
  busy: boolean;
}

export interface ExportList {
  snapshot: () => ExportListSnapshot;
  subscribe: (listener: () => void) => () => void;
  /** Start over: a fresh request with no cursor, replacing the list, never appending. */
  refresh: () => void;
  /** Ask for the next page with the cursor the server gave. Ignored while busy. */
  loadMore: () => void;
  /** Re-run whichever request failed. */
  retry: () => void;
  /** The screen is gone: no later answer may touch state. */
  dispose: () => void;
}

const INITIAL: ExportListSnapshot = {
  phase: 'idle',
  entries: [],
  hasMore: false,
  nextCursor: null,
  error: null,
  errorAt: null,
  busy: false,
};

/**
 * A page this list can stand behind, or null.
 *
 * The cursor check is the one that matters: `hasMore: true` with a missing or empty
 * token would, if accepted, render as the end of the list — a silent lie that hides
 * every record behind it. The token itself is never inspected beyond being a non-empty
 * string: parsing it would make the client a second owner of a contract the server owns.
 */
function readPage(
  page: ExportListResponse,
): { entries: ExportEntryView[]; hasMore: boolean; nextCursor: string | null } | null {
  if (typeof page !== 'object' || page === null) return null;
  const { entries, hasMore, nextCursor } = page;
  if (!Array.isArray(entries) || typeof hasMore !== 'boolean') return null;
  if (hasMore && (typeof nextCursor !== 'string' || nextCursor === '')) return null;
  return {
    entries: entries as ExportEntryView[],
    hasMore,
    nextCursor: hasMore ? (nextCursor as string) : null,
  };
}

export function createExportList(fetchPage: ExportPageFetcher): ExportList {
  let state: ExportListSnapshot = INITIAL;
  const listeners = new Set<() => void>();

  /**
   * The identity of the request whose answer is still wanted. Bumped by every request
   * that preempts another and by `dispose`, so an answer that has been displaced is
   * *identifiably* stale and is dropped rather than applied to a list it does not
   * belong to.
   */
  let serial = 0;
  let inflight: 'first' | 'more' | null = null;
  let disposed = false;

  const set = (patch: Partial<ExportListSnapshot>): void => {
    state = { ...state, ...patch };
    for (const listener of listeners) listener();
  };

  const start = (kind: 'first' | 'more', cursor?: string): void => {
    serial += 1;
    const mine = serial;
    inflight = kind;

    const accepted = (page: ExportListResponse): void => {
      // Stale, or the screen is gone. Dropped silently: neither list is this page's.
      if (disposed || mine !== serial) return;
      inflight = null;
      const read = readPage(page);
      if (read === null) {
        if (kind === 'first') {
          set({
            phase: 'error',
            entries: [],
            hasMore: false,
            nextCursor: null,
            error: 'contract',
            errorAt: 'first',
            busy: false,
          });
        } else {
          // The rows already listed stay; so does the cursor, so retry asks again
          // rather than skipping the page this one refused to describe.
          set({ error: 'contract', errorAt: 'more', busy: false });
        }
        return;
      }
      set({
        phase: 'ready',
        // A refresh replaces. Only a load-more appends, and it appends exactly one page.
        entries: kind === 'first' ? read.entries : [...state.entries, ...read.entries],
        hasMore: read.hasMore,
        nextCursor: read.nextCursor,
        error: null,
        errorAt: null,
        busy: false,
      });
    };

    const refused = (): void => {
      if (disposed || mine !== serial) return;
      inflight = null;
      if (kind === 'first') {
        // Not an empty list: an empty list is a fact, and this is a failure.
        set({
          phase: 'error',
          entries: [],
          hasMore: false,
          nextCursor: null,
          error: 'request',
          errorAt: 'first',
          busy: false,
        });
      } else {
        set({ error: 'request', errorAt: 'more', busy: false });
      }
    };

    void fetchPage(cursor).then(accepted, refused);
  };

  const refresh = (): void => {
    if (disposed) return;
    // A list request is already running: a second click is not a second intent.
    if (inflight === 'first') return;
    // Anything a load-more is still carrying belongs to the list being replaced; its
    // answer is stale from here and is dropped when it lands.
    set({
      phase: 'loading',
      entries: [],
      hasMore: false,
      nextCursor: null,
      error: null,
      errorAt: null,
      busy: true,
    });
    start('first');
  };

  const loadMore = (): void => {
    if (disposed || inflight !== null) return;
    if (state.phase !== 'ready' || !state.hasMore) return;
    const cursor = state.nextCursor;
    if (cursor === null) {
      // Defensive: `readPage` refuses this shape, so it can only arrive through a
      // future change. Refetching the first page here would duplicate rows, and
      // stopping quietly would fake the end of the list — so it is an error.
      set({ error: 'contract', errorAt: 'more', busy: false });
      return;
    }
    set({ error: null, errorAt: null, busy: true });
    start('more', cursor);
  };

  const retry = (): void => {
    if (disposed) return;
    if (state.errorAt === 'more') loadMore();
    else refresh();
  };

  return {
    snapshot: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    loadMore,
    retry,
    dispose: () => {
      disposed = true;
      serial += 1;
      listeners.clear();
    },
  };
}

/**
 * The fingerprint as it appears in a table cell: a prefix and an ellipsis, never the
 * whole value. The full fingerprint is in the row's detail, exactly as stored.
 *
 * Sliced by code point, for the same reason `lib/meta.ts` slices by code point: a cut
 * through a surrogate pair produces replacement characters in a value an operator is
 * meant to be able to compare.
 */
export function summariseFingerprint(fingerprint: string, keep = 12): string {
  const points = [...fingerprint];
  return points.length <= keep ? fingerprint : `${points.slice(0, keep).join('')}…`;
}
