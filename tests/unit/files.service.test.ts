/**
 * M2.3 P2 — the file service, as tests (docs/FILES.md §8's contract). Real database, real temp
 * data dir, a real project created through the real store, so `uuid -> projects/<uuid>/workspace`
 * is the production mapping, not a second one. The last describe() collects every error message
 * the suite produced and proves that none carries a path, the temp root, or an errno.
 */
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, initDb } from '../../src/server/db.js';
import { initCrypto, resetCrypto } from '../../src/server/crypto.js';
import { AuditEvent, AuditMetaError, AuditService } from '../../src/server/services/audit.service.js';
import { BINARY_SNIFF_BYTES, EDITOR_MAX_BYTES, FileError, type FileErrorCode, FilesService, LIST_PAGE_SIZE, NEW_DIR_MODE, NEW_FILE_MODE, fileErrorForErrno } from '../../src/server/services/files.service.js';
import { NOTIFICATION_RULES, ruleFor } from '../../src/server/services/notification-rules.js';
import { ProjectStoreService } from '../../src/server/services/project-store.service.js';
import { ProjectsRepository } from '../../src/server/services/projects.service.js';
import { PathEscape, type PathEscapeCode } from '../../src/server/utils/contain-path.js';
import { AUDIT_EVENTS } from '../../src/shared/types.js';
import { FakeClock } from '../helpers/fake-clock.js';

const KEY = randomBytes(32).toString('base64');
const UNKNOWN_UUID = '11111111-1111-1111-1111-111111111111';
/** The sentinel shape the existing secret tests use, as a *filename*. */
const CRED_NAME = 'sk-ant-0123456789abcdef.txt';

let dataDir: string;
let clock: FakeClock;
let projects: ProjectsRepository;
let store: ProjectStoreService;
let audit: AuditService;
let files: FilesService;
let uuid: string;
let ws: string;
/** Every error message this suite has seen, for the hygiene proof at the end. */
const seen: Set<string> = new Set();

const sha = (body: Buffer): string => createHash('sha256').update(body).digest('hex');
const etagOf = (body: Buffer): string => `"sha256-${sha(body)}"`;
const write = (rel: string, body: Buffer | string): string => {
  const path = join(ws, rel); writeFileSync(path, body, { mode: NEW_FILE_MODE }); return path;
};
const bytes = (rel: string): Buffer => readFileSync(join(ws, rel));
/** A staging file must never survive — on success or on any failure. */
const tmpLeft = (rel = '.'): string[] => readdirSync(join(ws, rel)).filter((n) => n.endsWith('.tmp'));
const auditRows = (): { event: string; outcome: string; meta_json: string }[] =>
  getDb().prepare('SELECT event, outcome, meta_json FROM audit_log ORDER BY id').all() as { event: string; outcome: string; meta_json: string }[];
const metaOf = (i: number): Record<string, unknown> => JSON.parse(auditRows()[i]!.meta_json) as Record<string, unknown>;

/** Awaits a rejection, records its message for §16, and fails if nothing was thrown. */
async function rejected(promise: Promise<unknown>): Promise<Error> {
  try { await promise; } catch (err) {
    const failure = err instanceof Error ? err : new Error(String(err));
    seen.add(failure.message);
    return failure;
  }
  throw new Error('expected the operation to be refused, but it succeeded');
}
async function fileRefused(promise: Promise<unknown>, code: FileErrorCode): Promise<void> {
  const failure = await rejected(promise);
  expect(failure, `expected FileError ${code}`).toBeInstanceOf(FileError);
  expect((failure as FileError).code).toBe(code);
}
async function escapeRefused(promise: Promise<unknown>, code: PathEscapeCode): Promise<void> {
  const failure = await rejected(promise);
  expect(failure, `expected PathEscape ${code}`).toBeInstanceOf(PathEscape);
  expect((failure as PathEscape).code).toBe(code);
}

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'panel-files-'));
  mkdirSync(join(dataDir, 'projects'), { recursive: true, mode: 0o700 });
  clock = new FakeClock();
  initDb(join(dataDir, 'panel.db'));
  resetCrypto();
  initCrypto(KEY);
  projects = new ProjectsRepository({ clock });
  store = new ProjectStoreService({ dataDir, clock, projects });
  audit = new AuditService({ clock });
  files = new FilesService({ projects, store, audit, clock });
  uuid = store.create({ slug: 'files-proj' }).project.uuid;
  ws = store.workspaceDir(uuid);
});

afterEach(() => {
  closeDb();
  resetCrypto();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('the exported contract', () => {
  it('exports every limit in one place, at the numbers FILES.md §5 sets', () => {
    expect(EDITOR_MAX_BYTES).toBe(2 * 1024 * 1024);
    expect(LIST_PAGE_SIZE).toBe(1000);
    expect(BINARY_SNIFF_BYTES).toBe(8000);
    expect(NEW_FILE_MODE).toBe(0o644);
    expect(NEW_DIR_MODE).toBe(0o755);
  });

  it('adds exactly five file events to the closed set, each with an explicit silent rule', () => {
    const five = [AuditEvent.FileDownloaded, AuditEvent.FileWritten, AuditEvent.FileRenamed, AuditEvent.FileDeleted, AuditEvent.FileUploaded] as const;
    expect([...five].sort()).toEqual(['file.deleted', 'file.downloaded', 'file.renamed', 'file.uploaded', 'file.written']);
    expect(AUDIT_EVENTS.filter((name) => name.startsWith('file.')).sort()).toEqual([...five].sort());
    expect(new Set(Object.values(AuditEvent))).toEqual(new Set(AUDIT_EVENTS));
    for (const event of five) {
      expect(Object.hasOwn(NOTIFICATION_RULES, event), event).toBe(true);
      expect(ruleFor(event), event).toBeNull();
    }
  });

  /**
   * P3 item 5. One test per errno: each of these four says something about the
   * *volume*, and until now each was laundered into `outside_root` — a path refusal
   * for a full disk, which is the one thing it is not. `io_failed` is the code P3
   * maps to 507 and reports to the operator without a path in the body.
   */
  describe('the storage errnos map to io_failed', () => {
    function expectStorageErrno(errno: string): void {
      expect(fileErrorForErrno(errno), errno).toBe('io_failed');
      const failure = new FileError(fileErrorForErrno(errno)!);
      expect(failure.message, errno).toBe('storage error');
      expect(failure.code, errno).toBe('io_failed');
    }

    it('ENOSPC — the volume is full', () => expectStorageErrno('ENOSPC'));
    it('EDQUOT — the quota is exhausted', () => expectStorageErrno('EDQUOT'));
    it('EIO — the device reported an I/O error', () => expectStorageErrno('EIO'));
    it('EROFS — the volume is mounted read-only', () => expectStorageErrno('EROFS'));

    it('keeps a permission refusal failing closed, and unknown errnos unnamed', () => {
      expect(fileErrorForErrno('EACCES')).toBeUndefined();
      expect(fileErrorForErrno('EPERM')).toBeUndefined();
      expect(fileErrorForErrno(undefined)).toBeUndefined();
      expect(fileErrorForErrno('ENOENT')).toBe('not_found');
      expect(fileErrorForErrno('ELOOP')).toBeUndefined();
    });
  });
});

describe('1 · list', () => {
  it('lists the root, gives directories bytes 0, and reports mode and ISO mtime', async () => {
    write('a.txt', 'x'); mkdirSync(join(ws, 'sub'), { mode: NEW_DIR_MODE });
    const page = await files.list(uuid, '');
    expect(page.nextCursor).toBeNull();
    expect(page.entries.find((e) => e.name === 'a.txt')).toEqual({
      name: 'a.txt', kind: 'file', bytes: 1, mode: NEW_FILE_MODE,
      mtime: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/) });
    expect(page.entries.find((e) => e.name === 'sub')).toMatchObject({ kind: 'dir', bytes: 0, mode: NEW_DIR_MODE });
    expect(readdirSync(ws)).toContain('sub');
  });

  it('orders names by UTF-8 bytes, where localeCompare would disagree', async () => {
    for (const name of ['a.txt', 'B.txt', 'Z.txt', 'é.txt']) write(name, 'x');
    expect((await files.list(uuid, '')).entries.map((e) => e.name)).toEqual(['B.txt', 'Z.txt', 'a.txt', 'é.txt']);
  });

  it('pages at exactly 1000 with an exclusive cursor, then returns the 1001st', async () => {
    for (let i = 1; i <= 1001; i += 1) write(`p${String(i).padStart(4, '0')}.txt`, 'x');
    const first = await files.list(uuid, '');
    expect(first.entries).toHaveLength(LIST_PAGE_SIZE);
    expect(first.entries[999]!.name).toBe('p1000.txt');
    expect(first.nextCursor).toBe('p1000.txt');
    const second = await files.list(uuid, '', first.nextCursor!);
    expect(second.entries.map((e) => e.name)).toEqual(['p1001.txt']); // exclusive: no repeat of the cursor row
    expect(second.nextCursor).toBeNull();
    rmSync(join(ws, 'p1001.txt'));
    const exact = await files.list(uuid, '');
    expect(exact.entries).toHaveLength(LIST_PAGE_SIZE);
    expect(exact.nextCursor).toBeNull();
  });

  it('reports a symlink and a symlinked directory as symlink, and never follows either', async () => {
    write('target.txt', 'payload');
    mkdirSync(join(ws, 'inner'));
    symlinkSync(join(ws, 'target.txt'), join(ws, 'link'));
    symlinkSync(join(ws, 'inner'), join(ws, 'dirlink'));
    const kinds = new Map((await files.list(uuid, '')).entries.map((e) => [e.name, e.kind]));
    expect(kinds.get('link')).toBe('symlink');
    expect(kinds.get('dirlink')).toBe('symlink');
    expect(kinds.get('target.txt')).toBe('file');
    await escapeRefused(files.list(uuid, 'link'), 'symlink');
    await escapeRefused(files.list(uuid, 'dirlink'), 'symlink');
  });

  it('refuses a file with not_a_directory and a missing directory with not_found', async () => {
    write('flat.txt', 'x');
    await fileRefused(files.list(uuid, 'flat.txt'), 'not_a_directory');
    await fileRefused(files.list(uuid, 'nowhere'), 'not_found');
    expect(auditRows()).toHaveLength(0);
  });
});

describe('2 · readText', () => {
  it('returns the text, the byte count and a quoted strong etag, and is never audited', async () => {
    const body = Buffer.from('سلام — hello\n', 'utf8');
    write('note.txt', body);
    const out = await files.readText(uuid, 'note.txt');
    expect(out.text).toBe(body.toString('utf8'));
    expect(out.bytes).toBe(body.length);
    expect(out.etag).toBe(etagOf(body)); expect(out.etag).toMatch(/^"sha256-[0-9a-f]{64}"$/);
    expect(auditRows()).toHaveLength(0);
  });

  it('round-trips a Persian filename with Persian content', async () => {
    const name = 'گزارش-۱۲۳.txt'.normalize('NFC');
    const body = 'متن فارسی با اعداد ۱۲۳'.normalize('NFC');
    write(name, body);
    expect((await files.readText(uuid, name)).text).toBe(body);
    expect((await files.list(uuid, '')).entries.some((e) => e.name === name)).toBe(true);
    expect(auditRows()).toHaveLength(0);
  });

  it('accepts exactly 2 MiB, refuses one byte more, and downloads the too-big file anyway', async () => {
    write('big.txt', Buffer.alloc(EDITOR_MAX_BYTES, 0x61));
    expect((await files.readText(uuid, 'big.txt')).bytes).toBe(EDITOR_MAX_BYTES);
    write('bigger.txt', Buffer.alloc(EDITOR_MAX_BYTES + 1, 0x61));
    await fileRefused(files.readText(uuid, 'bigger.txt'), 'too_large_for_editor');
    const download = await files.openDownload(uuid, 'bigger.txt'); // no size cap on a download
    expect(download.bytes).toBe(EDITOR_MAX_BYTES + 1);
    download.stream.destroy();
    expect(auditRows().map((r) => r.event)).toEqual(['file.downloaded']); // the reads were not audited
  });

  it('calls a NUL at byte 7999 binary, one at byte 8000 through, and bad UTF-8 binary', async () => {
    const early = Buffer.alloc(BINARY_SNIFF_BYTES, 0x61);
    early[BINARY_SNIFF_BYTES - 1] = 0;
    write('early.bin', early);
    await fileRefused(files.readText(uuid, 'early.bin'), 'binary');
    const late = Buffer.alloc(BINARY_SNIFF_BYTES + 1, 0x61);
    late[BINARY_SNIFF_BYTES] = 0;
    write('late.txt', late);
    const out = await files.readText(uuid, 'late.txt');
    expect(out.bytes).toBe(BINARY_SNIFF_BYTES + 1);
    expect(out.text.charCodeAt(BINARY_SNIFF_BYTES)).toBe(0);
    write('bad.bin', Buffer.from([0x61, 0x62, 0xff, 0xfe, 0x63]));
    await fileRefused(files.readText(uuid, 'bad.bin'), 'binary');
    expect(auditRows()).toHaveLength(0);
  });

  it('refuses a directory with not_a_file and a missing file with not_found', async () => {
    mkdirSync(join(ws, 'adir'));
    await fileRefused(files.readText(uuid, 'adir'), 'not_a_file');
    await fileRefused(files.readText(uuid, 'nope.txt'), 'not_found');
  });
});

describe('3 · openDownload', () => {
  it('records the row before the stream exists and streams the bytes it hashed', async () => {
    const body = Buffer.from('download me');
    write('d.txt', body);
    const download = await files.openDownload(uuid, 'd.txt');
    expect(auditRows()).toHaveLength(1); // still one row, with nobody having read the stream
    expect(auditRows()[0]!.event).toBe('file.downloaded');
    expect(auditRows()[0]!.outcome).toBe('success');
    expect(metaOf(0)).toEqual({ projectUuid: uuid, path: 'd.txt', bytes: body.length });
    expect(download.bytes).toBe(body.length);
    expect(download.etag).toBe(etagOf(body));
    expect(download.filename).toBe('d.txt');
    const chunks: Buffer[] = [];
    for await (const chunk of download.stream) chunks.push(Buffer.from(chunk as Buffer));
    expect(Buffer.concat(chunks)).toEqual(body);
  });

  it('takes the filename from the last component only', async () => {
    mkdirSync(join(ws, 'nested')); write('nested/f.txt', 'x');
    const download = await files.openDownload(uuid, 'nested/f.txt');
    expect(download.filename).toBe('f.txt');
    download.stream.destroy();
  });

  it('refuses a directory with not_a_file and a missing file with not_found', async () => {
    mkdirSync(join(ws, 'adir'));
    await fileRefused(files.openDownload(uuid, 'adir'), 'not_a_file');
    await fileRefused(files.openDownload(uuid, 'nope'), 'not_found');
    expect(auditRows()).toHaveLength(0);
  });
});

describe('4 · writeText', () => {
  it('refuses a missing or weak If-Match before touching the file', async () => {
    write('w.txt', 'original');
    const before = bytes('w.txt');
    await fileRefused(files.writeText(uuid, 'w.txt', 'new', undefined), 'precondition_required');
    await fileRefused(files.writeText(uuid, 'w.txt', 'new', ''), 'precondition_required');
    await fileRefused(files.writeText(uuid, 'w.txt', 'new', `W/"sha256-${sha(before)}"`), 'stale_version');
    expect(bytes('w.txt')).toEqual(before);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });

  it('refuses a stale etag when the file changed underneath, and writes nothing', async () => {
    write('w.txt', 'v1');
    const stale = (await files.readText(uuid, 'w.txt')).etag;
    write('w.txt', 'v2 written by someone else');
    await fileRefused(files.writeText(uuid, 'w.txt', 'v3', stale), 'stale_version');
    expect(bytes('w.txt').toString()).toBe('v2 written by someone else');
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });

  it('saves atomically: new etag, 0o755 -> 0o644, no tmp, exactly one file.written row', async () => {
    const path = write('w.txt', 'v1');
    chmodSync(path, 0o755);
    const saved = await files.writeText(uuid, 'w.txt', 'v2 — متن', etagOf(bytes('w.txt')));
    const body = Buffer.from('v2 — متن', 'utf8');
    expect(saved).toEqual({ etag: etagOf(body), bytes: body.length });
    expect(bytes('w.txt')).toEqual(body);
    expect(statSync(path).mode & 0o777).toBe(NEW_FILE_MODE); // started at 0o755
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(1);
    expect(auditRows()[0]!.event).toBe('file.written');
    expect(metaOf(0)).toEqual({ projectUuid: uuid, path: 'w.txt', bytes: body.length, sha256: sha(body) });
  });

  it('refuses to create: a missing target is not_found', async () => {
    await fileRefused(files.writeText(uuid, 'none.txt', 'x', '"sha256-0"'), 'not_found');
    expect(auditRows()).toHaveLength(0);
  });
});

describe('5 · the atomic save, through its test seam', () => {
  it('leaves the original bytes and no tmp when the save fails between fsync and rename', async () => {
    const path = write('settings.json', '{"a":1}');
    const original = bytes('settings.json');
    const modeBefore = statSync(path).mode & 0o777;
    const failing = new FilesService({ projects, store, audit, clock, failBeforeRename: true });
    const failure = await rejected(failing.writeText(uuid, 'settings.json', '{"a":2}', etagOf(original)));
    // An injected failure carries no errno this vocabulary knows, so it fails closed —
    // exactly as contain-path's `denied` step does.
    expect(failure).toBeInstanceOf(PathEscape);
    expect((failure as PathEscape).code).toBe('outside_root');
    expect(bytes('settings.json')).toEqual(original);
    expect(statSync(path).mode & 0o777).toBe(modeBefore);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });
});

describe('6 · createFile', () => {
  it('creates at NEW_FILE_MODE, audits created: true, and never replaces anything', async () => {
    const saved = await files.createFile(uuid, 'new.txt', 'content');
    const body = Buffer.from('content');
    expect(saved).toEqual({ etag: etagOf(body), bytes: body.length });
    expect(bytes('new.txt')).toEqual(body);
    expect(statSync(join(ws, 'new.txt')).mode & 0o777).toBe(NEW_FILE_MODE);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(1);
    expect(metaOf(0)).toEqual({ projectUuid: uuid, path: 'new.txt', bytes: body.length, sha256: sha(body), created: true });
    write('taken.txt', 'keep me');
    await fileRefused(files.createFile(uuid, 'taken.txt', 'x'), 'exists');
    expect(bytes('taken.txt').toString()).toBe('keep me');
    await fileRefused(files.createFile(uuid, 'missing/new.txt', 'x'), 'not_found');
    write('plain.txt', 'x');
    await fileRefused(files.createFile(uuid, 'plain.txt/inner.txt', 'x'), 'not_a_directory');
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(1); // the three refusals were silent
  });
});

describe('7 · mkdir', () => {
  it('creates at NEW_DIR_MODE, audits kind dir, and refuses exists and not_found', async () => {
    await files.mkdir(uuid, 'fresh');
    expect(statSync(join(ws, 'fresh')).isDirectory()).toBe(true);
    expect(statSync(join(ws, 'fresh')).mode & 0o777).toBe(NEW_DIR_MODE);
    expect(metaOf(0)).toEqual({ projectUuid: uuid, path: 'fresh', kind: 'dir' });
    mkdirSync(join(ws, 'taken'));
    await fileRefused(files.mkdir(uuid, 'taken'), 'exists');
    await fileRefused(files.mkdir(uuid, 'missing/deep'), 'not_found');
    expect(auditRows()).toHaveLength(1);
  });
});

describe('8 · rename', () => {
  it('moves the file, audits from/to, and refuses a missing source or an existing target', async () => {
    write('old.txt', 'body');
    await files.rename(uuid, 'old.txt', 'new.txt');
    expect(existsSync(join(ws, 'old.txt'))).toBe(false);
    expect(bytes('new.txt').toString()).toBe('body');
    expect(metaOf(0)).toEqual({ projectUuid: uuid, from: 'old.txt', to: 'new.txt' });
    write('a.txt', 'A'); write('b.txt', 'B');
    await fileRefused(files.rename(uuid, 'ghost.txt', 'c.txt'), 'not_found');
    await fileRefused(files.rename(uuid, 'a.txt', 'b.txt'), 'exists');
    expect(bytes('a.txt').toString()).toBe('A');
    expect(bytes('b.txt').toString()).toBe('B');
    expect(auditRows()).toHaveLength(1); // the two refusals were silent
  });
});

describe('9 · remove', () => {
  it('unlinks a file and audits file.deleted with kind file', async () => {
    write('gone.txt', 'x');
    await files.remove(uuid, 'gone.txt');
    expect(existsSync(join(ws, 'gone.txt'))).toBe(false);
    expect(metaOf(0)).toEqual({ projectUuid: uuid, path: 'gone.txt', kind: 'file' });
  });

  it('removes an empty directory and refuses a non-empty one with not_empty', async () => {
    mkdirSync(join(ws, 'empty'));
    await files.remove(uuid, 'empty');
    expect(existsSync(join(ws, 'empty'))).toBe(false);
    mkdirSync(join(ws, 'full'));
    writeFileSync(join(ws, 'full', 'child.txt'), 'c');
    await fileRefused(files.remove(uuid, 'full'), 'not_empty');
    expect(existsSync(join(ws, 'full', 'child.txt'))).toBe(true);
    expect(auditRows()).toHaveLength(1);
    expect(metaOf(0)).toMatchObject({ path: 'empty', kind: 'dir' });
  });

  it('refuses the workspace root with root_not_allowed and a missing path with not_found', async () => {
    await escapeRefused(files.remove(uuid, ''), 'root_not_allowed');
    expect(existsSync(ws)).toBe(true);
    await fileRefused(files.remove(uuid, 'ghost'), 'not_found');
    expect(auditRows()).toHaveLength(0);
  });

  it('refuses a fifo as unsupported_kind rather than deleting it', async () => {
    expect(spawnSync('mkfifo', [join(ws, 'pipe')]).status).toBe(0);
    await fileRefused(files.remove(uuid, 'pipe'), 'unsupported_kind');
    expect(existsSync(join(ws, 'pipe'))).toBe(true);
    expect(auditRows()).toHaveLength(0);
  });
});

describe('10 · upload', () => {
  it('accepts exactly maxBytes and audits file.uploaded with overwrite false', async () => {
    const body = Buffer.alloc(10, 0x62);
    const saved = await files.upload(uuid, 'up.bin', Readable.from([body]), { maxBytes: 10 });
    expect(saved).toEqual({ etag: etagOf(body), bytes: body.length });
    expect(bytes('up.bin')).toEqual(body);
    expect(statSync(join(ws, 'up.bin')).mode & 0o777).toBe(NEW_FILE_MODE);
    expect(tmpLeft()).toEqual([]);
    expect(metaOf(0)).toEqual({ projectUuid: uuid, path: 'up.bin', bytes: body.length, sha256: sha(body), overwrite: false });
  });

  it('aborts at maxBytes + 1: no file, no tmp, no row', async () => {
    const body = Buffer.alloc(11, 0x62);
    await fileRefused(files.upload(uuid, 'up.bin', Readable.from([body]), { maxBytes: 10 }), 'too_large');
    expect(existsSync(join(ws, 'up.bin'))).toBe(false);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });

  it('refuses an existing target without overwrite and keeps its bytes', async () => {
    write('up.bin', 'original');
    await fileRefused(files.upload(uuid, 'up.bin', Readable.from(['x']), { maxBytes: 100 }), 'exists');
    expect(bytes('up.bin').toString()).toBe('original');
    expect(auditRows()).toHaveLength(0);
  });

  it('demands a matching If-Match to overwrite, and keeps the old mode stripped of exec', async () => {
    const path = write('up.bin', 'original');
    chmodSync(path, 0o755);
    const current = etagOf(bytes('up.bin'));
    const stale = `"sha256-${'0'.repeat(64)}"`;
    await fileRefused(files.upload(uuid, 'up.bin', Readable.from(['x']), { maxBytes: 100, overwrite: true }), 'precondition_required');
    await fileRefused(files.upload(uuid, 'up.bin', Readable.from(['x']), { maxBytes: 100, overwrite: true, ifMatch: stale }), 'stale_version');
    expect(bytes('up.bin').toString()).toBe('original');
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
    const body = Buffer.from('replaced');
    const saved = await files.upload(uuid, 'up.bin', Readable.from([body]), { maxBytes: 100, overwrite: true, ifMatch: current });
    expect(saved).toEqual({ etag: etagOf(body), bytes: body.length });
    expect(bytes('up.bin')).toEqual(body);
    expect(statSync(path).mode & 0o777).toBe(NEW_FILE_MODE);
    expect(metaOf(0)).toMatchObject({ path: 'up.bin', bytes: body.length, overwrite: true });
  });
});

describe('11 · symlinks', () => {
  let target: string;
  let original: Buffer;
  let mtimeMs: number;

  beforeEach(() => {
    target = write('real.txt', 'payload');
    original = bytes('real.txt');
    mtimeMs = statSync(target).mtimeMs;
    mkdirSync(join(ws, 'inner'));
    symlinkSync(target, join(ws, 'link')); symlinkSync(join(ws, 'inner'), join(ws, 'dirlink'));
  });

  it('refuses every operation on a symlink, leaving the target byte- and mtime-identical', async () => {
    await escapeRefused(files.list(uuid, 'link'), 'symlink');
    await escapeRefused(files.readText(uuid, 'link'), 'symlink');
    await escapeRefused(files.openDownload(uuid, 'link'), 'symlink');
    await escapeRefused(files.writeText(uuid, 'link', 'x', '"sha256-0"'), 'symlink');
    await escapeRefused(files.createFile(uuid, 'link', 'x'), 'symlink');
    await escapeRefused(files.upload(uuid, 'link', Readable.from(['x']), { maxBytes: 10 }), 'symlink');
    await escapeRefused(files.mkdir(uuid, 'link'), 'symlink');
    await escapeRefused(files.rename(uuid, 'link', 'moved.txt'), 'symlink');
    await escapeRefused(files.rename(uuid, 'inner', 'link'), 'symlink');
    await escapeRefused(files.remove(uuid, 'link'), 'symlink');
    expect(bytes('real.txt')).toEqual(original);
    expect(statSync(target).mtimeMs).toBe(mtimeMs);
    expect(existsSync(join(ws, 'moved.txt'))).toBe(false);
    expect(existsSync(join(ws, 'inner'))).toBe(true);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });

  it('refuses a path through a symlinked directory, so no listing is ever followed', async () => {
    writeFileSync(join(ws, 'inner', 'hidden.txt'), 'h');
    await escapeRefused(files.list(uuid, 'dirlink'), 'symlink');
    await escapeRefused(files.readText(uuid, 'dirlink/hidden.txt'), 'symlink');
    await escapeRefused(files.remove(uuid, 'dirlink'), 'symlink');
    expect(readdirSync(join(ws, 'inner'))).toEqual(['hidden.txt']);
    expect(auditRows()).toHaveLength(0);
  });
});

describe('12 · claude-home is unreachable', () => {
  let settings: Buffer;
  let settingsPath: string;
  let settingsMtime: number;

  beforeEach(() => {
    mkdirSync(store.claudeHomeDir(uuid), { recursive: true });
    settingsPath = join(store.claudeHomeDir(uuid), 'settings.json');
    settings = Buffer.from('{"theme":"dark"}'); writeFileSync(settingsPath, settings);
    settingsMtime = statSync(settingsPath).mtimeMs;
    symlinkSync(store.claudeHomeDir(uuid), join(ws, 'home-link'));
  });

  it('refuses both spellings for every method and leaves settings.json untouched', async () => {
    // Both spellings the prompt names, for every method below.
    const paths: readonly [string, PathEscapeCode][] = [
      ['../claude-home', 'invalid_path'],
      ['home-link', 'symlink'],
      ['../claude-home/settings.json', 'invalid_path'],
      ['home-link/settings.json', 'symlink'],
    ];
    const ops: readonly [string, (rel: string) => Promise<unknown>][] = [
      ['list', (rel) => files.list(uuid, rel)],
      ['readText', (rel) => files.readText(uuid, rel)],
      ['openDownload', (rel) => files.openDownload(uuid, rel)],
      ['writeText', (rel) => files.writeText(uuid, rel, '{}', '"sha256-0"')],
      ['createFile', (rel) => files.createFile(uuid, rel, 'x')],
      ['upload', (rel) => files.upload(uuid, rel, Readable.from(['x']), { maxBytes: 10 })],
      ['mkdir', (rel) => files.mkdir(uuid, rel)],
      ['rename-from', (rel) => files.rename(uuid, rel, 'stolen.txt')],
      ['rename-to', (rel) => files.rename(uuid, 'anything.txt', rel)],
      ['remove', (rel) => files.remove(uuid, rel)],
    ];
    // Handlers are attached as the pairs are built, so nothing is ever an unhandled
    // rejection while the loop below works through all forty refusals.
    const attacks = ops.flatMap(([name, op]) =>
      paths.map(([rel, code]) => [name, rejected(op(rel)), code] as [string, Promise<Error>, PathEscapeCode]));
    for (const [method, failure, code] of attacks) {
      const err = await failure;
      expect(err, method).toBeInstanceOf(PathEscape);
      expect((err as PathEscape).code, `${method} → ${err.message}`).toBe(code);
    }
    expect(readFileSync(settingsPath)).toEqual(settings);
    expect(statSync(settingsPath).mtimeMs).toBe(settingsMtime);
    expect(readdirSync(store.claudeHomeDir(uuid))).toEqual(['settings.json']);
    expect(readdirSync(join(ws, 'home-link'))).toEqual(['settings.json']);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });
});

describe('13 · an unknown project', () => {
  it('is project_not_found before containment or the filesystem is touched at all', async () => {
    await fileRefused(files.readText(UNKNOWN_UUID, 'anything.txt'), 'project_not_found');
    // If containment ran first these two would be PathEscape instead: the row is looked
    // up first, so even an escaping path reports the project.
    await fileRefused(files.list(UNKNOWN_UUID, '../claude-home'), 'project_not_found');
    await fileRefused(files.remove(UNKNOWN_UUID, ''), 'project_not_found');
    expect(auditRows()).toHaveLength(0);
  });
});

describe('14 · audit rows', () => {
  it('writes exactly one row, with exactly these meta keys, per mutating operation', async () => {
    write('one.txt', '1'); write('two.txt', '2');
    await files.createFile(uuid, 'created.txt', 'c');
    await files.writeText(uuid, 'one.txt', 'rewritten', etagOf(bytes('one.txt')));
    await files.mkdir(uuid, 'fresh');
    await files.rename(uuid, 'two.txt', 'renamed.txt');
    await files.upload(uuid, 'up.txt', Readable.from(['u']), { maxBytes: 10 });
    await files.remove(uuid, 'renamed.txt');
    const download = await files.openDownload(uuid, 'one.txt');
    download.stream.destroy();
    const rows = auditRows();
    expect(rows.map((r) => r.event)).toEqual([
      'file.written', 'file.written', 'file.written', 'file.renamed', 'file.uploaded', 'file.deleted', 'file.downloaded',
    ]);
    expect(rows.every((r) => r.outcome === 'success')).toBe(true);
    expect(rows.map((r) => Object.keys(JSON.parse(r.meta_json)).sort())).toEqual([
      ['bytes', 'created', 'path', 'projectUuid', 'sha256'],
      ['bytes', 'path', 'projectUuid', 'sha256'],
      ['kind', 'path', 'projectUuid'],
      ['from', 'projectUuid', 'to'],
      ['bytes', 'overwrite', 'path', 'projectUuid', 'sha256'],
      ['kind', 'path', 'projectUuid'],
      ['bytes', 'path', 'projectUuid'],
    ]);
  });

  it('writes no row for readText or list, and none for a failed operation', async () => {
    write('r.txt', 'x');
    await files.readText(uuid, 'r.txt');
    await files.list(uuid, '');
    await files.list(uuid, 'r.txt').catch(() => undefined); // refused, and still no row
    await fileRefused(files.writeText(uuid, 'r.txt', 'y', '"sha256-0"'), 'stale_version');
    await fileRefused(files.remove(uuid, 'ghost'), 'not_found');
    await escapeRefused(files.remove(uuid, ''), 'root_not_allowed');
    expect(auditRows()).toHaveLength(0);
  });
});

describe('15 · a credential-shaped path', () => {
  it('fails createFile loudly, with no file and no tmp left behind', async () => {
    const failure = await rejected(files.createFile(uuid, CRED_NAME, 'x'));
    expect(failure).toBeInstanceOf(AuditMetaError);
    expect(existsSync(join(ws, CRED_NAME))).toBe(false);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });

  it('fails rename before the move: the source stays, no destination appears', async () => {
    write('src.txt', 'body');
    const failure = await rejected(files.rename(uuid, 'src.txt', CRED_NAME));
    expect(failure).toBeInstanceOf(AuditMetaError);
    expect(bytes('src.txt').toString()).toBe('body');
    expect(existsSync(join(ws, CRED_NAME))).toBe(false);
    expect(auditRows()).toHaveLength(0);
  });

  it('fails writeText before the write, so a credential-named file keeps its bytes', async () => {
    const path = write(CRED_NAME, 'original bytes');
    const mtime = statSync(path).mtimeMs;
    const failure = await rejected(files.writeText(uuid, CRED_NAME, 'changed', etagOf(bytes(CRED_NAME))));
    expect(failure).toBeInstanceOf(AuditMetaError);
    expect(bytes(CRED_NAME).toString()).toBe('original bytes');
    expect(statSync(path).mtimeMs).toBe(mtime);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });

  it('fails upload before a byte is staged', async () => {
    const failure = await rejected(files.upload(uuid, CRED_NAME, Readable.from(['x']), { maxBytes: 10 }));
    expect(failure).toBeInstanceOf(AuditMetaError);
    expect(existsSync(join(ws, CRED_NAME))).toBe(false);
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0);
  });
});

describe('16 · hardlinks', () => {
  /** A file *outside* the workspace holding bytes the panel must never hand over. */
  const SECRET = 'm23-hardlink-secret';
  let outside: string;
  let outsideBytes: Buffer;
  let outsideInode: number;

  beforeEach(() => {
    outside = join(dataDir, 'panel.db');
    writeFileSync(outside, SECRET, { mode: NEW_FILE_MODE });
    outsideBytes = readFileSync(outside);
    outsideInode = statSync(outside).ino;
    linkSync(outside, join(ws, 'hardlink-db'));
  });

  it('refuses the editor read and the download of a hardlink, and serves no byte of it', async () => {
    await fileRefused(files.readText(uuid, 'hardlink-db'), 'hardlinked');
    await fileRefused(files.openDownload(uuid, 'hardlink-db'), 'hardlinked');
    // The rule is the link count and never the target's location: two names *inside* the
    // workspace are refused exactly the same way, in both directions.
    write('twin-a.txt', 'twin');
    linkSync(join(ws, 'twin-a.txt'), join(ws, 'twin-b.txt'));
    await fileRefused(files.readText(uuid, 'twin-b.txt'), 'hardlinked');
    await fileRefused(files.openDownload(uuid, 'twin-a.txt'), 'hardlinked');
    // Nothing was served and nothing was changed: the refused reads returned no value at
    // all, the only strings that escaped are in `seen`, and §17 proves those are fixed.
    for (const message of seen) expect(message).not.toContain(SECRET);
    expect(readFileSync(outside, 'utf8')).toBe(SECRET);
    expect(bytes('twin-a.txt').toString()).toBe('twin');
    expect(tmpLeft()).toEqual([]);
    expect(auditRows()).toHaveLength(0); // a refused download is not a download
  });

  it('serves a file with a link count of one, read and download alike', async () => {
    write('plain.txt', 'plain');
    const content = await files.readText(uuid, 'plain.txt');
    expect(content.text).toBe('plain');
    const download = await files.openDownload(uuid, 'plain.txt');
    const chunks: Buffer[] = [];
    for await (const chunk of download.stream) chunks.push(Buffer.from(chunk));
    expect(Buffer.concat(chunks).toString()).toBe('plain');
    expect(auditRows().map((r) => r.event)).toEqual(['file.downloaded']);
  });

  it('still saves through the link name: the rename replaces the entry, so the other name is untouched', async () => {
    const saved = await files.writeText(uuid, 'hardlink-db', 'replaced', etagOf(outsideBytes));
    expect(saved).toEqual({ etag: etagOf(Buffer.from('replaced')), bytes: 'replaced'.length });
    // The other name keeps its bytes, its inode and its link count: tmp+rename swapped the
    // workspace's directory entry and never wrote through the link it had been given.
    expect(readFileSync(outside)).toEqual(outsideBytes);
    expect(statSync(outside).ino).toBe(outsideInode);
    expect(statSync(outside).nlink).toBe(1);
    expect(statSync(join(ws, 'hardlink-db')).nlink).toBe(1);
    expect(bytes('hardlink-db').toString()).toBe('replaced');
    expect(tmpLeft()).toEqual([]);
    expect(auditRows().map((r) => r.event)).toEqual(['file.written']);
  });
});

// Kept last on purpose: it asserts over every message collected by the describes above.
describe('17 · error hygiene', () => {
  it('never lets a path, the temp root, or an errno into a FileError or PathEscape message', async () => {
    mkdirSync(join(ws, 'dir')); write('file.txt', 'x');
    await fileRefused(files.list(uuid, 'dir/inner'), 'not_found');
    await fileRefused(files.writeText(uuid, 'dir', 'x', '"sha256-0"'), 'not_a_file');
    await fileRefused(files.createFile(uuid, 'file.txt/x', 'y'), 'not_a_directory');
    await escapeRefused(files.remove(uuid, '../outside'), 'invalid_path');
    await escapeRefused(files.readText(uuid, 'a\\b'), 'invalid_path');
    await escapeRefused(files.list(uuid, 'dir/./inner'), 'invalid_path');
    expect(seen.size).toBeGreaterThan(12);

    const fixed = new Set([
      'project not found', 'not found', 'not a regular file', 'not a directory', 'already exists',
      'directory not empty', 'binary file', 'file too large for the editor', 'file too large',
      'if-match required', 'stale version', 'unsupported file kind', 'invalid path', 'outside root',
      'symlink refused', 'root itself is refused', 'bad root', 'file is hardlinked',
      'audit meta contains something shaped like a credential',
    ]);
    for (const message of seen) {
      expect(fixed.has(message), `message carries more than its code: ${JSON.stringify(message)}`).toBe(true);
      expect(message).not.toContain(dataDir);
      expect(message).not.toContain('claude-home');
      for (const errno of ['ENOENT', 'ENOTDIR', 'ENOTEMPTY', 'ELOOP', 'EACCES', 'EISDIR']) expect(message).not.toContain(errno);
    }
  });
});
