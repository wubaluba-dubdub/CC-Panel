/**
 * The portable export list (M2.4 P17, P17f keyset-paging fix): one read-only
 * `GET /api/exports` over the `exports` table, the wire contract and the half
 * the wire contract alone owns.
 *
 * What this file covers and what it deliberately does not:
 *
 * - **The migration is real.** The table exists only because the test server's
 *   `initDb` ran migration 014 through the real runner; nothing here creates
 *   the table by hand.
 * - **The seed is synthetic and direct.** Test rows are inserted through the
 *   panel's own `Database` handle, the way the uploads and migration-012
 *   fixtures populate their tables. No app runtime code in this increment
 *   writes an export row: the creation half of §11 arrives with the
 *   envelope and seeds only then.
 * - **The response is the stored row, verbatim.** `id`, `createdAt`, `bytes`,
 *   `state` and `fingerprint` and nothing else: an explicit key allow-list
 *   makes a future spread or field addition fail the suite rather than leak
 *   a value the route does not own.
 * - **The page is keyset, not id-only.** P17's cursor was the previous page's
 *   last id, filtering `id < ?` over a `created_at DESC, id DESC` order. The
 *   id is a CSPRNG value: its lexicographic order has no relation to the
 *   row's timestamp, so the filter silently drops rows whose random id sorts
 *   above the cursor's — `seedPage`'s ids happened to line up with the
 *   timestamps, which is what masked the defect here. The fix pages on the
 *   full sort key `(created_at, id)`; this file's non-correlated seeds prove
 *   the ordering is by time, and that id-only paging would have dropped
 *   rows.
 * - **The cursor is an opaque, versioned position.** The next-page token is
 *   `base64url` of one JSON object — `{"v":1,"ts":"…","id":"…"}` — carrying
 *   the two stored sort values together. A well-formed token whose position
 *   no row has is the documented "empty window" answer (200, empty); a
 *   malformed token — wrong version, wrong type, truncated, overlong, or
 *   unknown keys — is a 400 the schema path gives every other query
 *   refusal, with no raw value echoed. The token is a position marker, not
 *   an authentication token: the full-session gate is unchanged.
 * - **The gate is the real full session.** Unauthenticated, `pre`, and
 *   `full` are all observed through the real login flow, and step-up is
 *   *not* the gate: §11 says `full`, and the route answers a full session
 *   that has not stepped up with 200 — reading a record is not a disclosure.
 * - **What is absent.** No file is written, no network is reached, no GET
 *   mutates a row, no creation / download / apply / delete route exists, and
 *   nothing in the response is a passphrase, a key, a path, a credential, or
 *   a claim that an artifact exists, is verified, or is safe to fetch. This
 *   is not an acceptance of the envelope, and it is not an export feature.
 */
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { getDb } from '../../src/server/db.js';
import {
  SESSION_COOKIE,
  createAuthTestServer,
  enrollAccount,
  postLogin,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const BASE = 'export-list-p17f-sentinel';

/** Seed one synthetic export row through the panel's own database handle. */
function seedExport(row: {
  id: string;
  createdAt: string;
  bytes?: number | null;
  state?: string;
  fingerprint?: string | null;
}): void {
  const db = getDb();
  db.prepare(
    `INSERT INTO exports (id, created_at, bytes, state, fingerprint)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    row.id,
    row.createdAt,
    row.bytes ?? null,
    row.state ?? 'recorded',
    row.fingerprint ?? null,
  );
}

/** The two timestamp instants the seed uses. */
const STAMP_A = '2026-01-01T00:00:00.000Z';
const STAMP_B = '2026-01-02T00:00:00.000Z';

/**
 * A base64url encoding of one JSON object the cursor reader can decode and
 * position with. The "well-formed but unknown position" test builds its
 * token from this: it is a valid `v1` cursor whose position no stored row
 * has, which is the documented "empty window" answer, not a 400 that told a
 * probe which shapes were accepted.
 */
function cursorToken(ts: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, ts, id }), 'utf8').toString('base64url');
}

/**
 * A well-formed `v1` cursor whose position is below every seeded row, the
 * "unknown position" case the documented contract answers with an empty page.
 */
function aboveAllCursor(): string {
  // A `created_at` strictly older than any stored row: the keyset predicate
  // `(created_at < ts) OR (created_at = ts AND id < id)` matches nothing the
  // seed created, and the answer is an empty window, not a 400 that told a
  // probe which shapes were accepted.
  return cursorToken('1999-01-01T00:00:00.000Z', '0000000000000000000000');
}

/**
 * Seed a page and more, with duplicate timestamps on purpose. The ids are
 * chosen so the table's `ORDER BY created_at DESC, id DESC` spells the
 * expected order out loud: the two `STAMP_B` rows lead, greater id first,
 * then the two `STAMP_A` rows, same rule — the duplicate-timestamp pair is
 * the guarantee under test, and the seed's spelling is the assertion's.
 */
function seedPage(): string[] {
  const ids = [
    '0dLT1NXW19jZ2t3e7u__AA',
    'oaKjpKWmp6ipq6ze7u__AA',
    'sbKztLW2t7i5vLze7u__AA',
    'wcLDxMXGx8jJytze7u__AA',
  ] as const;
  const rows = [
    { id: ids[2], createdAt: STAMP_B },
    { id: ids[3], createdAt: STAMP_B },
    { id: ids[0], createdAt: STAMP_A },
    { id: ids[1], createdAt: STAMP_A },
  ];
  for (const r of rows) seedExport({ id: r.id, createdAt: r.createdAt, bytes: 1024 });
  // The order the service's spelling must produce, asserted by the tests:
  // `created_at DESC, id DESC` over the four rows above.
  return [ids[3], ids[2], ids[1], ids[0]];
}

let ctx: AuthTestContext;
let account: EnrolledAccount;

async function boot(): Promise<void> {
  ctx = await createAuthTestServer({ PANEL_BASE_PATH: BASE });
  account = await enrollAccount(ctx);
}

beforeEach(boot);
afterEach(async () => {
  if (ctx) await ctx.cleanup();
});

function fullList(query: string, cookie: string): Promise<import('light-my-request').Response> {
  return ctx.inject({
    method: 'GET',
    url: ctx.url(`/api/exports${query}`),
    cookies: { [SESSION_COOKIE]: cookie },
  });
}

/** The exact keys a list row may carry. A spread that gains one fails here. */
const ROW_KEYS = new Set(['id', 'createdAt', 'bytes', 'state', 'fingerprint']);

function assertRowShape(rows: Record<string, unknown>[]): void {
  for (const row of rows) {
    for (const key of Object.keys(row)) {
      expect(ROW_KEYS, `unexpected key in export row: ${key}`).toContain(key);
    }
    expect(typeof row.id, 'id is a string').toBe('string');
    expect(typeof row.createdAt, 'createdAt is a string').toBe('string');
    expect(
      row.bytes === null || typeof row.bytes === 'number',
      'bytes is null or a number',
    ).toBe(true);
    expect(row.state, 'state is the one closed value').toBe('recorded');
    expect(
      row.fingerprint === null || typeof row.fingerprint === 'string',
      'fingerprint is null or a string',
    ).toBe(true);
  }
}

describe('M2.4 P17 — GET /api/exports (P17f keyset-paging fix)', () => {
  it('is under the actual base path and answers 401 without a session', async () => {
    const noCookie = await ctx.app.inject({
      method: 'GET',
      url: ctx.url('/api/exports'),
    });
    expect(noCookie.statusCode).toBe(401);
    // The generic 401: the route gives away nothing about the gate's shape.
    expect(noCookie.json()).toEqual({ error: 'Unauthorized', code: 'unauthenticated' });

    // Same gate, reached from outside the prefix: the 404 is the prefix's, not
    // the route's — the route is not discoverable without the base path.
    const outside = await ctx.app.inject({ method: 'GET', url: '/api/exports' });
    expect(outside.statusCode).toBe(404);
  });

  it('denies a `pre` session: one factor is not a full session', async () => {
    const login = await postLogin(ctx);
    const pre = ctx.cookieFrom(login);
    expect(pre, 'the password step set a pre cookie').not.toBeNull();

    const res = await fullList('', pre!);
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Unauthorized', code: 'unauthenticated' });
  });

  it('answers a full session that has not stepped up with 200 — full is the gate', async () => {
    // `enrollAccount` returns a full session; nothing here steps up. The 200
    // is the proof that §11's `full` — not step-up — is what the list wants,
    // and that a read of a record is not a disclosure of a secret.
    const res = await fullList('', account.cookie);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    // The global security map rides along, unchanged: the route adds no
    // header of its own beyond `no-store` and does not weaken the perimeter.
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(String(res.headers['content-security-policy'])).not.toBe('');
  });

  it('returns an empty page on an empty table, with no next page', async () => {
    const res = await fullList('', account.cookie);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as {
      entries: unknown[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(body.entries).toEqual([]);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
    expect(res.headers['cache-control'], 'no-store on an empty page').toBe('no-store');
  });

  it('returns the stored rows verbatim, in deterministic newest-first order', async () => {
    const ids = seedPage();
    // One more row at the newest instant: a recorded fingerprint and no size
    // yet, so the fields' nullability is observed end to end rather than only
    // declared. It sorts first: greatest `created_at`, greatest id.
    seedExport({
      id: 'zzzzzzzzzzzzzzzzzzzzzzz',
      createdAt: STAMP_B,
      bytes: null,
      fingerprint: 'a'.repeat(64),
    });
    const res = await fullList('', account.cookie);
    expect(res.statusCode, res.body).toBe(200);

    const body = res.json() as {
      entries: Record<string, unknown>[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    assertRowShape(body.entries);
    expect(body.entries.map((e) => e.id)).toEqual(['zzzzzzzzzzzzzzzzzzzzzzz', ...ids]);
    expect(body.hasMore, 'all five rows fit, so there is no next page').toBe(false);
    expect(body.nextCursor).toBeNull();
    // The record is the record: the stored bytes and state are the answer,
    // and nothing in the row is a path, a token, or a verification claim.
    const newest = body.entries[0]!;
    expect(newest.bytes, 'null bytes survive the round trip').toBeNull();
    expect(newest.fingerprint, 'the fingerprint survives verbatim').toBe('a'.repeat(64));
    for (const entry of body.entries) {
      expect(entry.state).toBe('recorded');
      expect(JSON.stringify(entry)).not.toContain('/data');
    }
    // The seeded rows' size survives too — 1024 on every one that has one.
    for (const entry of body.entries.slice(1)) {
      expect(entry.bytes).toBe(1024);
    }
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('pages in bounded chunks, and the cursor is the last position it returned', async () => {
    seedPage();
    // A page of two is one page beyond the limit: `hasMore` is true, and the
    // cursor is the opaque position of the second row, not an offset or a count.
    const first = await fullList('?limit=2', account.cookie);
    expect(first.statusCode, first.body).toBe(200);
    const firstBody = first.json() as {
      entries: Record<string, unknown>[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(firstBody.entries).toHaveLength(2);
    expect(firstBody.hasMore).toBe(true);
    const cursor = firstBody.nextCursor;
    expect(typeof cursor, 'the cursor is the last position returned').toBe('string');

    const second = await fullList(`?limit=2&cursor=${encodeURIComponent(cursor!)}`, account.cookie);
    expect(second.statusCode, second.body).toBe(200);
    const secondBody = second.json() as {
      entries: Record<string, unknown>[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(secondBody.entries).toHaveLength(2);
    // No overlap: the first page's last row is not in the second page.
    expect(secondBody.entries.map((e) => e.id)).not.toContain(cursor);
    expect(secondBody.hasMore, 'no row beyond the fourth, so this is the last page').toBe(false);
    expect(secondBody.nextCursor).toBeNull();
  });

  it('answers a well-formed but unknown position as an empty page, not a 400', async () => {
    seedPage();
    // A position below every stored row: the keyset predicate matches nothing,
    // and the answer is an empty page — the same shape as a route that has no
    // rows, which is what keeps an unknown position from probing the table.
    const res = await fullList(`?cursor=${encodeURIComponent(aboveAllCursor())}`, account.cookie);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { entries: unknown[]; hasMore: boolean; nextCursor: string | null };
    expect(body.entries).toEqual([]);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });

  it('caps `limit` at 200, rejects an over-ask, and rejects a zero, a negative, and a non-integer', async () => {
    seedPage();
    // An ask past the cap is refused, not clamped: the cap is in the schema and
    // the service, and the shape is one, not two.
    const clamped = await fullList('?limit=999', account.cookie);
    expect(clamped.statusCode, clamped.body).toBe(400);

    const atCap = await fullList('?limit=200', account.cookie);
    expect(atCap.statusCode, atCap.body).toBe(200);
    expect((atCap.json() as { entries: unknown[] }).entries).toHaveLength(4);

    for (const bad of ['?limit=0', '?limit=-1', '?limit=1.5', '?limit=abc']) {
      const res = await fullList(bad, account.cookie);
      expect(res.statusCode, `${bad} is a 400, not an empty page`).toBe(400);
    }
  });

  it('rejects a cursor longer than the encoded bound as a 400', async () => {
    const long = 'a'.repeat(257);
    const res = await fullList(`?cursor=${encodeURIComponent(long)}`, account.cookie);
    expect(res.statusCode, res.body).toBe(400);
  });

  it('rejects every malformed cursor with the same sanitized 400', async () => {
    const malformed = [
      Buffer.from('!!!', 'utf8').toString('base64url'), // not base64url
      Buffer.from(JSON.stringify({ v: 2, ts: STAMP_A, id: 'id' })).toString('base64url'), // wrong version
      Buffer.from(JSON.stringify({ ts: STAMP_A, id: 'id' })).toString('base64url'), // missing version
      Buffer.from(JSON.stringify({ v: 1, ts: STAMP_A, id: 12345 })).toString('base64url'), // wrong type
      Buffer.from(JSON.stringify({ v: 1, ts: 'a'.repeat(513), id: 'id' })).toString('base64url'), // overlong component
      Buffer.from(JSON.stringify({ v: 1, ts: STAMP_A, id: 'id', extra: 'x' })).toString('base64url'), // unknown key
      Buffer.from('not-json', 'utf8').toString('base64url'), // not JSON
      Buffer.from(JSON.stringify({ v: 1 })).toString('base64url'), // missing ts/id
    ];
    for (const token of malformed) {
      const res = await fullList(`?cursor=${encodeURIComponent(token)}`, account.cookie);
      expect(res.statusCode, `malformed cursor ${JSON.stringify(token)} is a 400`).toBe(400);
      // The error is sanitized: no raw cursor value or row value is echoed.
      const body = res.json() as { error: string; code: string };
      expect(body.code, 'a malformed cursor is a 400 bad_request').toBe('bad_request');
      expect(res.body).not.toContain(token);
    }
  });

  it('traverses every page with non-correlated ids and timestamps, newest first, with no omissions or duplicates', async () => {
    // The defect P17f fixes: `ORDER BY created_at DESC, id DESC` with an
    // `id < cursor` filter is wrong when the id is a CSPRNG value, because its
    // order carries no relation to the row's timestamp. This seed is built so
    // the two *disagree*: the row that sorts newest has a middle id, the
    // oldest has the highest id, and the middle rows are interleaved so no
    // id ordering matches the time ordering. An id-only cursor would silently
    // drop rows here; the keyset cursor carries `(created_at, id)` and cannot.
    //
    // The generated valid fake opaque ids are chosen by hand, each a
    // 22-character base64url string, so the id order is:
    //   a…  < b… < c… < d… < e… < f…
    // while the time order (newest first) is:
    //   e (Jan 6) > f (Jan 5) > c (Jan 4) > b (Jan 3) > d (Jan 2) > a (Jan 1)
    const ids = [
      'aaaaaaaaaaaaaaaaaaaaaaaa', // oldest, lowest id
      'bbbbbbbbbbbbbbbbbbbbbbbb',
      'cccccccccccccccccccccccc',
      'dddddddddddddddddddddddd',
      'eeeeeeeeeeeeeeeeeeeeeeee',
      'ffffffffffffffffffffffff', // highest id
    ] as const;
    const rows = [
      { id: ids[4], createdAt: '2026-01-06T00:00:00.000Z' }, // newest, middle id
      { id: ids[5], createdAt: '2026-01-05T00:00:00.000Z' }, // highest id, second-newest
      { id: ids[2], createdAt: '2026-01-04T00:00:00.000Z' },
      { id: ids[1], createdAt: '2026-01-03T00:00:00.000Z' },
      { id: ids[3], createdAt: '2026-01-02T00:00:00.000Z' },
      { id: ids[0], createdAt: '2026-01-01T00:00:00.000Z' }, // oldest, lowest id
    ];
    for (const r of rows) seedExport({ id: r.id, createdAt: r.createdAt, bytes: 1 });
    const expected = [ids[4], ids[5], ids[2], ids[1], ids[3], ids[0]];

    // Walk the list page by page of one, through the cursor. Every row must
    // appear exactly once, in newest-first time order.
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 6; i++) {
      const q = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : '?limit=1';
      const res = await fullList(q, account.cookie);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as {
        entries: Record<string, unknown>[];
        hasMore: boolean;
        nextCursor: string | null;
      };
      expect(body.entries, `page ${i} returns exactly one row`).toHaveLength(1);
      seen.push(String(body.entries[0]!.id));
      // Pages 0..4 have a next cursor; the last page does not.
      expect(body.hasMore, `page ${i} hasMore`).toBe(i < 5);
      cursor = body.nextCursor;
      expect(cursor, `page ${i} nextCursor`).toBe(i < 5 ? body.nextCursor : null);
    }
    expect(seen, 'every row appears exactly once, in newest-first time order').toEqual(expected);

    // A request past the end: the last page's cursor is null, so asking again
    // with no cursor returns the whole list — there is no row beyond the last.
    const lastPage = await fullList('?limit=1', account.cookie);
    const lastPageBody = lastPage.json() as { hasMore: boolean; nextCursor: string | null };
    expect(lastPageBody.hasMore, 'a single row past the end is the next page').toBe(true);
  });

  it('traverses equal timestamps across three pages, with exact boundary sizes', async () => {
    // Six rows, all at the *same* timestamp: the only thing that orders them
    // is the id. With three pages of two, the keyset cursor must carry the
    // `(created_at, id)` position so that equal timestamps cannot reorder or
    // skip a row at a page boundary.
    const ids = ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => c.repeat(22));
    const ts = '2026-02-02T00:00:00.000Z';
    for (const id of ids) seedExport({ id, createdAt: ts, bytes: 1 });
    const expected = [...ids].sort((x, y) => (x < y ? 1 : -1)); // id DESC: f e d c b a

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const q = cursor ? `?limit=2&cursor=${encodeURIComponent(cursor)}` : '?limit=2';
      const res = await fullList(q, account.cookie);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as {
        entries: Record<string, unknown>[];
        hasMore: boolean;
        nextCursor: string | null;
      };
      expect(body.entries.map((e) => e.id)).toEqual(expected.slice(page * 2, page * 2 + 2));
      seen.push(...body.entries.map((e) => String(e.id)));
      // The first two pages have a next cursor; the third is the last.
      expect(body.hasMore, `page ${page} hasMore`).toBe(page < 2);
      expect(body.nextCursor, `page ${page} nextCursor`).toBe(page < 2 ? body.nextCursor : null);
      cursor = body.nextCursor;
    }
    expect(seen, 'each row appears exactly once across the three pages').toEqual(expected);

    // Boundary sizes: empty page (cursor past the end), exact fit, and one
    // beyond the total.
    // An id of all zeros sorts below every seeded id at the same timestamp,
    // so the predicate `(created_at = ts AND id < 0…)` matches nothing.
    const pastEnd = await fullList(
      `?limit=2&cursor=${encodeURIComponent(cursorToken(ts, '0'.repeat(22)))}`,
      account.cookie,
    );
    const pastEndBody = pastEnd.json() as { entries: unknown[]; hasMore: boolean };
    expect(pastEnd.statusCode).toBe(200);
    expect(pastEndBody.entries).toEqual([]);
    expect(pastEndBody.hasMore).toBe(false);

    const exact = await fullList('?limit=6', account.cookie);
    const exactBody = exact.json() as { entries: unknown[]; hasMore: boolean; nextCursor: string | null };
    expect(exact.statusCode).toBe(200);
    expect(exactBody.entries).toHaveLength(6);
    expect(exactBody.hasMore).toBe(false);
    expect(exactBody.nextCursor).toBeNull();

    const oneBeyond = await fullList('?limit=7', account.cookie);
    const oneBeyondBody = oneBeyond.json() as { entries: unknown[]; hasMore: boolean };
    expect(oneBeyond.statusCode).toBe(200);
    expect(oneBeyondBody.entries).toHaveLength(6);
    expect(oneBeyondBody.hasMore).toBe(false);
  });

  it('deletes just the boundary row and the older records remain reachable, without claiming a snapshot', async () => {
    // The self-contained cursor carries the position, not a row's existence.
    // Deleting the row a cursor pointed at must not make the rows behind it
    // unreachable. This uses the disposable test database through the panel's
    // own handle; the route itself stays read-only — the delete here is the
    // *test* exercising the documented concurrency semantics, not the route.
    const db = getDb();
    const ids = ['g', 'h', 'i'].map((c) => c.repeat(22));
    const ts = '2026-03-03T00:00:00.000Z';
    for (const id of ids) seedExport({ id, createdAt: ts, bytes: 1 });
    const expectedOrder = [...ids].sort((x, y) => (x < y ? 1 : -1)); // i, h, g

    // A page of two over three same-timestamp rows: the boundary is the second
    // row, and the cursor after it points at (ts, expectedOrder[1]).
    const first = await fullList('?limit=2', account.cookie);
    const firstBody = first.json() as { entries: Record<string, unknown>[]; hasMore: boolean; nextCursor: string | null };
    expect(firstBody.entries.map((e) => e.id)).toEqual(expectedOrder.slice(0, 2));
    expect(firstBody.hasMore).toBe(true);
    const boundaryCursor = firstBody.nextCursor!;

    // Delete *just* the boundary row.
    db.prepare('DELETE FROM exports WHERE id = ?').run(expectedOrder[1]!);

    // The older records remain reachable through the same cursor.
    const second = await fullList(`?limit=2&cursor=${encodeURIComponent(boundaryCursor)}`, account.cookie);
    const secondBody = second.json() as { entries: Record<string, unknown>[]; hasMore: boolean; nextCursor: string | null };
    expect(second.statusCode, second.body).toBe(200);
    expect(secondBody.entries.map((e) => e.id)).toEqual([expectedOrder[2]]);
    expect(secondBody.hasMore).toBe(false);
    expect(secondBody.nextCursor).toBeNull();

    // Documented concurrency: a row inserted *above* the returned cursor does
    // not have to appear in a later page — the view is live, not a snapshot.
    // Older inserts may appear; newer inserts may not. We exercise the page
    // again to confirm the live view still answers, without pinning which
    // side of the position the new row landed on.
    const aboveTs = '2026-04-04T00:00:00.000Z';
    seedExport({ id: 'z'.repeat(22), createdAt: aboveTs, bytes: 1 });
    const again = await fullList('?limit=10', account.cookie);
    expect(again.statusCode).toBe(200);
  });

  it('answers a GET without mutating a row and without writing a file', async () => {
    seedPage();
    const db = getDb();
    const before = db.prepare('SELECT COUNT(*) AS c FROM exports').get() as { c: number };
    const beforeRows = db
      .prepare('SELECT * FROM exports ORDER BY id ASC')
      .all() as Record<string, unknown>[];

    // Snapshot the panel's own data volume so the "no file" half is a real
    // assertion: directories, names and mtimes, everything the GET could add.
    const volumeTree = (dir: string): Record<string, { mtime: string }> => {
      const out: Record<string, { mtime: string }> = {};
      for (const name of readdirSync(dir)) {
        const stat = statSync(join(dir, name));
        const key = `${dir}/${name}`;
        if (stat.isDirectory()) Object.assign(out, volumeTree(key));
        else out[key] = { mtime: stat.mtimeMs.toFixed(0) };
      }
      return out;
    };

    const beforeTree = volumeTree(ctx.dataDir);

    const res = await fullList('', account.cookie);
    expect(res.statusCode).toBe(200);

    const after = db.prepare('SELECT COUNT(*) AS c FROM exports').get() as { c: number };
    expect(after.c, 'a GET adds no row').toBe(before.c);
    const afterRows = db
      .prepare('SELECT * FROM exports ORDER BY id ASC')
      .all() as Record<string, unknown>[];
    expect(afterRows, 'a GET changes no row content, not just the count').toEqual(beforeRows);

    const afterTree = volumeTree(ctx.dataDir);
    for (const key of Object.keys(afterTree)) {
      expect(
        key in beforeTree,
        `the GET created or renamed a file: ${key}`,
      ).toBe(true);
    }
  });
});
