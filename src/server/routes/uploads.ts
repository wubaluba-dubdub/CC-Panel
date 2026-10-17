import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError, requireFullSession } from '../plugins/auth.js';
import { UploadError, UploadsService, type UploadErrorCode } from '../services/uploads.service.js';
import { parseBody, uploadCreateBody, uploadOffsetQuery } from '../utils/zod-schemas.js';
import { CANONICAL_UUID } from '../../shared/project-identity.js';
import type { ErrorCode } from '../../shared/types.js';

/**
 * The five routes of the application-level chunked upload protocol (M2.3 P6b2).
 *
 * ── What is deliberately *not* here ──────────────────────────────────────────
 *
 * This file never opens a staging file, never advances a journal row and never
 * decides what a chunk's bounds are. `UploadsService` owns all three, and the
 * durability ordering — fsync before the transaction, link before the commit —
 * belongs to it alone. What lives here is the translation layer: one table
 * mapping a typed service failure onto a status and a closed-set code, the
 * `?offset=` and body-frame parsing scoped to this plugin, and the rules for
 * what a response may carry — a `replayed` flag, an `ETag`, and never a path.
 *
 * Every route is `requireFullSession` and nothing more. Uploading and reading a
 * project's files are one privilege; a step-up on finalize alone would be
 * theatre, because the same session that sent the chunks could simply be asked
 * again.
 *
 * ── The frame is a header pair, not a length prefix ─────────────────────────
 *
 * A chunk arrives as `application/octet-stream` with the digest it must hash to
 * in `X-Upload-Sha256` and its absolute start in `?offset=`. This keeps the
 * body a pure octet stream — no parser ever re-frames it — and makes an
 * idempotent replay *byte-identical to the original request*, which is what
 * lets the service answer one from the ledger without re-reading a file.
 */
export interface UploadRoutesOptions {
  /** The one service instance, built in `app.ts` beside the file service. */
  readonly uploads: UploadsService;
  /** `PANEL_UPLOAD_MAX_BYTES`, decided once in `env.ts` — routes read no env vars. */
  readonly uploadMaxBytes: number;
}

/** What a refusal becomes on the wire: a status and a code from the closed set. */
interface Failure {
  readonly status: number;
  readonly code: ErrorCode;
}

/**
 * ── The one error table ──────────────────────────────────────────────────────
 *
 * `UploadErrorCode` is a `Record` key, so the compiler makes this exhaustive: a
 * code the service gains and this table does not learn about stops the build
 * rather than falling through to a 500 nobody expected. Nothing else may be
 * mapped — an `HttpError` from a schema check passes through untouched, and
 * *anything* unrecognised is a 500 whose message is dropped, because an fs
 * message quotes a path and an errno.
 *
 * Three rows are worth their own line. `project_not_found` becomes `not_found`
 * (a client must not tell a missing project from a missing upload), so an
 * upload id from another project answers exactly like one that never existed.
 * `root_not_allowed` becomes `invalid_path` (refusing the project's own root
 * for a write is the same answer as refusing a traversal). `bad_root` becomes
 * `server_error` — it means the project's stored root is unusable, which is an
 * operator's problem and not the client's to probe.
 */
const FAILURES: Readonly<Record<UploadErrorCode, Failure>> = {
  project_not_found: { status: 404, code: 'not_found' },
  not_found: { status: 404, code: 'not_found' },
  exists: { status: 409, code: 'exists' },
  too_large: { status: 413, code: 'too_large' },
  bad_request: { status: 400, code: 'bad_request' },
  conflict: { status: 409, code: 'conflict' },
  invalid_path: { status: 400, code: 'invalid_path' },
  io_failed: { status: 507, code: 'io_failed' },
  unsupported_kind: { status: 409, code: 'unsupported_kind' },
  symlink: { status: 403, code: 'symlink_refused' },
  outside_root: { status: 403, code: 'path_refused' },
  root_not_allowed: { status: 400, code: 'invalid_path' },
  bad_root: { status: 500, code: 'server_error' },
};

/**
 * Every service failure becomes one `HttpError`, and the original message is
 * dropped rather than forwarded — the global handler only ever sees the fixed
 * text above, so neither a path nor an errno can reach a log line it writes or
 * a body it sends. 507 is the one failure an operator has to act on, and it
 * still says nothing but `io_failed` in the body.
 */
function failed(log: FastifyBaseLogger, err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof UploadError) {
    const failure = FAILURES[err.code];
    if (failure === undefined) {
      log.error({ phase: 'uploads', code: err.code }, 'unmapped upload failure');
      return new HttpError(500, 'upload operation failed', 'server_error');
    }
    const { status, code } = failure;
    if (status >= 500) log.error({ code: err.code }, 'upload storage failed');
    return new HttpError(status, err.message, code);
  }
  log.error({ phase: 'uploads' }, 'upload operation failed');
  return new HttpError(500, 'upload operation failed', 'server_error');
}

/**
 * The project uuid, refused before anything is called with it.
 *
 * `CANONICAL_UUID` is the same pattern the client and `project-store` use,
 * applied here as it is spelled: lower-case hex only. A malformed uuid is a 400
 * before the service is called, so the route's contract is answered by the
 * route and containment is never reached with a shape it would have to guess
 * about.
 */
function uuidOf(req: FastifyRequest): string {
  const { uuid } = req.params as { uuid: string };
  if (typeof uuid !== 'string' || !CANONICAL_UUID.test(uuid)) {
    throw new HttpError(400, 'invalid project id');
  }
  return uuid;
}

/**
 * The `:uploadId` segment, validated as a canonical id before it is used.
 *
 * The service re-validates on every lookup, but refusing here keeps a malformed
 * id from ever reaching a prepared statement — and, more importantly, keeps the
 * *shape* of a valid id in one place the route owns rather than inheriting it
 * by accident.
 */
function uploadIdOf(req: FastifyRequest): string {
  const { uploadId } = req.params as { uploadId: string };
  if (typeof uploadId !== 'string' || !UploadsService.isValidId(uploadId)) {
    throw new HttpError(404, 'no such upload');
  }
  return uploadId;
}

/**
 * The digest header: exactly 64 lower-case hex characters.
 *
 * The service compares this against the digest it computes from the bytes it
 * actually read, so a mismatch is a 409 `conflict` — the client's claim and the
 * received bytes disagree, and the chunk is refused rather than recorded under
 * a digest it does not have. Judged here so a malformed value is a 400 before
 * a single body byte is read.
 */
function digestOf(req: FastifyRequest): string {
  const raw = req.headers['x-upload-sha256'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new HttpError(400, 'invalid chunk digest');
  }
  return value;
}

/** `?offset=`, already matched as digits by the schema, as a safe integer. */
function offsetOf(req: FastifyRequest): number {
  const { offset } = parseBody(uploadOffsetQuery, req.query);
  const n = Number(offset);
  if (!Number.isSafeInteger(n)) throw new HttpError(400, 'invalid offset');
  return n;
}

/**
 * The upload body: the raw stream the parser handed over, never a buffer of it.
 *
 * This is the same shape `routes/files.ts` uses for the legacy single-request
 * upload, and for the same reason: a chunk is bounded by the *service's*
 * allowance while it reads, so nothing here ever holds a whole chunk — let
 * alone a whole file — in memory.
 */
function streamBody(req: FastifyRequest): NodeJS.ReadableStream {
  const body = req.body;
  if (body !== undefined && body !== null && typeof (body as NodeJS.ReadableStream).pipe === 'function') {
    return body as NodeJS.ReadableStream;
  }
  throw new HttpError(415, 'application/octet-stream required');
}

export default async function uploadRoutes(app: FastifyInstance, opts: UploadRoutesOptions): Promise<void> {
  const { uploads } = opts;

  // ── One streaming body parser, scoped to this plugin ──────────────────────
  //
  // `addContentTypeParser` on an encapsulated instance is inherited by that
  // instance's routes and by nothing else — Fastify builds a *child* parser
  // table per plugin — so `application/octet-stream` stays a stream here and an
  // unknown media type (415) on every route outside this file. `payload` is
  // handed over untouched, which is why nothing in this plugin ever buffers a
  // chunk and why the bound has to be enforced by `UploadsService.appendChunk`
  // while it reads rather than by Fastify before it does.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
    done(null, payload);
  });

  // ── 1 · create ────────────────────────────────────────────────────────────
  //
  // 201 for a new job, 200 for an exact idempotent replay of one that is
  // already open. The distinction is the service's to make — only it knows
  // whether `requestId` matched an existing row with identical metadata — so
  // the route asks rather than guessing, and the client learns whether it may
  // begin appending from the status alone.
  app.post('/api/projects/:uuid/uploads', { preHandler: requireFullSession }, async (req, reply) => {
    try {
      const { path, bytes, requestId } = parseBody(uploadCreateBody, req.body);
      if (bytes > opts.uploadMaxBytes) throw new HttpError(413, 'upload too large', 'too_large');
      const result = await uploads.create({
        projectUuid: uuidOf(req),
        sessionId: req.session!.id,
        path,
        bytes,
        requestId,
      });
      reply.code(result.created ? 201 : 200);
      return result.view;
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 2 · append a chunk ────────────────────────────────────────────────────
  //
  // The early-413 admission, mirroring the legacy `PUT /files` route exactly: a
  // declared `Content-Length` over the chunk ceiling is refused before the body
  // is read, staged or hashed, with `Connection: close` so the unread bytes are
  // never parsed as the next keep-alive request. This is the one place the
  // route decides a bound before the service does, because it is the one place
  // the answer is knowable without touching the disk.
  app.put(
    '/api/projects/:uuid/uploads/:uploadId/chunk',
    { preHandler: requireFullSession },
    async (req, reply) => {
      try {
        const offset = offsetOf(req);
        const sha256 = digestOf(req);
        const source = streamBody(req);
        const declared = req.headers['content-length'];
        if (declaredLengthOverChunk(declared, uploads.chunkBytes)) {
          reply.header('Connection', 'close');
          throw new HttpError(413, 'chunk too large', 'too_large');
        }
        return await uploads.appendChunk({
          projectUuid: uuidOf(req),
          sessionId: req.session!.id,
          uploadId: uploadIdOf(req),
          offset,
          sha256,
          source,
          declaredLength: declared,
        });
      } catch (err) {
        throw failed(req.log, err);
      }
    },
  );

  // ── 3 · status ────────────────────────────────────────────────────────────
  //
  // A read, and the one route that reports `replayed` — the client polls this
  // after a lost response to learn whether a chunk landed, and the flag is the
  // difference between "resend it" and "you are already past that offset".
  app.get('/api/projects/:uuid/uploads/:uploadId', { preHandler: requireFullSession }, async (req) => {
    try {
      return await uploads.status({
        projectUuid: uuidOf(req),
        sessionId: req.session!.id,
        uploadId: uploadIdOf(req),
      });
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 4 · finalize ──────────────────────────────────────────────────────────
  //
  // The one route that answers with an `ETag`: it is the strong validator the
  // client must send as `If-Match` on any later overwrite, and it is only ever
  // produced by a *proven* commit — a finalize whose link was fsync'd and whose
  // staging file is gone. A response without it means the outcome is not yet
  // provable, and the client should re-read status rather than assume.
  app.post(
    '/api/projects/:uuid/uploads/:uploadId/finalize',
    { preHandler: requireFullSession },
    async (req, reply) => {
      try {
        const result = await uploads.finalize({
          projectUuid: uuidOf(req),
          sessionId: req.session!.id,
          uploadId: uploadIdOf(req),
        });
        reply.header('ETag', result.etag);
        return { etag: result.etag, bytes: result.bytes };
      } catch (err) {
        throw failed(req.log, err);
      }
    },
  );

  // ── 5 · abort ─────────────────────────────────────────────────────────────
  //
  // Idempotent by construction: an already-aborted or already-expired upload
  // answers the same view it had, so a retried abort is safe and a client that
  // lost the response does not have to care which answer it got first. A
  // *committed* upload cannot be aborted — its bytes are already in the
  // workspace and audited — and is answered `conflict`.
  app.post(
    '/api/projects/:uuid/uploads/:uploadId/abort',
    { preHandler: requireFullSession },
    async (req) => {
      try {
        return await uploads.abort({
          projectUuid: uuidOf(req),
          sessionId: req.session!.id,
          uploadId: uploadIdOf(req),
        });
      } catch (err) {
        throw failed(req.log, err);
      }
    },
  );
}

/**
 * Is this declared `Content-Length` over the chunk ceiling — judged as *digits*,
 * never as a `Number`.
 *
 * `Number('18446744073709551615')` is `18446744073709551616`: above
 * `Number.MAX_SAFE_INTEGER` every value is somebody's rounding, and a rounding
 * is exactly what this check exists to avoid. It compares the way a child would:
 * strip leading zeros, then digit count, then the digits themselves.
 *
 * Two fall-throughs, both deliberate. **Absent** (`undefined`, so a
 * `Transfer-Encoding: chunked` body) is not oversize: there is no promise to
 * break, and the service's actual-byte counter answers that stream. **Anything
 * that is not one decimal field** is not judged here either — Node is the
 * authoritative framing parser and has already refused a malformed or
 * duplicated `Content-Length` with a 400 before a handler could see it, and
 * building a second opinion that could disagree with Node's is the
 * smuggling-shaped mistake this deliberately does not make.
 */
function declaredLengthOverChunk(value: string | string[] | undefined, ceiling: number): boolean {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return false;
  const declared = value.replace(/^0+(?=\d)/, '');
  const limit = String(ceiling);
  return declared.length === limit.length ? declared > limit : declared.length > limit.length;
}
