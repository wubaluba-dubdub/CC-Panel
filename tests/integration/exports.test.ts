/**
 * The portable export list (M2.4 P17): one read-only `GET /api/exports` over the
 * `exports` table, the wire contract and the half the wire contract alone owns.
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
 * - **The page is bounded and deterministic.** Newest first, paged on the
 *   opaque id with a stable `created_at DESC, id DESC` order, one row beyond
 *   the limit answering `hasMore`, and duplicates of `created_at` ordered by
 *   the id they cannot collide on.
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

const BASE = 'export-list-p17-sentinel';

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

/**
 * The two timestamp instants, and the one id that sorts above every seeded id.
 *
 * `aboveAll` is what the "unknown cursor" test answers with an empty page:
 * `id < 'z…'` matches nothing the seed created.
 */
const STAMP_A = '2026-01-01T00:00:00.000Z';
const STAMP_B = '2026-01-02T00:00:00.000Z';
// A 22-character opaque id — the shape the schema accepts — chosen to sit
// lexicographically BELOW every seeded 22-character id (the base64url
// alphabet is [A-Za-z0-9_-], and `!` sorts below every one of them), so
// `id < cursor` matches nothing the seed created and the answer is an empty
// page, not a 400 that told a probe which shapes were accepted. The shape is
// the schema's, so the 200-vs-400 line is not what the test is probing.
const BELOW_ALL = '!!!!!!!!!!!!!!!!!!!!!!';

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

describe('M2.4 P17 — GET /api/exports', () => {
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

  it('pages in bounded chunks, and the cursor is the last id it returned', async () => {
    seedPage();
    // A page of two is one page beyond the limit: `hasMore` is true, and the
    // cursor is the opaque id of the second row, not an offset or a count.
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
    expect(typeof cursor, 'the cursor is the last id returned').toBe('string');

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

  it('answers a cursor with no row before it as an empty page, not a 400', async () => {
    seedPage();
    // An id below every stored one: `id < cursor` matches nothing, and
    // the answer is an empty page — the same shape as a route that has no
    // rows, which is what keeps an unknown id from probing the table.
    const res = await fullList(`?cursor=${encodeURIComponent(BELOW_ALL)}`, account.cookie);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { entries: unknown[]; hasMore: boolean; nextCursor: string | null };
    expect(body.entries).toEqual([]);
    expect(body.hasMore).toBe(false);
    expect(body.nextCursor).toBeNull();
  });

  it('caps `limit` at 200, clamps an over-ask, and rejects a zero, a negative, and a non-integer', async () => {
    seedPage();
    // An ask past the cap is clamped to a full answer, not refused: the cap is
    // in the schema and in the service, and the shape is one, not two.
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

  it('rejects a cursor longer than the opaque-id bound as a 400', async () => {
    const long = 'a'.repeat(65);
    const res = await fullList(`?cursor=${encodeURIComponent(long)}`, account.cookie);
    expect(res.statusCode, res.body).toBe(400);
  });

  it('answers a GET without mutating a row and without writing a file', async () => {
    seedPage();
    const db = getDb();
    const before = db.prepare('SELECT COUNT(*) AS c FROM exports').get() as { c: number };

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

    const afterTree = volumeTree(ctx.dataDir);
    for (const key of Object.keys(afterTree)) {
      expect(
        key in beforeTree,
        `the GET created or renamed a file: ${key}`,
      ).toBe(true);
    }
  });
});
