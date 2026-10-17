import { createHash, randomBytes } from 'node:crypto';
import { type Stats, constants, lstatSync, readdirSync } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3';
import { getDb } from '../db.js';
import { type Clock, isoFrom, systemClock } from '../utils/clock.js';
import { PathEscape } from '../utils/contain-path.js';
import { AuditEvent, AuditService } from './audit.service.js';
import { FileError, fsyncDir, type FilesService } from './files.service.js';
import { ProjectsRepository } from './projects.service.js';
import { ProjectStoreService } from './project-store.service.js';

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
  | 'bad_root';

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
  const errno = errnoOf(err);
  const code = errno === undefined ? undefined : ERRNO[errno];
  return new UploadError(code ?? 'io_failed');
}

async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err) { throw asUploadError(err); }
}

/**
 * Reads at most `limit + 1` bytes of `source` into one retained buffer.
 *
 * The retention bound is the point of this function: the source may hand over
 * pieces far larger than the allowance (a 4 MiB TCP read for a 64-byte chunk),
 * and only the permitted prefix plus a single overflow sentinel is ever kept —
 * the rest of the body is left where it belongs, unread. On overflow the source
 * is *paused*, never destroyed: the bytes still in flight belong to the
 * connection, and destroying the socket from inside a body read is how a
 * refusal becomes an unclean disconnect. A source that errors or closes
 * mid-body rejects, so a truncated body can never be mistaken for a complete
 * short one.
 */
export function readBoundedChunk(
  source: NodeJS.ReadableStream,
  limit: number,
): Promise<{ bytes: Buffer; over: boolean }> {
  return new Promise<{ bytes: Buffer; over: boolean }>((resolve, reject) => {
    const parts: Buffer[] = [];
    let total = 0;
    let ended = false;
    let settled = false;

    // A stream that emits `error` with no listener takes the process down, so
    // this listener stays attached for the stream's lifetime and ignores
    // everything after the outcome is settled.
    const onError = (err: unknown): void => {
      if (settled) return;
      settled = true;
      detach();
      reject(err);
    };
    const detach = (): void => {
      source.off('data', onData);
      source.off('end', onEnd);
      source.off('close', onClose);
      // The error listener is never removed: a stream that emits `error` with
      // no listener is an uncaught exception, and the body may still be
      // destroyed by the connection long after this read settled.
    };
    const onData = (piece: Buffer | string): void => {
      if (settled) return;
      const buf = Buffer.isBuffer(piece) ? piece : Buffer.from(piece);
      const room = limit + 1 - total;
      if (buf.length >= room) {
        // One sentinel byte past the allowance is enough to prove the body was
        // longer than it claimed to fit; the rest is never retained.
        parts.push(buf.subarray(0, room));
        total += room;
        settled = true;
        detach();
        source.pause();
        resolve({ bytes: Buffer.concat(parts, total), over: true });
        return;
      }
      parts.push(buf);
      total += buf.length;
    };
    const onEnd = (): void => {
      if (settled) return;
      ended = true;
      settled = true;
      detach();
      resolve({ bytes: Buffer.concat(parts, total), over: false });
    };
    const onClose = (): void => {
      if (settled) return;
      settled = true;
      detach();
      if (ended) {
        resolve({ bytes: Buffer.concat(parts, total), over: false });
        return;
      }
      reject(new Error('body source closed before the chunk ended'));
    };

    source.on('data', onData);
    source.on('end', onEnd);
    source.on('close', onClose);
    source.on('error', onError);
  });
}

const closeQuietly = (fh: FileHandle | null | undefined): Promise<void> =>
  fh === null || fh === undefined ? Promise.resolve() : fh.close().catch(() => undefined);

/** "Not here" is a state, not an error: every caller below decides what it means. */
async function lstatOrNull(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch {
    return null;
  }
}

const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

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
  /** Upload ids with an append/finalize/abort running right now. */
  readonly #busy = new Set<string>();
  /**
   * Idempotency keys with a create currently in flight. Two identical creates
   * racing each other would both pass the replay lookup (neither has inserted
   * yet) and the loser would fail on the UNIQUE constraint as an `io_failed`.
   * Keyed admission refuses the loser with a bounded, retryable `conflict`
   * instead, and the retry after either outcome converges on the same job.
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
  }

  /** Uploads this process is mid-operation on. Cleared on close; state is not. */
  get busyCount(): number {
    return this.#busy.size;
  }

  // ── Per-upload single flight ────────────────────────────────────────────────
  //
  // One append/finalize/abort at a time **per upload**, so a second concurrent
  // caller is refused rather than queued: an interleaving of two disk writes on
  // one staging file is the failure this exists to make impossible, and a
  // bounded 409 is a better answer than an unbounded queue. Different uploads
  // are not serialised against each other — they share no file and no row.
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

      // ── Idempotency: same key, same immutable metadata, or it is not a retry ──
      const replay = this.#byRequest(input.projectUuid, input.sessionId, input.requestId);
      if (replay !== null) {
        if (replay.path !== input.path || replay.bytes !== input.bytes) {
          throw new UploadError('conflict');
        }
        // A key whose job has passed its TTL is answered as the retired job it
        // is, not replayed into life.
        const aged = await this.#expireIfDue(replay);
        const reconciled = await this.reconcile(aged);
        return { view: this.#view(reconciled.row, true, reconciled.etag), created: false };
      }

      // ── One in-flight create per idempotency key ─────────────────────────────
      // Two identical creates racing each other both pass the replay lookup
      // above — neither has inserted its row yet — and the loser would land on
      // the UNIQUE constraint, which is an `io_failed` the client cannot make
      // sense of. The loser is refused here, with a bounded, retryable
      // `conflict`, and its retry converges on the winner's job.
      const flightKey = `${input.projectUuid}\u0000${input.sessionId}\u0000${input.requestId}`;
      if (this.#creating.has(flightKey)) throw new UploadError('conflict');
      this.#creating.add(flightKey);
      try {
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

    // The stage is allocated *after* the row commits, deliberately: a crash
    // between the two leaves a row with no bytes, which the sweep expires, and
    // never bytes with no row, which nothing could ever account for.
    let fh: FileHandle | null = null;
    let created = false;
    let stage = '';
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
      this.#db
        .prepare('UPDATE uploads SET stage_dev = ?, stage_ino = ?, updated_at = ? WHERE id = ?')
        .run(st.dev, st.ino, isoFrom(now), row.id);
      // The new name is durable before READY is answered: a create that returns
      // 201 and loses its stage in a power cut would be a promise the disk
      // cannot keep.
      await fsyncDir(stageDir);
    } catch (err) {
      await closeQuietly(fh);
      // Only a stage this call actually created is this call's to unlink: an
      // `open` that never succeeded has no name of ours to remove.
      if (created) await unlink(stage).catch(() => undefined);
      this.#db.prepare('DELETE FROM uploads WHERE id = ?').run(row.id);
      throw err;
    }
    await closeQuietly(fh);

    return { view: this.#view(row, true, null), created: true };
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
    // accounts for at all. A budget that ignored retained evidence would admit
    // jobs the disk cannot hold.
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
      const orphans = this.#orphanStages(input.projectUuid);
      if (p.c + orphans.count >= MAX_OPEN_PER_PROJECT) throw new UploadError('conflict');
      if (g.c + orphans.count >= MAX_OPEN_GLOBAL) throw new UploadError('conflict');
      if (p.b + orphans.bytes + input.bytes > RESERVED_BYTES_PER_PROJECT * this.#maxBytes) {
        throw new UploadError('conflict');
      }
      if (g.b + orphans.bytes + input.bytes > RESERVED_BYTES_GLOBAL * this.#maxBytes) {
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
   * `.part` files in this project's staging directory that no journal row
   * accounts for, counted synchronously because {@link #reserve} must see them
   * inside its own transaction. Synchronous because better-sqlite3 is: an
   * `await` between reading the budget and writing the row is exactly the gap
   * the transaction exists to close.
   */
  #orphanStages(projectUuid: string): { count: number; bytes: number } {
    let dir: string;
    try {
      dir = this.#store.uploadStageDir(projectUuid);
    } catch {
      return { count: 0, bytes: 0 };
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return { count: 0, bytes: 0 };
    }
    let count = 0;
    let bytes = 0;
    for (const name of names) {
      if (!name.endsWith('.part')) continue;
      const uploadId = name.slice(0, -'.part'.length);
      if (!UploadsService.isValidId(uploadId)) continue;
      const row = this.#db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(uploadId);
      if (row !== undefined) continue;
      try {
        const st = lstatSync(join(dir, name));
        if (!st.isFile()) continue;
        bytes += st.size;
      } catch {
        continue;
      }
      count += 1;
    }
    return { count, bytes };
  }

  // ── 3 · status ──────────────────────────────────────────────────────────────

  async status(input: { projectUuid: string; sessionId: number; uploadId: string }): Promise<UploadView> {
    return guard(async () => {
      const row = this.#require(input.projectUuid, input.sessionId, input.uploadId);
      // A status that arrives while this process is mid-operation on the upload
      // answers from the journal alone: reconciling against a staging file that
      // an append is writing would be a race dressed up as a read. The one
      // thing it may still claim is a commit whose cleanup is already proven —
      // `stage_ino` cleared means the staging link is gone.
      if (this.#busy.has(input.uploadId)) {
        const etag = row.state === 'committed' && row.etag !== null && row.stage_ino === null ? row.etag : null;
        return this.#view(row, false, etag);
      }
      const aged = await this.#expireIfDue(row);
      const { row: reconciled, etag } = await this.reconcile(aged);
      return this.#view(reconciled, false, etag);
    });
  }

  /**
   * The refusal bound for the *next* chunk, judged before any body byte is
   * read: what this upload may still accept, or `null` when the question does
   * not apply and the ordinary state machine should answer instead — the job
   * is no longer `open`, the offset is a forward gap (a `conflict`), or the
   * offset replays an acknowledged chunk (whose exact length the ledger
   * answers, not a bound).
   *
   * Deliberately not session-scoped: the route asks this during its earliest
   * admission hook, before the session preHandler has run, and the answer is
   * only ever used to refuse a body early — never to reveal a byte, a path or
   * a journal value. Ownership is still enforced by `appendChunk` itself,
   * whose `#require` filters on `(id, project, session)` exactly as before.
   */
  chunkAdmission(input: {
    projectUuid: string;
    uploadId: string;
    /** `?offset=`, as the route parsed it; `null` when absent or malformed. */
    offset?: number | null;
  }): { allowed: number | null } {
    if (!UploadsService.isValidId(input.uploadId)) throw new UploadError('not_found');
    const row = this.#db
      .prepare('SELECT state, bytes, received FROM uploads WHERE id = ? AND project_uuid = ?')
      .get(input.uploadId, input.projectUuid) as { state: UploadState; bytes: number; received: number } | undefined;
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
   * Brings the journal and the disk back into agreement, **before** anything is
   * claimed from either. Called by status, finalize, abort and the boot sweep.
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
   *   anchor is still the recorded inode. The exclusive link never happened, so
   *   the upload goes back to `open` and can be finalized again. Safe precisely
   *   because there is nothing at the destination to protect.
   * - **committed** — a destination exists carrying the recorded inode, the
   *   staging anchor is intact, and the destination still holds the exact
   *   bytes the intent promised. The commit result is written exactly once and
   *   the owned staging link retired.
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
  async reconcile(row: UploadRow): Promise<Reconciled> {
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
    const stageStat = await lstatOrNull(stage);
    const destStat = await lstatOrNull(target);

    if (destStat === null) {
      if (this.#isTrustedStage(row, stageStat)) {
        return { row: this.#setState(row, 'open', null), etag: null };
      }
      return { row: this.#quarantine(row, 'link_never_landed'), etag: null };
    }

    // The destination exists. Committing it needs *both* halves of the proof:
    // the retained staging anchor — this journal's own file, still the recorded
    // inode — and a destination that carries that inode and still holds
    // exactly the bytes the intent promised, with no third name anywhere on
    // the inode. A missing anchor, a foreign identity, hostile bytes or an
    // extra link is an outcome nobody can prove, and an unprovable outcome
    // stays quarantined with its evidence instead of being adopted.
    if (!this.#isTrustedStage(row, stageStat)) {
      return { row: this.#quarantine(row, 'stage_anchor_untrusted'), etag: null };
    }
    if (destStat.dev !== row.stage_dev || destStat.ino !== row.stage_ino) {
      return { row: this.#quarantine(row, 'destination_not_ours'), etag: null };
    }
    if (!(await this.#provenDestination(row, target, destStat))) {
      return { row: this.#quarantine(row, 'destination_content_unproven'), etag: null };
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

  /**
   * The destination still holds what the intent promised: a regular file on the
   * recorded inode, exactly `expect_bytes` long, with the stage as its only
   * other name (`nlink === 2` — stage plus destination, nothing else), hashing
   * to the recorded whole-file digest. Identity was proved by the caller; this
   * is the content half, read through `O_NOFOLLOW` and bounded by the declared
   * size the intent already fixed.
   */
  async #provenDestination(row: UploadRow, target: string, destStat: Stats): Promise<boolean> {
    if (row.expect_bytes === null || row.expect_sha256 === null) return false;
    if (!destStat.isFile()) return false;
    if (destStat.size !== row.expect_bytes) return false;
    if (destStat.nlink !== 2) return false;
    return (await this.#hashRegion(target, 0, row.expect_bytes)) === row.expect_sha256;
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
    const stageStat = await lstatOrNull(stage);
    if (stageStat === null) {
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
    const st = await lstatOrNull(stage);
    if (st === null) {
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
   */
  async #readChunk(
    source: NodeJS.ReadableStream,
    limit: number,
  ): Promise<{ bytes: Buffer; over: boolean }> {
    return readBoundedChunk(source, limit);
  }

  /**
   * Re-hashes the on-disk region `[offset, offset+length)` of the staging file.
   * A short read — the file no longer holds what the ledger claims — answers
   * `null`, which every caller treats as a mismatch rather than as success.
   */
  async #hashRegion(stage: string, offset: number, length: number): Promise<string | null> {
    let fh: FileHandle;
    try {
      fh = await open(stage, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch {
      return null;
    }
    try {
      const hash = createHash('sha256');
      const buf = Buffer.allocUnsafe(Math.min(VERIFY_BUFFER_BYTES, length));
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
    const body = await this.#readChunk(input.source, recorded.length);
    if (body.over || body.bytes.length !== recorded.length) {
      throw new UploadError('conflict');
    }
    if (sha256Hex(body.bytes) !== recorded.sha256) throw new UploadError('conflict');
    const stage = await this.#stagePath(row);
    if ((await this.#hashRegion(stage, input.offset, recorded.length)) !== recorded.sha256) {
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

    const body = await this.#readChunk(input.source, allowed);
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

        const row = await this.#expireIfDue(this.#require(input.projectUuid, input.sessionId, input.uploadId));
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
   * file size. Returns the hex digest, or throws `conflict` the moment disk and
   * ledger disagree about a single byte.
   */
  async #verifyStage(row: UploadRow): Promise<string> {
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
      return whole.digest('hex');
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
          const done = await this.reconcile(row);
          if (done.row.state === 'committed' && done.etag !== null) {
            return { etag: done.etag, bytes: done.row.bytes };
          }
          throw new UploadError('conflict');
        }

        // A surviving `finalizing` row is a prior finalize that was interrupted.
        // Reconcile decides whether the link landed (commit) or never happened
        // (reset to open) — the client is never asked to guess.
        if (row.state === 'finalizing') {
          const rec = await this.reconcile(row);
          if (rec.row.state === 'committed' && rec.etag !== null) {
            return { etag: rec.etag, bytes: rec.row.bytes };
          }
          if (rec.row.state !== 'open') throw new UploadError('conflict');
          row = rec.row;
        }

        if (row.received !== row.bytes) throw new UploadError('conflict');

        // Verify the whole staging file against its ledger, computing the digest.
        const digest = await this.#verifyStage(row);

        // Record the finalize intent durably BEFORE the link: identity + digest.
        const stage = await this.#stagePath(row);
        const st = await lstatOrNull(stage);
        if (st === null) throw new UploadError('io_failed');
        this.#db
          .prepare(
            `UPDATE uploads SET state = 'finalizing', stage_dev = ?, stage_ino = ?,
                                expect_bytes = ?, expect_sha256 = ?, updated_at = ?
              WHERE id = ? AND state = 'open'`,
          )
          .run(st.dev, st.ino, row.bytes, digest, isoFrom(this.#clock.now()), row.id);
        const intent = this.#reload(row.id);
        if (intent.state !== 'finalizing') throw new UploadError('conflict');

        const target = await this.#files.uploadTarget(intent.project_uuid, intent.path);
        if (target.exists) throw new UploadError('exists');
        await this.#files.linkExclusive(stage, target.absolute);
        if (this.#failAfterLink) throw new UploadError('io_failed');

        // The link is not the commit. Before the audit row and the etag are
        // written, the destination is re-read: it must still carry the recorded
        // inode, be exactly the promised size, still have the stage as its only
        // other name and still hash to the promised digest. A destination
        // altered in the window between the link and this line fails closed as
        // `io_failed` — the row stays `finalizing` and reconciliation decides —
        // rather than being committed and audited under bytes it no longer
        // holds.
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
          const rec = await this.reconcile(row);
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
      .prepare("SELECT id FROM uploads WHERE state = 'finalizing'")
      .all() as Array<{ id: string }>;
    for (const { id } of rows) {
      try {
        const row = this.#reload(id);
        if (row.state !== 'finalizing') continue;
        await this.#locked(row.id, async () => {
          await this.reconcile(this.#reload(id));
        });
      } catch (err) {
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
        } catch {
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

    const open = this.#db
      .prepare("SELECT id FROM uploads WHERE state = 'open' AND expires_at <= ?")
      .all(nowIso) as Array<{ id: string }>;
    for (const { id } of open) {
      await this.#tryLocked(id, async () => {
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
      await this.#tryLocked(id, async () => {
        const row = this.#reload(id);
        if (row.state !== 'finalizing') return;
        const before = row.recovery;
        const rec = await this.reconcile(row);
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
      await this.#tryLocked(id, async () => {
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
      await this.#tryLocked(id, async () => {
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
        const row = this.#db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(uploadId);
        if (row === undefined) orphanStages += 1;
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
