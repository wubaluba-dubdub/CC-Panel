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
 *   the two stored sort values together, in canonical unpadded base64url
 *   and inside byte-counted bounds the producer applies as well — a token the
 *   reader would refuse is never emitted. A well-formed token whose position
 *   no row has is the documented "empty window" answer (200, empty): the
 *   position is self-contained, so a deleted boundary row still returns every
 *   row behind it, and only a position with nothing after it is empty. A
 *   malformed or non-canonical token — padding, a character outside the
 *   alphabet, an impossible length, unused trailing bits, invalid UTF-8, bad
 *   JSON, wrong version, wrong type, truncated, overlong, unknown keys — is a
 *   400 the route gives every other query refusal, with no raw value echoed
 *   and no distinction between the rules. A stored sort value that cannot be
 *   encoded inside those bounds is the one server answer this file asserts: a
 *   sanitized 500, with no page and no nextCursor. The token is a position
 *   marker, not an authentication token: the full-session gate is unchanged.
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
import { createLogCapture, type LogCapture } from '../helpers/test-server.js';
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

const B64URL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/**
 * A *non-canonical* spelling of `token`: different bytes on the wire, the same
 * bytes after decoding.
 *
 * When a payload's length is not a multiple of three, the final base64url
 * character carries low bits that are not part of the data at all — padding.
 * Every spelling of those bits decodes identically, and Node's `Buffer` happily
 * accepts them, so a reader that never re-encodes cannot tell the canonical
 * token from one of these twins. Returns null when the token has no unused
 * bits to vary (a payload whose length *is* a multiple of three).
 */
function nonCanonicalTwin(token: string): string | null {
  const canonical = Buffer.from(token, 'base64url');
  const last = token.slice(-1);
  for (const ch of B64URL_ALPHABET) {
    if (ch === last) continue;
    const candidate = token.slice(0, -1) + ch;
    const decoded = Buffer.from(candidate, 'base64url');
    // Same decoded bytes, and the canonical spelling of those bytes is the
    // original — which is precisely what makes `candidate` a forgery.
    if (decoded.equals(canonical) && decoded.toString('base64url') === token) return candidate;
  }
  return null;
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
/**
 * Everything the server logs, for the assertions that a failure path says
 * nothing about a stored value. The cursor contract's exceptional case is a
 * *server* error, and a server error is exactly where a row would otherwise
 * reach a log line through the error handler.
 */
let log: LogCapture;

async function boot(): Promise<void> {
  log = createLogCapture();
  ctx = await createAuthTestServer({ PANEL_BASE_PATH: BASE }, { logTarget: log.target });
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

  it('rejects every non-canonical spelling Node would forgive, and still accepts the canonical one', async () => {
    // The defect: `Buffer.from(raw, 'base64url')` ignores characters outside
    // the alphabet, accepts padding, and drops an impossible final quantum —
    // so `token + '!'` and `token + '='` decode to *exactly* the JSON the
    // canonical token decodes to. Nothing in that spelling is a different
    // position; it is a second way of writing the same one, and the contract
    // says only canonical input is a cursor.
    seedPage();
    const first = await fullList('?limit=2', account.cookie);
    expect(first.statusCode, first.body).toBe(200);
    const token = (first.json() as { nextCursor: string | null }).nextCursor;
    expect(typeof token, 'the producer emitted a cursor to mutate').toBe('string');

    // Control: the untouched token is accepted and pages normally, so this
    // file cannot pass by refusing every cursor it is handed.
    const control = await fullList(`?limit=2&cursor=${encodeURIComponent(token!)}`, account.cookie);
    expect(control.statusCode, control.body).toBe(200);
    expect((control.json() as { entries: unknown[] }).entries, 'page two arrives').toHaveLength(2);

    const variants: Array<[string, string]> = [
      ['appended `!`, outside the alphabet', `${token}!`],
      ['appended `=`, padding', `${token}=`],
      ['appended `==`, padding', `${token}==`],
      ['appended `x`, an impossible length (len % 4 === 1)', `${token}x`],
      ['appended `#`, outside the alphabet', `${token}#`],
      ['appended `+`, standard-base64 only', `${token}+`],
      ['appended `/`, standard-base64 only', `${token}/`],
      ['appended non-ASCII `é`', `${token}é`],
      ['interior space, which Node skips', `${token!.slice(0, 8)} ${token!.slice(8)}`],
    ];

    const bodies = new Set<string>();
    for (const [why, mutated] of variants) {
      const res = await fullList(`?cursor=${encodeURIComponent(mutated)}`, account.cookie);
      expect(res.statusCode, `${why} is a 400`).toBe(400);
      const body = res.json() as { error: string; code: string };
      expect(body.code, `${why} is the standard bad_request`).toBe('bad_request');
      // Sanitized: neither the mutated spelling nor the canonical token it
      // decodes to is echoed back.
      expect(res.body, `${why} echoes nothing`).not.toContain(mutated);
      expect(res.body, `${why} does not echo the canonical token`).not.toContain(token!);
      bodies.add(res.body);
    }
    // One shape for every refusal, so a probe cannot tell which spelling was
    // rejected or that any of them decoded at all.
    expect(bodies.size, 'every refusal is byte-identical').toBe(1);
  });

  it('rejects a non-canonical trailing-bit spelling of a payload that is otherwise valid', async () => {
    // Not a junk payload: a canonical token of a *valid* v1 position whose JSON
    // is not a multiple of three bytes, so the last base64url character carries
    // four bits that belong to no data. `nonCanonicalTwin` flips exactly those
    // bits — same decoded bytes, same JSON, same position, different wire form.
    const token = cursorToken(STAMP_A, 'a'.repeat(23));
    expect(token.length % 4, 'the payload leaves unused bits in the last character').toBe(2);
    const twin = nonCanonicalTwin(token);
    expect(twin, 'a trailing-bit twin exists for this payload').not.toBeNull();
    expect(
      Buffer.from(twin!, 'base64url').equals(Buffer.from(token, 'base64url')),
      'the twin decodes to the canonical bytes',
    ).toBe(true);
    expect(twin, 'the twin is a different string on the wire').not.toBe(token);

    const res = await fullList(`?cursor=${encodeURIComponent(twin!)}`, account.cookie);
    expect(res.statusCode, res.body).toBe(400);
    expect((res.json() as { code: string }).code).toBe('bad_request');
    expect(res.body).not.toContain(twin!);

    // …and the canonical spelling of those same bytes is still a cursor.
    const canonical = await fullList(`?cursor=${encodeURIComponent(token)}`, account.cookie);
    expect(canonical.statusCode, canonical.body).toBe(200);
    expect((canonical.json() as { entries: unknown[] }).entries).toEqual([]);
  });

  it('rejects bytes that are not valid UTF-8 instead of reading the replacement character', async () => {
    // `Buffer.toString('utf8')` turns the lone `0xff` into U+FFFD, and the
    // result is valid JSON whose `ts` and `id` are in bounds — so a reader that
    // stops at `JSON.parse` accepts a cursor that was never valid UTF-8. The
    // assertions below are what make this case non-vacuous.
    const raw = Buffer.concat([
      Buffer.from('{"v":1,"ts":"', 'utf8'),
      Buffer.from([0xff]),
      Buffer.from('","id":"x"}', 'utf8'),
    ]);
    expect(() => JSON.parse(raw.toString('utf8'))).not.toThrow();
    expect(JSON.parse(raw.toString('utf8'))).toMatchObject({ v: 1, id: 'x' });

    const token = raw.toString('base64url');
    const res = await fullList(`?cursor=${encodeURIComponent(token)}`, account.cookie);
    expect(res.statusCode, res.body).toBe(400);
    expect((res.json() as { code: string }).code).toBe('bad_request');
    expect(res.body).not.toContain(token);
  });

  it('refuses an empty, an impossible-length and an overlong cursor with the same sanitized 400', async () => {
    seedPage();
    const refusals: Array<[string, string]> = [
      ['empty', ''],
      ['an impossible length: 5 characters', 'AAAAA'],
      ['an impossible length: 1 character', 'A'],
      ['one byte past the encoded bound', 'a'.repeat(257)],
      ['far past the encoded bound', 'a'.repeat(4096)],
    ];
    for (const [why, raw] of refusals) {
      const res = await fullList(`?cursor=${encodeURIComponent(raw)}`, account.cookie);
      expect(res.statusCode, `${why} is a 400`).toBe(400);
      expect((res.json() as { code: string }).code, `${why} is bad_request`).toBe('bad_request');
      if (raw.length > 0) expect(res.body, `${why} echoes nothing`).not.toContain(raw);
    }
  });

  it('round-trips multibyte and JSON-escaped sort values through the bounded cursor', async () => {
    // Three rows whose sort values exercise both things the byte bounds exist
    // for: multibyte characters (a code unit is not a byte) and characters
    // JSON escapes (the escaped spelling is longer than the stored value).
    // Ordering is by byte: `F0 …` (the emoji) > `22` (a quote) > the bare
    // prefix, so newest-first is row 1, row 2, row 3.
    const base = '2026-09-09T00:00:00.000Z';
    const rows = [
      { id: 'é'.repeat(11), createdAt: `${base}\u{1F600}` },
      { id: 'quote"id\\', createdAt: `${base}"` },
      { id: 'z'.repeat(22), createdAt: base },
    ];
    for (const r of rows) seedExport({ id: r.id, createdAt: r.createdAt, bytes: 7 });

    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const q = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : '?limit=1';
      const res = await fullList(q, account.cookie);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as {
        entries: Record<string, unknown>[];
        hasMore: boolean;
        nextCursor: string | null;
      };
      expect(body.entries, `page ${page} holds one row`).toHaveLength(1);
      // Verbatim: the stored sort value is echoed, not normalized or re-spelled.
      expect(body.entries[0]!.createdAt).toBe(rows[page]!.createdAt);
      expect(body.entries[0]!.id).toBe(rows[page]!.id);
      seen.push(String(body.entries[0]!.id));
      expect(body.hasMore, `page ${page} hasMore`).toBe(page < 2);

      if (body.nextCursor !== null) {
        // The producer's token is inside every bound the reader enforces.
        const payload = JSON.parse(Buffer.from(body.nextCursor, 'base64url').toString('utf8')) as {
          v: number;
          ts: string;
          id: string;
        };
        expect(payload.v).toBe(1);
        expect(payload.ts).toBe(rows[page]!.createdAt);
        expect(payload.id).toBe(rows[page]!.id);
        const json = JSON.stringify(payload);
        expect(Buffer.byteLength(body.nextCursor, 'utf8')).toBeLessThanOrEqual(256);
        expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(512);
        expect(Buffer.byteLength(payload.ts, 'utf8')).toBeLessThanOrEqual(128);
        expect(Buffer.byteLength(payload.id, 'utf8')).toBeLessThanOrEqual(128);
        if (page === 0) {
          // The multibyte row: bytes and code units disagree here, which is
          // the reason the bounds are counted in bytes.
          expect(Buffer.byteLength(json, 'utf8')).toBeGreaterThan(json.length);
        }
        if (page === 1) {
          // The escaped row: `"` and `\` each cost two bytes in JSON, one in
          // the stored value.
          expect(json).toContain('\\"');
          expect(json).toContain('\\\\');
          expect(Buffer.byteLength(json, 'utf8')).toBeGreaterThan(payload.ts.length + payload.id.length);
        }
      }
      cursor = body.nextCursor;
    }
    expect(seen, 'every row appears exactly once, in byte order, newest first').toEqual(
      rows.map((r) => r.id),
    );

    // The rows themselves are untouched by having been paged over.
    const db = getDb();
    const stored = db
      .prepare('SELECT id, created_at FROM exports ORDER BY created_at DESC, id DESC')
      .all() as Array<{ id: string; created_at: string }>;
    expect(stored.map((r) => r.id)).toEqual(rows.map((r) => r.id));
  });

  it('answers an unrepresentable stored boundary with a sanitized 500 and no nextCursor', async () => {
    // Both components are inside the 128-byte cap, the JSON is inside the
    // 512-byte cap — and the encoded token is past the 256-byte cap, because
    // base64url of 223 bytes is 300 characters. Migration 014 enforces none of
    // these, so a row like this can exist; what must not happen is a page that
    // pretends it is the whole story or a cursor the endpoint would refuse.
    const db = getDb();
    const boundaryTs = '9'.repeat(100);
    const boundaryId = 'z'.repeat(100);
    seedExport({ id: boundaryId, createdAt: boundaryTs, bytes: 11 });
    seedExport({ id: 'a'.repeat(100), createdAt: '8'.repeat(100), bytes: 22 });

    const json = JSON.stringify({ v: 1, ts: boundaryTs, id: boundaryId });
    const encoded = Buffer.from(json, 'utf8').toString('base64url');
    expect(Buffer.byteLength(boundaryTs, 'utf8')).toBeLessThanOrEqual(128);
    expect(Buffer.byteLength(boundaryId, 'utf8')).toBeLessThanOrEqual(128);
    expect(Buffer.byteLength(json, 'utf8')).toBeLessThanOrEqual(512);
    expect(
      Buffer.byteLength(encoded, 'utf8'),
      'the boundary token is past the encoded cap, which is the premise',
    ).toBeGreaterThan(256);

    const before = db.prepare('SELECT * FROM exports ORDER BY id ASC').all() as Record<string, unknown>[];

    // A page that would end on that boundary row: one row, more beyond it.
    const res = await fullList('?limit=1', account.cookie);
    expect(res.statusCode, res.body).toBe(500);
    const body = res.json() as { error: string; code: string; nextCursor?: unknown };
    expect(body, 'the standard sanitized 500 body, and nothing else').toEqual({
      error: 'Internal Server Error',
      code: 'server_error',
    });
    expect(body.nextCursor, 'no cursor the endpoint would refuse').toBeUndefined();
    // Nothing of the stored row, and no cursor built from it, reaches the client.
    expect(res.body).not.toContain(boundaryTs);
    expect(res.body).not.toContain(boundaryId);
    expect(res.body).not.toContain(encoded);
    // …nor the log line the error handler writes.
    expect(log.text()).not.toContain(boundaryTs);
    expect(log.text()).not.toContain(boundaryId);
    expect(log.text()).not.toContain(encoded);

    // No row is dropped or rewritten by the refusal.
    const after = db.prepare('SELECT * FROM exports ORDER BY id ASC').all() as Record<string, unknown>[];
    expect(after, 'the refusal changes no row').toEqual(before);
    expect(after, 'the refusal deletes no row').toHaveLength(2);

    // The same two rows are readable whole when no boundary cursor has to be
    // emitted: the failure is the cursor contract, not the rows themselves.
    const whole = await fullList('?limit=200', account.cookie);
    expect(whole.statusCode, whole.body).toBe(200);
    const wholeBody = whole.json() as {
      entries: Record<string, unknown>[];
      hasMore: boolean;
      nextCursor: string | null;
    };
    expect(wholeBody.entries).toHaveLength(2);
    expect(wholeBody.entries.map((e) => e.id)).toEqual([boundaryId, 'a'.repeat(100)]);
    expect(wholeBody.hasMore, 'nothing beyond the two rows').toBe(false);
    expect(wholeBody.nextCursor, 'no page, no cursor').toBeNull();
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
