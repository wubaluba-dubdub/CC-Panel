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
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, truncateSync, writeFileSync, unlinkSync } from 'node:fs';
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
