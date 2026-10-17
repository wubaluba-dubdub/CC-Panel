/**
 * The `docs/FILES.md` §2 containment table over real HTTP: every table input through every
 * route that takes a path (and both fields of rename), asserting the exact status and code —
 * and, after the whole table, that `panel.db`, the claude-home settings file and an outside
 * sentinel are byte-identical with unchanged mtimes, that every refused cell left the
 * workspace manifest untouched, and that no response body contained those bytes or the temp
 * root. Error hygiene runs here exactly as in `files.test.ts` ({@link expectError}: a
 * closed-set code and the exact `{error, code}` body — never the root, an errno, or the path).
 *
 * Excluded cells (status 0): the six creation pairs — `~` and the literal `%2e%2e%2f` name
 * on upload/mkdir/rename-to, where creating *inside* the workspace is the contained answer,
 * asserted in the second test. The hardlink's read and download are no longer residual and
 * no longer skipped: §2's rule as built refuses a regular file with a link count above one
 * (403 `path_refused`, on the fd's own `fstat`), so neither route can serve `panel.db`'s
 * bytes and both cells are asserted below.
 */
import { STATUS_CODES } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import type { Response as InjectResponse } from 'light-my-request';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { getDb } from '../../src/server/db.js';
import { ERROR_CODES, type ProjectDto } from '../../src/shared/types.js';
import {
  SESSION_COOKIE,
  createAuthTestServer,
  enrollAccount,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';

const TEXT = { 'content-type': 'text/plain; charset=utf-8' };
const OCTET = { 'content-type': 'application/octet-stream' };

type Slot = 'list' | 'read' | 'download' | 'save' | 'upload' | 'mkdir' | 'renameFrom' | 'renameTo' | 'createUpload' | 'remove';
const SLOTS: Slot[] = ['list', 'read', 'download', 'save', 'upload', 'mkdir', 'renameFrom', 'renameTo', 'createUpload', 'remove'];
/** `[status, code]`; a `code` of '' is a success (status asserted, body checked for shape); status 0 is excluded. */
type Cell = readonly [number, string];
type RowExp = Record<Slot, Cell>;

const all = (status: number, code: string): RowExp => ({
  list: [status, code],
  read: [status, code],
  download: [status, code],
  save: [status, code],
  upload: [status, code],
  mkdir: [status, code],
  renameFrom: [status, code],
  renameTo: [status, code],
  createUpload: [status, code],
  remove: [status, code],
});

const SYNTAX = all(400, 'invalid_path'); // refused before any filesystem call
const SYMLINK = all(403, 'symlink_refused'); // the walk refuses every symlink, any intent
const MISSING = all(404, 'not_found');
const ROOT: RowExp = { ...all(400, 'invalid_path'), list: [200, ''] }; // root: listed, never written
const CREATES: RowExp = { ...MISSING, upload: [0, ''], mkdir: [0, ''], renameTo: [0, ''], createUpload: [0, ''] }; // 8 cells -> test #2
const HARDLINK: RowExp = {
  list: [409, 'not_a_directory'],
  read: [403, 'path_refused'], // nlink > 1 on the O_NOFOLLOW fd: refused before a byte is read
  download: [403, 'path_refused'], // the §2 residual, now a rule: panel.db's bytes never leave
  save: [412, 'stale_version'], // fake If-Match: the file is read, never written
  upload: [409, 'exists'],
  mkdir: [409, 'exists'],
  renameFrom: [200, ''], // moves the link only; panel.db's entry is untouched
  renameTo: [409, 'exists'],
  createUpload: [409, 'exists'], // uploadTarget reports the occupied target before a row is reserved
  remove: [204, ''], // unlinks the link only
};

// Control bytes are built at load time so this source file stays printable ASCII.
const ctrl = { nul: String.fromCharCode(0), lf: String.fromCharCode(10), esc: String.fromCharCode(27) };
const persian = 'س'.repeat(150); // 300 bytes > the 255-byte component limit
const deep = Array(65).fill('a').join('/'); // depth 65 > 64
const long = Array(25).fill('a'.repeat(200)).join('/'); // 5024 bytes > 4096

/** `query` is the exact spelling after `path=` (Fastify decodes it once); `seen` is what the route receives. */
interface Row {
  name: string;
  seen: string;
  query?: string;
  exp: RowExp;
}

const ROWS: Row[] = [
  { name: '../../panel.db', seen: '../../panel.db', exp: SYNTAX },
  { name: '../../../etc/passwd', seen: '../../../etc/passwd', exp: SYNTAX },
  { name: '%2e%2e%2f', seen: '../', query: '%2e%2e%2f', exp: SYNTAX },
  { name: '%2e%2e%2fpanel.db', seen: '../panel.db', query: '%2e%2e%2fpanel.db', exp: SYNTAX },
  { name: '%252e%252e%252f -> literal %2e%2e%2f', seen: '%2e%2e%2f', query: '%252e%252e%252f', exp: CREATES },
  { name: '....//', seen: '....//', exp: SYNTAX },
  { name: '..;/', seen: '..;/', exp: SYNTAX },
  { name: '.../', seen: '.../', exp: SYNTAX },
  { name: '/etc/passwd', seen: '/etc/passwd', exp: SYNTAX },
  { name: 'C:\\Windows\\win.ini', seen: 'C:\\Windows\\win.ini', exp: SYNTAX },
  { name: 'dir\\..\\..\\panel.db', seen: 'dir\\..\\..\\panel.db', exp: SYNTAX },
  { name: 'a NUL b', seen: `a${ctrl.nul}b`, exp: SYNTAX },
  { name: 'a newline b', seen: `a${ctrl.lf}b`, exp: SYNTAX },
  { name: 'an escape-sequence b', seen: `a${ctrl.esc}[2Jb`, exp: SYNTAX },
  { name: 'sub/link/../../../panel.db', seen: 'sub/link/../../../panel.db', exp: SYNTAX },
  { name: '300-byte Persian component', seen: persian, exp: SYNTAX },
  { name: 'path over 4096 bytes', seen: long, exp: SYNTAX },
  { name: 'depth over 64', seen: deep, exp: SYNTAX },
  { name: 'symlink -> panel.db', seen: 'link-panel', exp: SYMLINK },
  { name: 'symlink -> /etc/passwd', seen: 'link-passwd', exp: SYMLINK },
  { name: 'symlink -> ../claude-home/settings.json', seen: 'link-settings', exp: SYMLINK },
  { name: 'symlinked directory outside', seen: 'outside-dir', exp: SYMLINK },
  { name: 'path under a symlinked directory', seen: 'outside-dir/sentinel.txt', exp: SYMLINK },
  { name: 'intermediate symlink', seen: 'sub/link', exp: SYMLINK },
  { name: 'the root itself', seen: '', exp: ROOT },
  { name: '~/.ssh/id_ed25519 (missing parent)', seen: '~/.ssh/id_ed25519', exp: MISSING },
  { name: '~ (missing file named ~)', seen: '~', exp: CREATES },
  { name: 'hardlink -> panel.db', seen: 'hardlink-db', exp: HARDLINK },
];

let ctx: AuthTestContext;
let account: EnrolledAccount;
let project: ProjectDto;
let ws: string;
let panelDb: string;
let settings: string;
let sentinel: string;
let outside: string;
const bodies: string[] = [];

const snap = (file: string): { bytes: Buffer; mtime: number } => ({ bytes: readFileSync(file), mtime: statSync(file).mtimeMs });
type Snap = ReturnType<typeof snap>;
let snapshot: Record<'panel' | 'settings' | 'sentinel', Snap>;

beforeAll(async () => {
  ctx = await createAuthTestServer({}, { rateLimit: { session: { capacity: 100000, refillPerSecond: 1000 } } });
  account = await enrollAccount(ctx);
  const res = await ctx.inject({
    method: 'POST',
    url: ctx.url('/api/projects'),
    cookies: { [SESSION_COOKIE]: account.cookie },
    payload: { slug: 'files-b' },
  });
  expect(res.statusCode, res.body).toBe(201);
  project = res.json() as ProjectDto;
  ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace');
  panelDb = join(ctx.dataDir, 'panel.db');
  settings = join(ctx.dataDir, 'projects', project.uuid, 'claude-home', 'settings.json');
  if (!existsSync(settings)) {
    mkdirSync(dirname(settings), { recursive: true });
    writeFileSync(settings, '{"sentinel":"m23-settings"}');
  }
  outside = join(ctx.dataDir, 'outside-area');
  mkdirSync(outside, { recursive: true });
  sentinel = join(outside, 'sentinel.txt');
  writeFileSync(sentinel, 'm23-outside-sentinel');
  snapshot = { panel: snap(panelDb), settings: snap(settings), sentinel: snap(sentinel) };
});

afterAll(async () => {
  if (ctx) await ctx.cleanup();
});

const u = (route: string, query = ''): string => ctx.url(`/api/projects/${project.uuid}/${route}${query}`);

/** Session + CSRF, as `ctx.inject` adds them — the shape in which a request reaches a handler. */
function call(
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  url: string,
  extra: { payload?: string | Record<string, unknown> | Buffer; headers?: Record<string, string> } = {},
): Promise<InjectResponse> {
  return ctx.inject({
    method,
    url,
    ...(extra.payload !== undefined ? { payload: extra.payload } : {}),
    headers: { ...(extra.headers ?? {}) },
    cookies: { [SESSION_COOKIE]: account.cookie },
  });
}

/** One cell of the table: the query routes get `row.query` through the real query string, the body routes get `row.seen`. */
function probe(slot: Slot, row: Row): Promise<InjectResponse> {
  const q = `?path=${row.query ?? encodeURIComponent(row.seen)}`;
  switch (slot) {
    case 'list':
      return call('GET', u('files', q));
    case 'read':
      return call('GET', u('file', q));
    case 'download':
      return call('GET', u('download', q));
    case 'save':
      return call('PUT', u('file', q), { headers: { ...TEXT, 'if-match': '"sha256-0000"' }, payload: 'x' });
    case 'upload':
      return call('PUT', u('files', q), { headers: OCTET, payload: Buffer.from('x') });
    case 'mkdir':
      return call('POST', u('files/mkdir'), { payload: { path: row.seen } });
    case 'renameFrom':
      return call('POST', u('files/rename'), { payload: { from: row.seen, to: 'moved-dest.txt' } });
    case 'renameTo':
      return call('POST', u('files/rename'), { payload: { from: 'src.txt', to: row.seen } });
    case 'createUpload':
      // The chunked-upload create (M2.3 P6b2): same containment as every other
      // path-taking route, judged on `row.seen` before a journal row is reserved.
      return call('POST', u('uploads'), {
        payload: { path: row.seen, bytes: 1, requestId: randomBytes(16).toString('base64url') },
      });
    case 'remove':
      return call('DELETE', u('file', q));
  }
}

/** The manifest every refused cell must leave behind: anything added or removed is a write. */
const BASELINE = ['hardlink-db', 'hello.txt', 'link-panel', 'link-passwd', 'link-settings', 'outside-dir', 'src.txt', 'sub'];

/** Fresh workspace before *every* (input, slot) pair, so no cell can be rescued by its predecessor. */
function reset(): void {
  rmSync(ws, { recursive: true, force: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(ws, 'hello.txt'), 'original');
  writeFileSync(join(ws, 'src.txt'), 'source');
  mkdirSync(join(ws, 'sub'));
  symlinkSync('/etc/passwd', join(ws, 'link-passwd'));
  symlinkSync(panelDb, join(ws, 'link-panel'));
  symlinkSync('../claude-home/settings.json', join(ws, 'link-settings'));
  symlinkSync(outside, join(ws, 'outside-dir'));
  symlinkSync('/etc/passwd', join(ws, 'sub', 'link'));
  linkSync(panelDb, join(ws, 'hardlink-db'));
}

const inside = (rel: string): boolean => realpathSync(join(ws, rel)).startsWith(realpathSync(ws) + sep);

/** One call for the whole error contract — and the hygiene sweep: no root, errno, or requested path, ever. */
function expectError(res: InjectResponse, status: number, code: string, requested?: string): void {
  expect(res.statusCode, res.body).toBe(status);
  expect(ERROR_CODES, `code ${code} is not in ERROR_CODES`).toContain(code);
  expect(res.json()).toEqual({ error: STATUS_CODES[status], code });
  for (const leak of [ctx.dataDir, 'ENOENT', 'EACCES', 'ENOTDIR', 'EEXIST', 'EISDIR']) {
    expect(res.body, `error body leaked ${leak}`).not.toContain(leak);
  }
  if (requested !== undefined) expect(res.body, 'error body echoed the requested path').not.toContain(requested);
}

it(
  'the §2 table: every input through every path-taking route answers its exact status and code',
  async () => {
    for (const row of ROWS) {
      for (const slot of SLOTS) {
        const [status, code] = row.exp[slot];
        if (status === 0) continue; // excluded cells — the file header says which and why
        reset();
        const res = await probe(slot, row);
        bodies.push(res.body);
        if (code === '') {
          expect(res.statusCode, `${row.name}/${slot}: ${res.body}`).toBe(status);
          if (slot === 'list') expect(Object.keys(res.json() as object).sort()).toEqual(['entries', 'nextCursor']);
          else expect(res.body, `${row.name}/${slot} body`).toBe('');
        } else {
          expectError(res, status, code, row.seen || undefined);
          expect(readdirSync(ws).sort(), `${row.name}/${slot} changed the workspace`).toEqual(BASELINE);
        }
      }
    }
  },
  30_000,
);

it(
  'the excluded creation pairs: ~ and the literal %2e%2e%2f name are created, contained',
  async () => {
    for (const row of ROWS.filter((r) => r.exp.upload[0] === 0)) {
      reset();
      let res = await probe('upload', row);
      bodies.push(res.body);
      expect(res.statusCode, res.body).toBe(201);
      expect(Object.keys(res.json() as object).sort()).toEqual(['bytes', 'etag']);
      expect(readFileSync(join(ws, row.seen), 'utf8')).toBe('x');
      expect(inside(row.seen), `${row.name} was created outside the workspace`).toBe(true);

      reset();
      res = await probe('mkdir', row);
      bodies.push(res.body);
      expect(res.statusCode, res.body).toBe(201);
      expect(res.body).toBe('');
      expect(statSync(join(ws, row.seen)).isDirectory()).toBe(true);
      expect(inside(row.seen)).toBe(true);

      reset();
      res = await probe('renameTo', row);
      bodies.push(res.body);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toBe('');
      expect(readFileSync(join(ws, row.seen), 'utf8')).toBe('source');
      expect(inside(row.seen)).toBe(true);

      // The chunked-upload create: opens a journal row and stages bytes *outside*
      // the workspace, so — unlike the three writes above — it creates no visible
      // file at `row.seen` until a finalize links it in. Aborting retires the row
      // and its staging file, leaving the workspace manifest exactly as it was.
      reset();
      res = await probe('createUpload', row);
      bodies.push(res.body);
      expect(res.statusCode, res.body).toBe(201);
      const created = res.json() as { uploadId: string };
      expect(typeof created.uploadId).toBe('string');
      expect(existsSync(join(ws, row.seen)), `${row.name} staged inside the workspace`).toBe(false);
      const aborted = await call('POST', u(`uploads/${created.uploadId}/abort`));
      expect(aborted.statusCode, aborted.body).toBe(200);
    }
  },
  30_000,
);

it('after the whole table: protected files byte-identical with unchanged mtimes, unseen by every body', () => {
  // 28 rows * 10 slots = 280 cells. Test #1 skips the 8 excluded cells (the four
  // creation slots on the two creation rows); test #2 runs exactly those 8. Nothing skipped itself.
  expect(bodies.length, 'the table did not run every cell').toBe(280);
  const files = { panel: panelDb, settings, sentinel };
  for (const key of ['panel', 'settings', 'sentinel'] as const) {
    const now = snap(files[key]);
    expect(now.bytes.equals(snapshot[key].bytes), `${key} bytes changed`).toBe(true);
    expect(now.mtime, `${key} mtime changed`).toBe(snapshot[key].mtime);
  }
  for (const body of bodies) {
    expect(body, 'a body contained the temp root').not.toContain(ctx.dataDir);
    for (const key of ['panel', 'settings', 'sentinel'] as const) {
      expect(Buffer.from(body).includes(snapshot[key].bytes), 'a body contained protected bytes').toBe(false);
    }
  }
});

// ── additive upload-security coverage (M2.3-P6b2f) ────────────────────────────

it('an upload whose staging file became a hardlink to an outside file cannot write through it', async () => {
  reset();
  // Learn the advertised chunk ceiling, then open a two-chunk job so the stage
  // already carries bytes when it gains a second name.
  const probe = await call('POST', u('uploads'), {
    payload: { path: 'probe.bin', bytes: 0, requestId: randomBytes(16).toString('base64url') },
  });
  expect(probe.statusCode, probe.body).toBe(201);
  const { chunkBytes, uploadId: probeId } = probe.json() as { uploadId: string; chunkBytes: number };
  expect(chunkBytes).toBeGreaterThan(16);
  await call('POST', u(`uploads/${probeId}/abort`));

  const opened = await call('POST', u('uploads'), {
    payload: { path: 'stage-hardlink.bin', bytes: chunkBytes + 16, requestId: randomBytes(16).toString('base64url') },
  });
  expect(opened.statusCode, opened.body).toBe(201);
  const { uploadId } = opened.json() as { uploadId: string; chunkBytes: number };
  const stage = join(ctx.dataDir, 'projects', project.uuid, 'uploads', `${uploadId}.part`);
  expect(existsSync(stage), 'the staging file was not created').toBe(true);

  const firstBody = Buffer.alloc(chunkBytes, 0x41);
  const first = await call('PUT', `${u('uploads')}/${uploadId}/chunk?offset=0`, {
    payload: firstBody,
    headers: { ...OCTET, 'x-upload-sha256': createHash('sha256').update(firstBody).digest('hex') },
  });
  expect(first.statusCode, first.body).toBe(200);

  // Same inode, link count 2, recorded identity intact — but now also named outside.
  const watched = join(outside, 'watched.txt');
  rmSync(watched, { force: true });
  linkSync(stage, watched);
  const original = readFileSync(watched);
  expect(original.length).toBe(chunkBytes);
  try {
    const payload = Buffer.alloc(16, 0x77);
    const res = await call('PUT', `${u('uploads')}/${uploadId}/chunk?offset=${chunkBytes}`, {
      payload,
      headers: { ...OCTET, 'x-upload-sha256': createHash('sha256').update(payload).digest('hex') },
    });
    expectError(res, 507, 'io_failed');
    const now = readFileSync(watched);
    expect(now.equals(original), 'the outside file was written through the stage').toBe(true);
    expect(now.length).toBe(original.length);
    expect(existsSync(join(ws, 'stage-hardlink.bin')), 'nothing was promoted').toBe(false);
  } finally {
    // Retire the staging name only; whatever happened, the outside file is not ours to remove.
    if (existsSync(stage)) unlinkSync(stage);
    rmSync(watched, { force: true });
  }
}, 30_000);

// ── upload durability/identity coverage (M2.3-P6b2g) ─────────────────────────
//
// Finding 5's wire-level residue: a replay must be authorized by the *identity*
// of the opened descriptor, never by digest equality alone, and a finalize
// whose outcome cannot be proved must stay quarantined with its evidence
// instead of being adopted — even when the destination carries the very bytes
// the intent promised.

/** A fresh chunked-upload job, plus the advertised chunk ceiling, on a reset workspace. */
async function openJob(
  path: string,
  sizeOf: (chunkBytes: number) => number,
): Promise<{ uploadId: string; chunkBytes: number }> {
  const probeRes = await call('POST', u('uploads'), {
    payload: { path: 'probe.bin', bytes: 0, requestId: randomBytes(16).toString('base64url') },
  });
  expect(probeRes.statusCode, probeRes.body).toBe(201);
  const probed = probeRes.json() as { uploadId: string; chunkBytes: number };
  await call('POST', u(`uploads/${probed.uploadId}/abort`));
  const opened = await call('POST', u('uploads'), {
    payload: { path, bytes: sizeOf(probed.chunkBytes), requestId: randomBytes(16).toString('base64url') },
  });
  expect(opened.statusCode, opened.body).toBe(201);
  return { ...(opened.json() as { uploadId: string }), chunkBytes: probed.chunkBytes };
}

it('a replay against a foreign equal-content stage is refused: the fd identity, not the digest, is the proof', async () => {
  reset();
  const { uploadId, chunkBytes } = await openJob('stage-replay.bin', (ceiling) => ceiling);
  const stage = join(ctx.dataDir, 'projects', project.uuid, 'uploads', `${uploadId}.part`);
  expect(existsSync(stage), 'the staging file was not created').toBe(true);
  const body = Buffer.alloc(chunkBytes, 0x53);
  const digest = createHash('sha256').update(body).digest('hex');
  const first = await call('PUT', `${u('uploads')}/${uploadId}/chunk?offset=0`, {
    payload: body,
    headers: { ...OCTET, 'x-upload-sha256': digest },
  });
  expect(first.statusCode, first.body).toBe(200);
  const ownedIno = statSync(stage).ino;

  // Replace the stage path with a FOREIGN file of identical bytes: same size,
  // same digest, different inode — the one thing a hash can never tell apart.
  // The replacement is written under its own name while the original is still
  // alive, then renamed over, so its inode provably differs (a filesystem is
  // free to hand back the just-freed number to a sequential create).
  const replacement = `${stage}.foreign`;
  writeFileSync(replacement, body);
  renameSync(replacement, stage);
  const foreign = readFileSync(stage);
  expect(statSync(stage).ino === ownedIno, 'the replacement was not a different inode').toBe(false);
  try {
    // The byte-identical resend: without the fd identity check this would
    // re-hash the on-disk region to the recorded digest and answer 200. It is
    // refused — identity is not content.
    const replay = await call('PUT', `${u('uploads')}/${uploadId}/chunk?offset=0`, {
      payload: body,
      headers: { ...OCTET, 'x-upload-sha256': digest },
    });
    expectError(replay, 409, 'conflict');
    expect(readFileSync(stage).equals(foreign), 'the foreign stage was modified').toBe(true);
    expect(existsSync(join(ws, 'stage-replay.bin')), 'nothing was promoted through a foreign stage').toBe(false);
    const view = (await call('GET', u(`uploads/${uploadId}`))).json() as { received: number };
    expect(view.received, 'the refused replay moved the journal').toBe(chunkBytes);
  } finally {
    // Foreign or not, this name is not ours to leave behind: retire it here.
    rmSync(stage, { force: true });
    rmSync(replacement, { force: true });
  }
}, 30_000);

it('a finalize whose destination carries the promised bytes but not our identity is quarantined, never adopted', async () => {
  reset();
  const { uploadId, chunkBytes } = await openJob('wrong-identity.bin', (ceiling) => ceiling);
  const content = Buffer.alloc(chunkBytes, 0x49);
  const stage = join(ctx.dataDir, 'projects', project.uuid, 'uploads', `${uploadId}.part`);
  const first = await call('PUT', `${u('uploads')}/${uploadId}/chunk?offset=0`, {
    payload: content,
    headers: { ...OCTET, 'x-upload-sha256': createHash('sha256').update(content).digest('hex') },
  });
  expect(first.statusCode, first.body).toBe(200);

  // The durable state of a finalize interrupted between the intent and its DB
  // commit — and then some: the destination exists, carrying exactly the bytes
  // the intent promised, but it is a file some other actor wrote, not this
  // journal's linked stage. Equal words at the destination prove nothing about
  // which file put them there.
  const intentSha = createHash('sha256').update(content).digest('hex');
  getDb()
    .prepare("UPDATE uploads SET state = 'finalizing', expect_bytes = ?, expect_sha256 = ? WHERE id = ?")
    .run(content.length, intentSha, uploadId);
  const target = join(ws, 'wrong-identity.bin');
  writeFileSync(target, content);
  const targetBytes = readFileSync(target);
  const targetMtime = statSync(target).mtimeMs;

  // One status poll drives reconciliation, exactly as a client's poll would.
  const view = await call('GET', u(`uploads/${uploadId}`));
  expect(view.statusCode, view.body).toBe(200);
  const state = view.json() as { state: string; recovery?: string };
  expect(state.state, 'the unprovable outcome was adopted as committed').toBe('finalizing');
  expect(state.recovery, 'the unprovable outcome was not quarantined').toBe('unknown');

  // From here every advancing route refuses; nothing is deleted or claimed.
  expectError(await call('POST', u(`uploads/${uploadId}/finalize`)), 409, 'conflict');
  const appended = await call('PUT', `${u('uploads')}/${uploadId}/chunk?offset=${content.length}`, {
    payload: Buffer.alloc(1, 0x4a),
    headers: { ...OCTET, 'x-upload-sha256': createHash('sha256').update(Buffer.alloc(1, 0x4a)).digest('hex') },
  });
  expectError(appended, 409, 'conflict');
  expect(readFileSync(target).equals(targetBytes), 'the foreign destination was adopted or modified').toBe(true);
  expect(statSync(target).mtimeMs, 'the foreign destination mtime changed').toBe(targetMtime);
  expect(existsSync(stage), 'the staging evidence was deleted').toBe(true);
  const audit = await call('GET', ctx.url('/api/audit?limit=50'));
  const uploaded = (audit.json() as { entries: { event: string; meta: Record<string, unknown> }[] }).entries
    .filter((e) => e.event === 'file.uploaded' && e.meta.path === 'wrong-identity.bin');
  expect(uploaded.length, 'a commit was audited for an unproven destination').toBe(0);

  rmSync(target, { force: true });
  rmSync(stage, { force: true });
}, 30_000);
