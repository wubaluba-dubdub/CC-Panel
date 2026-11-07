import type { Database } from 'better-sqlite3';
import { getDb } from '../db.js';

/**
 * The read-only list of portable panel exports (M2.4).
 *
 * ── What this module owns ───────────────────────────────────────────────────
 *
 * One query over the `exports` table, and nothing else. No insert, no update,
 * no delete, no verification, no file open, no crypto, no KDF, no archive
 * parsing. The table is the single source of truth the list route reads, and
 * every value it returns is the value stored, never a claim about a live
 * file. A `recorded` row is a record of a job the panel accepted; it is not
 * evidence that the artifact exists, is complete, or is safe to download.
 *
 * ── Why the projection is explicit ─────────────────────────────────────────
 *
 * The SELECT names its five columns and never uses `*`, for the same reason
 * the projects repository does: a future column added by another increment
 * (a path, a token, a secret) would not silently enter the response. The
 * projection and {@link ExportRecord} are one shape; a route that wanted to
 * add a field would have to add it here and to the shared type, which is what
 * keeps the response bounded.
 *
 * ── The paging is keyset, not offset, and not id-only ──────────────────────
 *
 * Newest first, paged on the full sort key `(created_at, id)`, the way
 * `ORDER BY created_at DESC, id DESC` reads: a row is beyond the cursor when
 * `(created_at < cursor.ts) OR (created_at = cursor.ts AND id < cursor.id)`,
 * both parameters bound. Paging on `id` alone is wrong for this table: the
 * id is a 16-byte CSPRNG value, so its lexicographic order carries no
 * relation to the row's timestamp — an `id < cursor` filter over a
 * newest-first time order silently drops every row whose random id happens
 * to sort above the cursor's. The cursor therefore carries the two stored
 * sort values together.
 *
 * `LIMIT/OFFSET` is ruled out for the same reason the audit log rejects
 * it: over a table that is being appended to, it shows the same row twice
 * or skips one. Keyset paging is the weak form of stability, and this is
 * the one claimed: the view is live, not a snapshot. A row inserted above
 * the position between two requests may not appear in the later page, and
 * a row inserted below it may appear; deleting the boundary row the cursor
 * came from cannot make the rows behind it unreachable, because the cursor
 * carries the position, not a row's existence. No stronger guarantee is
 * offered.
 *
 * `created_at` is a `Z`-suffixed ISO-8601 string written from the injected
 * clock, so SQLite compares it with plain byte order (the `BINARY`
 * collation, the default) — the same comparison `ORDER BY created_at DESC,
 * id DESC` performs. The cursor stores the value exactly as it came from
 * the row; nothing is parsed, normalized or re-spelled, and a stored value
 * the panel cannot itself produce is compared, not rejected: the row
 * simply does or does not fall behind the position.
 *
 * ── The cursor is an opaque, versioned position ────────────────────────────
 *
 * A cursor is `base64url` of one UTF-8 JSON object, `{"v":1,"ts":"…","id":"…"}`,
 * where `v` is the encoding version, `ts` the stored `created_at` and `id` the
 * stored id of the row the position follows. The version is explicit, and the
 * component bounds are checked before any decode of a later version's shape
 * is trusted: the encoded form is capped, the decoded JSON is capped, and the
 * two components are capped on their own. Every rejection is the same
 * sanitized 400 — wrong version, wrong type, truncated or overlong value,
 * and unknown keys alike — so a malformed cursor is not an oracle that
 * accepted shapes were distinguished from rejected ones. A cursor is a
 * position marker, not an authentication token: the full-session gate the
 * route already applies is unchanged, and nothing in the cursor or in an
 * error message carries a secret, a passphrase, a path or a row value.
 *
 * The limit is capped here as well as in the route: an authenticated caller
 * is still not allowed to ask for a million rows in one response. One row
 * beyond the limit is fetched, and its *existence* is what answers `hasMore`
 * — no second `COUNT(*)` that would race the next write anyway.
 *
 * ── No clock, because nothing here writes ───────────────────────────────────
 *
 * The repositories that mutate rows take the injected clock; this one has no
 * write in it, so it takes no clock it would not use. The increment that
 * records export rows supplies `created_at` from the clock it already has.
 */

/** The one value `state` takes in this increment. Widened only when a later
 * increment adds a state that is actually meaningful and tested. Note the
 * table itself holds the line: migration 014's `CHECK (state IN
 * ('recorded'))` is a *schema* constraint, so widening the permitted states
 * requires a later SQLite migration — a code change here cannot widen it. */
export type ExportState = 'recorded';

export interface ExportRow {
  id: string;
  created_at: string;
  bytes: number | null;
  state: ExportState;
  fingerprint: string | null;
}

/** The response shape, camelCased the way every other list view in the panel is. */
export interface ExportRecord {
  /** Opaque 22-char base64url identity. Not a sequential id. */
  id: string;
  /** ISO-8601 with an explicit `Z`, the instant the export job was recorded. */
  createdAt: string;
  /** The byte size of the written export, or null until one exists. */
  bytes: number | null;
  /** The record's state. Never a file check. */
  state: ExportState;
  /** The SHA-256 fingerprint of the header's on-wire bytes, or null. */
  fingerprint: string | null;
}

export interface ExportPageQuery {
  /** 1..200. */
  limit?: number | undefined;
  /**
   * The opaque, versioned cursor the previous page returned, or null/undefined
   * for the first page. The route validates the token with
   * {@link exportCursorIsValid} before calling here, so a malformed token never
   * reaches the reader.
   */
  cursor?: string | null | undefined;
}

export interface ExportPage {
  entries: ExportRecord[];
  /** True when at least one row beyond the page exists. */
  hasMore: boolean;
  /** The opaque cursor to pass back as `?cursor=`, null on the last page. */
  nextCursor: string | null;
}

const EXPORT_COLUMNS = 'id, created_at, bytes, state, fingerprint';

/** The one encoding the cursor uses. A new shape is a new version, never a
 * silently widened reader. */
const CURSOR_VERSION = 1;

/**
 * The bounds, checked on the wire string before anything is decoded:
 *
 * - `ENC`: a whole base64url token is at most this many characters. It holds
 *   the JSON of a `v1` payload, and the cap on the two components below is
 *   what makes this bound meaningful rather than a constant of one size.
 * - `JSON`: the decoded payload is at most this many bytes.
 * - `COMPONENT`: each of `ts` and `id` is at most this many characters.
 *
 * `created_at` is a `Z`-suffixed ISO-8601 string; 128 covers any reasonable
 * spelling with room to spare. `id` is the 22-character base64url the panel
 * writes; 128 leaves the same headroom for a widened shape.
 */
const CURSOR_ENC_MAX = 256;
const CURSOR_JSON_MAX = 512;
const CURSOR_COMPONENT_MAX = 128;

interface CursorPayload {
  v: number;
  ts: string;
  id: string;
}

/**
 * Whether a raw cursor token is a well-formed `v1` position. A pure check that
 * never throws: the route's schema refinement hands its result to the standard
 * 400 path, so the closed `bad_request` code is spelled where `parseBody` spells
 * every other query refusal, not a second time here.
 */
function isValidCursor(raw: string): boolean {
  try {
    decodeCursor(raw);
    return true;
  } catch {
    return false;
  }
}

/** Export the validity check so the route can judge a token. */
export function exportCursorIsValid(raw: string): boolean {
  return isValidCursor(raw);
}

function encodeCursor(payload: CursorPayload): string {
  const json = JSON.stringify(payload);
  // The component bounds make this unreachable; the check is the shape's
  // own, so an over-long value is refused here, not discovered later.
  if (json.length > CURSOR_JSON_MAX) throw new Error('cursor encoding exceeds bound');
  return Buffer.from(json, 'utf8').toString('base64url');
}

function decodeCursor(raw: string): CursorPayload {
  // The byte cap is on the encoded form, checked before any decode: an
  // over-long token is refused on its length, the same 400 as every other
  // malformed cursor.
  if (typeof raw !== 'string' || raw.length > CURSOR_ENC_MAX) {
    throw new Error('malformed cursor');
  }
  const buf = Buffer.from(raw, 'base64url');
  const json = buf.toString('utf8');
  if (json.length > CURSOR_JSON_MAX || json.length === 0) {
    throw new Error('malformed cursor');
  }
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    throw new Error('malformed cursor');
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    throw new Error('malformed cursor');
  }
  const obj = payload as Record<string, unknown>;
  if (obj.v !== CURSOR_VERSION) throw new Error('malformed cursor');
  if (typeof obj.ts !== 'string' || obj.ts.length === 0 || obj.ts.length > CURSOR_COMPONENT_MAX) {
    throw new Error('malformed cursor');
  }
  if (typeof obj.id !== 'string' || obj.id.length === 0 || obj.id.length > CURSOR_COMPONENT_MAX) {
    throw new Error('malformed cursor');
  }
  // The shape is the whole contract: extra keys are a different version, not
  // a v1 cursor with trailing fields, so the reader refuses them.
  if (Object.keys(obj).length !== 3) throw new Error('malformed cursor');
  return { v: obj.v, ts: obj.ts, id: obj.id };
}

function toRecord(row: ExportRow): ExportRecord {
  return {
    id: row.id,
    createdAt: row.created_at,
    bytes: row.bytes,
    state: row.state,
    fingerprint: row.fingerprint,
  };
}

export class ExportsRepository {
  readonly #db: Database;

  constructor(opts: { db?: Database } = {}) {
    this.#db = opts.db ?? getDb();
  }

  /**
   * A page of the list, newest first.
   *
   * The projection is explicit — never `*` — and every cursor value is bound,
   * not spliced into the SQL. The route validates the cursor token before
   * calling here (see {@link exportCursorIsValid}); a well-formed position
   * whose row no longer exists answers an empty window with `hasMore: false`,
   * the same shape as a list that has no rows: one shape for "nothing here",
   * no oracle that a particular cursor was rejected.
   */
  page(opts: ExportPageQuery = {}): ExportPage {
    const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)));
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (opts.cursor !== undefined && opts.cursor !== null && opts.cursor !== '') {
      const cursor = decodeCursor(opts.cursor);
      // The keyset predicate, matching `ORDER BY created_at DESC, id DESC`
      // exactly: a row is beyond the position when it is strictly older, or
      // same-instant and strictly below on the id tiebreaker. Both sides are
      // parameter-bound; `created_at` compares by byte order, the same
      // comparison the ORDER BY performs.
      where.push('(created_at < ? OR (created_at = ? AND id < ?))');
      params.push(cursor.ts, cursor.ts, cursor.id);
    }

    const clause = where.length === 0 ? '' : `WHERE ${where.join(' AND ')}`;
    // One beyond the page: its presence is what says there is more, without a
    // count query that would race a later write and report a number nothing
    // in the response can prove.
    const rows = this.#db
      .prepare(
        `SELECT ${EXPORT_COLUMNS} FROM exports ${clause} ORDER BY created_at DESC, id DESC LIMIT ?`,
      )
      .all(...params, limit + 1) as ExportRow[];

    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return {
      entries: page.map(toRecord),
      hasMore,
      nextCursor:
        hasMore && page.length > 0
          ? encodeCursor({ v: CURSOR_VERSION, ts: page[page.length - 1]!.created_at, id: page[page.length - 1]!.id })
          : null,
    };
  }
}
