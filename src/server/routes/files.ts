import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { Readable } from 'node:stream';
import { HttpError, requireFullSession } from '../plugins/auth.js';
import { AuditMetaError } from '../services/audit.service.js';
import { EDITOR_MAX_BYTES, FileError, type FileErrorCode, type FilesService } from '../services/files.service.js';
import { PathEscape, type PathEscapeCode } from '../utils/contain-path.js';
import { fileMkdirBody, fileRenameBody, parseBody } from '../utils/zod-schemas.js';
import { CANONICAL_UUID } from '../../shared/project-identity.js';
import type { ErrorCode } from '../../shared/types.js';

/**
 * The eight routes of `docs/FILES.md` §8 — the whole HTTP surface of the file browser.
 *
 * ── What is deliberately *not* here ──────────────────────────────────────────
 *
 * This file never joins a path, never opens a file and never decides what a directory
 * may contain. `FilesService` does all three and containment belongs to
 * `resolveInProject` alone, so that there is one implementation and one adversarial
 * table (FILES.md §2's opening rule). What lives here is the translation layer: one
 * table mapping a typed service failure onto a status and a code, two body parsers
 * scoped to this plugin, and the rules for what a response may carry — an `ETag`, a
 * `Content-Disposition`, and never a path.
 *
 * Every route is `requireFullSession` and nothing more. Reading a project's files and
 * writing them are one privilege; step-up on `DELETE /file` alone would be theatre,
 * because the same session could upload the file it had just been asked to delete.
 */
export interface FilesRoutesOptions {
  /** The one service instance, built in `app.ts` beside the project store. */
  readonly files: FilesService;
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
 * `FileErrorCode` is a `Record` key, so the compiler makes this exhaustive: a code the
 * service gains and this table does not learn about stops the build rather than
 * falling through to a 500 nobody expected. `PathEscapeCode` likewise, plus the one
 * audit refusal. Nothing else may be mapped — an `HttpError` from a schema check
 * passes through untouched, and *anything* unrecognised is a 500 whose message is
 * dropped, because an fs message quotes a path and an errno.
 *
 * Two rows are worth their own line: `project_not_found` becomes `not_found` (the
 * client must not be able to tell a missing project from a missing file), and
 * `root_not_allowed` becomes `invalid_path` (refusing the project's own root for a
 * write is the same answer as refusing a traversal — "not a path this route takes").
 */
const FAILURES: {
  readonly file: Readonly<Record<FileErrorCode, Failure>>;
  readonly path: Readonly<Record<PathEscapeCode, Failure>>;
  readonly audit: Failure;
} = {
  file: {
    project_not_found: { status: 404, code: 'not_found' },
    not_found: { status: 404, code: 'not_found' },
    not_a_file: { status: 409, code: 'not_a_file' },
    not_a_directory: { status: 409, code: 'not_a_directory' },
    exists: { status: 409, code: 'exists' },
    not_empty: { status: 409, code: 'not_empty' },
    unsupported_kind: { status: 409, code: 'unsupported_kind' },
    binary: { status: 406, code: 'binary' },
    too_large_for_editor: { status: 406, code: 'too_large_for_editor' },
    too_large: { status: 413, code: 'too_large' },
    precondition_required: { status: 428, code: 'precondition_required' },
    stale_version: { status: 412, code: 'stale_version' },
    // The §2 hardlink rule: the path *is* inside the workspace, but the file it names has
    // another name somewhere on disk, so it is refused exactly like a path that left — same
    // 403, same closed-set wire code, and nothing in the body beyond the fixed text.
    hardlinked: { status: 403, code: 'path_refused' },
    io_failed: { status: 507, code: 'io_failed' },
  },
  path: {
    invalid_path: { status: 400, code: 'invalid_path' },
    root_not_allowed: { status: 400, code: 'invalid_path' },
    symlink: { status: 403, code: 'symlink_refused' },
    outside_root: { status: 403, code: 'path_refused' },
    bad_root: { status: 500, code: 'server_error' },
  },
  audit: { status: 400, code: 'invalid_path' },
};

/**
 * Every service failure becomes one `HttpError`, and the original message is dropped
 * rather than forwarded — the global handler only ever sees the fixed text below, so
 * neither a path nor an errno can reach a log line it writes or a body it sends.
 */
function failed(log: FastifyBaseLogger, err: unknown): HttpError {
  if (err instanceof HttpError) return err;
  if (err instanceof PathEscape) {
    const { status, code } = FAILURES.path[err.code];
    if (status >= 500) log.error({ code: err.code }, 'file route could not resolve a path');
    return new HttpError(status, err.message, code);
  }
  if (err instanceof FileError) {
    const { status, code } = FAILURES.file[err.code];
    // 507 is the one failure an operator has to act on, and it still says nothing but
    // `storage error` in the body: the path and the errno stay in this line alone.
    if (status === 507) log.error({ code: err.code }, 'file storage failed');
    return new HttpError(status, err.message, code);
  }
  if (err instanceof AuditMetaError) return new HttpError(400, 'invalid metadata', FAILURES.audit.code);
  log.error({ phase: 'files' }, 'file operation failed');
  return new HttpError(500, 'file operation failed', 'server_error');
}

/**
 * The project uuid, refused before anything is called with it.
 *
 * `CANONICAL_UUID` is the same pattern the client and `project-store` use, and it is
 * applied here as it is spelled: lower-case hex only. `routes/projects.ts` answers a
 * malformed uuid with a 404 after lower-casing it; this route answers a malformed one
 * with a 400 before the service is called, which is what the route's contract asks
 * for and what `docs/FILES.md` §8 documents. Both are documented in the report's
 * §12 — one of the two is a contradiction, and it is deliberately not papered over.
 */
function uuidOf(req: FastifyRequest): string {
  const { uuid } = req.params as { uuid: string };
  if (typeof uuid !== 'string' || !CANONICAL_UUID.test(uuid)) {
    throw new HttpError(400, 'invalid project id');
  }
  return uuid;
}

/**
 * `?path=`, read exactly once and never decoded a second time.
 *
 * Fastify has already percent-decoded the query exactly once on the way in, so
 * `path=%2e%2e%2fpanel.db` arrives here as `../panel.db` and `path=%252e%252e%252f`
 * arrives as the literal name `%2e%2e%2f`. Both spellings are then judged by the one
 * grammar that judges them — this function only decides whether *absence* is allowed:
 * the listing treats it as the root, and every other route refuses it, because
 * "the project's whole workspace" is a very large thing for a write to mean.
 */
function pathOf(req: FastifyRequest, rootAllowed: boolean): string {
  const raw = (req.query as Record<string, unknown>).path;
  if (rootAllowed && (raw === undefined || raw === '')) return '';
  if (typeof raw !== 'string' || raw === '') throw new HttpError(400, 'missing path', 'invalid_path');
  return raw;
}

/** The listing cursor, which is a name and not a path. Anything but a string is refused. */
function cursorOf(req: FastifyRequest): string | undefined {
  const raw = (req.query as Record<string, unknown>).cursor;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid cursor');
  return raw;
}

/** `?overwrite=1` and no other value: a client that means it says so in one character. */
function overwriteOf(req: FastifyRequest): boolean {
  return (req.query as Record<string, unknown>).overwrite === '1';
}

/** `If-Match`, exactly as it arrived — no weak-prefix stripping, no unquoting, no default. */
const ifMatchOf = (req: FastifyRequest): string | undefined => req.headers['if-match'];

/**
 * The editor body: a UTF-8 string, or a refusal that says why it is not one.
 *
 * `fatal: true` is the whole point. A decoder that is not fatal turns a lone `0xff`
 * into U+FFFD, and the next save writes that replacement character back over the file —
 * an editor that silently corrupts what it opened. Three answers, in the order they
 * are reachable: no body at all (400), a body of the wrong media type (415), and a
 * text body that is not valid UTF-8 (400 `invalid_text`).
 */
function textBody(req: FastifyRequest): string {
  const body = req.body;
  if (body === undefined) throw new HttpError(400, 'body required');
  if (!Buffer.isBuffer(body)) throw new HttpError(415, 'text/plain required');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(body);
  } catch {
    throw new HttpError(400, 'invalid utf-8', 'invalid_text');
  }
}

/** The upload body: the raw stream the parser handed over, never a buffer of it. */
function streamBody(req: FastifyRequest): Readable {
  const body = req.body;
  if (body !== undefined && body !== null && typeof (body as Readable).pipe === 'function') {
    return body as Readable;
  }
  throw new HttpError(415, 'application/octet-stream required');
}

/**
 * The ASCII half of `Content-Disposition`: every printable ASCII byte except the three
 * that could end the quoted string early.
 *
 * `"` closes it, `\` escapes, and `;` starts the next parameter — so each becomes `_`,
 * as does every byte outside `0x20–0x7E`, which covers control characters, DEL and all
 * of UTF-8's non-ASCII bytes. A Persian filename therefore comes out here as one `_`
 * per byte, and is carried in full by `filename*` below.
 */
export function asciiFilename(name: string): string {
  let out = '';
  for (const byte of Buffer.from(name, 'utf8')) {
    const printable = byte >= 0x20 && byte <= 0x7e && byte !== 0x22 && byte !== 0x5c && byte !== 0x3b;
    out += printable ? String.fromCharCode(byte) : '_';
  }
  return out;
}

/**
 * The `filename*` half: RFC 5987's encoding, which is a byte-wise percent-escape of
 * everything outside the `attr-char` set.
 *
 * Written by hand rather than taken from `encodeURIComponent`, which is *not* this
 * encoding: it leaves `'`, `(`, `)` and `*` unescaped, and those are not `attr-char`.
 * Every byte is read out of the UTF-8 encoding of the name, so the pair decodes back to
 * the original exactly — which is what the unit test in `files.test.ts` asserts.
 */
export function rfc5987(name: string): string {
  let out = '';
  for (const byte of Buffer.from(name, 'utf8')) {
    const char = String.fromCharCode(byte);
    out += /[A-Za-z0-9!#$&+\-.^_`|~]/.test(char) ? char : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** The complete header value: `attachment` plus both spellings of the name. */
export function contentDisposition(name: string): string {
  return `attachment; filename="${asciiFilename(name)}"; filename*=UTF-8''${rfc5987(name)}`;
}

export default async function fileRoutes(app: FastifyInstance, opts: FilesRoutesOptions): Promise<void> {
  const { files, uploadMaxBytes } = opts;

  // ── Two body parsers, and neither escapes this plugin ──────────────────────
  //
  // `addContentTypeParser` on an encapsulated instance is inherited by that instance's
  // routes and by nothing else — Fastify builds a *child* parser table per plugin — so
  // `text/plain` is a fatal-decoding buffer here and stays the framework's string
  // parser everywhere else, and `application/octet-stream` stays an unknown media type
  // (415) outside these routes. `tests/integration/files.test.ts` proves both, because
  // "it is scoped" is exactly the kind of claim that quietly stops being true.
  app.addContentTypeParser('text/plain', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
  // A streaming parser: `payload` is handed over untouched, which is why nothing in
  // this plugin ever buffers an upload, and why the cap has to be enforced by
  // `FilesService.upload` while it reads rather than by Fastify before it does.
  app.addContentTypeParser('application/octet-stream', (_req, payload, done) => {
    done(null, payload);
  });

  // ── 1 · Listing ────────────────────────────────────────────────────────────
  // A read, and the one route where an absent `path` means the root.
  app.get('/api/projects/:uuid/files', { preHandler: requireFullSession }, async (req) => {
    try {
      return await files.list(uuidOf(req), pathOf(req, true), cursorOf(req));
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 2 · Editor read ────────────────────────────────────────────────────────
  // `no-store` as well as the ETag: a file that was just edited is the one thing a
  // shared cache must not serve from, and both headers are set on the reply rather
  // than left to Fastify, which has no opinion about either.
  app.get('/api/projects/:uuid/file', { preHandler: requireFullSession }, async (req, reply) => {
    try {
      const content = await files.readText(uuidOf(req), pathOf(req, false));
      reply.header('ETag', content.etag).header('Cache-Control', 'no-store');
      return { text: content.text, etag: content.etag, bytes: content.bytes };
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 3 · Download ───────────────────────────────────────────────────────────
  // The four headers of FILES.md §3 and nothing else, then the stream *as* the
  // payload: Fastify pipes it, and `sendStream` copies every reply header — including
  // the `Content-Length` set here — onto the socket before it does.
  app.get('/api/projects/:uuid/download', { preHandler: requireFullSession }, async (req, reply) => {
    try {
      const file = await files.openDownload(uuidOf(req), pathOf(req, false));
      reply
        .header('Content-Type', 'application/octet-stream')
        .header('Content-Disposition', contentDisposition(file.filename))
        .header('Cache-Control', 'no-store')
        .header('Content-Length', String(file.bytes));
      return file.stream;
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 4 · Editor save ────────────────────────────────────────────────────────
  app.put(
    '/api/projects/:uuid/file',
    { preHandler: requireFullSession, bodyLimit: EDITOR_MAX_BYTES },
    async (req, reply) => {
      try {
        const saved = await files.writeText(
          uuidOf(req),
          pathOf(req, false),
          textBody(req),
          ifMatchOf(req),
        );
        reply.header('ETag', saved.etag);
        return { etag: saved.etag, bytes: saved.bytes };
      } catch (err) {
        throw failed(req.log, err);
      }
    },
  );

  // ── 5 · Upload ─────────────────────────────────────────────────────────────
  //
  // `bodyLimit` is the route's, not the parser's, because the parser streams and
  // never measures: the number is declared twice on purpose — Fastify's limit is what
  // answers a *body* it can see in the wrong place, and the service's `maxBytes` is
  // what answers a stream that grows past the cap mid-flight. Both are the one
  // `PANEL_UPLOAD_MAX_BYTES`.
  app.put(
    '/api/projects/:uuid/files',
    { preHandler: requireFullSession, bodyLimit: uploadMaxBytes },
    async (req, reply) => {
      try {
        const uuid = uuidOf(req);
        const path = pathOf(req, false);
        const source = streamBody(req);
        const overwrite = overwriteOf(req);
        // Asked, not guessed: 201 is a creation and 200 is a replacement, and the
        // only way to know which happened is whether a target was already there. The
        // question goes back through the service — `list` on the target answers
        // `not_found` for "no target", and every other answer (a file, a refusal)
        // means "there is one", or will be answered identically by the upload itself,
        // which is why any non-`not_found` failure here is swallowed rather than
        // rethrown: precedence belongs to the upload. Only `overwrite=1` asks, since
        // without it an existing target is a 409 before a status could be chosen.
        const replacing = overwrite && (await targetExists(files, uuid, path));
        const saved = await files.upload(uuid, path, source, {
          maxBytes: uploadMaxBytes,
          overwrite,
          ifMatch: ifMatchOf(req),
        });
        reply.code(replacing ? 200 : 201);
        // `{ etag, bytes }` on both answers: the etag is what the client must send
        // as `If-Match` on the next overwrite, so making it ask for a re-read of
        // the file to learn it would be a needless round trip (and a needless
        // chance to race the file's next writer).
        return { etag: saved.etag, bytes: saved.bytes };
      } catch (err) {
        throw failed(req.log, err);
      }
    },
  );

  // ── 6 · mkdir ──────────────────────────────────────────────────────────────
  // 201 with no body at all. A `Location` header would have to name the new
  // directory, and a path in a response is the one thing this API never sends.
  app.post('/api/projects/:uuid/files/mkdir', { preHandler: requireFullSession }, async (req, reply) => {
    try {
      const { path } = parseBody(fileMkdirBody, req.body);
      await files.mkdir(uuidOf(req), path);
      reply.code(201);
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 7 · rename ─────────────────────────────────────────────────────────────
  app.post('/api/projects/:uuid/files/rename', { preHandler: requireFullSession }, async (req, reply) => {
    try {
      const { from, to } = parseBody(fileRenameBody, req.body);
      await files.rename(uuidOf(req), from, to);
      reply.code(200);
    } catch (err) {
      throw failed(req.log, err);
    }
  });

  // ── 8 · delete ─────────────────────────────────────────────────────────────
  app.delete('/api/projects/:uuid/file', { preHandler: requireFullSession }, async (req, reply) => {
    try {
      await files.remove(uuidOf(req), pathOf(req, false));
      reply.code(204);
    } catch (err) {
      throw failed(req.log, err);
    }
  });
}

/**
 * Does a target already exist? Answered through `files.list`, so containment runs
 * again and this route still never builds a path of its own.
 */
async function targetExists(files: FilesService, uuid: string, path: string): Promise<boolean> {
  try {
    await files.list(uuid, path);
    return true; // a directory answers with a listing
  } catch (err) {
    return !(err instanceof FileError && err.code === 'not_found');
  }
}
