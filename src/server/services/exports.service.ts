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
 * A cursor is canonical, unpadded `base64url` of one UTF-8 JSON object, `{"v":1,"ts":"…","id":"…"}`,
 * where `v` is the encoding version, `ts` the stored `created_at` and `id` the
 * stored id of the row the position follows. The version is explicit, and
 * every bound is checked before any decode of a later version's shape is
 * trusted: the token's length and alphabet, its canonical re-encoding, the
 * decoded bytes' UTF-8 well-formedness and length, and each component on its
 * own. Every bound is counted in UTF-8 *bytes*, so a multibyte value and a
 * JSON-escaped one are measured the way they travel, never in JavaScript's
 * code units.
 *
 * Strictness is not Node's. `Buffer.from(raw, 'base64url')` forgives a great
 * deal: it skips characters outside the alphabet, accepts padding, drops the
 * final quantum of an impossible length, and keeps the unused low bits of a
 * partial group: `token + '!'` and `token + '='` decode to exactly the JSON
 * `token` does. The reader therefore re-encodes what it decoded and compares,
 * so only the one canonical spelling of a position is a cursor. Every
 * rejection is the same sanitized 400 — non-canonical encoding, wrong version,
 * wrong type, truncated or overlong value, and unknown keys alike — so a
 * malformed cursor is not an oracle that told a probe which shapes were
 * accepted or that any of them decoded. A cursor is a position marker, not an
 * authentication token: the full-session gate the route already applies is
 * unchanged, and nothing in the cursor or in an error message carries a
 * secret, a passphrase, a path or a row value.
 *
 * The producer is bound by the same contract.
 *
 * `encodeCursor` applies the reader's bounds to what it is about to emit and
 * then re-reads its own output, so a `nextCursor` that reaches a client is
 * always a token this same decoder accepts: the producer can no longer emit a
 * token the endpoint then refuses. That leaves one exceptional case: a stored
 * boundary whose `(ts, id)` cannot be encoded inside the bounds at all.
 * Migration 014 constrains neither the timestamp's length nor the id's, so such
 * a row can exist; when one lands on a page boundary the response is a
 * sanitized 500 (`CursorEncodingError`, mapped by the route), never a
 * successful page that stops short of a row and never a cursor the endpoint
 * would refuse. The stored value is neither logged nor dropped: only the page
 * that could not be completed is refused. The durable fix is write-time
 * validation of these columns, or a later migration bounding them, neither of
 * which this increment adds.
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
 * The bounds, checked on the wire string before anything is decoded. All three
 * are counted in UTF-8 *bytes*, because the token, the JSON and each component
 * are all byte strings: counting JavaScript code units would let a multibyte
 * value through a cap it does not fit, and counting JSON by its string length
 * would ignore the escaping that makes `"` and `\` cost two bytes each.
 *
 * - `ENC`: a whole base64url token is at most this many bytes. The token is
 *   ASCII by construction, so its byte length is its character length, but the
 *   check runs on bytes so a non-ASCII rejection is decided by the same rule.
 * - `JSON`: the encoded payload is at most this many bytes, *after* JSON
 *   escaping, which is what the reader actually parses.
 * - `COMPONENT`: each of `ts` and `id` is at most this many bytes as stored.
 *
 * `created_at` is a `Z`-suffixed ISO-8601 string; 128 bytes covers any
 * reasonable spelling with room to spare. `id` is the 22-character base64url
 * the panel writes; 128 leaves the same headroom for a widened shape. The
 * intended pair (24 + 22 bytes) encodes to 69 bytes of JSON and a 92-character
 * token, far inside every cap.
 *
 * Note what does *not* bound these: migration 014 constrains neither the
 * length of `created_at` nor the length of `id`, so a stored value that cannot
 * be encoded inside these caps is possible. That case is handled at the point
 * of encoding, not assumed away.
 */
const CURSOR_ENC_MAX_BYTES = 256;
const CURSOR_JSON_MAX_BYTES = 512;
const CURSOR_COMPONENT_MAX_BYTES = 128;

/** The wire alphabet, and only that: unpadded, ASCII, nonempty. `+`, `/`, `=`
 * and anything outside ASCII are all refusals before a byte is decoded. */
const BASE64URL_UNPADDED = /^[A-Za-z0-9_-]+$/;

interface CursorPayload {
  v: number;
  ts: string;
  id: string;
}

/**
 * Whether a raw cursor token is a canonical, well-formed `v1` position. A pure
 * check that never throws: the route runs it before the service reads a token,
 * and its `false` becomes the same sanitized 400 `parseBody` gives every other
 * query refusal — so `bad_request` is spelled in the route, once, rather than
 * here and there.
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

/**
 * The one failure this module cannot answer with a page: a *stored* boundary
 * value whose cursor does not fit the bounded contract.
 *
 * Raised by {@link encodeCursor} only, and only for a row that is already in
 * the table — never for anything a caller sent. The route maps it to the
 * standard sanitized 500. The message is a fixed string because the app's
 * error handler logs the error object, and neither the stored value nor a
 * cursor built from it may reach a log line. The request fails as a whole: no
 * partial page, no `nextCursor` the endpoint would then refuse, and no row
 * skipped on the way to a response that looked successful.
 */
export class CursorEncodingError extends Error {
  constructor() {
    super('export cursor out of bounds');
    this.name = 'CursorEncodingError';
  }
}

/**
 * One rejection, one message. The reason never leaves this module: every
 * caller turns all of them into the same sanitized 400, so the text is for the
 * next reader of this file and never for a client — which is what keeps a
 * probe from learning which check it failed.
 */
function malformed(): never {
  throw new Error('malformed cursor');
}

/** Nonempty and inside the per-component byte cap. One rule, used by both
 * halves, so the producer cannot emit a component the reader refuses. */
function componentWithinBounds(value: string): boolean {
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes > 0 && bytes <= CURSOR_COMPONENT_MAX_BYTES;
}

/**
 * The canonical token for a stored boundary, or {@link CursorEncodingError}.
 *
 * The reader's bounds are applied here as well — component, JSON and encoded,
 * all in bytes — and then the result is handed straight back to
 * {@link decodeCursor}. That last step states the mutual-consistency
 * requirement as code: a `nextCursor` this function returns is a token this
 * module's own reader accepts, so the producer can never emit something the
 * endpoint would answer with a 400 of its own.
 */
function encodeCursor(payload: CursorPayload): string {
  if (!componentWithinBounds(payload.ts) || !componentWithinBounds(payload.id)) {
    throw new CursorEncodingError();
  }
  // The JSON bound is on the *escaped* bytes, because those are what the
  // reader parses: `"` and `\` cost two bytes here and one in the stored row.
  const json = JSON.stringify(payload);
  if (Buffer.byteLength(json, 'utf8') > CURSOR_JSON_MAX_BYTES) throw new CursorEncodingError();
  const token = Buffer.from(json, 'utf8').toString('base64url');
  if (Buffer.byteLength(token, 'utf8') > CURSOR_ENC_MAX_BYTES) throw new CursorEncodingError();
  try {
    decodeCursor(token);
  } catch {
    // Producer and reader disagree, which would be a bug rather than a row:
    // refuse the response instead of emitting a cursor this reader rejects.
    throw new CursorEncodingError();
  }
  return token;
}

/**
 * The `v1` position a canonical token carries, or an exception for anything
 * else. Every rejection throws the same message (see {@link malformed}).
 *
 * The order is the point. Length on bytes, then alphabet and canonical
 * re-encoding, then the decoded bytes' UTF-8 well-formedness and size, then
 * JSON, then the shape: nothing inside is considered until the bytes in front
 * of it are known to be the one canonical encoding of valid UTF-8 JSON. Node's
 * decoder decides none of it — it skips characters outside the alphabet, keeps
 * padding, drops the final quantum of an impossible length, keeps unused
 * trailing bits, and would hand a lone `0xff` back as U+FFFD inside a string
 * that `JSON.parse` then accepts without complaint.
 */
function decodeCursor(raw: string): CursorPayload {
  if (typeof raw !== 'string') malformed();
  // 1. Length, in bytes, before anything is decoded. The cap is on the token
  //    as it travels, and a non-ASCII string is longer in bytes than in
  //    characters, so counting `raw.length` would let one through.
  const tokenBytes = Buffer.byteLength(raw, 'utf8');
  if (tokenBytes === 0 || tokenBytes > CURSOR_ENC_MAX_BYTES) malformed();
  // 2. The alphabet and the encoding's shape: unpadded base64url only. `=` is
  //    padding, and a length of 1 mod 4 is not a possible base64 length at
  //    all — Node would decode that too, by dropping the last character.
  if (!BASE64URL_UNPADDED.test(raw)) malformed();
  if (raw.length % 4 === 1) malformed();
  const buf = Buffer.from(raw, 'base64url');
  // 3. Canonical: decode and re-encode must give the same string back. This is
  //    the check that rejects a spelling differing only in the unused low bits
  //    of the final group, which `Buffer.from` accepts without a word.
  if (buf.toString('base64url') !== raw) malformed();
  // 4. The payload's own byte cap, before it is parsed.
  if (buf.length === 0 || buf.length > CURSOR_JSON_MAX_BYTES) malformed();
  // 5. Valid UTF-8, proven by an exact round trip. `toString('utf8')` replaces
  //    a bad byte with U+FFFD, and the string it returns is still parseable
  //    JSON — so re-encoding and comparing is the only test that means
  //    anything here; a length comparison would miss a byte swapped for one.
  const json = buf.toString('utf8');
  if (!Buffer.from(json, 'utf8').equals(buf)) malformed();
  let payload: unknown;
  try {
    payload = JSON.parse(json);
  } catch {
    malformed();
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) malformed();
  const obj = payload as Record<string, unknown>;
  if (obj.v !== CURSOR_VERSION) malformed();
  if (typeof obj.ts !== 'string' || !componentWithinBounds(obj.ts)) malformed();
  if (typeof obj.id !== 'string' || !componentWithinBounds(obj.id)) malformed();
  // The shape is the whole contract: extra keys are a different version, not
  // a v1 cursor with trailing fields, so the reader refuses them.
  if (Object.keys(obj).length !== 3) malformed();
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
   * calling here (see {@link exportCursorIsValid}).
   *
   * The position is self-contained, so the row a cursor came from does not have
   * to exist any more. Deleting that boundary row changes nothing about the
   * rows behind it: the predicate still returns all of them, because it
   * compares a position rather than joining to a row. A missing boundary row
   * therefore does *not* mean an empty page — an empty page comes only from a
   * position with nothing after it, which is the same answer a list with no
   * rows gives, so "nothing here" has one shape and cannot be read as a
   * statement about any particular row's existence.
   *
   * @throws {CursorEncodingError} when the page's last row cannot be encoded
   * inside the cursor's bounds (see the module comment). It is thrown after
   * the rows are read and before anything is returned, so the caller is
   * refused a page rather than handed one that stops a row early.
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
      // A cursor is emitted only when there *is* a next page to point at — and
      // `encodeCursor` may throw `CursorEncodingError` while building one,
      // when the boundary row sits inside the table but outside the cursor's
      // bounds. That throws away the whole response rather than returning a
      // page whose `nextCursor` is null (which would claim completeness) or
      // one whose `nextCursor` the endpoint would refuse on the next request.
      nextCursor:
        hasMore && page.length > 0
          ? encodeCursor({ v: CURSOR_VERSION, ts: page[page.length - 1]!.created_at, id: page[page.length - 1]!.id })
          : null,
    };
  }
}
