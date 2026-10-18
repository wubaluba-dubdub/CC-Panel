import { createHash, randomBytes } from 'node:crypto';
import { type Stats, constants } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, type FileHandle } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import type { Database } from 'better-sqlite3';
import { getDb } from '../db.js';
import { type Clock, isoFrom, systemClock } from '../utils/clock.js';
import { PathEscape } from '../utils/contain-path.js';
import { BodyTimeoutError, type ChunkBodyWatch } from '../utils/request-body-timeouts.js';
import { AuditEvent, AuditService } from './audit.service.js';
import { FileError, fsyncDir, type FilesService } from './files.service.js';
import { ProjectsRepository } from './projects.service.js';
import { ProjectStoreService, type ProjectStagingInventory } from './project-store.service.js';

/**
 * The server side of the application-level chunked upload protocol (M2.3 P6b2).
 *
 * ── What this module owns ───────────────────────────────────────────────────
 *
 * Five operations over one journal row per upload *job*: create, append a chunk,
 * read status, finalize, abort. Everything else — the routes, the admission
 * chain, the rate limiter, containment — is somebody else's and is reused, not
 * rebuilt. The one rule the whole design turns on is that **the acknowledged
 * offset lives in SQLite and the bytes live on disk, and neither is allowed to
 * claim what the other has not proved**: a chunk is written and fsync'd before
 * the transaction that advances `received`, a suffix that was never
 * acknowledged is truncated rather than counted, and a replay is only ever
 * answered from the recorded identity of the chunk that offset actually holds.
 *
 * ── Staging ─────────────────────────────────────────────────────────────────
 *
 * Parts live in `<project>/uploads/<uploadId>.part` — a sibling of `workspace/`
 * reached only through `ProjectStoreService.uploadStageDir`, never through a
 * path derived from unchecked input. Outside `workspace/` means an in-progress
 * upload is invisible to the file browser and unreachable through any
 * path-taking route; inside the project directory means it is on the same
 * volume as the destination, which is what makes finalize a `link(2)` rather
 * than a copy.
 *
 * ── Ownership is an inode, never a hash ─────────────────────────────────────
 *
 * The device+inode pair of the staging file is captured from the fd at creation
 * and again at the finalize intent. Every stage unlink and every "is that
 * destination ours?" answer is decided on that pair, because a hash only proves
 * two byte strings agree — it cannot prove the file at the destination is the
 * file *this* journal staged. See {@link UploadsService.reconcile}.
 *
 * ── Single instance ─────────────────────────────────────────────────────────
 *
 * There is one panel process per data volume: `db.ts` opens one SQLite
 * connection, `app.ts` builds one service instance, and nothing in the
 * repository runs two against one directory. Every guard here is per-process
 * (the single-flight set) or transactional (the quota admission), and the
 * design does not claim correctness for two processes sharing a volume — there
 * is no cross-process lock and none is invented.
 */

/** Bytes per chunk. Returned by create/status so it stays tunable without a client release. */
export const UPLOAD_CHUNK_BYTES = 262144;

/** How long an open upload lives. Refreshed by an accepted chunk, never by a poll. */
export const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000;

/** How long a terminal (committed | aborted | expired) result stays answerable. */
export const UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;

/** Open or finalizing uploads in one project. */
export const MAX_OPEN_PER_PROJECT = 8;

/** Open or finalizing uploads across every project. */
export const MAX_OPEN_GLOBAL = 32;

/** Multiplier on `PANEL_UPLOAD_MAX_BYTES` for the per-project reserved-bytes budget. */
export const RESERVED_BYTES_PER_PROJECT = 2;

/** Multiplier on `PANEL_UPLOAD_MAX_BYTES` for the global reserved-bytes budget. */
export const RESERVED_BYTES_GLOBAL = 4;

/** A canonical upload id: 16 CSPRNG bytes, base64url, 22 characters. */
export const UPLOAD_ID_PATTERN = /^[A-Za-z0-9_-]{22}$/;

/** Read buffer for hashing and verification. Bounded: a whole file is never read. */
const VERIFY_BUFFER_BYTES = 64 * 1024;

/** Mode for the staging file and the staging directory. Private, never world-readable. */
const STAGE_FILE_MODE = 0o600;
const STAGE_DIR_MODE = 0o700;

export type UploadState = 'open' | 'finalizing' | 'committed' | 'aborted' | 'expired';

/**
 * The service-level vocabulary. `routes/uploads.ts` maps it to a status and a
 * code from the panel's closed set; nothing here knows what an HTTP status is.
 *
 * Chosen to reuse the file service's existing reasons wherever the failure is
 * the same failure — `exists`, `not_found`, `io_failed` — so the protocol does
 * not become a second dialect for the same disk.
 */
export type UploadErrorCode =
  | 'project_not_found'
  | 'not_found'
  | 'exists'
  | 'too_large'
  | 'bad_request'
  | 'conflict'
  | 'invalid_path'
  | 'io_failed'
  | 'unsupported_kind'
  | 'symlink'
  | 'outside_root'
  | 'root_not_allowed'
  | 'bad_root'
  /**
   * The body stopped delivering payload bytes for the whole receive budget
   * (M2.3 P6c1). Raised by the per-request timer through
   * `utils/request-body-timeouts.ts`, settled into the pending read so the
   * normal error pipeline answers it — the route maps it to `408` and the
   * service's `finally` still releases the per-upload single-flight lock.
   */
  | 'timeout';

export class UploadError extends Error {
  readonly code: UploadErrorCode;
  constructor(code: UploadErrorCode) {
    super(code);
    this.name = 'UploadError';
    this.code = code;
  }
}

/** errno → reason, for the failures the staging half can meet by itself. */
const ERRNO: Readonly<Record<string, UploadErrorCode>> = {
  ENOENT: 'not_found',
  EEXIST: 'exists',
  ENOTDIR: 'unsupported_kind',
  EISDIR: 'unsupported_kind',
  ENOSPC: 'io_failed',
  EDQUOT: 'io_failed',
  EIO: 'io_failed',
  EROFS: 'io_failed',
  EXDEV: 'io_failed',
  EACCES: 'io_failed',
};

function errnoOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code: unknown = (err as { code: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Everything thrown out of this module is an `UploadError`. A `FileError` from
 * the file service and a `PathEscape` from containment are translated rather
 * than forwarded, so a route has one table; anything else fails closed as
 * `io_failed`, because an unrecognised fs message quotes a path and an errno.
 */
export function asUploadError(err: unknown): UploadError {
  if (err instanceof UploadError) return err;
  if (err instanceof FileError) {
    switch (err.code) {
      case 'project_not_found': return new UploadError('project_not_found');
      case 'not_found': return new UploadError('not_found');
      case 'exists': return new UploadError('exists');
      case 'too_large': return new UploadError('too_large');
      case 'io_failed': return new UploadError('io_failed');
      case 'not_a_file':
      case 'not_a_directory':
      case 'unsupported_kind': return new UploadError('unsupported_kind');
      default: return new UploadError('io_failed');
    }
  }
  if (err instanceof PathEscape) {
    switch (err.code) {
      case 'invalid_path': return new UploadError('invalid_path');
      case 'symlink': return new UploadError('symlink');
      case 'outside_root': return new UploadError('outside_root');
      case 'root_not_allowed': return new UploadError('root_not_allowed');
      case 'bad_root': return new UploadError('bad_root');
    }
  }
  // The M2.3 P6c1 receive deadline: the body stopped delivering payload bytes
  // for the whole budget. Matched before the errno fallback deliberately — the
  // fallback would read it as `io_failed` and tell the client to ask an
  // operator about a connection it stalled itself.
  if (err instanceof BodyTimeoutError) return new UploadError('timeout');
  const errno = errnoOf(err);
  const code = errno === undefined ? undefined : ERRNO[errno];
  return new UploadError(code ?? 'io_failed');
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err) { throw asUploadError(err); }
}

/**
 * Streams that already carry the permanent, closure-free error swallow.
 *
 * A stream that emits `error` with no listener takes the process down, and a
 * request body can still be destroyed by its connection long after this reader
 * settled — so *something* has to stay attached. What must not stay attached is
 * a listener that closes over the reader's owned buffer, its resolver or its
 * handlers, because that keeps the whole read alive for the stream's lifetime.
 * The swallow below closes over nothing at all, and this set makes sure a
 * stream carries exactly one of them however many times it is read.
 */
const swallowInstalled = new WeakSet<object>();

/** A listener that closes over nothing. Attaching it retains no reader state. */
const swallowError = (): void => {};

/** The stream facts {@link readBoundedChunk} consults. Every field is optional. */
interface TerminalState {
  readonly readableEnded?: boolean | undefined;
  readonly destroyed?: boolean | undefined;
  readonly closed?: boolean | undefined;
  readonly aborted?: boolean | undefined;
  readonly errored?: unknown;
}

/**
 * How an **already-terminated** source settles a reader that attaches after the
 * fact: events emitted before a listener exists are never re-emitted, so the
 * source's own state is the only evidence there is.
 *
 * - `normal` — `'end'` already fired, so every byte it had was delivered and the
 *   read answers empty. The caller judges that against the expected chunk
 *   length; nothing is invented.
 * - `premature` — closed, destroyed or aborted before ending. With the error the
 *   stream recorded, when it recorded one, so an `ECONNRESET` stays an
 *   `ECONNRESET`; never a short but "valid" body.
 */
function priorTerminalState(source: NodeJS.ReadableStream): { normal: boolean; error?: unknown } | null {
  const state = source as TerminalState;
  if (state.readableEnded === true) return { normal: true };
  if (state.errored !== null && state.errored !== undefined) return { normal: false, error: state.errored };
  if (state.destroyed === true || state.closed === true || state.aborted === true) {
    return { normal: false, error: new Error('body source closed before the chunk ended') };
  }
  return null;
}

/** What the reader actually retained while it read. TEST SEAM; production passes none. */
export interface ChunkRetainedProbe {
  /** Called once, on settle, with exactly the buffers the reader is keeping. */
  (retained: readonly Buffer[]): void;
}

/**
 * Reads at most `limit + 1` bytes of `source` into **one owned, bounded
 * buffer**.
 *
 * ── Retention is the point ────────────────────────────────────────────────────
 *
 * The source may hand over pieces far larger than the allowance (a 4 MiB TCP
 * read for a 64-byte chunk). This reader therefore allocates exactly
 * `limit + 1` bytes up front and *copies* each piece's permitted prefix into
 * it: no piece, and no `subarray` view of a piece, is ever retained. The peak
 * retained memory is `limit + 1` bytes regardless of how large a source piece
 * is, and the returned `bytes` never aliases the caller's input — mutating the
 * buffer that was fed in cannot change what was captured.
 *
 * One sentinel byte past the allowance is enough to prove the body was longer
 * than it claimed to fit; the rest of the body is left where it belongs, unread.
 * On overflow the source is *paused*, never destroyed: the bytes still in flight
 * belong to the connection, and destroying the socket from inside a body read is
 * how a refusal becomes an unclean disconnect. A source that errors or closes
 * mid-body rejects, so a truncated body can never be mistaken for a complete
 * short one.
 *
 * ── Listener lifetime ─────────────────────────────────────────────────────────
 *
 * Every reader-scoped listener (`data`, `end`, `close`, and the rejecting
 * `error`) is removed on settle, so nothing the reader owned stays reachable
 * from the stream. The one listener that outlives the read is the closure-free
 * {@link swallowError}, installed once per stream: it prevents the uncaught
 * late `error` an early response can produce, without retaining a single byte
 * of reader state. Repeated reads on one stream therefore add no listeners.
 *
 * ── The watch (M2.3 P6c1) ───────────────────────────────────────────────────
 *
 * With a `watch`, every piece that carries payload bytes reports its length —
 * that is the only thing that may reset an inactivity deadline — and the
 * watch's `attach` registers the reader's cancel, so a deadline that expires
 * mid-read settles *this* promise with the timeout error instead of leaving it
 * waiting on a socket that will never speak again. Settling in either
 * direction unregisters the cancel and calls `watch.settled()`, so the
 * deadline cannot fire into a read that already finished and the fsync work
 * after the body is never cut.
 */
export function readBoundedChunk(
  source: NodeJS.ReadableStream,
  limit: number,
  onRetained?: ChunkRetainedProbe | undefined,
  watch?: ChunkBodyWatch | undefined,
): Promise<{ bytes: Buffer; over: boolean }> {
  return new Promise<{ bytes: Buffer; over: boolean }>((resolve, reject) => {
    // The one and only piece of memory this reader will ever own.
    const owned = Buffer.allocUnsafe(limit + 1);
    let total = 0;
    let ended = false;
    let settled = false;
    let onError: ((err: unknown) => void) | null = null;
    let detachWatch: (() => void) | undefined;

    const detach = (): void => {
      source.off('data', onData);
      source.off('end', onEnd);
      source.off('close', onClose);
      if (onError !== null) {
        source.off('error', onError);
        onError = null;
      }
    };

    /** One exit: drop every reader-scoped listener, keep the swallow, report. */
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      detach();
      detachWatch?.();
      detachWatch = undefined;
      // Installed before the outcome is handed back, so a body that is still
      // being destroyed by its connection can never become an uncaught error.
      if (!swallowInstalled.has(source)) {
        swallowInstalled.add(source);
        source.on('error', swallowError);
      }
      onRetained?.([owned.subarray(0, Math.max(total, 0))]);
      // The payload finished (or the read failed): stop monitoring at once.
      watch?.settled();
      finish();
    };

    const onData = (piece: Buffer | string): void => {
      if (settled) return;
      const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece, 'utf8');
      // Payload bytes arrived on THIS request's body: the one event that
      // resets the inactivity clock. Empty pieces report nothing.
      watch?.progress(buf.length);
      const room = limit + 1 - total;
      if (buf.length >= room) {
        // Copy only the permitted prefix plus the one overflow sentinel; the
        // rest of a giant piece is never touched again, and the piece's own
        // backing store is never referenced past this call.
        buf.copy(owned, total, 0, room);
        total += room;
        settle(() => {
          source.pause();
          resolve({ bytes: owned.subarray(0, total), over: true });
        });
        return;
      }
      buf.copy(owned, total, 0, buf.length);
      total += buf.length;
    };
    const onEnd = (): void => {
      if (settled) return;
      ended = true;
      settle(() => resolve({ bytes: owned.subarray(0, total), over: false }));
    };
    const onClose = (): void => {
      if (settled) return;
      if (ended) {
        settle(() => resolve({ bytes: owned.subarray(0, total), over: false }));
        return;
      }
      settle(() => reject(new Error('body source closed before the chunk ended')));
    };
    onError = (err: unknown): void => {
      if (settled) return;
      settle(() => reject(err));
    };

    source.on('data', onData);
    source.on('end', onEnd);
    source.on('close', onClose);
    source.on('error', onError);

    // ── Terminal events that already happened ────────────────────────────────
    // Nothing above can be raced: this section is synchronous, so no event can
    // fire between the registration and the state read below. A source whose
    // `end`/`close`/`error` was emitted *before* this reader attached will never
    // emit it again, so waiting here would wait forever — the source's own
    // state settles it instead. The listeners are dropped by `settle` exactly as
    // they are for an ordinary outcome, so an early settle adds no retention.
    const prior = priorTerminalState(source);
    if (prior === null) {
      // The read is genuinely pending, so register the deadline's cancel now.
      // If the deadline fired before this reader attached, `attach` cancels
      // immediately and the settle runs synchronously — which is exactly the
      // property that keeps a late reader from waiting forever.
      detachWatch = watch?.attach((err) => {
        if (settled) return;
        settle(() => reject(err));
      });
      return;
    }
    if (prior.normal) settle(() => resolve({ bytes: owned.subarray(0, total), over: false }));
    else settle(() => reject(prior.error));
  });
}

const closeQuietly = (fh: FileHandle | null | undefined): Promise<void> =>
  fh === null || fh === undefined ? Promise.resolve() : fh.close().catch(() => undefined);

/**
 * TEST SEAM — a hold point immediately **before** the body reader attaches to a
 * request stream, taken inside the per-upload guard. It exists so a test can
 * make a client's disconnect land first and prove the reader settles from the
 * source's own terminal state instead of waiting for events that were already
 * emitted. Production never assigns it; the suite sets and clears it around
 * exactly one request. No `src/` file other than this one reads it.
 */
let beforeReadHold: (() => Promise<void>) | undefined;

/** TEST SEAM: installs or clears the pre-read hold. Production passes none. */
export function holdBodyReadsForTest(hold: (() => Promise<void>) | undefined): void {
  beforeReadHold = hold;
}

/** "Not here" is a state, not an error: every caller below decides what it means. */
async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (err) {
    // ── Only a proven missing entry is `null` ─────────────────────────────────
    // `ENOENT` says the parent was trusted and the entry is not there. Every
    // other failure — `EIO`, `EACCES`, `ENOTDIR`, an untrusted parent — says
    // *nothing* about the entry, and callers below must treat it as an error
    // rather than as proof of absence: a stage cannot be unlinked, a marker
    // cannot be released and a destination cannot be called absent on the
    // strength of a stat that failed. The errno is mapped through the same
    // sanitized table every other filesystem failure uses.
    if (errnoOf(err) !== 'ENOENT') throw asUploadError(err);
    return null;
  }
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

/**
 * A *systemic* database failure, which must never be swallowed as "one bad
 * row": better-sqlite3 raises these with a `SQLITE_*` code, and they mean the
 * journal itself is unusable rather than that one upload's evidence is. A
 * per-row filesystem or job failure carries no such code and is isolated.
 */
function isDbError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null || !('code' in err)) return false;
  const code: unknown = (err as { code: unknown }).code;
  return typeof code === 'string' && code.startsWith('SQLITE_');
}

/**
 * A job that is over: it will never publish, write or claim anything itself
 * again, so any staging file under its name that carries no identity marker
 * is evidence the journal does not own — charged and counted, never adopted.
 */
function isTerminalState(state: UploadState): boolean {
  return state === 'committed' || state === 'aborted' || state === 'expired';
}

/** A strong validator in exactly the shape `FilesService` produces. */
const etagOf = (hex: string): string => `"sha256-${hex}"`;

/** The audit metadata shape the legacy `file.uploaded` row already uses. */
const AUDIT_PLACEHOLDER_SHA = '0'.repeat(64);

interface UploadRow {
  id: string;
  project_uuid: string;
  session_id: number;
  request_id: string;
  path: string;
  bytes: number;
  received: number;
  chunk_bytes: number;
  state: UploadState;
  recovery: string | null;
  created_at: string;
  updated_at: string;
  expires_at: string;
  terminal_at: string | null;
  etag: string | null;
  stage_dev: number | null;
  stage_ino: number | null;
  expect_bytes: number | null;
  expect_sha256: string | null;
}

interface ChunkRow {
  offset_bytes: number;
  length: number;
  sha256: string;
}

/** What create and status answer with. `etag` appears only on a proven commit. */
export interface UploadView {
  readonly uploadId?: string;
  readonly received: number;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly chunkBytes: number;
  readonly state: UploadState;
  readonly expiresAt: string;
  readonly etag?: string;
  /** Present only when reconciliation could not prove the outcome. */
  readonly recovery?: 'unknown';
}

export interface CreateInput {
  readonly projectUuid: string;
  readonly sessionId: number;
  readonly path: string;
  readonly bytes: number;
  readonly requestId: string;
}

export interface ChunkInput {
  readonly projectUuid: string;
  readonly sessionId: number;
  readonly uploadId: string;
  readonly offset: number;
  /** The canonical 64-hex digest the client claims this chunk hashes to. */
  readonly sha256: string;
  readonly source: NodeJS.ReadableStream;
  /** The declared `Content-Length`, or undefined when the body is unframed. */
  readonly declaredLength?: string | string[] | undefined;
  /**
   * The M2.3 P6c1 payload-progress/cancel seam, supplied by the chunk route
   * only after it admitted this request (see `routes/uploads.ts`). The reader
   * reports payload bytes to it — the only thing that resets its inactivity
   * clock — and settles with its error when the deadline expires, which is
   * how a stalled body becomes a `timeout` through the normal error pipeline.
   * A direct service caller (the suite) passes none and gets no timers at all.
   */
  readonly bodyWatch?: ChunkBodyWatch | undefined;
}

export interface UploadsServiceOptions {
  readonly projects: ProjectsRepository;
  readonly store: ProjectStoreService;
  readonly files: FilesService;
  readonly audit: AuditService;
  readonly clock?: Clock | undefined;
  readonly db?: Database | undefined;
  /** `PANEL_UPLOAD_MAX_BYTES`. The one cap create, status and finalize report. */
  readonly uploadMaxBytes: number;
  readonly chunkBytes?: number | undefined;
  readonly log?: ((event: Record<string, unknown> & { message: string }) => void) | undefined;
  /**
   * TEST SEAMS. Each makes one step fail *as if the operation itself* failed, so a
   * test exercises the real recovery path against the real persistence rather than
   * a mock. Production passes none and no `src/` file reads them.
   */
  readonly failAfterChunkFsync?: boolean | undefined;
  readonly failAfterLink?: boolean | undefined;
  readonly failBeforeStageUnlink?: boolean | undefined;
  /**
   * TEST SEAMS — deterministic hold points, so a test can *stop* one operation at
   * an exact instant and issue competing operations against the real service,
   * real database and real staging directory while it is held. Each is awaited in
   * place, which is what makes the window reproducible without a sleep. Production
   * passes none and no `src/` file reads them.
   *
   * - `holdCreateAfterReserve`: after the row is reserved and owned, before the
   *   stage is allocated — the half-initialised window.
   * - `holdCreateBeforeReady`: after the stage is durable, just before ownership
   *   is released and READY becomes answerable.
   * - `holdFinalizeAfterIntent`: after the durable finalize intent, before the link.
   * - `holdFinalizeAfterLink`: after the link lands, before the commit result.
   */
  readonly holdCreateAfterReserve?: (() => Promise<void>) | undefined;
  readonly holdCreateBeforeReady?: (() => Promise<void>) | undefined;
  readonly holdFinalizeAfterIntent?: (() => Promise<void>) | undefined;
  readonly holdFinalizeAfterLink?: (() => Promise<void>) | undefined;
  /**
   * TEST SEAM: makes the *recovery* path's destination-directory `fsync` fail as
   * if the volume refused it, so a test can prove no audit row and no committed
   * result is written when durability cannot be established. Production passes
   * none and no `src/` file reads it.
   */
  readonly failRecoveryDestDirFsync?: boolean | undefined;
  /**
   * TEST SEAMS — make one `lstat` fail *as the volume would* (`EIO`) while the
   * staging parent stays usable, so a test can prove that an **uncertain** stat
   * is never read as "the entry is absent". Deterministic and independent of
   * file permissions, so it behaves the same for root. Production passes none
   * and no `src/` file reads them.
   *
   * - `failStageLstat`: every staging-file stat fails.
   * - `failTargetLstat`: every destination stat fails.
   */
  readonly failStageLstat?: boolean | undefined;
  readonly failTargetLstat?: boolean | undefined;
  /**
   * TEST SEAM: observes the publication-ordering syscalls of `#openJob` in the
   * exact order they complete — `file_sync`, `dir_sync`, `persist_identity`.
   *
   * The ordering *is* the durability contract of a create (file durable, then
   * directory entry, then the journal's claim), and a happy-path assertion
   * alone would not distinguish "happened in this order" from "happened to be
   * called in this order". A test that needs the third step to run before the
   * first installs this and records the sequence. Production passes none and no
   * `src/` file reads it.
   */
  readonly observeCreateSync?:
    | ((step: 'file_sync' | 'dir_sync' | 'persist_identity') => void)
    | undefined;
}

export interface CreateResult {
  readonly view: UploadView;
  /** 201 for a new job, 200 for an exact idempotent replay. */
  readonly created: boolean;
}

export interface FinalizeResult {
  readonly etag: string;
  readonly bytes: number;
}

/** What the boot sweep and the periodic sweep did. UUIDs and counts only. */
export interface SweepResult {
  readonly expired: number;
  readonly reaped: number;
  readonly reconciled: number;
  readonly quarantined: number;
  /** Stage files in a staging directory with no journal row. Never deleted. */
  readonly orphanStages: number;
  /** Terminal rows whose retained staging bytes this pass provably removed. */
  readonly reclaimedStages: number;
}

/** A reconciled row plus the `etag` — non-null only when the commit is proven. */
interface Reconciled {
  readonly row: UploadRow;
  readonly etag: string | null;
}

/**
 * One upload job, end to end.
 *
 * Every public method takes `sessionId` and resolves the row by
 * `(id, project_uuid, session_id)`: an id from another project or another
 * session is an ordinary miss and answers exactly like an id that never
 * existed, so the endpoint cannot be used to probe for someone else's upload.
 */
export class UploadsService {
  readonly #projects: ProjectsRepository;
  readonly #store: ProjectStoreService;
  readonly #files: FilesService;
  readonly #audit: AuditService;
  readonly #db: Database;
  readonly #clock: Clock;
  readonly #maxBytes: number;
  readonly #chunkBytes: number;
  readonly #log: (event: Record<string, unknown> & { message: string }) => void;
  readonly #failAfterChunkFsync: boolean;
  readonly #failAfterLink: boolean;
  readonly #failBeforeStageUnlink: boolean;
  readonly #holdCreateAfterReserve: (() => Promise<void>) | undefined;
  readonly #holdCreateBeforeReady: (() => Promise<void>) | undefined;
  readonly #holdFinalizeAfterIntent: (() => Promise<void>) | undefined;
  readonly #holdFinalizeAfterLink: (() => Promise<void>) | undefined;
  readonly #failRecoveryDestDirFsync: boolean;
  readonly #failStageLstat: boolean;
  readonly #failTargetLstat: boolean;
  readonly #observeCreateSync:
    | ((step: 'file_sync' | 'dir_sync' | 'persist_identity') => void)
    | undefined;
  /** Upload ids with an append/finalize/abort/create-stage running right now. */
  readonly #busy = new Set<string>();
  /**
   * Idempotency keys with a create currently in flight. Two identical creates
   * racing each other would both pass the replay lookup (neither has inserted
   * yet) and the loser would fail on the UNIQUE constraint as an `io_failed`.
   * Keyed admission refuses the loser with a bounded, retryable `conflict`
   * instead, and the retry after either outcome converges on the same job.
   *
   * **Acquired before the replay lookup**, so a retry that arrives while the
   * first create is still reserving a row or still allocating/fsyncing its
   * stage cannot take the replay branch and mutate a half-initialised job. It
   * is answered `conflict` — bounded and retryable — and its retry converges.
   */
  readonly #creating = new Set<string>();
  /** One sweep at a time: overlapping passes would double-count their work. */
  #sweeping = false;
  /** Periodic sweep handle; `null` until `startSweep` arms it. */
  #timer: NodeJS.Timeout | null = null;

  constructor(opts: UploadsServiceOptions) {
    this.#projects = opts.projects;
    this.#store = opts.store;
    this.#files = opts.files;
    this.#audit = opts.audit;
    this.#db = opts.db ?? getDb();
    this.#clock = opts.clock ?? systemClock;
    this.#maxBytes = opts.uploadMaxBytes;
    this.#chunkBytes = opts.chunkBytes ?? UPLOAD_CHUNK_BYTES;
    this.#log = opts.log ?? ((): void => {});
    this.#failAfterChunkFsync = opts.failAfterChunkFsync ?? false;
    this.#failAfterLink = opts.failAfterLink ?? false;
    this.#failBeforeStageUnlink = opts.failBeforeStageUnlink ?? false;
    this.#holdCreateAfterReserve = opts.holdCreateAfterReserve;
    this.#holdCreateBeforeReady = opts.holdCreateBeforeReady;
    this.#holdFinalizeAfterIntent = opts.holdFinalizeAfterIntent;
    this.#holdFinalizeAfterLink = opts.holdFinalizeAfterLink;
    this.#failRecoveryDestDirFsync = opts.failRecoveryDestDirFsync ?? false;
    this.#failStageLstat = opts.failStageLstat ?? false;
    this.#failTargetLstat = opts.failTargetLstat ?? false;
    this.#observeCreateSync = opts.observeCreateSync;
  }

  /** Uploads this process is mid-operation on. Cleared on close; state is not. */
  get busyCount(): number {
    return this.#busy.size;
  }

  // ── Per-upload single flight ────────────────────────────────────────────────
  //
  // One append/finalize/abort/create-stage at a time **per upload**, so a second
  // concurrent caller is refused rather than queued: an interleaving of two disk
  // writes on one staging file is the failure this exists to make impossible,
  // and a bounded 409 is a better answer than an unbounded queue. Different
  // uploads are not serialised against each other — they share no file and no
  // row.
  //
  // This one guard is the *only* mutual exclusion the module has. Every state
  // mutation — expiry, reconciliation, cleanup, quarantine, commit — happens
  // under it and re-reads the persisted row *inside* it, so no two of them can
  // interleave. `#locked` is non-reentrant by design; the private `#…Locked`
  // implementations below are what a caller already holding the guard uses, and
  // no public method ever nests one `#locked` inside another.
  async #locked<T>(uploadId: string, fn: () => Promise<T>): Promise<T> {
    if (this.#busy.has(uploadId)) {
      throw new UploadError('conflict');
    }
    this.#busy.add(uploadId);
    try {
      return await fn();
    } finally {
      this.#busy.delete(uploadId);
    }
  }

  /**
   * Takes the guard for an id this caller has just reserved itself, without the
   * "already busy" refusal — the caller *is* the operation. Used by create,
   * which generates the id inside its own reservation transaction and must own
   * it from the instant the row exists until the stage is durable and READY is
   * answerable. Synchronous by contract: no `await` may sit between the
   * reservation and this call, or a `status` could see the row first.
   */
  #own(uploadId: string): void {
    this.#busy.add(uploadId);
  }

  /** Releases a guard taken by {@link #own}. */
  #release(uploadId: string): void {
    this.#busy.delete(uploadId);
  }

  /** True while this process is mid-operation on the upload. */
  #isBusy(uploadId: string): boolean {
    return this.#busy.has(uploadId);
  }

  /**
   * The sweep's admission: the same guard, but a busy upload is *skipped*
   * rather than refused. The sweep is housekeeping — an upload mid-append will
   * refresh its own TTL and finish its own cleanup — and a sweep that threw on
   * a busy row would abort the whole pass, leaving the rows after it unaged.
   */
  async #tryLocked<T>(uploadId: string, fn: () => Promise<T>): Promise<T | null> {
    if (this.#busy.has(uploadId)) return null;
    this.#busy.add(uploadId);
    try {
      return await fn();
    } finally {
      this.#busy.delete(uploadId);
    }
  }

  // ── Row access ──────────────────────────────────────────────────────────────

  #row(id: string, projectUuid: string, sessionId: number): UploadRow | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM uploads WHERE id = ? AND project_uuid = ? AND session_id = ?`,
      )
      .get(id, projectUuid, sessionId) as UploadRow | undefined;
    return row ?? null;
  }

  #byRequest(projectUuid: string, sessionId: number, requestId: string): UploadRow | null {
    const row = this.#db
      .prepare(
        `SELECT * FROM uploads WHERE project_uuid = ? AND session_id = ? AND request_id = ?`,
      )
      .get(projectUuid, sessionId, requestId) as UploadRow | undefined;
    return row ?? null;
  }

  #chunks(id: string): ChunkRow[] {
    return this.#db
      .prepare(
        'SELECT offset_bytes, length, sha256 FROM upload_chunks WHERE upload_id = ? ORDER BY offset_bytes ASC',
      )
      .all(id) as ChunkRow[];
  }

  #chunkAt(id: string, offset: number): ChunkRow | null {
    const row = this.#db
      .prepare('SELECT offset_bytes, length, sha256 FROM upload_chunks WHERE upload_id = ? AND offset_bytes = ?')
      .get(id, offset) as ChunkRow | undefined;
    return row ?? null;
  }

  // ── Paths ───────────────────────────────────────────────────────────────────

  /**
   * The staging directory, created on first use and verified as a real
   * directory every time. Never a symlink, never a recursive walk, never a path
   * built from anything the client sent: `uploadStageDir` validates the uuid
   * and the upload id is validated before it is joined.
   */
  async #stageDir(projectUuid: string): Promise<string> {
    const dir = this.#store.uploadStageDir(projectUuid);
    const verified = async (): Promise<string | null> => {
      let st: Stats;
      try {
        st = await lstat(dir);
      } catch {
        return null;
      }
      // A symlinked or non-directory staging root would move every part file
      // somewhere this journal cannot vouch for, so it is refused rather than
      // followed: the upload fails instead of writing into an attacker's path.
      return st.isDirectory() && !st.isSymbolicLink() ? dir : 'refused';
    };

    const first = await verified();
    if (first === 'refused') throw new UploadError('io_failed');
    if (first !== null) return first;

    try {
      await mkdir(dir, { mode: STAGE_DIR_MODE });
    } catch (err) {
      if (errnoOf(err) !== 'EEXIST') throw new UploadError('io_failed');
    }
    const second = await verified();
    if (second === null || second === 'refused') throw new UploadError('io_failed');
    return second;
  }

  /** Validated before it is ever joined into a filename. */
  static isValidId(id: unknown): id is string {
    return typeof id === 'string' && UPLOAD_ID_PATTERN.test(id);
  }

  async #stagePath(row: Pick<UploadRow, 'id' | 'project_uuid'>): Promise<string> {
    if (!UploadsService.isValidId(row.id)) throw new UploadError('not_found');
    return join(await this.#stageDir(row.project_uuid), `${row.id}.part`);
  }

  /**
   * The one stat every decision below is allowed to make: `null` only for a
   * *proven* missing entry, an error for anything the volume would not vouch
   * for. `kind` selects which TEST SEAM may inject that failure.
   */
  async #lstatOrNull(path: string, kind: 'stage' | 'destination'): Promise<Stats | null> {
    if (kind === 'stage' ? this.#failStageLstat : this.#failTargetLstat) {
      const err = new Error('injected lstat failure') as NodeJS.ErrnoException;
      err.code = 'EIO';
      throw asUploadError(err);
    }
    return lstatOrNull(path);
  }

  // ── Views ───────────────────────────────────────────────────────────────────

  #view(row: UploadRow, includeId: boolean, etag: string | null): UploadView {
    const base = {
      received: row.received,
      bytes: row.bytes,
      maxBytes: this.#maxBytes,
      chunkBytes: row.chunk_bytes,
      state: row.state,
      expiresAt: row.expires_at,
    };
    const withEtag = etag === null ? base : { ...base, etag };
    const withRecovery = row.recovery === null ? withEtag : { ...withEtag, recovery: 'unknown' as const };
    return includeId ? { uploadId: row.id, ...withRecovery } : withRecovery;
  }

  // ── 1 · create ──────────────────────────────────────────────────────────────

  /**
   * Opens an upload job, or answers an exact retry of one that is already open.
   *
   * Admission order is the feature: the cap is judged before a row is reserved
   * and before any file exists, so an oversized declaration costs the server
   * nothing but the comparison; the project row is read before the path is
   * resolved, so an unknown uuid cannot be probed through containment; and the
   * quota check and the insert share one transaction, so "how much is already
   * reserved?" cannot be answered twice about the same two requests.
   */
  async create(input: CreateInput): Promise<CreateResult> {
    return guard(async () => {
      if (input.bytes > this.#maxBytes) throw new UploadError('too_large');

      if (this.#projects.getByUuid(input.projectUuid) === null) {
        throw new UploadError('project_not_found');
      }

      // ── Keyed create admission, acquired BEFORE the replay lookup ───────────
      // The lookup, the reservation, the stage allocation and the READY
      // publication are one critical section for one idempotency key. Taking
      // the admission first is what closes the half-initialised window: a retry
      // that arrives after the first create reserved its row but before that
      // row has a durable stage is refused `conflict` here, never sent down the
      // replay branch to mutate — or answer READY from — a job that is still
      // being set up. The retry after either outcome converges on the same job.
      const flightKey = `${input.projectUuid}\u0000${input.sessionId}\u0000${input.requestId}`;
      if (this.#creating.has(flightKey)) throw new UploadError('conflict');
      this.#creating.add(flightKey);
      try {
        // ── Idempotency: same key, same immutable metadata, or it is not a retry ──
        const replay = this.#byRequest(input.projectUuid, input.sessionId, input.requestId);
        if (replay !== null) {
          if (replay.path !== input.path || replay.bytes !== input.bytes) {
            throw new UploadError('conflict');
          }
          // Under the SAME per-upload guard every other operation uses, so the
          // expiry and the reconciliation below cannot interleave with an
          // append/finalize/abort on this job — and they re-read the persisted
          // row once inside it rather than trusting the lookup's copy. A busy
          // job answers a bounded, retryable `conflict` instead.
          return this.#locked(replay.id, async (): Promise<CreateResult> => {
            const current = this.#reload(replay.id);
            // A key whose job has passed its TTL is answered as the retired job
            // it is, not replayed into life.
            const aged = await this.#expireIfDue(current);
            // A job interrupted before its staging identity was published is
            // recovered or retired here — never replayed into a READY answer.
            const ready = await this.#readyLocked(aged);
            const reconciled = await this.#reconcileLocked(ready);
            return { view: this.#view(reconciled.row, true, reconciled.etag), created: false };
          });
        }

        return await this.#openJob(input);
      } finally {
        this.#creating.delete(flightKey);
      }
    });
  }

  /** The creating half of {@link create}: preflight, reserve, allocate the stage. */
  async #openJob(input: CreateInput): Promise<CreateResult> {
    // Path grammar, parent existence and "is anything already there", all
    // through the file service so containment has exactly one implementation.
    const target = await this.#files.uploadTarget(input.projectUuid, input.path);
    if (!target.parent) throw new UploadError('not_found');
    if (target.exists) throw new UploadError('exists');

    // The strings this job would one day audit, validated before a byte is
    // staged — the same "validate first, mutate second" ordering `FilesService`
    // uses, so a refused name never becomes half a change on disk.
    this.#audit.validateMeta({
      projectUuid: input.projectUuid,
      path: target.relative,
      bytes: input.bytes,
      sha256: AUDIT_PLACEHOLDER_SHA,
      overwrite: false,
    });

    // Same volume as the destination, decided now rather than as an EXDEV in
    // the middle of a finalize the client has been building towards for an hour.
    const workspace = await lstat(this.#store.workspaceDir(input.projectUuid));
    const stageDir = await this.#stageDir(input.projectUuid);
    if ((await lstat(stageDir)).dev !== workspace.dev) throw new UploadError('io_failed');

    const now = this.#clock.now();
    const row = this.#reserve(input, target.relative, now);

    // ── The job is owned from this instant ────────────────────────────────────
    // The reservation is synchronous (better-sqlite3) and so is this `#own`, so
    // no `status`, `append`, `abort`, `finalize` or sweep can observe the row
    // before this process owns it. Ownership is held until the stage is
    // allocated, its identity recorded and the directory fsync'd — i.e. until
    // the job is genuinely READY — so nothing can be run against a half-made
    // job, and nothing infers readiness from the row merely existing.
    this.#own(row.id);
    await this.#holdCreateAfterReserve?.();

    // The stage is allocated *after* the row commits, deliberately: a crash
    // between the two leaves a row with no bytes, which the sweep expires, and
    // never bytes with no row, which nothing could ever account for.
    let fh: FileHandle | null = null;
    let created = false;
    let stage = '';
    let identity: { dev: number; ino: number } | null = null;
    try {
      stage = await this.#stagePath(row);
      fh = await open(
        stage,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        STAGE_FILE_MODE,
      );
      created = true;
      const st = await fh.stat();
      if (!st.isFile() || st.nlink !== 1) throw new UploadError('io_failed');
      identity = { dev: st.dev, ino: st.ino };
      // ── Publication ordering (M2.3 P6c1) ────────────────────────────────────
      // Three steps, in this order, because each publishes something the next
      // one depends on — and the journal row must be the *last* of them:
      //
      //  1. `fh.sync()` — the file itself. An empty file has no data blocks,
      //     but the inode's existence and mode are metadata, and syncing the
      //     descriptor makes them durable before anything else may claim them.
      //  2. `fsyncDir` — the directory entry. Until this lands, a power cut can
      //     lose the *name* while keeping the inode, which is exactly the
      //     "bytes nobody can reach" state the sweep later has to guess about.
      //  3. persist dev/ino — the journal's claim. Only now is the identity
      //     recorded, and the invariant the recovery pass depends on holds at
      //     every instant: a row that names a dev/ino names a file whose bytes
      //     and directory entry are already durable. Before this statement the
      //     marker is NULL, and `#readyLocked` reads that NULL as "interrupted
      //     before publication" — never as a ready job.
      //
      // The old order persisted first and synced after, so a crash in between
      // left a row claiming an identity the volume had not promised: recovery
      // could find no directory entry for a "published" stage and had to fail
      // the job closed as `recovery='unknown'` rather than rebuild it. Now the
      // worst case is the conservative one — a durable stage no row claims —
      // and `#recoverOpenLocked`'s existing policy handles it: the job is
      // retired with its evidence preserved and its bytes still charged, never
      // answered READY on an identity the volume never promised.
      await fh.sync();
      this.#observeCreateSync?.('file_sync');
      await fsyncDir(stageDir);
      this.#observeCreateSync?.('dir_sync');
      this.#db
        .prepare('UPDATE uploads SET stage_dev = ?, stage_ino = ?, updated_at = ? WHERE id = ?')
        .run(st.dev, st.ino, isoFrom(now), row.id);
      this.#observeCreateSync?.('persist_identity');
      await this.#holdCreateBeforeReady?.();
    } catch (err) {
      await closeQuietly(fh);
      fh = null;
      // ── Owned-identity cleanup ──────────────────────────────────────────────
      // Only a stage this call actually created — and whose identity it
      // captured from its own descriptor — is this call's to unlink. The row is
      // dropped only when the bytes are provably gone (never created, or
      // unlinked *and* the directory fsync'd). If the unlink fails the bytes
      // are really still on the volume, so the row and its retained-storage
      // marker stay: the charge stays with the evidence, and the job is
      // **retired** rather than deleted so a retry of this key can never be
      // answered as a live, ready job.
      let provablyGone = !created;
      if (created) {
        try {
          await unlink(stage);
          await fsyncDir(stageDir);
          provablyGone = true;
        } catch {
          provablyGone = false;
        }
      }
      if (provablyGone) {
        this.#db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
      } else {
        // The marker may not have been persisted before the failure; record the
        // identity this call owns now, so the retained bytes are charged and
        // reclaimable instead of invisible.
        if (identity !== null) {
          this.#db
            .prepare('UPDATE uploads SET stage_dev = ?, stage_ino = ?, updated_at = ? WHERE id = ?')
            .run(identity.dev, identity.ino, isoFrom(this.#clock.now()), row.id);
        }
        this.#setState(this.#reload(row.id), 'aborted', isoFrom(this.#clock.now()));
      }
      throw err;
    } finally {
      this.#release(row.id);
    }
    await closeQuietly(fh);

    return { view: this.#view(this.#reload(row.id), true, null), created: true };
  }

  /**
   * The quota admission and the insert, in **one** synchronous transaction.
   *
   * Synchronous because better-sqlite3 is: no `await` between reading the
   * reservation and writing the row, so two concurrent creates cannot both be
   * admitted against the same remaining budget. The budget counts *declared*
   * bytes rather than received bytes, which is the whole point — counting what
   * has arrived would let eight parallel uploads reserve far more than the
   * volume can hold before any of them sends anything.
   */
  #reserve(input: CreateInput, relative: string, nowMs: number): UploadRow {
    const id = randomBytes(16).toString('base64url');
    const expiresAt = isoFrom(nowMs + UPLOAD_TTL_MS);
    const insert = this.#db.prepare(
      `INSERT INTO uploads (id, project_uuid, session_id, request_id, path, bytes, received,
                            chunk_bytes, state, recovery, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'open', NULL, ?, ?, ?)`,
    );
    // What this project still has reserved: its live jobs, plus any terminal
    // job whose stage file survived its cleanup — those bytes are really still
    // on the volume — plus `.part` files in the staging directory that no row
    // accounts for at all, and unowned evidence under a finished row's name
    // that its job never claimed. A budget that ignored retained evidence
    // would admit jobs the disk cannot hold.
    const project = this.#db.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(bytes), 0) AS b FROM uploads
        WHERE project_uuid = ?
          AND (state IN ('open', 'finalizing')
               OR (state IN ('committed', 'aborted', 'expired') AND stage_ino IS NOT NULL))`,
    );
    const global = this.#db.prepare(
      `SELECT COUNT(*) AS c, COALESCE(SUM(bytes), 0) AS b FROM uploads
        WHERE state IN ('open', 'finalizing')
           OR (state IN ('committed', 'aborted', 'expired') AND stage_ino IS NOT NULL)`,
    );
    const readBack = this.#db.prepare('SELECT * FROM uploads WHERE id = ?');

    return this.#db.transaction((): UploadRow => {
      const p = project.get(input.projectUuid) as { c: number; b: number };
      const g = global.get() as { c: number; b: number };
      // Fail-closed global orphan accounting: an unreadable or unmeasurable
      // staging directory anywhere on the volume throws here (inside the
      // transaction, before the insert), refusing admission rather than
      // pretending the space is free. Orphans in *any* project are charged to
      // the global budget; only this project's own orphans are charged to its
      // per-project budget.
      const orphans = this.#orphanInventory();
      const local = orphans.perProject.get(input.projectUuid) ?? { count: 0, bytes: 0 };
      if (p.c + local.count >= MAX_OPEN_PER_PROJECT) throw new UploadError('conflict');
      if (g.c + orphans.global.count >= MAX_OPEN_GLOBAL) throw new UploadError('conflict');
      if (p.b + local.bytes + input.bytes > RESERVED_BYTES_PER_PROJECT * this.#maxBytes) {
        throw new UploadError('conflict');
      }
      if (g.b + orphans.global.bytes + input.bytes > RESERVED_BYTES_GLOBAL * this.#maxBytes) {
        throw new UploadError('conflict');
      }
      try {
        insert.run(
          id,
          input.projectUuid,
          input.sessionId,
          input.requestId,
          relative,
          input.bytes,
          this.#chunkBytes,
          isoFrom(nowMs),
          isoFrom(nowMs),
          expiresAt,
        );
      } catch (err) {
        // A constraint the keyed admission above did not prevent (a duplicated
        // request id in flight, a foreign UNIQUE) is a bounded, retryable
        // refusal — never the raw SQLite message the route would turn into a
        // 507 the client cannot act on.
        if (typeof err === 'object' && err !== null && 'code' in err) {
          const code: unknown = (err as { code: unknown }).code;
          if (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT')) {
            throw new UploadError('conflict');
          }
        }
        throw err;
      }
      return readBack.get(id) as UploadRow;
    })();
  }

  /**
   * Orphan staging bytes across **every** project root, computed synchronously
   * because {@link #reserve} must see them inside its own transaction.
   *
   * ── Why global ──────────────────────────────────────────────────────────────
   * The previous shape counted only the *creating* project's `.part` files, so
   * an orphan in project A vanished from the global budget the instant a job in
   * project B asked for admission. A volume's bytes do not care which project
   * directory they sit in, so the global ceiling is judged against every
   * project's orphans at once, while the per-project ceiling still sees only
   * its own.
   *
   * ── Fail-closed, not fail-open ──────────────────────────────────────────────
   * {@link ProjectStoreService.uploadStagingInventory} distinguishes a provable
   * zero (an absent staging directory) from an uncertain one (an unreadable or
   * non-directory staging root, an unstatable entry, an unexpected non-regular
   * name). An uncertain inventory **throws**, and the throw happens inside the
   * reservation transaction before any insert, so admission is refused rather
   * than silently granted against storage this process cannot measure. No
   * entry is ever followed, recursed into, or deleted.
   *
   * An entry is an *orphan* when no journal row claims it — a `.part` whose
   * id has no row, a finished row that never published an identity for the
   * file sitting under its name, or any unexpected regular file that is
   * nonetheless holding bytes in the trusted staging area. All are charged by
   * their real `lstat` size; only a `.part` whose id has no row at all also
   * consumes one count slot, because an unnamed stray file is storage to
   * account for, not a job to admit — and a retired job's evidence is storage
   * too, but it is not a job either.
   */
  #orphanInventory(): {
    global: { count: number; bytes: number };
    perProject: Map<string, { count: number; bytes: number }>;
  } {
    const inventory: ProjectStagingInventory[] = this.#store.uploadStagingInventory();
    const rowOf = this.#db.prepare('SELECT state, stage_ino, bytes FROM uploads WHERE id = ?');
    const perProject = new Map<string, { count: number; bytes: number }>();
    const global = { count: 0, bytes: 0 };
    for (const project of inventory) {
      const charge = { count: 0, bytes: 0 };
      for (const entry of project.entries) {
        if (entry.uploadId === null) {
          // An unexpected regular file: nothing in the journal can account for
          // it, so its real bytes are always charged (but no job count slot).
          charge.bytes += entry.bytes;
          continue;
        }
        const row = rowOf.get(entry.uploadId) as
          | { state: UploadState; stage_ino: number | null; bytes: number }
          | undefined;
        if (row === undefined) {
          // A true orphan `.part`: charged by real size, one count slot.
          charge.bytes += entry.bytes;
          charge.count += 1;
          continue;
        }
        const terminal = isTerminalState(row.state);
        if (terminal && row.stage_ino === null) {
          // Unowned evidence: a finished job whose stage never got an identity
          // marker, so nothing in the journal claims the file now sitting
          // under its name. The bytes are really on the volume — charged by
          // real size, conservatively, exactly like a row-less `.part`. No job
          // slot is taken: the journal already knows that job is over, it is
          // the storage that is unaccounted for.
          charge.bytes += entry.bytes;
          continue;
        }
        // Claimed. A retained (terminal, stage still on disk) row may be holding
        // more bytes than it declared; charge only that excess, since the
        // reservation query already charged the declared figure.
        if (terminal && entry.bytes > row.bytes) charge.bytes += entry.bytes - row.bytes;
      }
      perProject.set(project.projectUuid, charge);
      global.count += charge.count;
      global.bytes += charge.bytes;
    }
    return { global, perProject };
  }

  // ── 3 · status ──────────────────────────────────────────────────────────────

  async status(input: { projectUuid: string; sessionId: number; uploadId: string }): Promise<UploadView> {
    return guard(async () => {
      const row = this.#require(input.projectUuid, input.sessionId, input.uploadId);
      // A status that arrives while this process is mid-operation on the upload
      // answers from the journal alone and **mutates nothing**: it may not
      // expire, reclaim, reconcile or advertise a result that cleanup has not
      // proven, because reconciling against a staging file an append is writing
      // would be a race dressed up as a read. The busy test and the guard
      // acquisition below are one synchronous step — no `await` sits between
      // them — so "idle" cannot become "busy" in the gap. The one thing a busy
      // snapshot may still claim is a commit whose cleanup is already proven:
      // `stage_ino` cleared means the staging link is gone.
      if (this.#isBusy(input.uploadId)) {
        const etag = row.state === 'committed' && row.etag !== null && row.stage_ino === null ? row.etag : null;
        return this.#view(row, false, etag);
      }
      // Under the SAME per-upload guard every mutation uses, re-reading the
      // persisted row once inside it — that is what makes this mutual exclusion
      // rather than a one-off check.
      return this.#locked(input.uploadId, async (): Promise<UploadView> => {
        const current = this.#require(input.projectUuid, input.sessionId, input.uploadId);
        const aged = await this.#expireIfDue(current);
        const ready = await this.#readyLocked(aged);
        const { row: reconciled, etag } = await this.#reconcileLocked(ready);
        return this.#view(reconciled, false, etag);
      });
    });
  }

  /**
   * The refusal bound for the *next* chunk, judged before any body byte is
   * read: what this upload may still accept, or `null` when the question does
   * not apply and the ordinary state machine should answer instead.
   *
   * ── Ownership is resolved here, not inferred ────────────────────────────────
   * The lookup is by `(id, project_uuid, session_id)` — the *same* triple
   * `appendChunk` resolves — so a job belonging to another session, another
   * project, or that never existed is an ordinary `not_found` here exactly as
   * it is there. The previous shape selected by `(id, project)` alone and ran
   * before the session check, which turned a 413-vs-404 difference into an
   * existence/size oracle any session could probe. Now the route calls this
   * only *after* `requireFullSession` has admitted a full session, and this
   * method re-resolves ownership itself: an unauthorized caller learns nothing
   * it could not learn from an id that never existed.
   *
   * `null` means "not a remaining-allowance question" — the job is no longer
   * `open`, or the offset is a forward gap (`conflict`) or a replay of an
   * acknowledged chunk (whose exact length the ledger answers, not a bound).
   * The route treats `null` as "decline to bound" and lets `appendChunk` answer.
   */
  chunkAdmission(input: {
    projectUuid: string;
    sessionId: number;
    uploadId: string;
    /** `?offset=`, as the route parsed it; `null` when absent or malformed. */
    offset?: number | null;
  }): { allowed: number | null } {
    if (!UploadsService.isValidId(input.uploadId)) throw new UploadError('not_found');
    const row = this.#db
      .prepare(
        'SELECT state, bytes, received FROM uploads WHERE id = ? AND project_uuid = ? AND session_id = ?',
      )
      .get(input.uploadId, input.projectUuid, input.sessionId) as
      | { state: UploadState; bytes: number; received: number }
      | undefined;
    // Unknown id, another project, or another session: one answer. The route
    // turns this into the ordinary 404 and never reveals the difference.
    if (row === undefined) throw new UploadError('not_found');
    if (row.state !== 'open') return { allowed: null };
    if (input.offset !== null && input.offset !== undefined) {
      // A replay is answered from the ledger by exact length, and a gap is a
      // `conflict` the append decides — neither is a "remaining allowance"
      // question, so neither is answered here.
      if (input.offset < row.received) return { allowed: null };
      if (input.offset > row.received) return { allowed: null };
    }
    return { allowed: Math.min(this.#chunkBytes, Math.max(0, row.bytes - row.received)) };
  }

  /**
   * Foreground TTL. An open job whose deadline has passed is retired by the
   * first operation that touches it — not only by the periodic sweep, which is
   * best-effort housekeeping and may not have run for hours. Expiry never
   * refreshes the deadline it expired on, and the stage unlink is decided on
   * the recorded inode like every other unlink.
   */
  async #expireIfDue(row: UploadRow): Promise<UploadRow> {
    if (row.state !== 'open') return row;
    if (row.expires_at > isoFrom(this.#clock.now())) return row;
    const terminal = isoFrom(this.#clock.now());
    const closed = this.#setState(row, 'expired', terminal);
    await this.#reclaimStage(closed);
    return closed;
  }

  /**
   * Public entry point: takes the per-upload guard and then does the real work.
   *
   * Internal callers that already hold the guard use {@link #reconcileLocked}
   * directly — the guard is deliberately not reentrant, so a public method must
   * never be called from inside an operation that already owns the upload.
   */
  async reconcile(row: UploadRow): Promise<Reconciled> {
    return this.#locked(row.id, () => this.#reconcileLocked(this.#reload(row.id)));
  }

  /**
   * Brings the journal and the disk back into agreement, **before** anything is
   * claimed from either. The caller MUST hold the per-upload guard; every read
   * below is of the persisted row or of the disk, under it.
   *
   * The proof that a destination belongs to this journal is the device+inode
   * pair recorded at the finalize intent: `link(2)` gives the destination the
   * *same* inode as the staging file, so an equality of the two numbers is a
   * statement about identity, not about appearance. A hash is never used to
   * *establish* ownership — equal bytes at the destination prove nothing about
   * which file put them there — but once identity is established the hash is
   * what proves the bytes are still the bytes the intent promised.
   *
   * Five answers, and the difference between them is the whole recovery
   * protocol:
   *
   * - **not committed** — no destination exists and the retained staging
   *   anchor is still the recorded inode, still private (`nlink === 1`), and
   *   still holds exactly what the durable intent promised. The exclusive link
   *   never happened, so the upload goes back to `open` and can be finalized
   *   again. Anything short of that proof — an extra name, a truncation, a
   *   tampered byte, a replacement inode — fails closed instead.
   * - **committed** — a destination exists carrying the recorded inode, the
   *   staging anchor is intact, and the destination still holds the exact
   *   bytes the intent promised, read through a descriptor whose own `fstat`
   *   was matched against the recorded identity. The destination directory is
   *   fsync'd again, and only then is the commit result written exactly once
   *   and the owned staging link retired.
   * - **cleanup pending** — committed, but the staging link is still there, so
   *   the destination has two names and a download would refuse it. The unlink
   *   is retried here; until it succeeds no `etag` is reported.
   * - **unknown** — the destination is missing *and* the stage is missing or no
   *   longer the inode this journal recorded, or the destination is some other
   *   file entirely, or it carried equal words but not the promised bytes, or
   *   the stage anchor was already unlinked. Nothing is deleted and nothing is
   *   claimed: `recovery` is set to `unknown`, the evidence stays on disk, and
   *   every route that would advance the state machine refuses from then on.
   * - **unreachable** — the staging directory itself cannot be inspected for
   *   this one project (a file where a directory should be, an unreadable
   *   volume). Same refusal as `unknown`, but raised per row so one project's
   *   broken staging cannot stop boot recovery of every other project's
   *   interrupted finalize.
   */
  async #reconcileLocked(row: UploadRow): Promise<Reconciled> {
    if (row.state === 'committed') return this.#finishCleanup(row);
    if (row.state !== 'finalizing') return { row, etag: null };
    if (row.recovery === 'unknown') return { row, etag: null };

    let target: string;
    try {
      if (this.#projects.getByUuid(row.project_uuid) === null) throw new UploadError('project_not_found');
      target = (await this.#files.uploadTarget(row.project_uuid, row.path)).absolute;
    } catch {
      // Containment no longer resolves this path, or the project is gone. Either
      // way there is no destination this process can vouch for.
      return { row: this.#quarantine(row, 'target_unresolvable'), etag: null };
    }

    let stage: string;
    try {
      stage = await this.#stagePath(row);
    } catch {
      return { row: this.#quarantine(row, 'stage_unreachable'), etag: null };
    }
    let stageStat: Stats | null;
    let destStat: Stats | null;
    try {
      stageStat = await this.#lstatOrNull(stage, 'stage');
      destStat = await this.#lstatOrNull(target, 'destination');
    } catch (err) {
      // ── An uncertain stat is not an absent entry ───────────────────────────
      // `EIO`/`EACCES`/`ENOTDIR` on either side proves nothing: the row is left
      // exactly as it was — never reset to `open`, never committed, never
      // audited — with its evidence on disk for the next pass. The log carries
      // ids and an errno, never a path.
      this.#log({
        message: 'upload recovery could not inspect the staging filesystem',
        uploadId: row.id,
        projectUuid: row.project_uuid,
        errno: errnoOf(err) ?? 'unknown',
      });
      return { row: this.#reload(row.id), etag: null };
    }

    if (destStat === null) {
      // ── Uncommitted recovery: the link never landed ──────────────────────────
      // Reopening is only safe while the retained staging anchor is still this
      // journal's own *private* file and still holds exactly what the durable
      // intent promised. The intent always covers completed bytes, so its size
      // and digest are re-verified against the bytes actually on disk before the
      // job is allowed to be finalized again. A missing or truncated stage, an
      // extra hardlink, a tampered byte or a replacement inode all fail closed
      // with their evidence intact — never an optimistic reopen.
      if (stageStat === null || !this.#isTrustedStage(row, stageStat)) {
        return { row: this.#quarantine(row, 'link_never_landed'), etag: null };
      }
      if (stageStat.nlink !== 1) {
        return { row: this.#quarantine(row, 'stage_extra_link'), etag: null };
      }
      if (row.expect_bytes === null || row.expect_sha256 === null) {
        return { row: this.#quarantine(row, 'intent_missing'), etag: null };
      }
      if (stageStat.size !== row.expect_bytes) {
        return { row: this.#quarantine(row, 'stage_size_unproven'), etag: null };
      }
      if ((await this.#hashRegionOwned(row, stage, 0, row.expect_bytes)) !== row.expect_sha256) {
        return { row: this.#quarantine(row, 'stage_content_unproven'), etag: null };
      }
      return { row: this.#setState(row, 'open', null), etag: null };
    }

    // The destination exists. Committing it needs *both* halves of the proof:
    // the retained staging anchor — this journal's own file, still the recorded
    // inode — and a destination that carries that inode and still holds
    // exactly the bytes the intent promised, with no third name anywhere on
    // the inode. A missing anchor, a foreign identity, hostile bytes or an
    // extra link is an outcome nobody can prove, and an unprovable outcome
    // stays quarantined with its evidence instead of being adopted.
    if (stageStat === null || !this.#isTrustedStage(row, stageStat)) {
      return { row: this.#quarantine(row, 'stage_anchor_untrusted'), etag: null };
    }
    if (destStat.dev !== row.stage_dev || destStat.ino !== row.stage_ino) {
      return { row: this.#quarantine(row, 'destination_not_ours'), etag: null };
    }
    if (!(await this.#provenDestination(row, target, destStat))) {
      return { row: this.#quarantine(row, 'destination_content_unproven'), etag: null };
    }

    // ── Durability before the database, once more ─────────────────────────────
    // `linkExclusive`'s own directory fsync belongs to the process that made the
    // link and does not cover a crash between the link and that fsync. A
    // recovery that wrote its commit result before the destination name was
    // durable would be a promise the volume cannot keep, so the directory is
    // fsync'd here, *before* the audit row and the committed result, and a
    // failure leaves the row `finalizing` with its evidence intact for the next
    // pass rather than claiming a success the disk has not proved.
    try {
      if (this.#failRecoveryDestDirFsync) throw new UploadError('io_failed');
      await fsyncDir(dirname(target));
    } catch (err) {
      this.#log({
        message: 'upload recovery could not make the destination durable',
        uploadId: row.id,
        projectUuid: row.project_uuid,
        errno: errnoOf(err) ?? 'unknown',
      });
      return { row: this.#reload(row.id), etag: null };
    }

    this.#commitResult(row);
    const committed = this.#require(row.project_uuid, row.session_id, row.id);
    return this.#finishCleanup(committed);
  }

  /** The staging file is the file this journal recorded: same inode, regular, alone. */
  #isTrustedStage(row: UploadRow, stageStat: Stats | null): boolean {
    if (stageStat === null || row.stage_dev === null || row.stage_ino === null) return false;
    if (!stageStat.isFile()) return false;
    return stageStat.dev === row.stage_dev && stageStat.ino === row.stage_ino;
  }

  // ── Interrupted initialization is never an ordinary open job ────────────────

  /**
   * `#reserve` persists `state='open'` *before* a stage exists, so a process
   * that dies inside {@link #openJob} leaves a row that says "open" while
   * holding no staging identity at all. Those locks are memory-only, so after a
   * restart nothing stops a replay, a status or an append from answering that
   * row as a ready job it cannot be. This is the one guard that does stop it:
   * the **same per-upload guard**, a re-read of the durable row inside it, and a
   * readiness check on the durable evidence — never on the row merely existing.
   *
   * A row that already carries its identity is READY by construction: the
   * identity is written only after the stage was created exclusively, fsync'd
   * and named durably, and it is never cleared while the job is open. A row
   * without it runs the recovery policy below and is refused unless that policy
   * re-established ownership.
   */
  async #readyLocked(row: UploadRow): Promise<UploadRow> {
    if (row.state !== 'open') return row;
    if (row.stage_dev !== null && row.stage_ino !== null) return row;
    return (await this.#recoverOpenLocked(row)) ?? this.#reload(row.id);
  }

  /**
   * ── The minimal safe policy for an interrupted `open` job ──────────────────
   *
   * **Recover only by re-creating, exclusively, a stage this process owns and
   * publishes durably in the same order create does.** Never adopt a `.part`
   * file by name or by hash: one whose identity was never recorded cannot be
   * proven to belong to this journal, so it is left on disk and stays charged as
   * an orphan. Never overwrite a destination, never zero-fill a prefix the
   * client was told was durable, never answer a job that cannot accept its
   * first chunk.
   *
   * - `received > 0` (or a ledger row without it) — acknowledged bytes exist and
   *   their stage identity does not. Nothing can be proven, so the job is
   *   **retired**: refused, with its accounting honest and a new `requestId`
   *   required.
   * - stage already present but unowned — retired, evidence preserved.
   * - stage absent and `received === 0` — the only recoverable case: re-create
   *   it with `O_CREAT|O_EXCL`, record the identity it really has, fsync the
   *   file and the directory, and only then answer READY.
   *
   * Terminal, never "open": a retired job answers the ordinary terminal view
   * (`aborted`) to a replay or a status, and `conflict` to an append — so a
   * client is never told to resume something that cannot be resumed.
   */
  async #recoverOpenLocked(row: UploadRow): Promise<UploadRow | null> {
    if (row.state !== 'open') return null;
    if (row.received !== 0) {
      return this.#retireIncomplete(row, 'acknowledged_prefix_without_identity');
    }
    if (this.#chunks(row.id).length !== 0) {
      return this.#retireIncomplete(row, 'ledger_without_identity');
    }
    let stage: string;
    let stageDir: string;
    try {
      stage = await this.#stagePath(row);
      stageDir = await this.#stageDir(row.project_uuid);
    } catch {
      return this.#retireIncomplete(row, 'stage_unreachable');
    }
    const existing = await this.#lstatOrNull(stage, 'stage').catch(() => undefined);
    if (existing === undefined) return this.#retireIncomplete(row, 'stage_unstatable');
    if (existing !== null) return this.#retireIncomplete(row, 'stage_unowned');

    let fh: FileHandle | null = null;
    let owned = false;
    try {
      fh = await open(
        stage,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        STAGE_FILE_MODE,
      );
      owned = true; // this call made the name, so only this call may remove it
      const created = await fh.stat();
      if (!created.isFile() || created.nlink !== 1) throw new UploadError('io_failed');
      await fh.sync();
      await fsyncDir(stageDir);
      // Publication last, exactly as `#openJob` does it: a row that names an
      // inode the volume has already made durable can never promise bytes the
      // disk does not have.
      this.#db
        .prepare('UPDATE uploads SET stage_dev = ?, stage_ino = ?, updated_at = ? WHERE id = ?')
        .run(created.dev, created.ino, isoFrom(this.#clock.now()), row.id);
      return this.#reload(row.id);
    } catch {
      await closeQuietly(fh);
      fh = null;
      // Only a name this call really created is this call's to remove — never
      // one that merely appeared under it — and the removal is fsync'd; a
      // failure leaves an orphan every later pass charges rather than a name
      // this journal would claim without proof.
      if (owned) {
        try {
          await unlink(stage);
          await fsyncDir(stageDir);
        } catch {
          /* nothing here may be claimed: the evidence stays and stays charged */
        }
      }
      return this.#retireIncomplete(row, 'stage_recreation_failed');
    } finally {
      await closeQuietly(fh);
    }
  }

  /** Fails an interrupted job closed, as a terminal job, with its evidence intact. */
  #retireIncomplete(row: UploadRow, reason: string): null {
    this.#setState(row, 'aborted', isoFrom(this.#clock.now()));
    this.#log({
      message: 'upload job retired: its initialization was interrupted',
      uploadId: row.id,
      projectUuid: row.project_uuid,
      reason,
    });
    return null;
  }

  /**
   * The destination still holds what the intent promised: a regular file on the
   * recorded inode, exactly `expect_bytes` long, with the stage as its only
   * other name (`nlink === 2` — stage plus destination, nothing else), hashing
   * to the recorded whole-file digest.
   *
   * The bytes are read through a descriptor whose own `fstat` was matched
   * against the recorded device+inode — {@link #hashRegionOwned} — so the hash
   * is never produced from a replacement that appeared at the path after this
   * check. Identity is never inferred from digest equality.
   */
  async #provenDestination(row: UploadRow, target: string, destStat: Stats): Promise<boolean> {
    if (row.expect_bytes === null || row.expect_sha256 === null) return false;
    if (!destStat.isFile()) return false;
    if (destStat.size !== row.expect_bytes) return false;
    if (destStat.nlink !== 2) return false;
    return (await this.#hashRegionOwned(row, target, 0, row.expect_bytes)) === row.expect_sha256;
  }

  // ── Row helpers ─────────────────────────────────────────────────────────────

  /**
   * Ownership resolution. A malformed id, an unknown id, an id from another
   * project and an id from another session are one answer — 404, the panel's
   * ordinary "no such thing" — so the endpoint cannot be used to enumerate or
   * to confirm that someone else's upload exists.
   */
  #require(projectUuid: string, sessionId: number, uploadId: string): UploadRow {
    if (!UploadsService.isValidId(uploadId)) throw new UploadError('not_found');
    const row = this.#row(uploadId, projectUuid, sessionId);
    if (row === null) throw new UploadError('not_found');
    return row;
  }

  #reload(id: string): UploadRow {
    const row = this.#db.prepare('SELECT * FROM uploads WHERE id = ?').get(id) as UploadRow | undefined;
    if (row === undefined) throw new UploadError('not_found');
    return row;
  }

  #setState(row: UploadRow, state: UploadState, terminalAt: string | null): UploadRow {
    this.#db
      .prepare('UPDATE uploads SET state = ?, terminal_at = ?, updated_at = ?, recovery = NULL WHERE id = ?')
      .run(state, terminalAt, isoFrom(this.#clock.now()), row.id);
    return this.#reload(row.id);
  }

  /**
   * Fails this upload closed and keeps every byte of its evidence.
   *
   * Nothing is unlinked, nothing is deleted and the process keeps running: an
   * upload whose outcome cannot be proven is precisely the thing an operator
   * has to be able to inspect afterwards, and a boot that found one must still
   * start. The log line names the upload id and the project uuid and nothing
   * else — never a path, never the data root.
   */
  #quarantine(row: UploadRow, reason: string): UploadRow {
    if (row.recovery !== null) return row;
    this.#db
      .prepare('UPDATE uploads SET recovery = ?, updated_at = ? WHERE id = ?')
      .run('unknown', isoFrom(this.#clock.now()), row.id);
    this.#log({
      message: 'upload finalization could not be proven',
      uploadId: row.id,
      projectUuid: row.project_uuid,
      reason,
    });
    return this.#reload(row.id);
  }

  /**
   * The exactly-once half of the commit: one `file.uploaded` row and the
   * committed result, inside ONE transaction on the SAME connection.
   *
   * `AuditService` was constructed with this very `Database` (`auth-runtime.ts`
   * passes the one `initDb` opened), so its own `db.transaction` nests as a
   * SAVEPOINT instead of becoming a second connection's second commit — which is
   * what makes "the audit row and the committed result exist together or not at
   * all" a property of the database rather than a hope about timing. The
   * `state = 'finalizing'` guard is what stops a replayed finalize from writing
   * a second audit row for one file.
   */
  #commitResult(row: UploadRow): void {
    const now = isoFrom(this.#clock.now());
    const meta = {
      projectUuid: row.project_uuid,
      path: row.path,
      bytes: row.bytes,
      sha256: row.expect_sha256 ?? AUDIT_PLACEHOLDER_SHA,
      overwrite: false,
    };
    this.#db.transaction((): void => {
      const current = this.#db
        .prepare('SELECT state FROM uploads WHERE id = ?')
        .get(row.id) as { state: string } | undefined;
      if (current === undefined || current.state !== 'finalizing') return;
      this.#audit.write({ event: AuditEvent.FileUploaded, outcome: 'success', meta });
      this.#db
        .prepare(
          `UPDATE uploads SET state = 'committed', etag = ?, terminal_at = ?, updated_at = ?, recovery = NULL
            WHERE id = ? AND state = 'finalizing'`,
        )
        .run(etagOf(row.expect_sha256 ?? AUDIT_PLACEHOLDER_SHA), now, now, row.id);
    })();
  }

  /**
   * Retires the owned staging link, and reports the commit as proven only once
   * the destination has one name again.
   *
   * A hardlinked file is refused by the download route by design, so "committed"
   * while the staging link still exists would be a claim the rest of the panel
   * cannot honour. The unlink is decided on the recorded inode: a staging file
   * that no longer matches it is left exactly where it is, because deleting it
   * would mean deleting somebody else's file on the strength of a matching name.
   */
  async #finishCleanup(row: UploadRow): Promise<Reconciled> {
    if (row.state !== 'committed' || row.etag === null) return { row, etag: null };
    if (row.stage_dev === null || row.stage_ino === null) return { row, etag: row.etag };

    const stage = await this.#stagePath(row);
    let stageStat: Stats | null;
    try {
      stageStat = await this.#lstatOrNull(stage, 'stage');
    } catch (err) {
      // An uncertain stat is not a proven absence: no unlink, no marker release,
      // no etag — the charge and the evidence stay until a stat really proves
      // the name is gone.
      this.#log({
        message: 'committed upload staging cleanup could not inspect the staging filesystem',
        uploadId: row.id,
        projectUuid: row.project_uuid,
        errno: errnoOf(err) ?? 'unknown',
      });
      return { row, etag: null };
    }
    if (stageStat === null) {
      // ── Already absent ──────────────────────────────────────────────────────
      // A prior unlink may have removed the name but crashed before its
      // directory fsync landed. Clearing the retained marker now would release
      // the quota charge on a removal the volume may not have made durable, so
      // the staging directory is fsync'd *first*: only once that succeeds is
      // the evidence provably gone and the marker cleared.
      try {
        await fsyncDir(await this.#stageDir(row.project_uuid));
      } catch (err) {
        this.#log({
          message: 'committed upload staging cleanup could not make the directory durable',
          uploadId: row.id,
          projectUuid: row.project_uuid,
          errno: errnoOf(err) ?? 'unknown',
        });
        return { row, etag: null };
      }
      this.#clearStageMarker(row);
      return { row: this.#reload(row.id), etag: row.etag };
    }
    if (stageStat.dev !== row.stage_dev || stageStat.ino !== row.stage_ino) {
      this.#log({
        message: 'committed upload kept a staging file it does not own',
        uploadId: row.id,
        projectUuid: row.project_uuid,
      });
      return { row, etag: null };
    }
    if (stageStat.nlink > 2) {
      // Stage plus destination is two names for one inode. A third means the
      // promoted file is aliased somewhere this journal does not know about,
      // and the download route would refuse it — so no `etag` is claimed for a
      // commit whose cleanliness cannot be proven.
      this.#log({
        message: 'committed upload kept a staging file with an unexpected extra link',
        uploadId: row.id,
        projectUuid: row.project_uuid,
      });
      return { row, etag: null };
    }
    try {
      await unlink(stage);
      await fsyncDir(await this.#stageDir(row.project_uuid));
    } catch (err) {
      this.#log({
        message: 'committed upload staging cleanup failed',
        uploadId: row.id,
        projectUuid: row.project_uuid,
        errno: errnoOf(err) ?? 'unknown',
      });
      return { row, etag: null };
    }
    this.#clearStageMarker(row);
    return { row: this.#reload(row.id), etag: row.etag };
  }

  /**
   * The retained-storage marker: `stage_dev`/`stage_ino` on a terminal row say
   * "this job's bytes may still be on the volume". Clearing it is what releases
   * the quota charge, and it happens only after a verified unlink of the inode
   * this journal recorded — or after the staging name is found already gone.
   */
  #clearStageMarker(row: UploadRow): void {
    this.#db
      .prepare('UPDATE uploads SET stage_dev = NULL, stage_ino = NULL, updated_at = ? WHERE id = ?')
      .run(isoFrom(this.#clock.now()), row.id);
  }

  /**
   * Retires a terminal (expired | aborted) row's staging bytes: decided on the
   * recorded inode, retried by the sweep, and clearing the retained-storage
   * marker only once the name is really gone. Returns whether the evidence was
   * cleaned, so the sweep can count what it reclaimed.
   */
  async #reclaimStage(row: UploadRow): Promise<boolean> {
    if (row.stage_dev === null || row.stage_ino === null) return false;
    let stage: string;
    try {
      stage = await this.#stagePath(row);
    } catch {
      return false;
    }
    const st = await this.#lstatOrNull(stage, 'stage').catch((err: unknown) => {
      // Uncertain, therefore not absent: the terminal row keeps its
      // retained-storage marker and its charge, and the retry happens later.
      this.#log({
        message: 'terminal upload staging cleanup could not inspect the staging filesystem',
        uploadId: row.id,
        projectUuid: row.project_uuid,
        errno: errnoOf(err) ?? 'unknown',
      });
      return undefined;
    });
    if (st === undefined) return false;
    if (st === null) {
      // Already gone — but a prior unlink that crashed before its directory
      // fsync would leave the removal non-durable, so the directory is fsync'd
      // before the retained marker is cleared. A failure here keeps the charge
      // and the evidence rather than releasing storage the volume may not have
      // actually freed.
      try {
        await fsyncDir(await this.#stageDir(row.project_uuid));
      } catch (err) {
        this.#log({
          message: 'terminal upload staging cleanup could not make the directory durable',
          uploadId: row.id,
          projectUuid: row.project_uuid,
          errno: errnoOf(err) ?? 'unknown',
        });
        return false;
      }
      this.#clearStageMarker(row);
      return true;
    }
    if (st.dev !== row.stage_dev || st.ino !== row.stage_ino) {
      // Somebody else's file sits on our staging name: it is not ours to
      // unlink, and the charge stays exactly as conservative as the evidence.
      this.#log({
        message: 'terminal upload kept a staging file it does not own',
        uploadId: row.id,
        projectUuid: row.project_uuid,
      });
      return false;
    }
    try {
      await unlink(stage);
      await fsyncDir(await this.#stageDir(row.project_uuid));
    } catch (err) {
      this.#log({
        message: 'terminal upload staging cleanup failed',
        uploadId: row.id,
        projectUuid: row.project_uuid,
        errno: errnoOf(err) ?? 'unknown',
      });
      return false;
    }
    this.#clearStageMarker(row);
    return true;
  }

  // ── 2 · append a chunk ─────────────────────────────────────────────────────

  /**
   * A declared `Content-Length`, judged as digits. `undefined` (an unframed body)
   * is a legitimate answer: the bound is then policed by the read itself, which
   * stops one byte past the allowance and refuses.
   */
  #declaredLength(value: string | string[] | undefined): number | null {
    if (value === undefined) return null;
    const raw = Array.isArray(value) ? (value[0] ?? '') : value;
    if (!/^\d+$/.test(raw)) throw new UploadError('bad_request');
    const n = Number(raw);
    if (!Number.isSafeInteger(n)) throw new UploadError('bad_request');
    return n;
  }

  /**
   * Reads a stream into one buffer, stopping one byte past `limit` and reporting
   * that it did. Bounded by construction: the caller's `limit` is the ceiling, so
   * a hostile body can never make this retain more than `limit + 1` bytes.
   *
   * Event-based rather than `for await`: the overflow path *pauses* the source
   * (never destroys it — the socket may still carry bytes that belong to the
   * connection, not to this upload), and a source that dies mid-body rejects so
   * the caller fails closed instead of mistaking a truncated body for a short
   * one. The `error` listener stays attached after settling, because a stream
   * that emits `error` with no listener takes the process down.
   *
   * The optional `watch` is this request's payload-progress/cancel seam (M2.3
   * P6c1): every payload byte resets its inactivity clock, and its deadline
   * cancels this read with a `BodyTimeoutError` — which `asUploadError` maps
   * to `timeout`. It is threaded from `ChunkInput`, so only the chunk route —
   * which grants it after admission — can give a read one.
   */
  async #readChunk(
    source: NodeJS.ReadableStream,
    limit: number,
    watch?: ChunkBodyWatch | undefined,
  ): Promise<{ bytes: Buffer; over: boolean }> {
    await beforeReadHold?.();
    return readBoundedChunk(source, limit, undefined, watch);
  }

  /**
   * Re-hashes the on-disk region `[offset, offset+length)` of `path`, **but only
   * after the descriptor itself has been proved to be this journal's file**.
   *
   * `O_NOFOLLOW` refuses a symlinked final component, and the identity check is
   * made on the `fstat` of the *opened descriptor* — never on a second `lstat`
   * of the path, which a concurrent actor could have swapped in between. A path
   * that now names some other inode answers `null`, so a digest is never
   * produced from a file the journal does not own, and digest equality alone is
   * never treated as identity. A short read answers `null` too, so a truncated
   * region is a mismatch rather than a success.
   */
  async #hashRegionOwned(
    row: UploadRow,
    path: string,
    offset: number,
    length: number,
  ): Promise<string | null> {
    if (row.stage_dev === null || row.stage_ino === null) return null;
    let fh: FileHandle;
    try {
      fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      let st: Stats;
      try {
        st = await fh.stat();
      } catch {
        return null;
      }
      if (!st.isFile()) return null;
      if (st.dev !== row.stage_dev || st.ino !== row.stage_ino) return null;
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(Math.min(VERIFY_BUFFER_BYTES, Math.max(length, 1)));
      let pos = offset;
      let left = length;
      while (left > 0) {
        const want = Math.min(buf.length, left);
        const { bytesRead } = await fh.read(buf, 0, want, pos);
        if (bytesRead === 0) return null;
        hash.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
        left -= bytesRead;
      }
      return hash.digest('hex');
    } finally {
      await closeQuietly(fh);
    }
  }

  /**
   * Answers a resend of an offset that is already inside the acknowledged
   * prefix. Only the identity the ledger recorded at that exact boundary is
   * accepted: the resent body must be exactly the recorded length and hash to
   * the recorded digest, **and** the bytes actually on disk at that region must
   * hash to it too. A poll never refreshes the TTL; a verified replay does not
   * either, because it moves no bytes.
   */
  async #verifyReplay(row: UploadRow, input: ChunkInput): Promise<UploadView> {
    const recorded = this.#chunkAt(row.id, input.offset);
    if (recorded === null) throw new UploadError('conflict');
    if (recorded.length <= 0 || recorded.length > this.#chunkBytes) {
      throw new UploadError('conflict');
    }
    const body = await this.#readChunk(input.source, recorded.length, input.bodyWatch);
    if (body.over) {
      // The resend carried more bytes than the recorded chunk it claims to
      // replay. That is an oversized body — exactly the case the route marks
      // and closes the connection for — so it is `too_large`, not `conflict`:
      // an unread overflow body must never be left to become a pipelined
      // request on the same connection.
      throw new UploadError('too_large');
    }
    if (body.bytes.length !== recorded.length) {
      throw new UploadError('conflict');
    }
    if (sha256Hex(body.bytes) !== recorded.sha256) throw new UploadError('conflict');
    const stage = await this.#stagePath(row);
    if ((await this.#hashRegionOwned(row, stage, input.offset, recorded.length)) !== recorded.sha256) {
      throw new UploadError('conflict');
    }
    return this.#view(row, false, null);
  }

  /**
   * Writes one fresh chunk at exactly the acknowledged offset.
   *
   * The ordering is the whole point: an unacknowledged suffix left by a crashed
   * append is truncated rather than counted, the bytes are fsync'd, and only
   * then does one transaction advance `received` and record the chunk. A crash
   * between the fsync and the transaction therefore leaves a disk that is ahead
   * of the journal — which the next append repairs by truncating — never a
   * journal that is ahead of the disk.
   */
  async #append(row: UploadRow, input: ChunkInput, declared: number | null): Promise<UploadView> {
    const remaining = row.bytes - row.received;
    if (remaining <= 0) throw new UploadError('conflict');
    const allowed = Math.min(this.#chunkBytes, remaining);
    if (declared !== null && declared > allowed) throw new UploadError('too_large');

    const body = await this.#readChunk(input.source, allowed, input.bodyWatch);
    if (body.over) throw new UploadError('too_large');
    if (body.bytes.length === 0 || body.bytes.length < allowed) {
      throw new UploadError('bad_request');
    }
    const digest = sha256Hex(body.bytes);
    if (digest !== input.sha256) throw new UploadError('conflict');

    const stage = await this.#stagePath(row);
    const fh = await open(stage, constants.O_WRONLY | constants.O_NOFOLLOW);
    try {
      const st = await fh.stat();
      if (st.dev !== row.stage_dev || st.ino !== row.stage_ino) {
        throw new UploadError('io_failed');
      }
      // A private staging file has exactly one name. A second name — however it
      // was planted — means every byte written here is also written through
      // somebody else's path, so the append is refused rather than becoming a
      // write-through primitive.
      if (st.nlink !== 1) throw new UploadError('io_failed');
      if (st.size > row.received) await fh.truncate(row.received);
      if (st.size < row.received) throw new UploadError('io_failed');
      let off = 0;
      while (off < body.bytes.length) {
        const { bytesWritten } = await fh.write(
          body.bytes,
          off,
          body.bytes.length - off,
          row.received + off,
        );
        if (bytesWritten <= 0) throw new UploadError('io_failed');
        off += bytesWritten;
      }
      await fh.sync();
      if (this.#failAfterChunkFsync) throw new UploadError('io_failed');
    } finally {
      await closeQuietly(fh);
    }

    const now = isoFrom(this.#clock.now());
    const expires = isoFrom(this.#clock.now() + UPLOAD_TTL_MS);
    this.#db.transaction((): void => {
      this.#db
        .prepare(
          'INSERT INTO upload_chunks (upload_id, offset_bytes, length, sha256, accepted_at) VALUES (?, ?, ?, ?, ?)',
        )
        .run(row.id, row.received, body.bytes.length, digest, now);
      this.#db
        .prepare(
          `UPDATE uploads SET received = received + ?, updated_at = ?, expires_at = ? WHERE id = ? AND state = 'open'`,
        )
        .run(body.bytes.length, now, expires, row.id);
    })();

    return this.#view(this.#reload(row.id), false, null);
  }

  /** The chunk ceiling: one append may carry at most this many bytes. */
  get chunkBytes(): number {
    return this.#chunkBytes;
  }

  async appendChunk(input: ChunkInput): Promise<UploadView> {
    return this.#locked(input.uploadId, () =>
      guard(async () => {
        const declared = this.#declaredLength(input.declaredLength);
        if (declared !== null && declared > this.#chunkBytes) throw new UploadError('too_large');

        let row = await this.#expireIfDue(this.#require(input.projectUuid, input.sessionId, input.uploadId));
        // A job interrupted before its staging identity was published cannot
        // own a chunk: it is recovered to a genuinely READY job or retired to a
        // terminal one, and the state machine below answers it accordingly.
        row = await this.#readyLocked(row);
        if (row.recovery === 'unknown') throw new UploadError('conflict');
        if (row.state === 'committed') throw new UploadError('conflict');
        if (row.state === 'finalizing') throw new UploadError('conflict');
        if (row.state === 'aborted' || row.state === 'expired') throw new UploadError('not_found');
        if (!Number.isSafeInteger(input.offset) || input.offset < 0) {
          throw new UploadError('bad_request');
        }
        if (input.offset > row.bytes) throw new UploadError('bad_request');

        // The offset is either *behind* the acknowledged prefix — answered as a
        // replay of exactly the chunk that boundary holds — or *at* it. An
        // offset ahead of `received` is a gap: a complete, correctly hashed
        // body claiming a later start would silently skip bytes the journal
        // never saw, so it is refused before the body is read or anything
        // moves. (The offset equality holds because the single-flight guard
        // serialises every operation on this upload: `received` cannot change
        // between this line and the append.)
        if (input.offset < row.received) return this.#verifyReplay(row, input);
        if (input.offset > row.received) throw new UploadError('conflict');
        return this.#append(row, input, declared);
      }),
    );
  }

  // ── 4 · finalize ───────────────────────────────────────────────────────────

  /**
   * One bounded pass over the staging file that simultaneously (a) re-hashes
   * every recorded chunk region against its ledger digest, (b) checks the
   * ledger is contiguous and sums to the declared size, and (c) computes the
   * whole-file sha256. Memory is capped at `VERIFY_BUFFER_BYTES` regardless of
   * file size. Returns the digest **and the identity of the descriptor whose
   * bytes were verified**, which is what the finalize intent must record — a
   * later `lstat` may name a different inode, and adopting it would attach a
   * verified digest to an unverified file.
   *
   * The path is `lstat`ed first for the cheap refusals, but the authoritative
   * identity check is made on the `fstat` of the `O_NOFOLLOW` descriptor that
   * the bytes are actually read from: regular, the recorded device+inode, one
   * name only, and exactly the declared size. Throws `conflict` the moment disk
   * and ledger disagree about a single byte.
   */
  async #verifyStage(row: UploadRow): Promise<{ digest: string; dev: number; ino: number }> {
    const stage = await this.#stagePath(row);
    const st = await lstatOrNull(stage);
    if (st === null || !st.isFile()) throw new UploadError('io_failed');
    if (row.stage_dev === null || row.stage_ino === null) throw new UploadError('io_failed');
    if (st.dev !== row.stage_dev || st.ino !== row.stage_ino) throw new UploadError('conflict');
    // Promotion requires a *private* stage: one name, ours. A second name means
    // the bytes about to be linked into the workspace are also reachable
    // through a path nobody audited, and the promoted file would be aliased
    // from outside the workspace the moment the link lands.
    if (st.nlink !== 1) throw new UploadError('io_failed');
    if (st.size !== row.bytes) throw new UploadError('conflict');

    const chunks = this.#chunks(row.id);
    let cursor = 0;
    for (const c of chunks) {
      if (c.offset_bytes !== cursor) throw new UploadError('conflict');
      if (c.length <= 0 || c.length > this.#chunkBytes) throw new UploadError('conflict');
      cursor += c.length;
    }
    if (cursor !== row.bytes) throw new UploadError('conflict');

    const fh = await open(stage, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      // The path was lstat'ed above; the *descriptor* is what the bytes come
      // from, so the descriptor is what has to carry the recorded identity. A
      // stage replaced between the lstat and this open is refused here instead
      // of being hashed and promoted under the journal's name.
      const opened = await fh.stat();
      if (!opened.isFile()) throw new UploadError('io_failed');
      if (opened.dev !== row.stage_dev || opened.ino !== row.stage_ino) {
        throw new UploadError('conflict');
      }
      if (opened.nlink !== 1) throw new UploadError('io_failed');
      if (opened.size !== row.bytes) throw new UploadError('conflict');

      const whole = createHash('sha256');
      let idx = 0;
      let hasher: ReturnType<typeof createHash> | null = chunks.length > 0 ? createHash('sha256') : null;
      let remaining = chunks.length > 0 ? (chunks[0]?.length ?? 0) : 0;
      const computed: string[] = [];
      const buf = Buffer.allocUnsafe(VERIFY_BUFFER_BYTES);
      let pos = 0;
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (bytesRead === 0) break;
        const block = buf.subarray(0, bytesRead);
        whole.update(block);
        let off = 0;
        while (off < bytesRead) {
          if (remaining === 0) {
            idx += 1;
            if (idx >= chunks.length) {
              hasher = null;
              break;
            }
            hasher = createHash('sha256');
            remaining = chunks[idx]?.length ?? 0;
          }
          const take = Math.min(remaining, bytesRead - off);
          hasher?.update(block.subarray(off, off + take));
          remaining -= take;
          if (remaining === 0 && hasher) computed.push(hasher.digest('hex'));
          off += take;
        }
        pos += bytesRead;
      }
      if (remaining !== 0 || computed.length !== chunks.length) throw new UploadError('conflict');
      for (let i = 0; i < chunks.length; i += 1) {
        if (computed[i] !== chunks[i]?.sha256) throw new UploadError('conflict');
      }
      return { digest: whole.digest('hex'), dev: opened.dev, ino: opened.ino };
    } finally {
      await closeQuietly(fh);
    }
  }

  async finalize(input: FinalizeInput): Promise<FinalizeResult> {
    return this.#locked(input.uploadId, () =>
      guard(async () => {
        let row = await this.#expireIfDue(this.#require(input.projectUuid, input.sessionId, input.uploadId));
        if (row.recovery === 'unknown') throw new UploadError('conflict');
        if (row.state === 'aborted' || row.state === 'expired') throw new UploadError('not_found');

        // A committed upload answers every finalize the same way: with its etag.
        if (row.state === 'committed') {
          const done = await this.#reconcileLocked(row);
          if (done.row.state === 'committed' && done.etag !== null) {
            return { etag: done.etag, bytes: done.row.bytes };
          }
          throw new UploadError('conflict');
        }

        // A surviving `finalizing` row is a prior finalize that was interrupted.
        // Reconcile decides whether the link landed (commit) or never happened
        // (reset to open) — the client is never asked to guess.
        if (row.state === 'finalizing') {
          const rec = await this.#reconcileLocked(row);
          if (rec.row.state === 'committed' && rec.etag !== null) {
            return { etag: rec.etag, bytes: rec.row.bytes };
          }
          if (rec.row.state !== 'open') throw new UploadError('conflict');
          row = rec.row;
        }

        if (row.received !== row.bytes) throw new UploadError('conflict');

        // Verify the whole staging file against its ledger, computing the digest
        // AND pinning the identity of the descriptor the bytes came from.
        const verified = await this.#verifyStage(row);

        // Record the finalize intent durably BEFORE the link: identity + digest.
        // The identity recorded is the one that was just *verified*, never a
        // fresh `lstat` — a stage swapped in the window between the verification
        // and this line must not become the file the journal claims to own.
        this.#db
          .prepare(
            `UPDATE uploads SET state = 'finalizing', stage_dev = ?, stage_ino = ?,
                                expect_bytes = ?, expect_sha256 = ?, updated_at = ?
              WHERE id = ? AND state = 'open'`,
          )
          .run(verified.dev, verified.ino, row.bytes, verified.digest, isoFrom(this.#clock.now()), row.id);
        const intent = this.#reload(row.id);
        if (intent.state !== 'finalizing') throw new UploadError('conflict');
        await this.#holdFinalizeAfterIntent?.();

        const stage = await this.#stagePath(row);
        const target = await this.#files.uploadTarget(intent.project_uuid, intent.path);
        if (target.exists) throw new UploadError('exists');
        await this.#files.linkExclusive(stage, target.absolute);
        await this.#holdFinalizeAfterLink?.();
        if (this.#failAfterLink) throw new UploadError('io_failed');

        // The link is not the commit. Before the audit row and the etag are
        // written, the destination is re-read: it must still carry the recorded
        // inode, be exactly the promised size, still have the stage as its only
        // other name and still hash to the promised digest — the hash read from
        // a descriptor whose own `fstat` matched that same identity. A
        // destination altered in the window between the link and this line fails
        // closed as `io_failed` — the row stays `finalizing` and reconciliation
        // decides — rather than being committed and audited under bytes it no
        // longer holds.
        const linked = await lstatOrNull(target.absolute);
        if (linked === null || !(await this.#provenDestination(this.#reload(row.id), target.absolute, linked))) {
          throw new UploadError('io_failed');
        }

        this.#commitResult(this.#reload(row.id));
        const committed = this.#reload(row.id);
        if (committed.state !== 'committed') throw new UploadError('io_failed');
        if (this.#failBeforeStageUnlink) throw new UploadError('io_failed');

        const cleaned = await this.#finishCleanup(committed);
        if (cleaned.etag === null) throw new UploadError('io_failed');
        return { etag: cleaned.etag, bytes: committed.bytes };
      }),
    );
  }

  // ── 5 · abort ──────────────────────────────────────────────────────────────

  /**
   * Retires an upload and its staging bytes. A committed upload cannot be
   * aborted — its bytes are already linked into the workspace and audited — and
   * is answered `conflict`. An already-aborted or expired upload answers the
   * same view it had, so a retried abort is safe. The stage unlink is decided
   * on the recorded inode: a stage that no longer matches is left alone rather
   * than deleted on the strength of a matching name.
   */
  async abort(input: AbortInput): Promise<UploadView> {
    return this.#locked(input.uploadId, () =>
      guard(async () => {
        let row = await this.#expireIfDue(this.#require(input.projectUuid, input.sessionId, input.uploadId));
        if (row.state === 'committed') throw new UploadError('conflict');
        if (row.recovery === 'unknown') throw new UploadError('conflict');

        if (row.state === 'finalizing') {
          const rec = await this.#reconcileLocked(row);
          if (rec.row.state === 'committed') throw new UploadError('conflict');
          if (rec.row.state === 'finalizing') throw new UploadError('conflict');
          row = rec.row;
        }

        if (row.state === 'aborted' || row.state === 'expired') {
          return this.#view(row, false, null);
        }

        const terminal = isoFrom(this.#clock.now());
        const aborted = this.#setState(row, 'aborted', terminal);
        // Best effort, and retried by the sweep if the filesystem refuses it
        // now: a terminal row whose bytes could not be unlinked keeps being
        // charged against the project's reserved budget until they really go.
        await this.#reclaimStage(aborted);
        return this.#view(aborted, false, null);
      }),
    );
  }

  // ── Recovery and sweeping ──────────────────────────────────────────────────

  /**
   * Boot-time crash recovery. Every surviving `finalizing` row is inspected
   * exactly once through {@link reconcile}: a link that landed is committed, a
   * destination that never appeared is reset to `open` so the client may
   * finalize again, and anything unrecognisable fails closed with
   * `recovery='unknown'` while its evidence stays on disk. The service always
   * boots: a row it cannot prove is a row it refuses to advance, never a reason
   * to stop starting.
   */
  async reconcileAll(): Promise<void> {
    const rows = this.#db
      .prepare(
        "SELECT id FROM uploads WHERE state = 'finalizing' OR (state = 'open' AND stage_ino IS NULL)",
      )
      .all() as Array<{ id: string }>;
    for (const { id } of rows) {
      try {
        const row = this.#reload(id);
        if (row.state !== 'finalizing' && row.state !== 'open') continue;
        // One guard per row, and the private locked implementation inside it —
        // the guard is deliberately not reentrant, so calling the public
        // `reconcile` here would nest `#locked` and always throw `conflict`.
        // An `open` row with no staging identity is a create that was
        // interrupted before its stage was published: it is recovered or
        // retired here, at boot, so no later replay can answer it as READY.
        await this.#locked(row.id, async () => {
          const current = this.#reload(id);
          if (current.state === 'open') {
            await this.#readyLocked(current);
            return;
          }
          await this.#reconcileLocked(current);
        });
      } catch (err) {
        // A *systemic* database failure is re-thrown: the journal is unusable,
        // so reporting a clean boot while its state is unreadable would hide
        // corruption. Only a per-row filesystem/job failure is isolated here.
        if (isDbError(err)) throw err;
        // One row that cannot be reconciled — an unusable staging directory, a
        // volume that vanished mid-inspection — fails *closed and alone*: it is
        // quarantined with its evidence left on disk and boot recovery
        // continues with the rows after it. A broken staging directory in one
        // project is never a reason for the service to refuse to start.
        this.#log({
          message: 'upload recovery failed for one row',
          uploadId: id,
          errno: errnoOf(err) ?? 'unknown',
        });
        try {
          this.#quarantine(this.#reload(id), 'reconcile_failed');
        } catch (qerr) {
          // A systemic database failure while quarantining is still systemic.
          if (isDbError(qerr)) throw qerr;
          // The row itself is unreadable; there is nothing left to quarantine.
        }
      }
    }
  }

  /**
   * One sweep pass: expire what the TTL outlived, reconcile any finalize that
   * was interrupted, reclaim the retained staging bytes of terminal rows, and
   * reap terminal rows once — and only once — their stage file is gone. A busy
   * upload is skipped rather than refused (its own operation owns its state),
   * and a row that throws fails closed on its own without aborting the pass.
   * Orphan stage files (a `.part` with no journal row) are counted, never
   * deleted, because nothing here can prove who owns them — but {@link
   * #reserve} does charge them to the project that holds them.
   */
  async sweep(): Promise<SweepResult> {
    // One sweep at a time: overlapping passes would double-count and race each
    // other's unlinks. The caller that loses the race gets a zeroed result —
    // the sweep is housekeeping, and the winning pass is doing its work.
    if (this.#sweeping) {
      return { expired: 0, reaped: 0, reconciled: 0, quarantined: 0, orphanStages: 0, reclaimedStages: 0 };
    }
    this.#sweeping = true;
    try {
      return await this.#sweepPass();
    } finally {
      this.#sweeping = false;
    }
  }

  async #sweepPass(): Promise<SweepResult> {
    const now = this.#clock.now();
    const nowIso = isoFrom(now);
    let expired = 0;
    let reaped = 0;
    let reconciled = 0;
    let quarantined = 0;
    let orphanStages = 0;
    let reclaimedStages = 0;

    // Per-row isolation: a filesystem or job failure on one row (an unusable
    // staging directory, a volume that vanished mid-inspection, a refusal to
    // unlink) is logged and skipped so the healthy rows after it are still
    // swept. A *systemic* database error is re-thrown out of the pass rather
    // than reported as a clean result, because a sweep that could not read the
    // journal has not done its job — swallowing it would hide corruption.
    const sweepRow = async (id: string, fn: () => Promise<void>): Promise<void> => {
      try {
        await this.#tryLocked(id, fn);
      } catch (err) {
        if (isDbError(err)) throw err;
        this.#log({
          message: 'upload sweep skipped one row',
          uploadId: id,
          errno: errnoOf(err) ?? 'unknown',
        });
      }
    };

    const open = this.#db
      .prepare("SELECT id FROM uploads WHERE state = 'open' AND expires_at <= ?")
      .all(nowIso) as Array<{ id: string }>;
    for (const { id } of open) {
      await sweepRow(id, async () => {
        const row = this.#reload(id);
        if (row.state !== 'open') return;
        if (row.expires_at > isoFrom(this.#clock.now())) return;
        const terminal = isoFrom(this.#clock.now());
        const closed = this.#setState(row, 'expired', terminal);
        await this.#reclaimStage(closed);
        expired += 1;
      });
    }

    const finalizing = this.#db
      .prepare("SELECT id FROM uploads WHERE state = 'finalizing'")
      .all() as Array<{ id: string }>;
    for (const { id } of finalizing) {
      await sweepRow(id, async () => {
        const row = this.#reload(id);
        if (row.state !== 'finalizing') return;
        const before = row.recovery;
        // The guard is already held by the sweep's admission; the public
        // `reconcile` would nest `#locked` and throw, so the locked
        // implementation is called directly.
        const rec = await this.#reconcileLocked(row);
        reconciled += 1;
        if (before === null && rec.row.recovery === 'unknown') quarantined += 1;
      });
    }

    // Terminal rows whose staging bytes outlived their cleanup: retry the
    // owned unlink. Until it lands the row keeps its retained-storage marker
    // and keeps being charged against the project's reserved budget — a
    // terminal job's bytes are real bytes until they are provably gone.
    const retained = this.#db
      .prepare("SELECT id FROM uploads WHERE state IN ('committed','aborted','expired') AND stage_ino IS NOT NULL")
      .all() as Array<{ id: string }>;
    for (const { id } of retained) {
      await sweepRow(id, async () => {
        const row = this.#reload(id);
        if (row.stage_ino === null) return;
        if (row.state === 'committed') {
          await this.#finishCleanup(row);
        } else {
          await this.#reclaimStage(row);
        }
        if (this.#reload(id).stage_ino === null) reclaimedStages += 1;
      });
    }

    const terminal = this.#db
      .prepare(
        "SELECT id FROM uploads WHERE state IN ('committed','aborted','expired') AND terminal_at IS NOT NULL AND terminal_at <= ?",
      )
      .all(isoFrom(now - UPLOAD_RETENTION_MS)) as Array<{ id: string }>;
    for (const { id } of terminal) {
      await sweepRow(id, async () => {
        const row = this.#reload(id);
        if (row.state === 'finalizing' || row.state === 'open') return;
        const stage = await this.#stagePath(row);
        if ((await lstatOrNull(stage)) !== null) return;
        this.#db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(row.id);
        this.#db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
        reaped += 1;
      });
    }

    const dirs = this.#db
      .prepare('SELECT DISTINCT project_uuid FROM uploads')
      .all() as Array<{ project_uuid: string }>;
    for (const { project_uuid } of dirs) {
      let dir: string;
      try {
        dir = this.#store.uploadStageDir(project_uuid);
      } catch {
        continue;
      }
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.endsWith('.part')) continue;
        const uploadId = name.slice(0, -'.part'.length);
        if (!UploadsService.isValidId(uploadId)) continue;
        const row = this.#db.prepare('SELECT state, stage_ino FROM uploads WHERE id = ?').get(uploadId) as
          | { state: UploadState; stage_ino: number | null }
          | undefined;
        // Unclaimed evidence: no row at all, or a finished row that never
        // published an identity for the file under its name. Neither is the
        // journal's to touch — the sweep counts the bytes nobody may adopt or
        // delete so an operator can see them, and charges them everywhere the
        // budget asks what the volume is really holding.
        const claimed =
          row !== undefined && !(isTerminalState(row.state) && row.stage_ino === null);
        if (!claimed) orphanStages += 1;
      }
    }

    return { expired, reaped, reconciled, quarantined, orphanStages, reclaimedStages };
  }

  /** Stops the periodic sweep timer. State and staging are untouched. */
  stop(): void {
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  /**
   * Arms the periodic sweep. Never armed in the test environment, so a test's
   * fake clock is the only thing that ages an upload.
   */
  startSweep(intervalMs: number): void {
    if (this.#timer !== null) return;
    this.#timer = setInterval(() => {
      void this.sweep().catch((err: unknown) => {
        this.#log({
          message: 'upload sweep failed',
          errno: errnoOf(err) ?? 'unknown',
        });
      });
    }, intervalMs);
    this.#timer.unref?.();
  }
}

export interface FinalizeInput {
  readonly projectUuid: string;
  readonly sessionId: number;
  readonly uploadId: string;
}

export interface AbortInput {
  readonly projectUuid: string;
  readonly sessionId: number;
  readonly uploadId: string;
}
