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
import { chmodSync, linkSync, mkdtempSync, mkdirSync, renameSync, rmSync, existsSync, readFileSync, truncateSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  type UploadsServiceOptions,
  type UploadErrorCode,
} from '../../src/server/services/uploads.service.js';
import { FakeClock } from '../helpers/fake-clock.js';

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
