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
 * ── The paging is offset-free ───────────────────────────────────────────────
 *
 * Newest first, paged on the opaque id: the audit log does it the same way,
 * because `LIMIT/OFFSET` over a table that is being appended to shows the
 * same row twice or skips one, while `id < cursor` is stable no matter what
 * lands between two requests. `created_at` is a `Z`-suffixed ISO string, so
 * it sorts lexicographically and its duplicates cannot reorder the page; the
 * opaque id is the unique tiebreaker.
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
 * increment adds a state that is actually meaningful and tested. */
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
  /** Return rows with an id strictly below this, newest first. */
  cursor?: string | null | undefined;
}

export interface ExportPage {
  entries: ExportRecord[];
  /** True when at least one row beyond the page exists. */
  hasMore: boolean;
  /** Pass back as `?cursor=`. Null when this was the last page. */
  nextCursor: string | null;
}

const EXPORT_COLUMNS = 'id, created_at, bytes, state, fingerprint';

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
   * The projection is explicit — never `*` — and the parameters are bound,
   * not spliced. A cursor that matches no row answers an empty window with
   * `hasMore: false`, the same shape as a list that has no rows: one shape
   * for "nothing here", no oracle that a particular cursor was rejected.
   */
  page(opts: ExportPageQuery = {}): ExportPage {
    const limit = Math.min(200, Math.max(1, Math.trunc(opts.limit ?? 50)));
    const where: string[] = [];
    const params: (string | number)[] = [];

    if (opts.cursor !== undefined && opts.cursor !== null && opts.cursor !== '') {
      where.push('id < ?');
      params.push(opts.cursor);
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
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
    };
  }
}
