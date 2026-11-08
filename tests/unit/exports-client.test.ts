import type {} from '../../src/client/global.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NetworkError,
  listExports,
  setApiHandlers,
} from '../../src/client/lib/api.js';
import {
  createExportList,
  summariseFingerprint,
  type ExportPageFetcher,
} from '../../src/client/lib/export-records.js';
import type { ExportEntryView, ExportListResponse } from '../../src/shared/types.js';

/**
 * The export-records client: the request `listExports` puts on the wire, and the list
 * controller the Portability tab is the thin screen over.
 *
 * What a test here can see and what it cannot:
 *
 *  - **The wire** — the URL with the base path, the query, the method, the absence of a CSRF
 *    header on a GET. A stubbed `fetch` in Node, exactly like `projects-api.test.ts`; the
 *    server side is `tests/integration/exports.test.ts`'s, against a real Fastify instance.
 *  - **The state transitions** — a second click while a page is in flight, a stale answer, a
 *    missing cursor, an unmount. There is no DOM harness in this repository, so the component
 *    cannot be rendered; `lib/export-records.ts` is the framework-free half that can be driven
 *    here, and `tests/integration/m24-export-list-ui.test.ts` asserts the screen over it.
 *
 * Nothing here touches a database, a file or a real export. Every row is synthetic metadata,
 * and every promise is a promise this file makes up.
 */

// ── The wire: listExports ────────────────────────────────────────────────────────────────────────

const BASE = 'sesame';
const CSRF_NAME = 'panel_csrf';
const CSRF_VALUE = 'token-from-the-cookie';

interface Reply {
  status: number;
  body?: unknown;
}

interface Call {
  url: string;
  init: RequestInit;
}

let calls: Call[] = [];
let replies: Reply[] = [];
let fallback: Reply = { status: 200, body: {} };

const globals = globalThis as unknown as {
  window?: unknown;
  document?: unknown;
  fetch?: unknown;
};
const originalFetch = globalThis.fetch;

function install(): void {
  globals.window = { __BASE__: `/${BASE}`, __CSRF_COOKIE__: CSRF_NAME };
  globals.document = { cookie: `${CSRF_NAME}=${CSRF_VALUE}` };
  globals.fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    calls.push({ url: String(input), init: init ?? {} });
    const reply = replies.shift() ?? fallback;
    return new Response(JSON.stringify(reply.body ?? {}), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  };
}

beforeEach(() => {
  calls = [];
  replies = [];
  fallback = { status: 200, body: {} };
  install();
});

afterEach(() => {
  delete globals.window;
  delete globals.document;
  globals.fetch = originalFetch;
  setApiHandlers({});
});

function lastCall(): Call {
  const call = calls.at(-1);
  if (call === undefined) throw new Error('no request was made');
  return call;
}

describe('listExports puts one GET on the wire', () => {
  it('asks for the first page with no cursor at all', async () => {
    fallback = { status: 200, body: { entries: [], hasMore: false, nextCursor: null } };
    const page = await listExports();
    expect(page).toEqual({ entries: [], hasMore: false, nextCursor: null });

    const call = lastCall();
    // The base path is the one prefix, the route is the metadata list, and there is no
    // `?cursor=` at all — not `?cursor=undefined`, not `?cursor=`. A cursor the client
    // invented is how a list skips records or shows them twice.
    expect(call.url).toBe(`/${BASE}/api/exports`);
    expect(call.init.method).toBe('GET');
    expect(call.init.body).toBeUndefined();
  });

  it('sends the server’s cursor back byte for byte, through encodeURIComponent', async () => {
    // A real cursor is opaque base64url, but the contract is stronger than that: whatever
    // the server hands out comes back unchanged. These tokens exercise every character a
    // naive builder would mangle or a careless one would decode first.
    const tokens = [
      'eyJ2IjoxLCJ0cyI6IjIwMjYtMDEtMDFUMDA6MDA6MDAuMDAwWiIsImlkIjoienp6In0',
      'a+b/c=?&% #',
    ];
    for (const token of tokens) {
      fallback = { status: 200, body: { entries: [], hasMore: false, nextCursor: null } };
      await listExports(token);
      const call = lastCall();
      expect(call.url).toBe(`/${BASE}/api/exports?cursor=${encodeURIComponent(token)}`);
      // The value a server-side `new URL(...).searchParams.get('cursor')` would see.
      const sent = new URL(call.url.replace(`/${BASE}`, 'https://panel.invalid')).searchParams.get('cursor');
      expect(sent).toBe(token);
    }
  });

  it('uses the existing auth behaviour: 401 drops to sign-in and still rejects', async () => {
    const seen: string[] = [];
    setApiHandlers({ onUnauthenticated: () => seen.push('unauthenticated') });
    replies.push({ status: 401, body: { error: 'gone', code: 'unauthenticated' } });

    await expect(listExports()).rejects.toMatchObject({ status: 401, code: 'unauthenticated' });
    expect(seen).toEqual(['unauthenticated']);
  });

  it('uses the existing auth behaviour: 403 step-up prompts and retries exactly once', async () => {
    const seen: string[] = [];
    setApiHandlers({
      onStepUpRequired: async () => {
        seen.push('step-up');
        return true;
      },
    });
    replies.push(
      { status: 403, body: { error: 'confirm', code: 'step_up_required' } },
      { status: 200, body: { entries: [], hasMore: false, nextCursor: null } },
    );

    const page = await listExports();
    expect(page.hasMore).toBe(false);
    expect(seen).toEqual(['step-up']);
    expect(calls).toHaveLength(2);
    // The retry is the same GET, cursor included — never a second, different request.
    expect(calls[1]!.url).toBe(calls[0]!.url);
  });

  it('propagates any other 403 without prompting, as the shared path does', async () => {
    let prompted = false;
    setApiHandlers({
      onStepUpRequired: async () => {
        prompted = true;
        return true;
      },
    });
    replies.push({ status: 403, body: { error: 'no', code: 'forbidden' } });

    await expect(listExports('c')).rejects.toMatchObject({ status: 403, code: 'forbidden' });
    expect(prompted).toBe(false);
  });

  it('reports an unreachable panel as NetworkError, not as an empty list', async () => {
    globals.fetch = async () => {
      throw new TypeError('Failed to fetch');
    };
    await expect(listExports()).rejects.toBeInstanceOf(NetworkError);
  });
});

// ── The controller: createExportList ─────────────────────────────────────────────────────────────

const STAMP_A = '2026-01-01T00:00:00.000Z';
const STAMP_B = '2026-01-02T00:00:00.000Z';

function entry(id: string, createdAt = STAMP_A): ExportEntryView {
  return {
    id,
    createdAt,
    bytes: 12,
    state: 'recorded',
    fingerprint: `fp-${id}`,
  };
}

function page(
  entries: ExportEntryView[],
  hasMore = false,
  nextCursor: string | null = null,
): ExportListResponse {
  return { entries, hasMore, nextCursor };
}

/** A promise the test resolves by hand, so "in flight" is a state rather than a race. */
function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** Lets the controller's `.then` continuations run. */
function tick(): Promise<void> {
  return new Promise((resolve) => {
    queueMicrotask(() => queueMicrotask(resolve));
  });
}

/**
 * Lets a *real* promise chain run to its end: `listExports` is `async` several layers deep
 * (`perform` awaits the fetch and the body text before the controller's `.then` fires), so a
 * macrotask boundary — after every pending microtask — is the honest place to look.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** A fetcher that records every cursor it is asked for and answers from a queue of pages. */
function fetcherOf(
  answers: (() => Promise<ExportListResponse>)[],
): { fetch: ExportPageFetcher; cursors: (string | undefined)[]; count: () => number } {
  const cursors: (string | undefined)[] = [];
  let index = 0;
  return {
    cursors,
    count: () => cursors.length,
    fetch: (cursor?: string) => {
      cursors.push(cursor);
      const answer = answers[Math.min(index, answers.length - 1)];
      index += 1;
      return (answer ?? (() => Promise.resolve(page([]))))();
    },
  };
}

describe('the list loads bounded pages and stops honestly', () => {
  it('shows the first page and says there is no more', async () => {
    const { fetch, cursors } = fetcherOf([() => Promise.resolve(page([entry('a')]))]);
    const list = createExportList(fetch);
    list.refresh();
    expect(list.snapshot().phase).toBe('loading');
    expect(list.snapshot().busy).toBe(true);
    await tick();

    const snap = list.snapshot();
    expect(snap.phase).toBe('ready');
    expect(snap.entries.map((one) => one.id)).toEqual(['a']);
    expect(snap.hasMore).toBe(false);
    expect(snap.nextCursor).toBeNull();
    expect(snap.error).toBeNull();
    expect(cursors).toEqual([undefined]);
  });

  it('passes the server cursor verbatim to the next page and appends exactly one page', async () => {
    const token = 'eyJ2IjoxLCJpZCI6IngifQ==';
    const { fetch, cursors } = fetcherOf([
      () => Promise.resolve(page([entry('a')], true, token)),
      () => Promise.resolve(page([entry('b')])),
    ]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    list.loadMore();
    await tick();

    expect(cursors).toEqual([undefined, token]);
    expect(list.snapshot().entries.map((one) => one.id)).toEqual(['a', 'b']);
    expect(list.snapshot().hasMore).toBe(false);
    expect(list.snapshot().nextCursor).toBeNull();
  });

  it('keeps listing after a middle page — hasMore is not a guess', async () => {
    const { fetch, cursors } = fetcherOf([
      () => Promise.resolve(page([entry('a')], true, 'c1')),
      () => Promise.resolve(page([entry('b')], true, 'c2')),
      () => Promise.resolve(page([entry('c')])),
    ]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    list.loadMore();
    await tick();
    list.loadMore();
    await tick();

    expect(cursors).toEqual([undefined, 'c1', 'c2']);
    expect(list.snapshot().entries.map((one) => one.id)).toEqual(['a', 'b', 'c']);
    expect(list.snapshot().hasMore).toBe(false);
  });
});

describe('the list refuses to fake its own end', () => {
  it('treats hasMore with a missing cursor as a contract error, not the end of the list', async () => {
    for (const bad of [null, '', 42, {}]) {
      const { fetch } = fetcherOf([
        () =>
          Promise.resolve({
            entries: [entry('a')],
            hasMore: true,
            nextCursor: bad,
          } as unknown as ExportListResponse),
      ]);
      const list = createExportList(fetch);
      list.refresh();
      await tick();

      const snap = list.snapshot();
      // A false "end of list" here would silently drop every record behind this page.
      expect(snap.phase).toBe('error');
      expect(snap.error).toBe('contract');
      expect(snap.errorAt).toBe('first');
      expect(snap.entries).toEqual([]);
      expect(snap.hasMore).toBe(false);
    }
  });

  it('keeps the rows and the cursor when a later page is untrustworthy', async () => {
    const { fetch, cursors } = fetcherOf([
      () => Promise.resolve(page([entry('a')], true, 'keep-me')),
      () =>
        Promise.resolve({
          entries: [entry('b')],
          hasMore: true,
          nextCursor: null,
        } as unknown as ExportListResponse),
    ]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    list.loadMore();
    await tick();

    const snap = list.snapshot();
    expect(snap.entries.map((one) => one.id)).toEqual(['a']);
    expect(snap.error).toBe('contract');
    expect(snap.errorAt).toBe('more');
    expect(snap.nextCursor).toBe('keep-me');
    // The retry asks again with the same cursor rather than skipping the refused page.
    list.retry();
    await tick();
    expect(cursors).toEqual([undefined, 'keep-me', 'keep-me']);
  });

  it('ignores a second click while a page is in flight — never queued, never doubled', async () => {
    const first = deferred<ExportListResponse>();
    const second = deferred<ExportListResponse>();
    const queue = [first, second];
    let asked = 0;
    const fetch: ExportPageFetcher = () => {
      asked += 1;
      return (queue.shift() ?? first).promise;
    };
    const list = createExportList(fetch);

    list.refresh();
    list.refresh();
    list.refresh();
    expect(asked).toBe(1);

    first.resolve(page([entry('a')], true, 'next'));
    await tick();
    list.loadMore();
    list.loadMore();
    expect(asked).toBe(2);

    second.resolve(page([entry('b')]));
    await tick();
    expect(list.snapshot().entries.map((one) => one.id)).toEqual(['a', 'b']);
  });

  it('refuses load-more at the end of the list', async () => {
    const { fetch, count } = fetcherOf([() => Promise.resolve(page([entry('a')]))]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    list.loadMore();
    await tick();
    expect(count()).toBe(1);
    expect(list.snapshot().entries).toHaveLength(1);
  });
});

describe('an error is an error, not an empty list', () => {
  it('fails the first page loudly', async () => {
    const { fetch } = fetcherOf([() => Promise.reject(new Error('boom'))]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();

    const snap = list.snapshot();
    expect(snap.phase).toBe('error');
    expect(snap.error).toBe('request');
    expect(snap.errorAt).toBe('first');
    expect(snap.entries).toEqual([]);
  });

  it('keeps the rows shown when a later page fails, and retries that page', async () => {
    const { fetch, cursors } = fetcherOf([
      () => Promise.resolve(page([entry('a')], true, 'cursor-1')),
      () => Promise.reject(new Error('boom')),
      () => Promise.resolve(page([entry('b')])),
    ]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    list.loadMore();
    await tick();

    const failed = list.snapshot();
    expect(failed.entries.map((one) => one.id)).toEqual(['a']);
    expect(failed.error).toBe('request');
    expect(failed.errorAt).toBe('more');
    expect(failed.nextCursor).toBe('cursor-1');

    list.retry();
    await tick();
    expect(cursors).toEqual([undefined, 'cursor-1', 'cursor-1']);
    expect(list.snapshot().entries.map((one) => one.id)).toEqual(['a', 'b']);
    expect(list.snapshot().error).toBeNull();
  });

  it('retries a failed first page as a first page', async () => {
    const { fetch, cursors } = fetcherOf([
      () => Promise.reject(new Error('boom')),
      () => Promise.resolve(page([entry('a')])),
    ]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    expect(list.snapshot().phase).toBe('error');
    list.retry();
    await tick();
    expect(cursors).toEqual([undefined, undefined]);
    expect(list.snapshot().phase).toBe('ready');
  });
});

describe('a refresh is a new listing, not a second copy of the old one', () => {
  it('replaces the rows instead of appending', async () => {
    const { fetch } = fetcherOf([
      () => Promise.resolve(page([entry('a'), entry('b')], true, 'c')),
      () => Promise.resolve(page([entry('z', STAMP_B)])),
    ]);
    const list = createExportList(fetch);
    list.refresh();
    await tick();
    expect(list.snapshot().entries).toHaveLength(2);
    list.refresh();
    await tick();

    const snap = list.snapshot();
    expect(snap.entries.map((one) => one.id)).toEqual(['z']);
    expect(snap.hasMore).toBe(false);
    expect(snap.nextCursor).toBeNull();
  });

  it('drops a load-more answer that arrives after a refresh made it stale', async () => {
    const firstPage = deferred<ExportListResponse>();
    const displaced = deferred<ExportListResponse>();
    const fresh = deferred<ExportListResponse>();
    const queue = [firstPage, displaced, fresh];
    const fetch: ExportPageFetcher = () => (queue.shift() ?? fresh).promise;
    const list = createExportList(fetch);

    list.refresh();
    firstPage.resolve(page([entry('a')], true, 'c'));
    await tick();
    // The list asks for its second page...
    list.loadMore();
    // ...and the operator asks for a new listing before that page lands. The displaced
    // request belongs to the list being replaced; its answer is stale from here.
    list.refresh();

    fresh.resolve(page([entry('new', STAMP_B)]));
    await tick();
    displaced.resolve(page([entry('old')]));
    await tick();

    expect(list.snapshot().entries.map((one) => one.id)).toEqual(['new']);
  });

  it('ignores every answer after dispose — the screen is gone', async () => {
    const pending = deferred<ExportListResponse>();
    const fetch: ExportPageFetcher = () => pending.promise;
    const list = createExportList(fetch);
    let notified = 0;
    list.subscribe(() => {
      notified += 1;
    });

    list.refresh();
    await tick();
    const before = list.snapshot();
    list.dispose();

    pending.resolve(page([entry('a')], true, 'late'));
    await tick();
    expect(list.snapshot()).toBe(before);
    expect(list.snapshot().entries).toEqual([]);
    // No listener hears from a disposed list, so an unmounted screen cannot be patched.
    expect(notified).toBe(1);
  });

  it('refuses every action after dispose', async () => {
    const { fetch, count } = fetcherOf([() => Promise.resolve(page([entry('a')]))]);
    const list = createExportList(fetch);
    list.dispose();
    list.refresh();
    list.loadMore();
    list.retry();
    await tick();
    expect(count()).toBe(0);
    expect(list.snapshot().phase).toBe('idle');
  });
});

describe('the connected path: the real API function over the real controller, network only mocked', () => {
  it('lists pages end to end, cursors round-tripping through the wire untouched', async () => {
    // Everything below `fetch` is the shipped code: `listExports` builds the request,
    // `createExportList` owns the transitions, and the only thing this test invents is the
    // server's two replies. A cursor with every character a URL would mangle is the point:
    // it must arrive at the server exactly as the previous page handed it over.
    const token = 'eyJ2IjoxfQ+/=?&';
    fallback = {
      status: 200,
      body: {
        entries: [
          {
            id: 'zzzzzzzzzzzzzzzzzzzzzz',
            createdAt: STAMP_A,
            bytes: null,
            state: 'recorded',
            fingerprint: null,
          },
        ],
        hasMore: true,
        nextCursor: token,
      },
    };
    const list = createExportList((cursor?: string) => listExports(cursor));
    list.refresh();
    await settle();

    expect(list.snapshot().phase).toBe('ready');
    expect(list.snapshot().hasMore).toBe(true);
    expect(lastCall().url).toBe(`/${BASE}/api/exports`);

    fallback = {
      status: 200,
      body: {
        entries: [
          {
            id: 'yyyyyyyyyyyyyyyyyyyyyy',
            createdAt: STAMP_B,
            bytes: 5,
            state: 'recorded',
            fingerprint: 'f'.repeat(64),
          },
        ],
        hasMore: false,
        nextCursor: null,
      },
    };
    list.loadMore();
    await settle();

    expect(lastCall().url).toBe(`/${BASE}/api/exports?cursor=${encodeURIComponent(token)}`);
    const snap = list.snapshot();
    expect(snap.entries.map((one) => one.id)).toEqual([
      'zzzzzzzzzzzzzzzzzzzzzz',
      'yyyyyyyyyyyyyyyyyyyyyy',
    ]);
    expect(snap.hasMore).toBe(false);
  });

  it('surfaces a 401 as a load failure on the screen and still drops to sign-in', async () => {
    const seen: string[] = [];
    setApiHandlers({ onUnauthenticated: () => seen.push('unauthenticated') });
    replies.push({ status: 401, body: { error: 'gone', code: 'unauthenticated' } });

    const list = createExportList((cursor?: string) => listExports(cursor));
    list.refresh();
    await settle();

    // The list reports a failed load — never an empty listing — while the shared auth
    // handler does what it does on every other screen.
    expect(list.snapshot().phase).toBe('error');
    expect(list.snapshot().error).toBe('request');
    expect(seen).toEqual(['unauthenticated']);
  });
});

describe('summariseFingerprint shows a prefix, never the whole hex string', () => {
  it('keeps a short value whole', () => {
    expect(summariseFingerprint('abc')).toBe('abc');
    expect(summariseFingerprint('123456789012')).toBe('123456789012');
  });

  it('truncates a real fingerprint to a prefix and an ellipsis', () => {
    const sha = 'a'.repeat(64);
    expect(summariseFingerprint(sha)).toBe(`${'a'.repeat(12)}…`);
  });

  it('cuts by code point, so a surrogate pair is never halved', () => {
    // A cut through a pair renders as a replacement character in a value meant for comparing.
    expect(summariseFingerprint('🙂🙂🙂🙂', 2)).toBe('🙂🙂…');
  });
});
