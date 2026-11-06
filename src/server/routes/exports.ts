import type { FastifyInstance } from 'fastify';
import { requireFullSession } from '../plugins/auth.js';
import type { ExportsRepository } from '../services/exports.service.js';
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
 * ── The page is bounded ────────────────────────────────────────────────────
 *
 * The limit is capped at 200 in the schema and the service, and the cursor is
 * the opaque id of the previous page's last row, so a page is `id < cursor`
 * over a stable `created_at DESC, id DESC` order. Duplicates of `created_at`
 * cannot reorder the page: the opaque id is unique, and the page one row
 * beyond the limit is what answers `hasMore` and produces the `nextCursor` —
 * no second count query that a later write would race. The response tells the
 * client whether more rows exist and exactly how to reach them.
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
      const page = opts.exports.page({
        limit: q.limit,
        cursor: q.cursor,
      });
      reply.header('Cache-Control', 'no-store');
      return {
        entries: page.entries,
        hasMore: page.hasMore,
        nextCursor: page.nextCursor,
      };
    },
  );
}
