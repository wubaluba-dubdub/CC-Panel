/**
 * The chunked-upload protocol at the service boundary (M2.3 P6b2) — the half the
 * HTTP routes cannot reach: the three crash seams, boot reconciliation, the TTL and
 * retention sweep, the quota admission, a verified replay, and the inode that decides
 * ownership. Each test drives the REAL service against a real SQLite file and a real
 * staging directory; the seams make one step fail *as if the operation itself* failed,
 * so recovery is exercised against genuine persistence rather than a mock.
 *
 * `tests/integration/uploads.test.ts` carries the wire contract (statuses, closed-set
 * codes, the `?offset=`/`X-Upload-Sha256` frame). This file carries the state machine.
 */
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, lstatSync, linkSync, mkdtempSync, mkdirSync, renameSync, rmSync, existsSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initCrypto, resetCrypto } from '../../src/server/crypto.js';
import { initDb, closeDb } from '../../src/server/db.js';
import { AuditEvent, AuditService } from '../../src/server/services/audit.service.js';
import { ProjectsRepository } from '../../src/server/services/projects.service.js';
import { ProjectStoreService } from '../../src/server/services/project-store.service.js';
import { FilesService } from '../../src/server/services/files.service.js';
import {
  UploadsService,
  UploadError,
  MAX_OPEN_PER_PROJECT,
  UPLOAD_TTL_MS,
  UPLOAD_RETENTION_MS,
  readBoundedChunk,
  type UploadsServiceOptions,
  type UploadErrorCode,
} from '../../src/server/services/uploads.service.js';
import { FakeClock } from '../helpers/fake-clock.js';
import { isoFrom } from '../../src/server/utils/clock.js';
import { BodyTimeoutError, type ChunkBodyWatch } from '../../src/server/utils/request-body-timeouts.js';

const KEY = Buffer.from('u'.repeat(32)).toString('base64');
const CHUNK = 64; // small chunks so multi-chunk paths are easy to drive
const MAXB = 1024; // 1 KiB default ceiling; quota tests build their own tighter service

const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const stream = (b: Buffer): NodeJS.ReadableStream => Readable.from(b);

let dataDir: string;
let db: Database.Database;
let clock: FakeClock;
let projects: ProjectsRepository;
let store: ProjectStoreService;
let files: FilesService;
let audit: AuditService;
let uploads: UploadsService;
let projectUuid: string;
const SESSION = 7; // any integer: `uploads.session_id` carries no foreign key

/** A distinct 22-char base64url id, so no two `create` calls share an idempotency key. */
let seq = 0;
function reqId(): string {
  seq += 1;
  return `unit-request-${String(seq).padStart(6, '0')}`;
}

/** Builds a service over the shared stack; seams and limits are per-test. */
function build(overrides: Partial<UploadsServiceOptions> = {}): UploadsService {
  return new UploadsService({
    projects,
    store,
    files,
    audit,
    db,
    clock,
    uploadMaxBytes: MAXB,
    chunkBytes: CHUNK,
    ...overrides,
  });
}

function stagePath(id: string): string {
  return join(store.uploadStageDir(projectUuid), `${id}.part`);
}

/** Runs `fn` and asserts it rejected with an `UploadError` of exactly `code`. */
async function expectCode(fn: () => Promise<unknown>, code: UploadErrorCode): Promise<void> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  expect(caught, 'expected an UploadError').toBeInstanceOf(UploadError);
  expect((caught as UploadError).code).toBe(code);
}

function stateOf(id: string): string {
  return (db.prepare('SELECT state FROM uploads WHERE id = ?').get(id) as { state: string }).state;
}

function receivedOf(id: string): number {
  return (db.prepare('SELECT received FROM uploads WHERE id = ?').get(id) as { received: number }).received;
}

/** Opens an upload of `bytes` and returns its id. */
async function open(path: string, bytes: number, id = reqId()): Promise<string> {
  const res = await uploads.create({ projectUuid, sessionId: SESSION, path, bytes, requestId: id });
  return res.view.uploadId!;
}

/** Appends one full chunk at the acknowledged offset with the honest digest. */
async function append(id: string, offset: number, body: Buffer): Promise<void> {
  await uploads.appendChunk({
    projectUuid,
    sessionId: SESSION,
    uploadId: id,
    offset,
    sha256: sha(body),
    source: stream(body),
    declaredLength: String(body.length),
  });
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'panel-uploads-unit-'));
  clock = new FakeClock();
  initCrypto(KEY);
  db = initDb(join(dataDir, 'test.db'));
  audit = new AuditService({ db, clock });
  audit.initChain();
  projects = new ProjectsRepository({ db, clock });
  store = new ProjectStoreService({ dataDir, db, clock, projects });
  files = new FilesService({ projects, store, audit, clock });
  uploads = build();
  mkdirSync(join(dataDir, 'projects'), { recursive: true });
  projectUuid = store.create({ slug: 'unit' }).project.uuid;
});

afterEach(() => {
  closeDb();
  resetCrypto();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('create — idempotency and admission', () => {
  it('opens a job and answers an exact retry with the same upload, and a changed key with a conflict', async () => {
    const id = reqId();
    const first = await uploads.create({ projectUuid, sessionId: SESSION, path: 'a.bin', bytes: 100, requestId: id });
    expect(first.created).toBe(true);
    expect(first.view.uploadId).toBeTypeOf('string');
    expect(first.view.received).toBe(0);
    expect(first.view.bytes).toBe(100);
    expect(first.view.chunkBytes).toBe(CHUNK);
    expect(first.view.state).toBe('open');
    expect(first.view.etag).toBeUndefined();

    // Same key, same immutable metadata: the same job, not a second one.
    const replay = await uploads.create({ projectUuid, sessionId: SESSION, path: 'a.bin', bytes: 100, requestId: id });
    expect(replay.created).toBe(false);
    expect(replay.view.uploadId).toBe(first.view.uploadId);

    // Same key but a different path or a different declared size: NOT a retry.
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'b.bin', bytes: 100, requestId: id }),
      'conflict',
    );
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'a.bin', bytes: 101, requestId: id }),
      'conflict',
    );
    // The conflicting attempts reserved nothing.
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(1);
  });

  it('refuses an over-cap declaration before it reserves a row or touches the disk', async () => {
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'big.bin', bytes: MAXB + 1, requestId: reqId() }),
      'too_large',
    );
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);
    expect(existsSync(store.uploadStageDir(projectUuid))).toBe(false);
  });

  it('caps concurrent open uploads per project and reports the 9th as a conflict', async () => {
    for (let i = 0; i < MAX_OPEN_PER_PROJECT; i += 1) {
      await open(`fill-${i}.bin`, 10);
    }
    await expectCode(() => open('one-too-many.bin', 10), 'conflict');
  });

  it('caps the reserved declared bytes at 2x the ceiling per project', async () => {
    // Each job declares the full ceiling: two exactly fill the 2x budget, the third crosses it.
    await open('r0.bin', MAXB);
    await open('r1.bin', MAXB);
    await expectCode(() => open('r2.bin', MAXB), 'conflict');
  });
});

describe('append — bounds and the acknowledged offset', () => {
  it('advances received on a full chunk and refuses a mismatched digest, a short body, and an oversize declaration', async () => {
    const id = await open('p.bin', CHUNK * 2);
    const body = Buffer.alloc(CHUNK, 0x61);

    // A digest the bytes do not hash to is refused, and nothing advances.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: 'f'.repeat(64), source: stream(body), declaredLength: String(CHUNK),
        }),
      'conflict',
    );
    // A body shorter than the allowance it was given is refused.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(body), source: stream(body.subarray(0, CHUNK - 1)), declaredLength: String(CHUNK - 1),
        }),
      'bad_request',
    );
    // A declared Content-Length over the ceiling is refused before the body is read.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(body), source: stream(body), declaredLength: String(CHUNK + 1),
        }),
      'too_large',
    );
    expect(receivedOf(id)).toBe(0);

    // The honest chunk lands.
    await append(id, 0, body);
    expect(receivedOf(id)).toBe(CHUNK);
  });

  it('refuses an offset beyond the declared size', async () => {
    const id = await open('q.bin', CHUNK);
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: CHUNK + 1,
          sha256: sha(Buffer.alloc(1)), source: stream(Buffer.alloc(1)),
        }),
      'bad_request',
    );
  });
});

describe('replay — answered from the ledger, never re-counted', () => {
  it('accepts a byte-identical resend without advancing received, and refuses altered bytes', async () => {
    const id = await open('r.bin', CHUNK);
    const body = Buffer.alloc(CHUNK, 0x62);
    await append(id, 0, body);
    expect(receivedOf(id)).toBe(CHUNK);

    const before = clock.now();
    const again = await uploads.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(body), source: stream(body), declaredLength: String(CHUNK),
    });
    // Verified against the ledger AND the on-disk region: received is unchanged.
    expect(receivedOf(id)).toBe(CHUNK);
    expect(again.received).toBe(CHUNK);

    // Same length, different bytes: the recorded digest does not match.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(Buffer.alloc(CHUNK, 0x63)), source: stream(Buffer.alloc(CHUNK, 0x63)),
        }),
      'conflict',
    );
    // A replay never refreshes the TTL.
    expect((db.prepare('SELECT expires_at FROM uploads WHERE id = ?').get(id) as { expires_at: string }).expires_at)
      .toBe(new Date(before + UPLOAD_TTL_MS).toISOString());
  });
});

describe('finalize — one proven commit, one audit row', () => {
  it('links the staged bytes into the workspace, reports a matching etag, and retires the stage', async () => {
    const content = Buffer.from('the whole file, in two chunks');
    const id = await open('final.bin', content.length);
    await append(id, 0, content.subarray(0, CHUNK));
    if (content.length > CHUNK) await append(id, CHUNK, content.subarray(CHUNK));

    const result = await uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(result.etag).toBe(`"sha256-${sha(content)}"`);
    expect(result.bytes).toBe(content.length);
    expect(stateOf(id)).toBe('committed');
    // The bytes are in the workspace and the staging file is gone.
    expect(readFileSync(join(store.workspaceDir(projectUuid), 'final.bin')).equals(content)).toBe(true);
    expect(existsSync(stagePath(id))).toBe(false);
    // Exactly one file.uploaded audit row.
    const rows = db.prepare("SELECT COUNT(*) c FROM audit_log WHERE event = ?").get(AuditEvent.FileUploaded) as { c: number };
    expect(rows.c).toBe(1);
    // A replayed finalize answers the same etag without a second audit row.
    const again = await uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(again.etag).toBe(result.etag);
    expect((db.prepare("SELECT COUNT(*) c FROM audit_log WHERE event = ?").get(AuditEvent.FileUploaded) as { c: number }).c).toBe(1);
  });

  it('refuses to finalize a partially-uploaded job', async () => {
    const id = await open('partial.bin', CHUNK * 2);
    await append(id, 0, Buffer.alloc(CHUNK, 0x64));
    await expectCode(() => uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
  });
});

describe('abort — retire an upload, idempotently', () => {
  it('aborts an open job, removes its stage, and is safe to repeat; a committed job cannot be aborted', async () => {
    const id = await open('abort.bin', CHUNK);
    await append(id, 0, Buffer.alloc(CHUNK, 0x65));
    const done = await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(done.state).toBe('aborted');
    expect(existsSync(stagePath(id))).toBe(false);
    const again = await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(again.state).toBe('aborted');

    const keep = await open('keep.bin', CHUNK);
    await append(keep, 0, Buffer.alloc(CHUNK, 0x66));
    await uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: keep });
    await expectCode(() => uploads.abort({ projectUuid, sessionId: SESSION, uploadId: keep }), 'conflict');
  });
});

describe('crash recovery — the three seams, against real persistence', () => {
  const content = Buffer.from('a file that survives a crash mid-finalize');

  /** Stages a complete upload and returns its id. */
  async function staged(name: string): Promise<string> {
    const id = await open(name, content.length);
    await append(id, 0, content);
    return id;
  }

  it('failAfterLink: the link landed but the commit did not, so recovery commits it', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await staged('link.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    // The intent was recorded and the link landed before the failure, but the
    // commit result never ran: still `finalizing`, destination present.
    expect(stateOf(id)).toBe('finalizing');
    expect(existsSync(join(store.workspaceDir(projectUuid), 'link.bin'))).toBe(true);

    // A fresh process reconciles: the destination carries the recorded inode, so
    // the commit is proven and completed exactly once.
    const fresh = build();
    await fresh.reconcileAll();
    expect(stateOf(id)).toBe('committed');
    const view = await fresh.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.etag).toBe(`"sha256-${sha(content)}"`);
    expect(existsSync(stagePath(id))).toBe(false);
  });

  it('failAfterLink with the destination removed: recovery resets to open and a retry commits', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await staged('reset.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');
    // Simulate a crash where the link never became visible: remove the destination.
    unlinkSync(join(store.workspaceDir(projectUuid), 'reset.bin'));

    const fresh = build();
    await fresh.reconcileAll();
    expect(stateOf(id)).toBe('open');
    const retry = await fresh.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(retry.etag).toBe(`"sha256-${sha(content)}"`);
    expect(stateOf(id)).toBe('committed');
  });

  it('failBeforeStageUnlink: the commit landed, so recovery finishes the cleanup and reports the etag', async () => {
    const crashing = build({ failBeforeStageUnlink: true });
    const id = await staged('unlink.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    // Committed, but the staging link is still present: no etag is claimed yet.
    expect(stateOf(id)).toBe('committed');
    expect(existsSync(stagePath(id))).toBe(true);
    expect(existsSync(join(store.workspaceDir(projectUuid), 'unlink.bin'))).toBe(true);

    const fresh = build();
    const view = await fresh.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state).toBe('committed');
    expect(view.etag).toBe(`"sha256-${sha(content)}"`);
    expect(existsSync(stagePath(id))).toBe(false);
  });

  it('failAfterChunkFsync: the journal never advanced, so the next append truncates the unacked suffix', async () => {
    const crashing = build({ failAfterChunkFsync: true });
    const id = await open('fsync.bin', CHUNK * 2);
    const first = Buffer.alloc(CHUNK, 0x67);
    await expectCode(() =>
      crashing.appendChunk({
        projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
        sha256: sha(first), source: stream(first), declaredLength: String(CHUNK),
      }), 'io_failed');
    // The bytes reached the disk but the transaction never ran: received is still 0.
    expect(receivedOf(id)).toBe(0);
    expect(readFileSync(stagePath(id)).length).toBe(CHUNK);

    // A retry repairs the disk from the journal: truncate to received, then write.
    const fresh = build();
    await fresh.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(first), source: stream(first), declaredLength: String(CHUNK),
    });
    expect(receivedOf(id)).toBe(CHUNK);
    expect(readFileSync(stagePath(id)).length).toBe(CHUNK);
  });

  it('a staging file that is no longer the recorded inode is refused, not overwritten', async () => {
    const id = await staged('swap.bin');
    // Replace the stage with a different file (new inode) carrying hostile bytes.
    unlinkSync(stagePath(id));
    writeFileSync(stagePath(id), Buffer.alloc(content.length, 0x7a));
    await expectCode(() => uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
    // The destination was never created from the impostor.
    expect(existsSync(join(store.workspaceDir(projectUuid), 'swap.bin'))).toBe(false);
  });
});

describe('sweep — TTL, retention, and orphan stages', () => {
  it('expires an abandoned upload past its TTL and removes its stage', async () => {
    const id = await open('ttl.bin', CHUNK);
    await append(id, 0, Buffer.alloc(CHUNK, 0x68));
    expect(existsSync(stagePath(id))).toBe(true);

    clock.advance(UPLOAD_TTL_MS + 1);
    const result = await uploads.sweep();
    expect(result.expired).toBe(1);
    expect(stateOf(id)).toBe('expired');
    expect(existsSync(stagePath(id))).toBe(false);
  });

  it('reaps a terminal row only after retention AND once its stage is gone', async () => {
    const id = await open('reap.bin', CHUNK);
    await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: id });
    // Inside retention: not reaped.
    clock.advance(UPLOAD_RETENTION_MS - 1);
    expect((await uploads.sweep()).reaped).toBe(0);
    expect(stateOf(id)).toBe('aborted');
    // Past retention, stage already gone: reaped.
    clock.advance(2);
    expect((await uploads.sweep()).reaped).toBe(1);
    expect(db.prepare('SELECT 1 FROM uploads WHERE id = ?').get(id)).toBeUndefined();
  });

  it('never deletes an orphan stage file, only counts it', async () => {
    // A second, live upload keeps this project in the sweep's scan set.
    await open('live.bin', CHUNK);
    const id = await open('orphan.bin', CHUNK);
    // Remove the journal row out from under the stage, leaving an orphan `.part`.
    db.prepare('DELETE FROM upload_chunks WHERE upload_id = ?').run(id);
    db.prepare('DELETE FROM uploads WHERE id = ?').run(id);
    expect(existsSync(stagePath(id))).toBe(true);
    const result = await uploads.sweep();
    expect(result.orphanStages).toBeGreaterThanOrEqual(1);
    expect(existsSync(stagePath(id))).toBe(true);
  });
});

describe('staging-file integrity edges', () => {
  it('a destination that appears concurrently is refused and left byte-for-byte intact', async () => {
    const id = await open('concurrent.bin', CHUNK);
    await append(id, 0, Buffer.alloc(CHUNK, 0x48));
    const dest = join(store.workspaceDir(projectUuid), 'concurrent.bin');
    writeFileSync(dest, 'an unrelated file that was here first');
    // The commit re-checks the target and refuses (409 `exists`) before it links —
    // so the pre-existing file is never clobbered by the staged bytes.
    await expectCode(() => uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'exists');
    expect(readFileSync(dest, 'utf8')).toBe('an unrelated file that was here first');
    expect(stateOf(id)).toBe('finalizing');
  });

  it('a staging file shorter than the acknowledged offset is refused, not silently grown', async () => {
    const id = await open('short.bin', CHUNK * 2);
    await append(id, 0, Buffer.alloc(CHUNK, 0x49));
    // The stage shrank below what the ledger already acknowledged (same inode, smaller size).
    truncateSync(stagePath(id), CHUNK - 1);
    const second = Buffer.alloc(CHUNK, 0x4a);
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: CHUNK,
          sha256: sha(second), source: stream(second), declaredLength: String(CHUNK),
        }),
      'io_failed',
    );
  });
});

// ── P6b2 protocol findings, regression cases (M2.3-P6b2f) ─────────────────────
//
// One describe per reviewed finding (A–F). Each case drives the REAL service over
// the REAL database and staging directory and asserts the invariant the finding
// says was missing — never the buggy behaviour.

/** Ledger rows recorded for one upload. */
function chunkRows(id: string): number {
  return (db.prepare('SELECT COUNT(*) c FROM upload_chunks WHERE upload_id = ?').get(id) as { c: number }).c;
}

function expiresOf(id: string): string {
  return (db.prepare('SELECT expires_at FROM uploads WHERE id = ?').get(id) as { expires_at: string }).expires_at;
}

function recoveryOf(id: string): string | null {
  return (db.prepare('SELECT recovery FROM uploads WHERE id = ?').get(id) as { recovery: string | null }).recovery;
}

function auditRowsFor(path: string): number {
  return (
    db
      .prepare("SELECT COUNT(*) c FROM audit_log WHERE event = ? AND json_extract(meta_json, '$.path') = ?")
      .get(AuditEvent.FileUploaded, path) as { c: number }
  ).c;
}

/** The bytes a staged job carries, and the crash seams' own staging helper. */
const STAGE_CONTENT = Buffer.from('a file that survives a crash mid-finalize');

async function stageFile(name: string): Promise<string> {
  const id = await open(name, STAGE_CONTENT.length);
  await append(id, 0, STAGE_CONTENT);
  return id;
}

describe('A · the append offset must equal the acknowledged prefix', () => {
  it('refuses a complete, correctly hashed body sent ahead of received, without mutating anything', async () => {
    const id = await open('gap-zero.bin', 32);
    const before = expiresOf(id);
    const full = Buffer.alloc(32, 0x51);

    // The whole 32-byte job, correctly hashed, but claiming to start at 16 while
    // the journal has acknowledged nothing yet: a forward gap.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 16,
          sha256: sha(full), source: stream(full), declaredLength: '32',
        }),
      'conflict',
    );
    expect(receivedOf(id)).toBe(0);
    expect(chunkRows(id)).toBe(0);
    expect(expiresOf(id)).toBe(before);
    expect(readFileSync(stagePath(id)).length).toBe(0);

    // The honest, contiguous send still works afterwards.
    await append(id, 0, full);
    expect(receivedOf(id)).toBe(32);
    expect(chunkRows(id)).toBe(1);
  });

  it('refuses a gap after a nonzero prefix, and keeps exact replay plus the honest continuation working', async () => {
    const id = await open('gap-tail.bin', CHUNK * 2);
    const first = Buffer.alloc(CHUNK, 0x52);
    const second = Buffer.alloc(CHUNK, 0x53);
    await append(id, 0, first);
    expect(receivedOf(id)).toBe(CHUNK);
    const before = expiresOf(id);

    // Claiming offset 96 while the journal is at 64, with a complete correctly
    // hashed allowance: must be refused before any mutation.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: CHUNK + 32,
          sha256: sha(second), source: stream(second), declaredLength: String(CHUNK),
        }),
      'conflict',
    );
    expect(receivedOf(id)).toBe(CHUNK);
    expect(chunkRows(id)).toBe(1);
    expect(expiresOf(id)).toBe(before);

    // Rewinding below the acknowledged prefix with a differently sized body is
    // equally refused: only the recorded chunk at that exact boundary is replayable.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(second), source: stream(second), declaredLength: String(CHUNK),
        }),
      'conflict',
    );
    expect(receivedOf(id)).toBe(CHUNK);

    // A byte-identical replay of the acknowledged chunk is still answered from the ledger.
    const replay = await uploads.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(first), source: stream(first), declaredLength: String(CHUNK),
    });
    expect(replay.received).toBe(CHUNK);
    expect(receivedOf(id)).toBe(CHUNK);

    // …and the legitimate continuation from the acknowledged offset succeeds.
    await append(id, CHUNK, second);
    expect(receivedOf(id)).toBe(CHUNK * 2);
  });

  it('keeps malformed and out-of-range offsets on their explicit, stable errors', async () => {
    const id = await open('bounds.bin', 10);
    for (const offset of [-1, 1.5, Number.NaN]) {
      await expectCode(
        () =>
          uploads.appendChunk({
            projectUuid, sessionId: SESSION, uploadId: id, offset,
            sha256: '0'.repeat(64), source: stream(Buffer.alloc(1)),
          }),
        'bad_request',
      );
    }
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 11,
          sha256: '0'.repeat(64), source: stream(Buffer.alloc(1)),
        }),
      'bad_request',
    );
    expect(receivedOf(id)).toBe(0);
  });
});

describe('B · one keyed admission for concurrent identical creates', () => {
  it('two identical concurrent creates converge on one READY job, never a duplicate-key failure', async () => {
    const rid = reqId();
    const input = { projectUuid, sessionId: SESSION, path: 'dup.bin', bytes: 100, requestId: rid };

    const settled = await Promise.allSettled([uploads.create(input), uploads.create(input)]);
    const outcomes = settled.map((r) => (r.status === 'fulfilled' ? 'ok' : (r.reason as UploadError).code));
    expect(outcomes).toContain('ok');
    // The loser may only be a bounded, retryable conflict — never UNIQUE → 507.
    for (const code of outcomes) expect(['ok', 'conflict'], `outcome ${code}`).toContain(code);
    expect(
      (db.prepare('SELECT COUNT(*) c FROM uploads WHERE request_id = ?').get(rid) as { c: number }).c,
      'exactly one reservation for one idempotency key',
    ).toBe(1);

    // The retry after a refused race converges on the very same job.
    const replay = await uploads.create(input);
    expect(replay.created).toBe(false);
    expect(
      (db.prepare('SELECT COUNT(*) c FROM uploads WHERE request_id = ?').get(rid) as { c: number }).c,
    ).toBe(1);
  });

  it('different immutable metadata under the same key conflicts instead of converging', async () => {
    const rid = reqId();
    const first = await uploads.create({ projectUuid, sessionId: SESSION, path: 'meta.bin', bytes: 100, requestId: rid });
    expect(first.created).toBe(true);
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'other-meta.bin', bytes: 100, requestId: rid }),
      'conflict',
    );
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'meta.bin', bytes: 101, requestId: rid }),
      'conflict',
    );
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(1);
  });
});

describe('C · the body reader retains only the permitted bounded chunk', () => {
  it('never copies more than the allowance plus one sentinel byte, however large the source piece is', async () => {
    const id = await open('bounded.bin', CHUNK * 2);
    const giant = Buffer.alloc(CHUNK + 4 * 1024 * 1024, 0x5a);
    expect(giant.length).toBeGreaterThan(CHUNK);

    // Retention is measured where the retention actually happens: the size of the
    // buffer the reader assembles. One operation, restored in `finally`.
    type ConcatLike = (list: readonly Uint8Array[], total?: number) => Buffer;
    const original = Buffer.concat;
    let maxRetained = 0;
    (Buffer as unknown as { concat: ConcatLike }).concat = (list, total) => {
      const size = total ?? list.reduce((sum, part) => sum + part.length, 0);
      if (size > maxRetained) maxRetained = size;
      return original(list as never, total as never);
    };
    try {
      await expectCode(
        () =>
          uploads.appendChunk({
            projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
            sha256: sha(giant), source: stream(giant),
          }),
        'too_large',
      );
    } finally {
      (Buffer as unknown as { concat: ConcatLike }).concat = original as never;
    }

    // `allowed` is CHUNK: at most `allowed` permitted bytes plus one overflow sentinel.
    expect(maxRetained).toBeLessThanOrEqual(CHUNK + 1);
    expect(receivedOf(id)).toBe(0);
    expect(chunkRows(id)).toBe(0);
    expect(readFileSync(stagePath(id)).length).toBe(0);
  });
});

describe('D · trusted staging identity through every use', () => {
  it('a staging file that became a hardlink to somebody else\'s file is refused and their bytes are untouched', async () => {
    const id = await open('hard-stage.bin', 32);
    const foreign = join(dataDir, 'foreign-bytes.bin');
    const original = Buffer.alloc(32, 0x46);
    writeFileSync(foreign, original);

    unlinkSync(stagePath(id));
    linkSync(foreign, stagePath(id)); // same inode, link count 2: no longer a private stage

    const body = Buffer.alloc(32, 0x47);
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(body), source: stream(body), declaredLength: '32',
        }),
      'io_failed',
    );
    expect(readFileSync(foreign).equals(original), 'the foreign file was mutated').toBe(true);
    expect(receivedOf(id)).toBe(0);
  });

  it('a destination altered after the link but before the commit is quarantined, never audited', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('tampered-dest.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');

    // Same inode, hostile bytes: the destination no longer holds what the intent promised.
    const dest = join(store.workspaceDir(projectUuid), 'tampered-dest.bin');
    writeFileSync(dest, Buffer.alloc(STAGE_CONTENT.length, 0x7a));

    const fresh = build();
    await fresh.reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('tampered-dest.bin'), 'no success audit for an unprovable destination').toBe(0);
    expect(existsSync(dest), 'the evidence stays on disk').toBe(true);
  });

  it('an uncommitted intent whose staging anchor is missing is quarantined, never committed', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('anchorless.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');

    unlinkSync(stagePath(id)); // the retained anchor is gone; only the destination remains

    const fresh = build();
    await fresh.reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('anchorless.bin'), 'no success audit without the anchor').toBe(0);
    expect(existsSync(join(store.workspaceDir(projectUuid), 'anchorless.bin'))).toBe(true);
  });

  it('a foreign destination carrying equal bytes is quarantined, not adopted', async () => {
    const id = await stageFile('forged-dest.bin');
    db
      .prepare(`UPDATE uploads SET state = 'finalizing', expect_bytes = ?, expect_sha256 = ? WHERE id = ?`)
      .run(STAGE_CONTENT.length, sha(STAGE_CONTENT), id);
    const dest = join(store.workspaceDir(projectUuid), 'forged-dest.bin');
    // The destination is created while the stage still holds its own inode, so the
    // two can never be the same file — equal words, a foreign identity.
    writeFileSync(dest, STAGE_CONTENT);
    unlinkSync(stagePath(id)); // the retained anchor is gone

    await build().reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('forged-dest.bin')).toBe(0);
    expect(readFileSync(dest).equals(STAGE_CONTENT)).toBe(true);
  });

  it('a staging file with an unexpected extra link is refused before promotion', async () => {
    const id = await stageFile('extra-link.bin');
    linkSync(stagePath(id), join(store.workspaceDir(projectUuid), 'extra-link.bin.ally'));

    await expectCode(() => uploads.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(existsSync(join(store.workspaceDir(projectUuid), 'extra-link.bin'))).toBe(false);
    expect(auditRowsFor('extra-link.bin'), 'no success audit for an over-linked stage').toBe(0);
    expect(readFileSync(join(store.workspaceDir(projectUuid), 'extra-link.bin.ally')).equals(STAGE_CONTENT)).toBe(true);
    expect(stateOf(id)).not.toBe('committed');
  });

  it('replaying against a tampered staging region is refused', async () => {
    const id = await stageFile('tampered-stage.bin');
    // Same inode, different bytes inside the acknowledged prefix.
    const stage = readFileSync(stagePath(id));
    stage[0] = (stage[0] ?? 0) ^ 0xff;
    writeFileSync(stagePath(id), stage);

    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(STAGE_CONTENT), source: stream(STAGE_CONTENT), declaredLength: String(STAGE_CONTENT.length),
        }),
      'conflict',
    );
    expect(receivedOf(id)).toBe(STAGE_CONTENT.length);
  });
});

describe('E · create failure ownership and durability', () => {
  it('a stage open that fails before any handle exists releases the reservation and keeps admitting afterwards', async () => {
    const dir = store.uploadStageDir(projectUuid);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o500); // the open can no longer create anything in here
    try {
      await expectCode(
        () => uploads.create({ projectUuid, sessionId: SESSION, path: 'eacces.bin', bytes: 10, requestId: reqId() }),
        'io_failed',
      );
    } finally {
      chmodSync(dir, 0o700);
    }
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c, 'the reservation leaked').toBe(0);
    expect(existsSync(join(dir, 'eacces.bin'))).toBe(false);

    // A fresh admission succeeds, with the row, file and descriptor counts sane.
    const ok = await uploads.create({ projectUuid, sessionId: SESSION, path: 'after-failure.bin', bytes: 10, requestId: reqId() });
    expect(ok.created).toBe(true);
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(1);
    expect(existsSync(stagePath(ok.view.uploadId as string))).toBe(true);
  });
});

describe('F · resource accounting, expiry and failure isolation', () => {
  it('expires an abandoned upload at the clock boundary in the foreground, with no sweep having run', async () => {
    const rid = reqId();
    const created = await uploads.create({
      projectUuid, sessionId: SESSION, path: 'ttl-fg.bin', bytes: CHUNK, requestId: rid,
    });
    const id = created.view.uploadId as string;
    await append(id, 0, Buffer.alloc(CHUNK, 0x6b));
    const expiresAt = expiresOf(id);

    clock.advance(UPLOAD_TTL_MS); // exactly to the boundary, sweep never called
    const view = await uploads.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state).toBe('expired');
    expect(expiresOf(id)).toBe(expiresAt); // expiry is not a refresh
    // A retrying create with the same key must not revive it either.
    const replayed = await uploads.create({ projectUuid, sessionId: SESSION, path: 'ttl-fg.bin', bytes: CHUNK, requestId: rid });
    expect(replayed.created).toBe(false);
    expect(replayed.view.state).toBe('expired');
    // Foreground use, not the timer: the append is answered as a retired job.
    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: '0'.repeat(64), source: stream(Buffer.alloc(CHUNK)),
        }),
      'not_found',
    );
  });

  it('charges staging directories that have no journal row and refuses new admission there', async () => {
    const orphans = store.uploadStageDir(projectUuid);
    mkdirSync(orphans, { recursive: true, mode: 0o700 });
    for (let i = 0; i < MAX_OPEN_PER_PROJECT; i += 1) {
      writeFileSync(join(orphans, `${randomBytes(16).toString('base64url')}.part`), Buffer.alloc(64, 0x5c));
    }
    // No `uploads` row anywhere: the bytes are still real storage this project holds.
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'blocked.bin', bytes: 10, requestId: reqId() }),
      'conflict',
    );
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);
  });

  it('keeps charging a terminal job whose stage could not be cleaned, until the sweep reclaims it', async () => {
    const a = await open('charge-a.bin', MAXB);
    // A small live job beside the retained one, so the arithmetic below has a
    // live reservation in it: 100 live + MAXB retained + MAXB asked > 2x budget.
    await open('charge-b.bin', 100);

    // The unlink of `a`'s stage is refused by the filesystem, so `a` becomes
    // terminal while its reservation — a full ceiling of declared bytes — is
    // still held by a file on disk.
    const dir = store.uploadStageDir(projectUuid);
    chmodSync(dir, 0o500);
    try {
      await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: a });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(stateOf(a)).toBe('aborted');
    expect(existsSync(stagePath(a)), 'the evidence survived the failed cleanup').toBe(true);

    // That retained reservation must still be charged: a full-ceiling job on
    // top of it (100 live + MAXB retained + MAXB asked) crosses the 2x budget.
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'charge-c.bin', bytes: MAXB, requestId: reqId() }),
      'conflict',
    );
    // …while a job that fits inside what is genuinely still free is admitted.
    const small = await uploads.create({ projectUuid, sessionId: SESSION, path: 'charge-small.bin', bytes: 1, requestId: reqId() });
    expect(small.created).toBe(true);

    // The sweep retries the owned cleanup: once the stage is gone the charge is released.
    const swept = await uploads.sweep();
    expect(swept.reclaimedStages ?? 0).toBeGreaterThanOrEqual(1);
    expect(existsSync(stagePath(a))).toBe(false);
    expect(
      (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(a) as { stage_ino: number | null }).stage_ino,
      'the retained-storage marker is cleared only after a verified owned unlink',
    ).toBeNull();

    const after = await uploads.create({ projectUuid, sessionId: SESSION, path: 'charge-d.bin', bytes: MAXB, requestId: reqId() });
    expect(after.created).toBe(true);
  });

  it('a staging directory that cannot be used for one job does not stop boot recovery of another', async () => {
    const other = store.create({ slug: 'unit-b' }).project.uuid;

    // Job 1: this project's staging parent becomes unusable (a file, not a directory).
    const bad = await stageFile('bad-parent.bin');
    const crashing = build({ failAfterLink: true });
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: bad }), 'io_failed');
    expect(stateOf(bad)).toBe('finalizing');
    const dir = store.uploadStageDir(projectUuid);
    const parked = `${dir}.parked`;
    renameSync(dir, parked);
    writeFileSync(dir, 'not a directory');

    // Job 2: a healthy project whose interrupted finalize must still be recovered.
    const saved = projectUuid;
    projectUuid = other;
    try {
      const good = await stageFile('good-parent.bin');
      await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: good }), 'io_failed');
      expect(stateOf(good)).toBe('finalizing');

      await build().reconcileAll();
      expect(stateOf(good), 'the healthy job was not recovered').toBe('committed');
      expect(existsSync(join(store.workspaceDir(projectUuid), 'good-parent.bin'))).toBe(true);
      expect(recoveryOf(good)).toBeNull();
      expect(recoveryOf(bad), 'the unusable job failed closed instead of taking boot down').toBe('unknown');
      expect(existsSync(join(store.workspaceDir(saved), 'bad-parent.bin'))).toBe(true);
    } finally {
      projectUuid = saved;
      rmSync(dir, { force: true });
      renameSync(parked, dir);
    }
  });
});

// ── P6b2g · closing the remaining protocol gaps (M2.3-P6b2g) ─────────────────
//
// One describe per reviewed gap (G–J). Each case drives the REAL service over
// the REAL database and staging directory and asserts the invariant the gap
// says was missing — never the buggy behaviour. The hold seams park one
// operation at an exact instant; `vi.waitFor` only *observes* that the seam was
// reached (bounded, no sleeps as barriers), and every hold is released in a
// `finally` so a failing assertion can never leave a promise parked.

/** A deterministic hold point: `hold` parks one caller; `pass` releases it once. */
function seam(): { hold: () => Promise<void>; pass: () => void; snapshot: () => { open: number; max: number } } {
  const state = { open: 0, max: 0 };
  let release: (() => void) | undefined;
  const hold = (): Promise<void> => {
    state.open += 1;
    state.max = Math.max(state.max, state.open);
    return new Promise<void>((resolve) => {
      release = () => {
        state.open -= 1;
        resolve();
      };
    });
  };
  const pass = (): void => {
    const r = release;
    release = undefined;
    r?.();
  };
  const snapshot = () => ({ ...state });
  return { hold, pass, snapshot };
}

/** The id of the sole reservation in the journal — readable while a create is parked. */
function soleId(): string {
  return (db.prepare('SELECT id FROM uploads').get() as { id: string }).id;
}

/** A canonical-22 `.part` name with no journal row: a genuine orphan stage. */
function orphanPart(dir: string, bytes: number): string {
  const path = join(dir, `${randomBytes(16).toString('base64url')}.part`);
  writeFileSync(path, Buffer.alloc(bytes, 0x5a));
  return path;
}

describe('G · one operation stops at an exact instant, nothing half-made is observable', () => {
  it('a create held after its reserve admits no competitor and converges on release', async () => {
    const hold = seam();
    const svc = build({ holdCreateAfterReserve: hold.hold });
    const rid = reqId();
    const creating = svc.create({ projectUuid, sessionId: SESSION, path: 'held-create.bin', bytes: CHUNK, requestId: rid });
    await vi.waitFor(() => {
      expect(hold.snapshot().open).toBe(1);
    }, { timeout: 3000 });
    const id = soleId();
    try {
      // The reservation exists, the stage does not: a half-initialised job.
      expect(stateOf(id)).toBe('open');
      expect(existsSync(stagePath(id))).toBe(false);
      expect(receivedOf(id)).toBe(0);
      const expires = expiresOf(id);

      // A status that arrives mid-operation answers from the journal alone and
      // mutates nothing — it may not expire, reclaim or reconcile a job this
      // process owns — so the half-made job is reported, never refused.
      const parked = await svc.status({ projectUuid, sessionId: SESSION, uploadId: id });
      expect(parked.state).toBe('open');
      expect(parked.received).toBe(0);
      expect(parked.etag).toBeUndefined();
      // Every competing mutation gets one bounded refusal and mutates nothing.
      await expectCode(
        () =>
          svc.appendChunk({
            projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
            sha256: '0'.repeat(64), source: stream(Buffer.alloc(CHUNK)), declaredLength: String(CHUNK),
          }),
        'conflict',
      );
      await expectCode(() => svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
      await expectCode(() => svc.abort({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
      // A retried create under the same key is refused, never answered from
      // a job whose stage does not exist yet.
      await expectCode(
        () => svc.create({ projectUuid, sessionId: SESSION, path: 'held-create.bin', bytes: CHUNK, requestId: rid }),
        'conflict',
      );
      expect(chunkRows(id)).toBe(0);
      expect(receivedOf(id)).toBe(0);
      expect(expiresOf(id)).toBe(expires);
      expect(stateOf(id)).toBe('open');

      // The sweep is housekeeping: it skips the busy row rather than failing the pass.
      const swept = await svc.sweep();
      expect(swept.expired + swept.reaped + swept.reconciled + swept.quarantined).toBe(0);
      expect(stateOf(id)).toBe('open');
    } finally {
      hold.pass();
    }

    const result = await creating;
    expect(result.created).toBe(true);
    expect(result.view.state).toBe('open');
    expect(hold.snapshot().max, 'the hold engaged exactly once').toBe(1);
    expect(existsSync(stagePath(id))).toBe(true);

    // The retry after the window converges on the very same job, never a second one.
    const retry = await svc.create({ projectUuid, sessionId: SESSION, path: 'held-create.bin', bytes: CHUNK, requestId: rid });
    expect(retry.created).toBe(false);
    expect(retry.view.uploadId).toBe(id);
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(1);

    // …and the job is genuinely usable afterwards.
    const body = Buffer.alloc(CHUNK, 0x61);
    await svc.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(body), source: stream(body), declaredLength: String(CHUNK),
    });
    await svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(auditRowsFor('held-create.bin')).toBe(1);
  });

  it('a create held just before READY is not answerable, and one key never reserves twice', async () => {
    const hold = seam();
    const svc = build({ holdCreateBeforeReady: hold.hold });
    const rid = reqId();
    const creating = svc.create({ projectUuid, sessionId: SESSION, path: 'held-ready.bin', bytes: CHUNK, requestId: rid });
    await vi.waitFor(() => {
      expect(hold.snapshot().open).toBe(1);
    }, { timeout: 3000 });
    const id = soleId();
    try {
      // The stage is durable and its identity recorded, but READY has not been
      // answered — so the job is busy and answers nothing.
      expect(existsSync(stagePath(id))).toBe(true);
      expect((db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino)
        .not.toBeNull();
      expect(stateOf(id)).toBe('open');

      // The same instance refuses its own in-flight key…
      await expectCode(
        () => svc.create({ projectUuid, sessionId: SESSION, path: 'held-ready.bin', bytes: CHUNK, requestId: rid }),
        'conflict',
      );
      // A second instance cannot see this process's guard, but it still never
      // reserves a second row for the same key: the retry converges on the one
      // reservation that exists rather than answering READY from a job that is
      // still being set up.
      const other = build();
      const converged = await other.create({ projectUuid, sessionId: SESSION, path: 'held-ready.bin', bytes: CHUNK, requestId: rid });
      expect(converged.created, 'one key, one reservation — the retry converges').toBe(false);
      expect(converged.view.uploadId).toBe(id);
      expect((db.prepare('SELECT COUNT(*) c FROM uploads WHERE request_id = ?').get(rid) as { c: number }).c).toBe(1);
      const seen = await other.status({ projectUuid, sessionId: SESSION, uploadId: id });
      expect(seen.state).toBe('open');
      expect(seen.received).toBe(0);
      expect(existsSync(join(store.workspaceDir(projectUuid), 'held-ready.bin'))).toBe(false);
    } finally {
      hold.pass();
    }

    const result = await creating;
    expect(result.created).toBe(true);
    expect(result.view.state).toBe('open');
    const view = await build().status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state).toBe('open');
    expect(view.received).toBe(0);
  });

  it('publishes a create in order — file sync, directory sync, journal identity — and claims an identity only after both syncs', async () => {
    // M2.3 P6c1's publication order, observed step by step from inside the
    // real service: at each instant the journal itself is read, so the test
    // proves what was durable-when — not merely which calls happened in which
    // order on a mock.
    const observed: Array<{ step: string; stageIno: number | null; stageExists: boolean }> = [];
    const svc = build({
      observeCreateSync: (step) => {
        const id = soleId();
        observed.push({
          step,
          stageIno: (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino,
          stageExists: existsSync(stagePath(id)),
        });
      },
    });

    const result = await svc.create({ projectUuid, sessionId: SESSION, path: 'published-in-order.bin', bytes: CHUNK, requestId: reqId() });
    expect(result.created).toBe(true);
    expect(result.view.state).toBe('open');

    expect(observed.map((o) => o.step)).toEqual(['file_sync', 'dir_sync', 'persist_identity']);
    // Each sync publishes a stage that already exists on disk: the syncs are
    // durability barriers around a real file, not bookkeeping around a write.
    for (const o of observed) expect(o.stageExists, `${o.step} must observe a real stage file`).toBe(true);
    // …but the journal names no identity until the last of them: before
    // `persist_identity` the marker is NULL, which `#readyLocked` reads as
    // "interrupted before publication", never as a ready job. The old order
    // persisted first and synced after — a crash between the two left a row
    // claiming an identity the volume had not promised.
    expect(observed[0]?.stageIno, 'the file sync must precede any published identity').toBeNull();
    expect(observed[1]?.stageIno, 'the directory sync must precede any published identity').toBeNull();
    expect(observed[2]?.stageIno, 'persist_identity observes the row it just wrote').not.toBeNull();

    // After all three, the job is genuinely usable, identity and all.
    const view = await build().status({ projectUuid, sessionId: SESSION, uploadId: result.view.uploadId! });
    expect(view.state).toBe('open');
  });

  it('a body deadline that fires mid-read fails the append with `timeout` and releases the per-upload lock', async () => {
    const id = await open('deadline.bin', CHUNK);
    const deadline = new BodyTimeoutError();
    const progress: number[] = [];
    let settles = 0;
    const watch: ChunkBodyWatch = {
      progress: (bytes) => { progress.push(bytes); },
      settled: () => { settles += 1; },
      // The deadline expires the moment the reader registers its cancel —
      // exactly the race `attach` settles instead of leaving a read waiting
      // on a socket that will never speak again.
      attach: (cancel) => { cancel(deadline); return () => {}; },
    };

    const body = Buffer.alloc(CHUNK, 0x64);
    const svc = build();
    await expectCode(
      () => svc.appendChunk({
        projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
        sha256: sha(body), source: stream(body), declaredLength: String(CHUNK), bodyWatch: watch,
      }),
      'timeout',
    );
    // The failed read charged nothing, published nothing, and settled its
    // watch exactly once so no deadline can outlive it.
    expect(receivedOf(id)).toBe(0);
    expect(stateOf(id)).toBe('open');
    expect(progress, 'no payload byte was consumed before the cancel').toEqual([]);
    expect(settles).toBe(1);
    // The service's `finally` released the single-flight lock: on this very
    // same instance — whose guard would answer `conflict` if the lock
    // leaked — the very same offset now succeeds.
    await svc.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(body), source: stream(body), declaredLength: String(CHUNK),
    });
    expect(receivedOf(id)).toBe(CHUNK);
  });

  it('a finalize held after its durable intent links nothing until released, and audits exactly once', async () => {
    const body = Buffer.alloc(CHUNK, 0x62);
    const id = await open('held-intent.bin', CHUNK);
    await append(id, 0, body);
    const dest = join(store.workspaceDir(projectUuid), 'held-intent.bin');

    const hold = seam();
    const svc = build({ holdFinalizeAfterIntent: hold.hold });
    const finalizing = svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    await vi.waitFor(() => {
      expect(hold.snapshot().open).toBe(1);
    }, { timeout: 3000 });
    try {
      // The intent is durable: finalizing, no link, no audit row.
      expect(stateOf(id)).toBe('finalizing');
      expect(recoveryOf(id)).toBeNull();
      expect(existsSync(dest)).toBe(false);
      expect(existsSync(stagePath(id))).toBe(true);
      expect(auditRowsFor('held-intent.bin')).toBe(0);

      // Competitors get the bounded busy refusal; the sweep skips the owned row.
      await expectCode(() => svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
      await expectCode(() => svc.abort({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
      // The status answers from the journal alone: the parked finalize is
      // reported as `finalizing` and nothing about it is advanced.
      const parked = await svc.status({ projectUuid, sessionId: SESSION, uploadId: id });
      expect(parked.state).toBe('finalizing');
      expect(parked.etag, 'no etag may be advertised before cleanup is proven').toBeUndefined();
      const swept = await svc.sweep();
      expect(swept.reconciled + swept.quarantined, 'the sweep must not race an owned finalize').toBe(0);
      expect(stateOf(id)).toBe('finalizing');
      expect(existsSync(dest)).toBe(false);
    } finally {
      hold.pass();
    }

    const done = await finalizing;
    expect(done.etag).toBe(`"sha256-${sha(body)}"`);
    expect(stateOf(id)).toBe('committed');
    expect(readFileSync(dest).equals(body)).toBe(true);
    expect(existsSync(stagePath(id))).toBe(false);
    expect(auditRowsFor('held-intent.bin')).toBe(1);

    // An idempotent replay of the finalize answers the same etag, audits nothing new.
    const again = await svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(again.etag).toBe(done.etag);
    expect(auditRowsFor('held-intent.bin')).toBe(1);
  });

  it('a finalize held after the link reports no result until released, then commits exactly once', async () => {
    const body = Buffer.alloc(CHUNK, 0x63);
    const id = await open('held-link.bin', CHUNK);
    await append(id, 0, body);
    const dest = join(store.workspaceDir(projectUuid), 'held-link.bin');

    const hold = seam();
    const svc = build({ holdFinalizeAfterLink: hold.hold });
    const finalizing = svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    await vi.waitFor(() => {
      expect(hold.snapshot().open).toBe(1);
    }, { timeout: 3000 });
    try {
      // The link landed, but no commit result has been written yet.
      expect(stateOf(id)).toBe('finalizing');
      expect(existsSync(dest)).toBe(true);
      expect(auditRowsFor('held-link.bin'), 'no audit before the commit is proven').toBe(0);
      // The journal answers, but nothing yet: a `finalizing` job that has not
      // proven its commit carries no result and no etag.
      const parked = await svc.status({ projectUuid, sessionId: SESSION, uploadId: id });
      expect(parked.state).toBe('finalizing');
      expect(parked.etag).toBeUndefined();
      await expectCode(() => svc.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'conflict');
    } finally {
      hold.pass();
    }

    const done = await finalizing;
    expect(done.etag).toBe(`"sha256-${sha(body)}"`);
    expect(stateOf(id)).toBe('committed');
    expect(auditRowsFor('held-link.bin')).toBe(1);
    expect(existsSync(stagePath(id))).toBe(false);
    expect(statSync(dest).nlink).toBe(1);
    expect(readFileSync(dest).equals(body)).toBe(true);
  });
});

describe('H · orphan staging bytes and slots are charged globally and fail closed', () => {
  it("charges one project's orphan bytes against a create in another project", async () => {
    const other = store.create({ slug: 'unit-b' }).project.uuid;
    const dir = store.uploadStageDir(projectUuid);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    orphanPart(dir, 3100); // 3100 unaccounted bytes anywhere on the volume

    // The other project's own budget is untouched (0 + 1000 <= 2048), but the
    // global one sees this project's orphans: 3100 + 1000 > 4096 → refused.
    await expectCode(
      () => uploads.create({ projectUuid: other, sessionId: SESSION, path: 'blocked.bin', bytes: 1000, requestId: reqId() }),
      'conflict',
    );
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);

    // Control: a create that fits the very same arithmetic is admitted.
    const ok = await uploads.create({ projectUuid: other, sessionId: SESSION, path: 'fits.bin', bytes: 996, requestId: reqId() });
    expect(ok.created, '3100 + 996 = 4096, exactly the global ceiling').toBe(true);
  });

  it('adds orphans from several projects together against the global ceiling', async () => {
    const b = store.create({ slug: 'unit-b' }).project.uuid;
    const c = store.create({ slug: 'unit-c' }).project.uuid;
    for (const uuid of [b, c]) {
      const dir = store.uploadStageDir(uuid);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      orphanPart(dir, 1600);
    }
    // Each project's orphans alone fit the budget; together (3200) they refuse
    // a 900-byte create in a third project: 3200 + 900 > 4096.
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'collective.bin', bytes: 900, requestId: reqId() }),
      'conflict',
    );
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);
    const ok = await uploads.create({ projectUuid, sessionId: SESSION, path: 'collective-small.bin', bytes: 896, requestId: reqId() });
    expect(ok.created, '3200 + 896 = 4096, exactly the global ceiling').toBe(true);
  });

  it('fills the 32 global job slots from two projects until admission refuses, and reopens when one frees', async () => {
    const other = store.create({ slug: 'unit-b' }).project.uuid;
    const third = store.create({ slug: 'unit-c' }).project.uuid;
    // 24 orphan stages in this project: 24 of the 32 global slots.
    const dir = store.uploadStageDir(projectUuid);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const parts: string[] = [];
    for (let i = 0; i < 24; i += 1) parts.push(orphanPart(dir, 8));

    // 8 open jobs fill the second project's own per-project cap…
    for (let i = 0; i < MAX_OPEN_PER_PROJECT; i += 1) {
      await uploads.create({ projectUuid: other, sessionId: SESSION, path: `slot-${i}.bin`, bytes: 10, requestId: reqId() });
    }
    // …and 24 orphans + 8 jobs = the global 32: a create in the third project
    // is refused even though that project's own budget and count are empty.
    await expectCode(
      () => uploads.create({ projectUuid: third, sessionId: SESSION, path: 'slot-full.bin', bytes: 10, requestId: reqId() }),
      'conflict',
    );
    expect((db.prepare('SELECT COUNT(*) c FROM uploads WHERE project_uuid = ?').get(third) as { c: number }).c).toBe(0);

    // Releasing one orphan slot reopens admission for the refused project.
    rmSync(parts[0] as string);
    const ok = await uploads.create({ projectUuid: third, sessionId: SESSION, path: 'slot-free.bin', bytes: 10, requestId: reqId() });
    expect(ok.created).toBe(true);
  });

  it('fails closed when any staging directory cannot be measured, and admits again when it can', async () => {
    // ── Direct inventory: an absent staging directory is a provable zero ──
    expect(store.uploadStagingInventory().find((p) => p.projectUuid === projectUuid)).toBeUndefined();

    // ── An empty, real staging directory measures zero entries ──
    const dir = store.uploadStageDir(projectUuid);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    expect(store.uploadStagingInventory().find((p) => p.projectUuid === projectUuid))
      .toEqual({ projectUuid, entries: [] });

    // ── A regular file where the directory belongs is a provable zero too ──
    // It structurally cannot parent a `.part` entry — the boot test's case.
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(dir, 'not a directory');
    expect(store.uploadStagingInventory().find((p) => p.projectUuid === projectUuid)).toBeUndefined();
    rmSync(dir, { force: true });

    // ── A symlinked staging root is unmeasurable: admission fails closed ──
    mkdirSync(join(dataDir, 'elsewhere'), { recursive: true });
    symlinkSync(join(dataDir, 'elsewhere'), dir);
    expect(() => store.uploadStagingInventory()).toThrow();
    await expectCode(() => open('fail-closed-root.bin', 10), 'io_failed');
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);
    rmSync(dir, { force: true });

    // ── A non-regular entry inside a real staging directory: fail closed ──
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    symlinkSync('/etc/passwd', join(dir, 'planted'));
    expect(() => store.uploadStagingInventory()).toThrow();
    await expectCode(() => open('fail-closed-entry.bin', 10), 'io_failed');
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);
    rmSync(join(dir, 'planted'), { force: true });

    // ── A subdirectory in the trusted staging area: fail closed ──
    mkdirSync(join(dir, 'nested'));
    expect(() => store.uploadStagingInventory()).toThrow();
    await expectCode(() => open('fail-closed-nested.bin', 10), 'io_failed');
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(0);
    rmSync(join(dir, 'nested'), { recursive: true, force: true });

    // ── Measurable again: admission resumes ──
    const ok = await open('measured-again.bin', 10);
    expect(ok).toBeTypeOf('string');
  });

  it('charges only the bytes a retained stage holds over its reservation, and releases them on reclaim', async () => {
    const id = await open('overage.bin', CHUNK);
    await append(id, 0, Buffer.alloc(CHUNK, 0x61));
    // The unlink is refused by the filesystem, so the job retires with its
    // bytes really still on the volume: 64 declared, 64 on disk.
    const dir = store.uploadStageDir(projectUuid);
    chmodSync(dir, 0o500);
    try {
      await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: id });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(stateOf(id)).toBe('aborted');
    expect(existsSync(stagePath(id)), 'the evidence survived the failed cleanup').toBe(true);
    expect((db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino)
      .not.toBeNull();

    // The retained stage now quietly holds 1100 bytes — 1036 more than its
    // 64-byte reservation. Charged: 64 (declared, by the reservation query)
    // + 1036 (excess, by the inventory) = 1100 of the 2048-byte budget.
    writeFileSync(stagePath(id), Buffer.alloc(1100, 0x62));
    await expectCode(
      () => uploads.create({ projectUuid, sessionId: SESSION, path: 'overage-blocked.bin', bytes: 950, requestId: reqId() }),
      'conflict',
    );
    const fits = await uploads.create({ projectUuid, sessionId: SESSION, path: 'overage-fits.bin', bytes: 948, requestId: reqId() });
    expect(fits.created, '64 + 1036 + 948 = 2048, exactly the budget').toBe(true);

    // The sweep reclaims the retained stage and the whole charge goes with it.
    const swept = await uploads.sweep();
    expect(swept.reclaimedStages).toBeGreaterThanOrEqual(1);
    expect(existsSync(stagePath(id))).toBe(false);
    expect((db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino)
      .toBeNull();
    // Retire the control job too, so the only thing that ever held bytes here
    // is gone: the full budget admits a maximum-size create once more.
    await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: fits.view.uploadId! });
    const after = await uploads.create({ projectUuid, sessionId: SESSION, path: 'overage-after.bin', bytes: MAXB, requestId: reqId() });
    expect(after.created, 'the whole budget is free once the evidence is gone').toBe(true);
  });
});

describe('I · the body reader owns its memory and its listeners', () => {
  it('never aliases the producer’s backing buffer: mutating the input cannot change what was read', async () => {
    const giant = Buffer.alloc(CHUNK * 8, 0x5a);
    let kept: readonly Buffer[] = [];
    const read = await readBoundedChunk(Readable.from(giant), CHUNK, (retained) => {
      kept = retained;
    });
    expect(read.over, 'a piece larger than the allowance is an overflow').toBe(true);
    expect(read.bytes.length).toBe(CHUNK + 1); // the allowance plus one sentinel byte
    expect(kept).toHaveLength(1);
    const keptBytes = kept[0] as Buffer;
    expect(keptBytes.length).toBe(CHUNK + 1);
    // The retained bytes live in the reader's own allocation, never in the
    // buffer the producer handed over.
    expect(keptBytes.buffer).not.toBe(giant.buffer);
    expect(read.bytes.buffer).not.toBe(giant.buffer);
    giant.fill(0); // hostile input: rewrite the producer's memory after the read
    expect(keptBytes.equals(Buffer.alloc(CHUNK + 1, 0x5a))).toBe(true);
    expect(read.bytes.equals(Buffer.alloc(CHUNK + 1, 0x5a))).toBe(true);
  });

  it('drops every reader-scoped listener on settle and never accumulates across five reads', async () => {
    const src = new PassThrough();
    for (let round = 0; round < 5; round += 1) {
      const payload = Buffer.alloc(CHUNK + 1, 0x41 + round);
      const done = readBoundedChunk(src, CHUNK);
      src.write(payload);
      const res = await done;
      expect(res.over).toBe(true);
      expect(res.bytes.equals(payload)).toBe(true);
      expect(src.listenerCount('data')).toBe(0);
      expect(src.listenerCount('end')).toBe(0);
      expect(src.listenerCount('close')).toBe(0);
      expect(src.listenerCount('error'), 'only the closure-free swallow survives').toBe(1);
      // The overflow paused the source — a reader never leaves a body flowing —
      // and a paused stream does not restart on a new 'data' listener. With no
      // reader attached, resuming simply discards the parked remainder, so the
      // next round begins from a flowing stream again.
      src.resume();
    }
    // A late `error` from the connection must be swallowed, never thrown.
    expect(() => src.emit('error', new Error('late'))).not.toThrow();
    expect(src.listenerCount('error')).toBe(1);
    src.destroy();
  });

  it('rejects a source that dies mid-body, and answers an already-ended source with an empty read', async () => {
    function* dying(): Generator<Buffer> {
      yield Buffer.alloc(8, 0x41);
      throw new Error('body source failed');
    }
    // A truncated body must never read as a complete short one.
    await expect(readBoundedChunk(Readable.from(dying()), CHUNK)).rejects.toThrow();

    const ended = new PassThrough();
    ended.end();
    const res = await readBoundedChunk(ended, CHUNK);
    expect(res.over).toBe(false);
    expect(res.bytes.length).toBe(0);
  });

  it('reports every piece’s length to a watch and settles a pending read with the deadline’s own error', async () => {
    const src = new PassThrough();
    let cancel: ((err: unknown) => void) | undefined;
    let settles = 0;
    const progress: number[] = [];
    const watch: ChunkBodyWatch = {
      progress: (bytes) => { progress.push(bytes); },
      settled: () => { settles += 1; },
      attach: (c) => { cancel = c; return () => { cancel = undefined; }; },
    };

    const reading = readBoundedChunk(src, CHUNK, undefined, watch);
    src.write(Buffer.alloc(8, 0x41));
    src.write(Buffer.alloc(4, 0x42));
    // Every payload piece reports its length, in arrival order, so the policy
    // layer — not this reader — decides which of them reset the clock.
    await vi.waitFor(() => { expect(progress).toEqual([8, 4]); }, { timeout: 2000 });

    // The deadline expires mid-read: the promise settles with the very error
    // it was cancelled with — never a hang on a socket that went quiet.
    const deadline = new BodyTimeoutError();
    cancel?.(deadline);
    await expect(reading).rejects.toBe(deadline);
    expect(settles, 'the watch settles exactly once, in either direction').toBe(1);
    // The reader left nothing of itself on the stream.
    expect(src.listenerCount('data')).toBe(0);
    expect(src.listenerCount('end')).toBe(0);
    expect(src.listenerCount('close')).toBe(0);
    src.destroy();
  });

  it('a completed read settles its watch once and unregisters its cancel, so a deadline can never fire into finished work', async () => {
    const src = new PassThrough();
    let settles = 0;
    let detaches = 0;
    const watch: ChunkBodyWatch = {
      progress: () => {},
      settled: () => { settles += 1; },
      attach: () => () => { detaches += 1; },
    };

    const body = Buffer.alloc(CHUNK, 0x42);
    const reading = readBoundedChunk(src, CHUNK, undefined, watch);
    src.write(body);
    src.end();
    const res = await reading;
    expect(res.over).toBe(false);
    expect(res.bytes.equals(body)).toBe(true);
    expect(settles, 'a finished read stops the monitoring at once').toBe(1);
    expect(detaches, 'the cancel is unregistered on settle').toBe(1);
    src.destroy();
  });
});

describe('J · recovery answers only from proven identity and proven durability', () => {
  it('answers a replay only from the recorded inode: an equal-content replacement is refused', async () => {
    const id = await stageFile('replay-identity.bin');
    const stage = stagePath(id);
    const original = readFileSync(stage);
    const originalIno = lstatSync(stage).ino;
    // The replacement is created while the original still exists and then
    // renamed over it: this filesystem recycles a just-freed inode number, so
    // an unlink-then-create could hand the replacement the *recorded* inode
    // and pass the identity check by accident. The rename preserves the
    // replacement's own inode, which was provably allocated as a second file.
    const elsewhere = `${stage}.swap`;
    writeFileSync(elsewhere, original);
    try {
      unlinkSync(stage);
      renameSync(elsewhere, stage);
    } finally {
      rmSync(elsewhere, { force: true });
    }
    expect(lstatSync(stage).ino, 'the replacement must be a different file').not.toBe(originalIno);
    expect(readFileSync(stage).equals(original), '…and byte-identical to it').toBe(true);

    await expectCode(
      () =>
        uploads.appendChunk({
          projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
          sha256: sha(STAGE_CONTENT), source: stream(STAGE_CONTENT), declaredLength: String(STAGE_CONTENT.length),
        }),
      'conflict',
    );
    expect(receivedOf(id)).toBe(STAGE_CONTENT.length);
    expect(chunkRows(id)).toBe(1);
  });

  it('quarantines an interrupted finalize whose retained stage was truncated, and commits nothing', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('truncated-anchor.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');

    // The link never became visible; the anchor that survived is short of what
    // the intent promised — an unprovable outcome, not an optimstic reopen.
    unlinkSync(join(store.workspaceDir(projectUuid), 'truncated-anchor.bin'));
    truncateSync(stagePath(id), STAGE_CONTENT.length - 1);

    await build().reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('truncated-anchor.bin'), 'no success audit for unprovable bytes').toBe(0);
    expect(existsSync(stagePath(id)), 'the evidence stays on disk').toBe(true);
  });

  it('quarantines an interrupted finalize whose retained stage was tampered with in place', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('tampered-anchor.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');

    unlinkSync(join(store.workspaceDir(projectUuid), 'tampered-anchor.bin'));
    // Same inode, hostile byte: the anchor no longer holds the promised digest.
    const stage = readFileSync(stagePath(id));
    stage[0] = (stage[0] ?? 0) ^ 0xff;
    writeFileSync(stagePath(id), stage);

    await build().reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('tampered-anchor.bin')).toBe(0);
    expect(existsSync(stagePath(id))).toBe(true);
  });

  it('quarantines an interrupted finalize whose retained stage gained a second name', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('overlinked-anchor.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');

    unlinkSync(join(store.workspaceDir(projectUuid), 'overlinked-anchor.bin'));
    linkSync(stagePath(id), `${stagePath(id)}.ally`); // two names: no longer private

    await build().reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('overlinked-anchor.bin')).toBe(0);
    expect(readFileSync(stagePath(id)).equals(STAGE_CONTENT), 'the evidence stays intact').toBe(true);
  });

  it('a destination with equal bytes but a foreign inode is quarantined, not adopted', async () => {
    const id = await stageFile('foreign-identity.bin');
    db
      .prepare(`UPDATE uploads SET state = 'finalizing', expect_bytes = ?, expect_sha256 = ? WHERE id = ?`)
      .run(STAGE_CONTENT.length, sha(STAGE_CONTENT), id);
    const dest = join(store.workspaceDir(projectUuid), 'foreign-identity.bin');
    // Equal words, a foreign identity — while the retained anchor is still the
    // recorded inode: identity decides, never digest equality.
    writeFileSync(dest, STAGE_CONTENT);

    await build().reconcileAll();
    expect(stateOf(id)).toBe('finalizing');
    expect(recoveryOf(id)).toBe('unknown');
    expect(auditRowsFor('foreign-identity.bin')).toBe(0);
    expect(readFileSync(dest).equals(STAGE_CONTENT), 'the foreign destination is untouched').toBe(true);
    expect(existsSync(stagePath(id)), 'the anchor stays on disk').toBe(true);
  });

  it('recovery that cannot fsync the destination directory commits nothing, and the next pass completes it', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('recovery-durable.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');
    const dest = join(store.workspaceDir(projectUuid), 'recovery-durable.bin');
    expect(existsSync(dest)).toBe(true);

    // Durability cannot be established: no commit result, no audit row, no
    // quarantine either — this is not an unprovable outcome, just an
    // unproven one, and the evidence stays for the next pass.
    const blocked = build({ failRecoveryDestDirFsync: true });
    await blocked.reconcileAll();
    expect(stateOf(id), 'durability could not be proven, so nothing was committed').toBe('finalizing');
    expect(recoveryOf(id)).toBeNull();
    expect(auditRowsFor('recovery-durable.bin'), 'no audit before the directory is durable').toBe(0);
    expect(existsSync(dest)).toBe(true);

    const fresh = build();
    await fresh.reconcileAll();
    expect(stateOf(id)).toBe('committed');
    expect(auditRowsFor('recovery-durable.bin')).toBe(1);
    const view = await fresh.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.etag).toBe(`"sha256-${sha(STAGE_CONTENT)}"`);
    expect(existsSync(stagePath(id))).toBe(false);
  });

  it('clears a retained-storage marker only after a directory fsync proves the removal', async () => {
    const id = await open('marker-durability.bin', CHUNK);
    // Retire the job with its stage still on disk…
    const dir = store.uploadStageDir(projectUuid);
    chmodSync(dir, 0o500);
    try {
      await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: id });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(stateOf(id)).toBe('aborted');
    // …then the unlink lands without its directory fsync ever succeeding:
    // the name is gone, but the volume may not know it yet.
    unlinkSync(stagePath(id));
    chmodSync(dir, 0o100); // searchable, not readable: the fsync open fails
    const blocked = await uploads.sweep();
    expect(blocked.reclaimedStages, 'nothing may be reclaimed on an unproven removal').toBe(0);
    expect(
      (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino,
      'the charge stays with evidence the volume has not confirmed gone',
    ).not.toBeNull();

    // Readable again: the fsync proves the prior removal, marker clears.
    chmodSync(dir, 0o700);
    const swept = await uploads.sweep();
    expect(swept.reclaimedStages).toBeGreaterThanOrEqual(1);
    expect(
      (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino,
    ).toBeNull();
    const ok = await open('marker-freed.bin', MAXB);
    expect(ok).toBeTypeOf('string');
  });

  it('one staging directory that cannot be cleaned holds its charge without stopping the sweep of the others', async () => {
    const other = store.create({ slug: 'unit-b' }).project.uuid;
    const saved = projectUuid;

    // Job A (this project): retires while its staging parent is unusable.
    const a = await open('iso-a.bin', CHUNK);
    const dir = store.uploadStageDir(projectUuid);
    renameSync(dir, `${dir}.parked`);
    writeFileSync(dir, 'not a directory');
    try {
      await uploads.abort({ projectUuid, sessionId: SESSION, uploadId: a });
    } finally {
      rmSync(dir, { force: true });
      renameSync(`${dir}.parked`, dir);
    }
    expect(stateOf(a)).toBe('aborted');
    // The staging root could not be inspected, so the removal could not be
    // proven: the abort fails closed. The bytes stay on disk and the row keeps
    // its retained-storage marker — and its charge — rather than claiming a
    // cleanup this process cannot vouch for.
    expect(existsSync(stagePath(a)), 'an unproven removal leaves the evidence in place').toBe(true);
    expect(
      (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(a) as { stage_ino: number | null }).stage_ino,
      'the retained-storage marker survives with it',
    ).not.toBeNull();

    // Job B (the healthy project): an abandoned upload past its TTL.
    projectUuid = other;
    try {
      const b = await open('iso-b.bin', CHUNK);
      clock.advance(UPLOAD_TTL_MS + 1);

      const swept = await uploads.sweep();
      expect(swept.expired, 'the healthy row after the broken one was still swept').toBeGreaterThanOrEqual(1);
      expect(stateOf(b)).toBe('expired');
      expect(existsSync(stagePath(b))).toBe(false);
      expect(
        (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(b) as { stage_ino: number | null }).stage_ino,
        'the healthy row released its charge',
      ).toBeNull();
      // The broken row failed closed alone: its state landed while its evidence
      // stayed on disk. Once the directory is usable again, the same sweep
      // pass also reclaims that evidence like any other retained stage.
      expect(stateOf(a)).toBe('aborted');
      expect(existsSync(stagePath(a)), 'reclaimed now that its directory is measurable again').toBe(false);
      expect(
        (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(a) as { stage_ino: number | null }).stage_ino,
        'and its charge goes with it',
      ).toBeNull();
    } finally {
      projectUuid = saved;
    }
  });

  it('surfaces a systemic journal failure from sweep and reconcileAll instead of reporting clean', async () => {
    db.exec('ALTER TABLE uploads RENAME TO uploads_hidden');
    const svc = build();

    let sweepErr: unknown;
    try {
      await svc.sweep();
    } catch (err) {
      sweepErr = err;
    }
    expect(sweepErr, 'a sweep that could not read the journal must not answer success').toBeDefined();
    expect((sweepErr as { code?: unknown }).code).toMatch(/^SQLITE_/);

    let reconcileErr: unknown;
    try {
      await svc.reconcileAll();
    } catch (err) {
      reconcileErr = err;
    }
    expect(reconcileErr, 'an unreadable journal must surface from boot recovery too').toBeDefined();
    expect((reconcileErr as { code?: unknown }).code).toMatch(/^SQLITE_/);

    db.exec('ALTER TABLE uploads_hidden RENAME TO uploads');
  });
});

// ── P6b2h regressions: terminal events that already happened, an uncertain
// stat, and a create interrupted before its stage was published ──────────────
//
// Each group is written against the invariant, never against the buggy
// behaviour. The bounded probes exist so a reader that never settles FAILS the
// test instead of hanging it; they are observation windows, never deadlines.

/** Fails a promise that has not settled inside `ms`. A test timer, never a product one. */
async function bounded<T>(p: Promise<T>, ms = 500): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`still pending after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** The retained-storage marker: non-null means "these bytes may still be on the volume". */
function markerOf(id: string): number | null {
  return (db.prepare('SELECT stage_ino FROM uploads WHERE id = ?').get(id) as { stage_ino: number | null }).stage_ino;
}

describe('K · a source whose terminal events happened before the reader (P6b2h)', () => {
  it('answers a source that already ended normally with an empty read, not a pending promise', async () => {
    const src = Readable.from([Buffer.from('done')]);
    for await (const chunk of src) {
      /* 'end' has now fired; a listener attached later will never see it again */
      void chunk;
    }
    expect(src.readableEnded, 'the terminal event really did happen first').toBe(true);
    expect(src.destroyed).toBe(true);

    const res = await bounded(readBoundedChunk(src, CHUNK));
    expect(res.over).toBe(false);
    expect(res.bytes.length, 'nothing is left to read; the caller judges that against the chunk').toBe(0);
  });

  it('rejects a source destroyed before its end ever fired', async () => {
    const src = new Readable({ read() {} });
    src.destroy();
    await once(src, 'close');
    expect(src.readableEnded).toBe(false);
    expect(src.destroyed).toBe(true);

    await expect(bounded(readBoundedChunk(src, CHUNK))).rejects.toThrow(/closed before the chunk ended/);
  });

  it('rejects an aborted, IncomingMessage-style source with the error it recorded', async () => {
    const src = new Readable({ read() {} });
    src.on('error', () => {
      /* the stream records its own error; nothing here may take the process down */
    });
    src.push(Buffer.alloc(CHUNK - 1, 0x61)); // bytes that arrived before the client vanished
    src.destroy(Object.assign(new Error('aborted'), { code: 'ECONNRESET' }));
    // A plain promise: `events.once` would also listen for 'error' and reject
    // with it, which is not what this case is about.
    await new Promise<void>((resolve) => src.on('close', () => resolve()));
    expect(src.readableEnded).toBe(false);
    expect(String(src.errored)).toContain('aborted');

    // The recorded error is what rejects — never a short but "valid" body built
    // from the partial bytes that were still buffered.
    await expect(bounded(readBoundedChunk(src, CHUNK))).rejects.toThrow(/aborted/);
  });

  it('still settles a terminal event that arrives after registration', async () => {
    const src = new PassThrough();
    const reading = bounded(readBoundedChunk(src, CHUNK));
    src.destroy();
    await expect(reading).rejects.toThrow(/closed before the chunk ended/);
  });

  it('a late error after an overflow is still swallowed, with no reader listener left behind', async () => {
    const src = new PassThrough();
    const payload = Buffer.alloc(CHUNK + 1, 0x42);
    const done = bounded(readBoundedChunk(src, CHUNK));
    src.write(payload);
    const res = await done;
    expect(res.over).toBe(true);
    expect(res.bytes.equals(payload)).toBe(true);
    expect(src.listenerCount('data')).toBe(0);
    expect(src.listenerCount('end')).toBe(0);
    expect(src.listenerCount('close')).toBe(0);
    expect(src.listenerCount('error'), 'only the closure-free swallow survives').toBe(1);
    expect(() => src.emit('error', new Error('late'))).not.toThrow();
    src.destroy();
  });
});

describe('L · an uncertain stat is never a proven absence (P6b2h)', () => {
  it('a committed cleanup-pending stage whose stat fails keeps its marker, its file and its charge; a clean retry completes it', async () => {
    const id = await stageFile('uncertain-cleanup.bin');
    const crashing = build({ failBeforeStageUnlink: true });
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('committed');
    const stage = stagePath(id);
    expect(existsSync(stage)).toBe(true);
    const etag = `"sha256-${sha(STAGE_CONTENT)}"`;

    // The staging parent is healthy and a directory fsync would succeed, so the
    // ONLY thing that could say "the name is gone" is the stat that failed.
    const blocked = build({ failStageLstat: true });
    const view = await blocked.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state).toBe('committed');
    expect(view.etag, 'no result is claimed from an uncertain stat').toBeUndefined();
    expect(existsSync(stage), 'the evidence is untouched').toBe(true);
    expect(markerOf(id), 'the retained-storage charge stays').not.toBeNull();
    expect(auditRowsFor('uncertain-cleanup.bin'), 'the commit was audited once, before the fault').toBe(1);

    const fresh = build();
    const done = await fresh.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(done.etag).toBe(etag);
    expect(existsSync(stage), 'a stat that really proves absence lets the cleanup land').toBe(false);
    expect(markerOf(id)).toBeNull();
  });

  it('an aborted retained stage whose stat fails keeps its charge until a clean retry reclaims it', async () => {
    const id = await open('uncertain-abort.bin', CHUNK);
    const blocked = build({ failStageLstat: true });
    await blocked.abort({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(stateOf(id)).toBe('aborted');
    expect(existsSync(stagePath(id)), 'no unlink is attempted on an uncertain stat').toBe(true);
    expect(markerOf(id)).not.toBeNull();

    const fresh = build();
    const swept = await fresh.sweep();
    expect(swept.reclaimedStages).toBeGreaterThanOrEqual(1);
    expect(existsSync(stagePath(id))).toBe(false);
    expect(markerOf(id)).toBeNull();
  });

  it('a finalizing job whose destination stat fails is never reset to open, committed or audited, and other work continues', async () => {
    const crashing = build({ failAfterLink: true });
    const id = await stageFile('uncertain-dest.bin');
    await expectCode(() => crashing.finalize({ projectUuid, sessionId: SESSION, uploadId: id }), 'io_failed');
    expect(stateOf(id)).toBe('finalizing');

    const blocked = build({ failTargetLstat: true });
    await blocked.reconcileAll();
    expect(stateOf(id), 'an uncertain destination is not an absent one').toBe('finalizing');
    expect(recoveryOf(id), 'transient, so it stays retryable rather than quarantined').toBeNull();
    expect(auditRowsFor('uncertain-dest.bin'), 'nothing was committed or audited').toBe(0);
    expect(existsSync(join(store.workspaceDir(projectUuid), 'uncertain-dest.bin')), 'the destination is untouched').toBe(true);

    // Unrelated work on the very same instance keeps progressing.
    const other = await blocked.create({
      projectUuid, sessionId: SESSION, path: 'uncertain-continue.bin', bytes: CHUNK, requestId: reqId(),
    });
    expect(other.created, 'an unrelated job still opens while one stat fails').toBe(true);
    const body = Buffer.alloc(CHUNK, 0x63);
    const continued = await blocked.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: other.view.uploadId!, offset: 0,
      sha256: sha(body), source: stream(body), declaredLength: String(CHUNK),
    });
    expect(continued.received).toBe(CHUNK);

    const fresh = build();
    await fresh.reconcileAll();
    expect(stateOf(id)).toBe('committed');
    expect(auditRowsFor('uncertain-dest.bin')).toBe(1);
  });

  it('a genuinely missing stage is reclaimed once its staging directory is usable again', async () => {
    const id = await open('genuine-missing.bin', CHUNK);
    db.prepare(`UPDATE uploads SET state = 'aborted', terminal_at = ? WHERE id = ?`).run(isoFrom(clock.now()), id);
    unlinkSync(stagePath(id)); // the name really is gone

    const dir = store.uploadStageDir(projectUuid);
    renameSync(dir, `${dir}.parked`);
    writeFileSync(dir, 'not a directory'); // the parent is unusable: absence cannot be *proven*
    try {
      const blockedSweep = await build().sweep();
      expect(blockedSweep.reclaimedStages, 'an unusable staging root proves nothing').toBe(0);
      expect(markerOf(id), 'so the charge stays with the evidence').not.toBeNull();
    } finally {
      rmSync(dir, { force: true });
      renameSync(`${dir}.parked`, dir);
    }

    const swept = await build().sweep();
    expect(swept.reclaimedStages).toBeGreaterThanOrEqual(1);
    expect(markerOf(id)).toBeNull();
  });

  it('a terminal row whose stage stat fails is never reaped', async () => {
    const id = await open('uncertain-reap.bin', CHUNK);
    const blocked = build({ failStageLstat: true });
    await blocked.abort({ projectUuid, sessionId: SESSION, uploadId: id }); // stage retained
    expect(existsSync(stagePath(id))).toBe(true);

    clock.advance(UPLOAD_RETENTION_MS + 1);
    const swept = await build({ failStageLstat: true }).sweep();
    expect(swept.reaped, 'nothing is reaped on an uncertain stat').toBe(0);
    expect(stateOf(id), 'the journal row survives with its evidence').toBe('aborted');

    const clean = await build().sweep();
    expect(clean.reaped).toBeGreaterThanOrEqual(1);
    expect(existsSync(stagePath(id))).toBe(false);
  });
});

describe('M · a create interrupted before its stage was published is never a ready job (P6b2h)', () => {
  /** Exactly the durable row `#reserve` commits, before any stage exists. */
  function reserveOpenRow(relative: string, bytes: number): { id: string; requestId: string } {
    // The staging root exists on any volume a create has reached; make it so
    // these fixtures are byte-identical to a real reservation.
    mkdirSync(store.uploadStageDir(projectUuid), { recursive: true, mode: 0o700 });
    const id = randomBytes(16).toString('base64url');
    const requestId = reqId();
    const now = isoFrom(clock.now());
    db.prepare(
      `INSERT INTO uploads (id, project_uuid, session_id, request_id, path, bytes, received,
                            chunk_bytes, state, recovery, created_at, updated_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'open', NULL, ?, ?, ?)`,
    ).run(id, projectUuid, SESSION, requestId, relative, bytes, CHUNK, now, now, isoFrom(clock.now() + UPLOAD_TTL_MS));
    return { id, requestId };
  }

  /** Publishes a stage identity from the file really on disk, as `#openJob` does. */
  function publishIdentity(id: string): void {
    const st = lstatSync(stagePath(id));
    db.prepare('UPDATE uploads SET stage_dev = ?, stage_ino = ? WHERE id = ?').run(st.dev, st.ino, id);
  }

  /** The acknowledged-prefix ledger row `#append` would have written. */
  function recordChunk(id: string, body: Buffer): void {
    db.prepare(
      'INSERT INTO upload_chunks (upload_id, offset_bytes, length, sha256, accepted_at) VALUES (?, 0, ?, ?, ?)',
    ).run(id, body.length, sha(body), isoFrom(clock.now()));
    db.prepare('UPDATE uploads SET received = ? WHERE id = ?').run(body.length, id);
  }

  it('a reserved row with no stage is re-established as a job that really accepts its first chunk', async () => {
    const { id, requestId } = reserveOpenRow('crash-reserved.bin', CHUNK);
    expect(markerOf(id)).toBeNull();
    expect(existsSync(stagePath(id)), 'nothing was staged yet').toBe(false);

    // The service the crash destroyed is gone: this is a NEW instance over the
    // same journal and the same volume, with fresh locks. Not a held live create.
    const restarted = build();
    const view = await restarted.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state, 'no bytes were ever acknowledged, so the stage may be re-created').toBe('open');
    expect(view.received).toBe(0);
    expect(existsSync(stagePath(id)), 'exclusively, under a name this journal owns').toBe(true);
    expect(markerOf(id), 'and only once the identity is published').not.toBeNull();

    // "Ready" is proved, not asserted: the job accepts its first chunk and
    // commits exactly once.
    const body = Buffer.alloc(CHUNK, 0x62);
    await restarted.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(body), source: stream(body), declaredLength: String(CHUNK),
    });
    const done = await restarted.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(done.etag).toBe(`"sha256-${sha(body)}"`);
    expect(auditRowsFor('crash-reserved.bin')).toBe(1);
    expect(readFileSync(join(store.workspaceDir(projectUuid), 'crash-reserved.bin')).equals(body)).toBe(true);

    // The interrupted key converges on the same job — never a second row.
    const replay = await restarted.create({
      projectUuid, sessionId: SESSION, path: 'crash-reserved.bin', bytes: CHUNK, requestId,
    });
    expect(replay.created).toBe(false);
    expect(replay.view.uploadId).toBe(id);
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c).toBe(1);

    // A NEW key opens a separate job, and it works too.
    const fresh = await restarted.create({
      projectUuid, sessionId: SESSION, path: 'crash-reserved-next.bin', bytes: CHUNK, requestId: reqId(),
    });
    expect(fresh.created).toBe(true);
    expect(fresh.view.uploadId).not.toBe(id);
  });

  it('a stage that exists without a published identity is preserved, charged and the job retired', async () => {
    const { id } = reserveOpenRow('crash-unowned.bin', CHUNK);
    const planted = Buffer.alloc(1030, 0x7a); // 1030 bytes nobody can prove are this journal's
    writeFileSync(stagePath(id), planted); // bytes nobody can prove are this journal's

    const restarted = build();
    const view = await restarted.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state).toBe('aborted');
    expect(readFileSync(stagePath(id)).equals(planted), 'unowned evidence is preserved, never adopted').toBe(true);
    expect(markerOf(id), 'and never claimed as this journal\'s own').toBeNull();

    // Conservatively charged: the evidence bytes are really on the volume, so
    // they really refuse admission. 1030 preserved + 1024 requested > 2048.
    await expectCode(
      () => restarted.create({ projectUuid, sessionId: SESSION, path: 'blocked-by-evidence.bin', bytes: 1024, requestId: reqId() }),
      'conflict',
    );
    expect(
      (db.prepare('SELECT COUNT(*) c FROM uploads WHERE path = ?').get('blocked-by-evidence.bin') as { c: number }).c,
      'no job is admitted against storage the volume cannot honour',
    ).toBe(0);

    // Control: the same arithmetic 12 bytes lighter fits to the very ceiling —
    // 1030 + 1018 = 2048 — so the refusal above was the preserved bytes.
    const fits = await restarted.create({
      projectUuid, sessionId: SESSION, path: 'fits-beside-evidence.bin', bytes: 1018, requestId: reqId(),
    });
    expect(fits.created, 'the charge is exactly the evidence, not a lock-out').toBe(true);

    const swept = await restarted.sweep();
    expect(swept.orphanStages, 'the preserved bytes are counted as an orphan').toBeGreaterThanOrEqual(1);
    expect(readFileSync(stagePath(id)).equals(planted), 'and never swept away while charged').toBe(true);
  });

  it('an acknowledged prefix whose stage identity was never published is retired, never zero-filled', async () => {
    const { id } = reserveOpenRow('crash-prefix.bin', CHUNK * 2);
    const prefix = Buffer.alloc(CHUNK, 0x64);
    writeFileSync(stagePath(id), prefix); // the bytes really on disk
    recordChunk(id, prefix); // ...and the ledger that told the client they were durable

    const restarted = build();
    const view = await restarted.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state).toBe('aborted');
    expect(view.received, 'the acknowledged length is reported honestly').toBe(CHUNK);
    expect(readFileSync(stagePath(id)).equals(prefix), 'the acknowledged bytes are never rewritten').toBe(true);

    const next = Buffer.alloc(CHUNK, 0x65);
    await expectCode(
      () => restarted.appendChunk({
        projectUuid, sessionId: SESSION, uploadId: id, offset: CHUNK,
        sha256: sha(next), source: stream(next), declaredLength: String(CHUNK),
      }),
      'not_found',
    );
    expect(receivedOf(id)).toBe(CHUNK);
    expect(chunkRows(id), 'no chunk is invented in place of the lost stage').toBe(1);
    expect(auditRowsFor('crash-prefix.bin')).toBe(0);
  });

  it('a job interrupted after the identity was published is READY and continues to a proven commit', async () => {
    const { id } = reserveOpenRow('crash-ready.bin', CHUNK);
    writeFileSync(stagePath(id), Buffer.alloc(0)); // the empty stage the dying create had made
    publishIdentity(id);

    const restarted = build();
    const view = await restarted.status({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(view.state, 'identity published means READY').toBe('open');
    expect(view.received).toBe(0);

    const body = Buffer.alloc(CHUNK, 0x66);
    await restarted.appendChunk({
      projectUuid, sessionId: SESSION, uploadId: id, offset: 0,
      sha256: sha(body), source: stream(body), declaredLength: String(CHUNK),
    });
    expect(receivedOf(id)).toBe(CHUNK);
    const done = await restarted.finalize({ projectUuid, sessionId: SESSION, uploadId: id });
    expect(done.etag).toBe(`"sha256-${sha(body)}"`);
    expect(auditRowsFor('crash-ready.bin')).toBe(1);
    expect(readFileSync(join(store.workspaceDir(projectUuid), 'crash-ready.bin')).equals(body)).toBe(true);
  });

  it('boot recovery retires the interrupted rows and leaves the ready one usable', async () => {
    const reserved = reserveOpenRow('boot-reserved.bin', CHUNK);
    const unowned = reserveOpenRow('boot-unowned.bin', CHUNK);
    writeFileSync(stagePath(unowned.id), Buffer.alloc(CHUNK, 0x7a));
    const ready = reserveOpenRow('boot-ready.bin', CHUNK);
    writeFileSync(stagePath(ready.id), Buffer.alloc(0));
    publishIdentity(ready.id);

    const restarted = build();
    await restarted.reconcileAll();
    expect(stateOf(reserved.id), 'no bytes were acknowledged: re-created, not refused').toBe('open');
    expect(markerOf(reserved.id), 'with an identity this process published').not.toBeNull();
    expect(stateOf(unowned.id), 'evidence that cannot be owned is retired').toBe('aborted');
    expect(existsSync(stagePath(unowned.id)), 'and preserved for an operator').toBe(true);
    expect(stateOf(ready.id), 'a READY job is untouched by boot recovery').toBe('open');
    expect((await restarted.status({ projectUuid, sessionId: SESSION, uploadId: ready.id })).state).toBe('open');
  });

  it('a conflicting retry of a retired key is still a conflict, and the retirement is terminal', async () => {
    const { id, requestId } = reserveOpenRow('terminal-retry.bin', CHUNK);
    writeFileSync(stagePath(id), Buffer.alloc(CHUNK, 0x7a)); // evidence nobody can prove is ours
    const restarted = build();
    await restarted.status({ projectUuid, sessionId: SESSION, uploadId: id }); // retires it
    expect(stateOf(id)).toBe('aborted');

    // Different immutable metadata under the same key is not a retry of anything.
    await expectCode(
      () => restarted.create({ projectUuid, sessionId: SESSION, path: 'terminal-retry.bin', bytes: CHUNK + 1, requestId }),
      'conflict',
    );
    // The same metadata keeps answering the terminal view, idempotently.
    const replay = await restarted.create({
      projectUuid, sessionId: SESSION, path: 'terminal-retry.bin', bytes: CHUNK, requestId,
    });
    expect(replay.created).toBe(false);
    expect(replay.view.state).toBe('aborted');
    expect(stateOf(id)).toBe('aborted');
    expect((db.prepare('SELECT COUNT(*) c FROM uploads').get() as { c: number }).c, 'no duplicate row').toBe(1);
  });
});
