import type { FastifyInstance } from 'fastify';
import { HttpError, requireFullSession } from '../plugins/auth.js';
import {
  CursorEncodingError,
  exportCursorIsValid,
  type ExportPage,
  type ExportsRepository,
} from '../services/exports.service.js';
import { parseBody, exportQuery } from '../utils/zod-schemas.js';
import type { ExportListResponse } from '../../shared/types.js';

/**
 * `GET /api/exports` — the list of portable panel exports.
 *
 * ── The first HTTP surface of M2.4, and the whole of it ────────────────────
 *
 * The list only. The table migration 014 owns is the single source this route
 * reads, and the response is that source verbatim: five values per row,
 * camelCased, nothing derived. No creation, download, apply or delete route
 * exists in this increment, and the status in this response is a record
 * rather than a file check — a `recorded` row is a record of a job the panel
 * accepted, not evidence that an artifact exists, is verified, or is safe to
 * fetch. The creation and verification halves of §11 arrive with the
 * envelope, and say so in their own commits.
 *
 * ── The session is full, and full is enough ────────────────────────────────
 *
 * A `pre` session has passed one factor, and this list answers "what did the
 * panel record, when, and how big" — the same class of read the audit log
 * keeps behind the same gate, for the same reason it does: the log and the
 * list are both records of the panel's life, and a single-factor session is
 * precisely the half-logged-in state an attacker holding a password would
 * most like to read. Step-up gates a state change or a disclosure of a secret;
 * reading a list of recorded jobs is neither, and the §11 table says `full`.
 *
 * ── The page is bounded, and the cursor is a position ──────────────────────
 *
 * The limit is capped at 200 in the schema and the service. The cursor is the
 * previous page's last sort position, `(created_at, id)`, packed into a
 * versioned, base64url-encoded JSON token and read back by the service's
 * keyset predicate — `(created_at < ts) OR (created_at = ts AND id < id)` —
 * exactly the way `ORDER BY created_at DESC, id DESC` reads it. Paging on
 * the id alone was a defect: the id is a 16-byte CSPRNG value, so its order
 * carries no relation to the row's timestamp, and an id-only filter over a
 * newest-first time order silently drops rows whose random id sorts above
 * the cursor. Only one spelling of a position is a token: canonical, unpadded
 * base64url, and anything else — padding, a character outside the alphabet, an
 * impossible length, the unused bits of a partial group — is a malformed
 * token. A malformed token is a sanitized 400, the same answer as every other
 * query refusal on the route, so a probe cannot tell which rule it failed; the
 * token is a position marker, not an authentication token — the full-session
 * gate above is unchanged.
 *
 * The page one row beyond the limit is what answers `hasMore` and produces
 * the `nextCursor` — no second count query that a later write would race.
 * The view is live, not a snapshot: a row inserted above the position may
 * not appear in the next page, and deleting the boundary row cannot make the
 * rows behind it unreachable, because the cursor carries the position, not
 * the row's existence. The `nextCursor` a successful response carries is
 * always one this route will accept back; if a stored row's sort values cannot
 * be encoded inside the cursor's bounds at all, the response is a sanitized
 * 500 rather than a page that quietly stops short.
 *
 * ── No cache, nothing the client may hold ───────────────────────────────────
 *
 * `Cache-Control: no-store`, the same directive the file downloads and the
 * shell carry: a shared cache between this route and its next caller is a
 * copy of the list outliving it, and the list records when export jobs
 * existed — one of the things that must not be replayable.
 */
export default async function exportRoutes(
  app: FastifyInstance,
  opts: { exports: ExportsRepository },
): Promise<void> {
  app.get(
    '/api/exports',
    { preHandler: requireFullSession },
    async (req, reply): Promise<ExportListResponse> => {
      const q = parseBody(exportQuery, req.query);
      // The token is a position marker the route judges before the service
      // reads it: anything that is not the one canonical, unpadded base64url
      // spelling of a `v1` position takes the same sanitized 400 `parseBody`
      // gives every other query refusal, and no raw value reaches a message.
      if (q.cursor !== undefined && !exportCursorIsValid(q.cursor)) {
        throw new HttpError(400, 'invalid cursor');
      }
      let page: ExportPage;
      try {
        page = opts.exports.page({ limit: q.limit, cursor: q.cursor });
      } catch (err) {
        // The one failure that is not the caller's: a stored boundary value
        // the bounded cursor contract cannot represent (see the service's
        // module comment). It becomes the standard sanitized 500 — the
        // status's reason phrase and the status's own code, with no message,
        // no row and no cursor — rather than a page that stops one row early
        // or a `nextCursor` this same endpoint would refuse on the next
        // request. No code is spelled here: `app.ts` maps the status, so this
        // file adds no second spelling of the closed set.
        if (!(err instanceof CursorEncodingError)) throw err;
        throw new HttpError(500, 'export list could not be paged');
      }
      reply.header('Cache-Control', 'no-store');
      return {
        entries: page.entries,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      };
    },
  );
}
