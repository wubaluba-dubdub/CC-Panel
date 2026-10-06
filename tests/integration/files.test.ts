/**
 * The eight routes of `docs/FILES.md` §8 over HTTP: exact success shapes (status, body
 * keys, headers, one audit row each), the auth/CSRF/Origin/uuid gates, the editor and
 * upload guards, and the pins this commit adds to the closed sets.
 *
 * `files-adversarial.test.ts` carries the §2 containment table; every error assertion in
 * *both* files goes through {@link expectError}, which is also the error-hygiene sweep:
 * status, closed-set code, exact `{error, code}` body — and never the temp root, an
 * errno, or the requested path.
 */
import { createHash } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import type { Response as InjectResponse } from 'light-my-request';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { REQUEST_TIMEOUT_MS } from '../../src/server/app.js';
import { asciiFilename, contentDisposition, rfc5987 } from '../../src/server/routes/files.js';
import { EDITOR_MAX_BYTES } from '../../src/server/services/files.service.js';
import { CSRF_HEADER, csrfTokenFor } from '../../src/server/services/csrf.service.js';
import { hashToken } from '../../src/server/services/session.service.js';
import { AUDIT_EVENTS, ERROR_CODES, type ProjectDto } from '../../src/shared/types.js';
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  TEST_BASE,
  createAuthTestServer,
  enrollAccount,
  postLogin,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';
import { listenLoopback } from '../helpers/curl.js';
import type { EnvOverrides } from '../helpers/test-server.js';

const TEXT = { 'content-type': 'text/plain; charset=utf-8' };
const OCTET = { 'content-type': 'application/octet-stream' };
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (data: string | Buffer): string => `"sha256-${createHash('sha256').update(data).digest('hex')}"`;

/**
 * One call for the whole error contract: the status, a code from the closed set, the
 * exact `{error, code}` body — and the hygiene sweep, which forbids the temp root, the
 * errnos the service swallows, and the path the client asked for.
 */
function expectError(res: InjectResponse, status: number, code: string, requested?: string): void {
  expect(res.statusCode, res.body).toBe(status);
  expect(ERROR_CODES, `code ${code} is not in ERROR_CODES`).toContain(code);
  expect(res.json()).toEqual({ error: STATUS_CODES[status], code });
  for (const leak of [ctx.dataDir, 'ENOENT', 'EACCES', 'ENOTDIR', 'EEXIST', 'EISDIR']) {
    expect(res.body, `error body leaked ${leak}`).not.toContain(leak);
  }
  if (requested !== undefined) expect(res.body, 'error body echoed the requested path').not.toContain(requested);
}

/** The empty replies — mkdir 201, rename 200, delete 204 — really are empty. */
function expectEmpty(res: InjectResponse, status: number): void {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.body).toBe('');
}

let ctx: AuthTestContext;
let account: EnrolledAccount;
let project: ProjectDto;
let ws: string;

async function boot(env: EnvOverrides = {}): Promise<void> {
  ctx = await createAuthTestServer(env, { rateLimit: { session: { capacity: 100000, refillPerSecond: 1000 } } });
  account = await enrollAccount(ctx);
  const res = await ctx.inject({
    method: 'POST',
    url: ctx.url('/api/projects'),
    cookies: { [SESSION_COOKIE]: account.cookie },
    payload: { slug: 'files-a' },
  });
  expect(res.statusCode, res.body).toBe(201);
  project = res.json() as ProjectDto;
  ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace');
}

const cookie = (): string => account.cookie;
const u = (route: string, query = ''): string => ctx.url(`/api/projects/${project.uuid}/${route}${query}`);
const cookieOf = (value: string): Record<string, string> => ({ [SESSION_COOKIE]: value });

/** Writes `data` under the workspace, creating parent directories. Returns the absolute path. */
function seed(rel: string, data: string | Buffer): string {
  const abs = join(ws, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, data);
  return abs;
}

async function get(route: string, query = ''): Promise<InjectResponse> {
  return ctx.inject({ method: 'GET', url: u(route, query), cookies: cookieOf(cookie()) });
}

async function etagOf(rel: string): Promise<string> {
  const res = await get('file', `?path=${encodeURIComponent(rel)}`);
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { etag: string }).etag;
}

async function auditMeta(event: string): Promise<Record<string, unknown>[]> {
  const res = await ctx.inject({
    method: 'GET',
    url: ctx.url(`/api/audit?event=${event}&limit=50`),
    cookies: cookieOf(cookie()),
  });
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { entries: { meta: Record<string, unknown> }[] }).entries.map((e) => e.meta);
}

interface Probe {
  method: 'GET' | 'POST' | 'PUT' | 'DELETE';
  url: string;
  payload?: string | Record<string, unknown> | Buffer;
  headers?: Record<string, string>;
}

/** All eight routes, with a body wherever the route takes one (the gates run after parsing). */
function allRoutes(): Probe[] {
  return [
    { method: 'GET', url: u('files') },
    { method: 'GET', url: u('file', '?path=hello.txt') },
    { method: 'GET', url: u('download', '?path=hello.txt') },
    // If-Match is present: `writeText` checks the precondition *before* it looks the
    // project up, and this probe's job here is the uuid gate, not that ordering.
    { method: 'PUT', url: u('file', '?path=hello.txt'), headers: { ...TEXT, 'if-match': '"sha256-0000"' }, payload: 'x' },
    { method: 'PUT', url: u('files', '?path=hello.bin'), headers: OCTET, payload: Buffer.from('x') },
    { method: 'POST', url: u('files/mkdir'), payload: { path: 'fresh' } },
    { method: 'POST', url: u('files/rename'), payload: { from: 'hello.txt', to: 'renamed.txt' } },
    { method: 'DELETE', url: u('file', '?path=hello.txt') },
  ];
}

const mutations = (): Probe[] => allRoutes().filter((r) => r.method !== 'GET');

/**
 * `ctx.inject`: session cookie plus the CSRF pair, as a browser client would send it —
 * the shape in which a request is supposed to reach a handler.
 */
function run(probe: Probe, opts: { headers?: Record<string, string>; cookies?: Record<string, string> } = {}): Promise<InjectResponse> {
  return ctx.inject({
    method: probe.method,
    url: probe.url,
    ...(probe.payload !== undefined ? { payload: probe.payload } : {}),
    headers: { ...(probe.headers ?? {}), ...(opts.headers ?? {}) },
    cookies: opts.cookies ?? cookieOf(cookie()),
  });
}

/** `ctx.app.inject`: the raw wire, no CSRF pair added — for proving the gates themselves. */
function runRaw(probe: Probe, opts: { headers?: Record<string, string>; cookies?: Record<string, string> } = {}): Promise<InjectResponse> {
  return ctx.app.inject({
    method: probe.method,
    url: probe.url,
    ...(probe.payload !== undefined ? { payload: probe.payload } : {}),
    headers: { ...(probe.headers ?? {}), ...(opts.headers ?? {}) },
    ...(opts.cookies !== undefined ? { cookies: opts.cookies } : {}),
  });
}

/** A real socket that has sent `head`; `closed` settles when either side ends it. */
function openRaw(origin: string, head: string): { socket: ReturnType<typeof connect>; closed: Promise<void> } {
  const target = new URL(origin);
  const socket = connect(Number(target.port), target.hostname);
  const closed = new Promise<void>((resolve) => {
    socket.once('close', () => resolve());
    socket.once('error', () => resolve());
  });
  socket.once('connect', () => socket.write(head));
  // Read whatever the server sends: a socket with no reader stays paused with its
  // data unread, and 'close' does not surface until that buffer is drained — which
  // would make a *successful* cut look like a stall.
  socket.resume();
  return { socket, closed };
}

const rawCsrf = (): string => {
  const session = ctx.app.auth.sessions.resolve(account.cookie);
  if (session === null) throw new Error('no session for the enrolled account');
  return csrfTokenFor(session.id, hashToken(account.cookie));
};

describe('the eight file routes', () => {
  beforeEach(() => boot());
  afterEach(async () => {
    if (ctx) await ctx.cleanup();
    ctx = undefined as unknown as AuthTestContext;
  });

  // ── success paths ───────────────────────────────────────────────────────────
  it('GET /files lists with the exact entry shape and writes no audit row', async () => {
    seed('notes.txt', 'hi');
    seed('sub/a.txt', 'aaa');
    const res = await get('files');
    expect(res.statusCode).toBe(200);
    const body = res.json() as { entries: Record<string, unknown>[]; nextCursor: string | null };
    expect(Object.keys(body)).toEqual(['entries', 'nextCursor']);
    expect(body.nextCursor).toBeNull();
    const note = body.entries.find((e) => e.name === 'notes.txt');
    expect(Object.keys(note ?? {})).toEqual(['name', 'kind', 'bytes', 'mtime', 'mode']);
    expect(note).toMatchObject({ kind: 'file', bytes: 2, mode: statSync(join(ws, 'notes.txt')).mode & 0o777 });
    expect(new Date(String(note?.mtime)).toISOString()).toBe(note?.mtime);
    const sub = body.entries.find((e) => e.name === 'sub');
    expect(sub).toMatchObject({ kind: 'dir', bytes: 0, mode: statSync(join(ws, 'sub')).mode & 0o777 });
    const audit = await ctx.inject({ method: 'GET', url: ctx.url('/api/audit?limit=50'), cookies: cookieOf(cookie()) });
    const events = (audit.json() as { entries: { event: string }[] }).entries.map((e) => e.event);
    expect(events.filter((e) => e.startsWith('file.'))).toEqual([]);
  });

  it('GET /file returns {text, etag, bytes} with ETag and no-store, and audits nothing', async () => {
    seed('note.txt', 'hello');
    const res = await get('file', '?path=note.txt');
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['text', 'etag', 'bytes']);
    expect(res.json()).toEqual({ text: 'hello', etag: sha('hello'), bytes: 5 });
    expect(res.headers.etag).toBe(sha('hello'));
    expect(res.headers['cache-control']).toBe('no-store');
    const events = (await auditMeta('file.written')).length + (await auditMeta('file.downloaded')).length;
    expect(events).toBe(0);
  });

  it('GET /download serves the bytes with exactly the FILES.md §3 headers and one audit row', async () => {
    const data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0xff]);
    seed('shot.png', data);
    const res = await get('download', '?path=shot.png');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['content-disposition']).toBe("attachment; filename=\"shot.png\"; filename*=UTF-8''shot.png");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(String(res.headers['content-length'])).toBe(String(data.length));
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(res.rawPayload.equals(data)).toBe(true);
    expect(await auditMeta('file.downloaded')).toEqual([{ projectUuid: project.uuid, path: 'shot.png', bytes: data.length }]);
  });

  it('PUT /file saves with If-Match, returns {etag, bytes} + ETag, strips exec bits, audits file.written', async () => {
    const abs = seed('script.sh', '#!/bin/sh\ntrue\n');
    chmodSync(abs, 0o755);
    const res = await ctx.inject({
      method: 'PUT',
      url: u('file', '?path=script.sh'),
      cookies: cookieOf(cookie()),
      headers: { ...TEXT, 'if-match': await etagOf('script.sh') },
      payload: 'replaced',
    });
    expect(res.statusCode).toBe(200);
    expect(Object.keys(res.json())).toEqual(['etag', 'bytes']);
    expect(res.json()).toEqual({ etag: sha('replaced'), bytes: 8 });
    expect(res.headers.etag).toBe(sha('replaced'));
    expect(readFileSync(abs, 'utf8')).toBe('replaced');
    expect(statSync(abs).mode & 0o111).toBe(0);
    expect(await auditMeta('file.written')).toEqual([
      { projectUuid: project.uuid, path: 'script.sh', bytes: 8, sha256: createHash('sha256').update('replaced').digest('hex') },
    ]);
  });

  it('PUT /files answers 201 then 200 with {etag, bytes}, never an exec bit, audits file.uploaded', async () => {
    const first = await ctx.inject({
      method: 'PUT',
      url: u('files', '?path=new.bin'),
      cookies: cookieOf(cookie()),
      headers: OCTET,
      payload: Buffer.from([1, 2, 3]),
    });
    expect(first.statusCode).toBe(201);
    expect(Object.keys(first.json())).toEqual(['etag', 'bytes']);
    expect(first.json()).toEqual({ etag: sha(Buffer.from([1, 2, 3])), bytes: 3 });
    const abs = join(ws, 'new.bin');
    expect(readFileSync(abs).equals(Buffer.from([1, 2, 3]))).toBe(true);
    expect(statSync(abs).mode & 0o111).toBe(0);
    const again = await ctx.inject({
      method: 'PUT',
      url: u('files', '?path=new.bin&overwrite=1'),
      cookies: cookieOf(cookie()),
      headers: { ...OCTET, 'if-match': await etagOf('new.bin') },
      payload: Buffer.from([9, 9]),
    });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ etag: sha(Buffer.from([9, 9])), bytes: 2 });
    expect(readFileSync(abs).equals(Buffer.from([9, 9]))).toBe(true);
    const metas = await auditMeta('file.uploaded');
    const sha9 = createHash('sha256').update(Buffer.from([9, 9])).digest('hex');
    const sha123 = createHash('sha256').update(Buffer.from([1, 2, 3])).digest('hex');
    expect(metas).toContainEqual({ projectUuid: project.uuid, path: 'new.bin', overwrite: false, bytes: 3, sha256: sha123 });
    expect(metas).toContainEqual({ projectUuid: project.uuid, path: 'new.bin', overwrite: true, bytes: 2, sha256: sha9 });
  });

  it('POST /files/mkdir answers 201 with an empty body, mode 0755, and audits file.written', async () => {
    const res = await ctx.inject({ method: 'POST', url: u('files/mkdir'), cookies: cookieOf(cookie()), payload: { path: 'fresh' } });
    expectEmpty(res, 201);
    expect(statSync(join(ws, 'fresh')).isDirectory()).toBe(true);
    expect(statSync(join(ws, 'fresh')).mode & 0o777).toBe(0o755);
    expect(await auditMeta('file.written')).toEqual([{ projectUuid: project.uuid, path: 'fresh', kind: 'dir' }]);
  });

  it('POST /files/rename answers 200 with an empty body and audits file.renamed', async () => {
    seed('old.txt', 'payload');
    const res = await ctx.inject({
      method: 'POST',
      url: u('files/rename'),
      cookies: cookieOf(cookie()),
      payload: { from: 'old.txt', to: 'new.txt' },
    });
    expectEmpty(res, 200);
    expect(existsSync(join(ws, 'old.txt'))).toBe(false);
    expect(readFileSync(join(ws, 'new.txt'), 'utf8')).toBe('payload');
    expect(await auditMeta('file.renamed')).toEqual([{ projectUuid: project.uuid, from: 'old.txt', to: 'new.txt' }]);
  });

  it('DELETE /file answers 204 with an empty body and audits file.deleted', async () => {
    seed('gone.txt', 'bye');
    const res = await ctx.inject({ method: 'DELETE', url: u('file', '?path=gone.txt'), cookies: cookieOf(cookie()) });
    expectEmpty(res, 204);
    expect(existsSync(join(ws, 'gone.txt'))).toBe(false);
    expect(await auditMeta('file.deleted')).toEqual([{ projectUuid: project.uuid, path: 'gone.txt', kind: 'file' }]);
  });

  // ── the gates ───────────────────────────────────────────────────────────────
  it('no session -> 401 on all eight routes', async () => {
    for (const probe of allRoutes()) expectError(await runRaw(probe), 401, 'unauthenticated');
  });

  it('pre session -> 401 on all eight routes', async () => {
    const pre = ctx.cookieFrom(await postLogin(ctx));
    expect(pre).not.toBeNull();
    for (const probe of allRoutes()) expectError(await run(probe, { cookies: cookieOf(pre as string) }), 401, 'unauthenticated');
  });

  it('mutations without the CSRF header are 403 and change nothing on disk', async () => {
    seed('hello.txt', 'original');
    seed('keep.txt', 'keep');
    for (const probe of mutations()) expectError(await runRaw(probe, { cookies: cookieOf(cookie()) }), 403, 'csrf_invalid');
    expect(readFileSync(join(ws, 'hello.txt'), 'utf8')).toBe('original');
    expect(readFileSync(join(ws, 'keep.txt'), 'utf8')).toBe('keep');
    expect(existsSync(join(ws, 'fresh'))).toBe(false);
    expect(existsSync(join(ws, 'hello.bin'))).toBe(false);
    expect(existsSync(join(ws, 'renamed.txt'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(await auditMeta('file.uploaded')).toEqual([]);
  });

  it('a foreign Origin is 403 on every mutation and 200 on a read', async () => {
    seed('hello.txt', 'original');
    for (const probe of mutations()) {
      expectError(await run(probe, { cookies: cookieOf(cookie()), headers: { origin: 'https://evil.example.com' } }), 403, 'forbidden');
    }
    expect(readFileSync(join(ws, 'hello.txt'), 'utf8')).toBe('original');
    expect(existsSync(join(ws, 'fresh'))).toBe(false);
    // …and the same foreign Origin on a read is admitted: the check is method-scoped.
    const read = await run({ method: 'GET', url: u('file', '?path=hello.txt') }, { headers: { origin: 'https://evil.example.com' } });
    expect(read.statusCode, read.body).toBe(200);
  });

  it('a malformed uuid is 400 before the service; an unknown uuid is 404 not_found', async () => {
    for (const probe of allRoutes()) {
      expectError(await run({ ...probe, url: probe.url.replace(project.uuid, 'not-a-uuid') }), 400, 'bad_request', 'not-a-uuid');
      expectError(await run({ ...probe, url: probe.url.replace(project.uuid, '11111111-2222-3333-4444-555555555555') }), 404, 'not_found');
    }
  });

  // ── editor guards ───────────────────────────────────────────────────────────
  it('editor save: 428 without If-Match, 412 when the file changed underneath', async () => {
    seed('note.txt', 'v1');
    const url = u('file', '?path=note.txt');
    const noIf = await ctx.inject({ method: 'PUT', url, cookies: cookieOf(cookie()), headers: TEXT, payload: 'v2' });
    expectError(noIf, 428, 'precondition_required', 'note.txt');
    expect(readFileSync(join(ws, 'note.txt'), 'utf8')).toBe('v1');
    const old = await etagOf('note.txt');
    const ok = await ctx.inject({ method: 'PUT', url, cookies: cookieOf(cookie()), headers: { ...TEXT, 'if-match': old }, payload: 'v2' });
    expect(ok.statusCode, ok.body).toBe(200);
    const stale = await ctx.inject({ method: 'PUT', url, cookies: cookieOf(cookie()), headers: { ...TEXT, 'if-match': old }, payload: 'v3' });
    expectError(stale, 412, 'stale_version', 'note.txt');
    expect(readFileSync(join(ws, 'note.txt'), 'utf8')).toBe('v2');
  });

  it('editor read: 406 binary and 406 too_large_for_editor', async () => {
    seed('bin.dat', Buffer.from([0x00, 0x01, 0x02, 0xff]));
    seed('big.txt', Buffer.alloc(EDITOR_MAX_BYTES + 1, 0x61));
    expectError(await get('file', '?path=bin.dat'), 406, 'binary', 'bin.dat');
    expectError(await get('file', '?path=big.txt'), 406, 'too_large_for_editor', 'big.txt');
  });

  it('editor save: body over the limit is 413, invalid UTF-8 is 400 invalid_text', async () => {
    seed('note.txt', 'v1');
    const url = u('file', '?path=note.txt');
    const tooBig = await ctx.inject({ method: 'PUT', url, cookies: cookieOf(cookie()), headers: TEXT, payload: Buffer.alloc(EDITOR_MAX_BYTES + 1, 0x61) });
    expectError(tooBig, 413, 'too_large', 'note.txt');
    const badUtf8 = await ctx.inject({ method: 'PUT', url, cookies: cookieOf(cookie()), headers: TEXT, payload: Buffer.from([0xff, 0xfe, 0x41]) });
    expectError(badUtf8, 400, 'invalid_text', 'note.txt');
    expect(readFileSync(join(ws, 'note.txt'), 'utf8')).toBe('v1');
  });

  // ── upload guards ───────────────────────────────────────────────────────────
  it('upload: existing target without overwrite is 409, overwrite without If-Match 428, wrong type 415', async () => {
    seed('target.bin', 'old');
    const exists = await ctx.inject({ method: 'PUT', url: u('files', '?path=target.bin'), cookies: cookieOf(cookie()), headers: OCTET, payload: Buffer.from('x') });
    expectError(exists, 409, 'exists', 'target.bin');
    const noIf = await ctx.inject({ method: 'PUT', url: u('files', '?path=target.bin&overwrite=1'), cookies: cookieOf(cookie()), headers: OCTET, payload: Buffer.from('x') });
    expectError(noIf, 428, 'precondition_required', 'target.bin');
    const wrongType = await ctx.inject({ method: 'PUT', url: u('files', '?path=target.bin'), cookies: cookieOf(cookie()), headers: { 'content-type': 'application/json' }, payload: { a: 1 } });
    expectError(wrongType, 415, 'bad_request', 'target.bin');
    expect(readFileSync(join(ws, 'target.bin'), 'utf8')).toBe('old');
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('upload: exactly maxBytes is 201; maxBytes + 1 is 413 with no file and no tmp', async () => {
    await ctx.cleanup();
    await boot({ PANEL_UPLOAD_MAX_BYTES: 1048576 });
    const atLimit = await ctx.inject({ method: 'PUT', url: u('files', '?path=at-limit.bin'), cookies: cookieOf(cookie()), headers: OCTET, payload: Buffer.alloc(1048576, 0x62) });
    expect(atLimit.statusCode, atLimit.body).toBe(201);
    expect((atLimit.json() as { bytes: number }).bytes).toBe(1048576);
    expect(statSync(join(ws, 'at-limit.bin')).size).toBe(1048576);
    const over = await ctx.inject({ method: 'PUT', url: u('files', '?path=over-limit.bin'), cookies: cookieOf(cookie()), headers: OCTET, payload: Buffer.alloc(1048577, 0x62) });
    expectError(over, 413, 'too_large', 'over-limit.bin');
    expect(existsSync(join(ws, 'over-limit.bin'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('an upload the client aborts mid-stream leaves no file and no tmp', async () => {
    const origin = await listenLoopback(ctx.app);
    const csrf = rawCsrf();
    const target = new URL(origin);
    const head =
      `PUT ${u('files', '?path=abort.bin')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/octet-stream\r\n` +
      `Content-Length: 100000\r\n\r\n`;
    const { socket, closed } = openRaw(origin, head);
    let staged = false;
    for (let i = 0; i < 60 && !staged; i += 1) {
      await sleep(50);
      staged = readdirSync(ws).some((n) => n.endsWith('.tmp'));
    }
    expect(staged, 'the upload never staged a tmp file').toBe(true);
    socket.write(Buffer.alloc(4096, 0x61)); // real bytes in flight, then the client vanishes
    socket.destroy();
    await closed;
    await sleep(300);
    expect(existsSync(join(ws, 'abort.bin'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  // ── download names ──────────────────────────────────────────────────────────
  it('a Persian filename round-trips byte-identically through filename*', async () => {
    const name = 'سلام.txt';
    seed(name, 'persian');
    const res = await get('download', `?path=${encodeURIComponent(name)}`);
    expect(res.statusCode, res.body).toBe(200);
    const cd = String(res.headers['content-disposition']);
    expect(cd).toContain('filename="________.txt"');
    const encoded = cd.split("filename*=UTF-8''")[1] ?? '';
    const roundTrip = Buffer.from(encoded.replace(/%([0-9A-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))), 'binary').toString('utf8');
    expect(roundTrip).toBe(name);
    expect(res.rawPayload.toString('utf8')).toBe('persian');
  });

  it('a name with a quote and a semicolon cannot break the header', async () => {
    const name = 'a"b;c.txt';
    seed(name, 'q');
    const res = await get('download', `?path=${encodeURIComponent(name)}`);
    expect(res.statusCode, res.body).toBe(200);
    const cd = String(res.headers['content-disposition']);
    expect(cd).toBe(`attachment; filename="a_b_c.txt"; filename*=UTF-8''a%22b%3Bc.txt`);
    expect(cd.match(/"/g)).toHaveLength(2); // only the two wrapping quotes survive
  });

  it('delete guards: non-empty dir is 409, the root is 400', async () => {
    seed('sub/keep.txt', 'k');
    expectError(await ctx.inject({ method: 'DELETE', url: u('file', '?path=sub'), cookies: cookieOf(cookie()) }), 409, 'not_empty', 'sub');
    expect(existsSync(join(ws, 'sub/keep.txt'))).toBe(true);
    expectError(await ctx.inject({ method: 'DELETE', url: u('file'), cookies: cookieOf(cookie()) }), 400, 'invalid_path');
    expectError(await ctx.inject({ method: 'DELETE', url: u('file', '?path='), cookies: cookieOf(cookie()) }), 400, 'invalid_path');
  });

  // ── requestTimeout (C10: config is 30 s, unchanged) ─────────────────────────
  it('requestTimeout stays 30 s and a stalled upload is cut by it', async () => {
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    const server = ctx.app.server as unknown as {
      requestTimeout: number;
      headersTimeout: number;
      connectionsCheckingInterval?: number;
    };
    expect(server.requestTimeout).toBe(30_000);
    const saved = {
      requestTimeout: server.requestTimeout,
      headersTimeout: server.headersTimeout,
      connectionsCheckingInterval: server.connectionsCheckingInterval,
    };
    // Node enforces these from a periodic checker armed when the socket server starts
    // listening, and its native side *pairs* the two timeouts (it swaps them when
    // headersTimeout is the larger, which is how Fastify leaves them), so all three
    // knobs move together for this one stall and are restored in `finally`. The
    // shipped configuration is the 30 s asserted above; only the test's live server
    // is shortened so the stall can finish inside a test run.
    server.requestTimeout = 400;
    server.headersTimeout = 400;
    server.connectionsCheckingInterval = 100;
    try {
      const origin = await listenLoopback(ctx.app);
      const csrf = rawCsrf();
      const target = new URL(origin);
      const head =
        `PUT ${u('files', '?path=stalled.bin')} HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
        `${CSRF_HEADER}: ${csrf}\r\n` +
        `Content-Type: application/octet-stream\r\n` +
        `Content-Length: 100000\r\n\r\n`;
      const { socket, closed } = openRaw(origin, head);
      socket.write(Buffer.alloc(500, 0x61)); // headers and a partial body, then silence
      const outcome = await Promise.race([closed.then(() => 'cut' as const), sleep(3000).then(() => 'open' as const)]);
      expect(outcome, 'the server did not cut the stalled upload').toBe('cut');
      await sleep(200);
      expect(existsSync(join(ws, 'stalled.bin'))).toBe(false);
      expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    } finally {
      server.requestTimeout = saved.requestTimeout;
      server.headersTimeout = saved.headersTimeout;
      if (saved.connectionsCheckingInterval !== undefined) server.connectionsCheckingInterval = saved.connectionsCheckingInterval;
    }
  });

  // ── the parsers stay inside the plugin ──────────────────────────────────────
  it('the file parsers do not leak: auth still answers 413 and 415', async () => {
    const text = await ctx.app.inject({
      method: 'POST',
      url: ctx.url('/api/auth/login'),
      headers: { 'content-type': 'text/plain' },
      payload: 'y'.repeat(100 * 1024),
    });
    expectError(text, 413, 'too_large');
    const octet = await ctx.app.inject({
      method: 'POST',
      url: ctx.url('/api/auth/login'),
      headers: { 'content-type': 'application/octet-stream' },
      payload: Buffer.from('y'),
    });
    expectError(octet, 415, 'bad_request');
  });

  // ── closed sets ─────────────────────────────────────────────────────────────
  it('the route tree is exactly this (the eight routes in their final shape)', () => {
    expect(ctx.app.printRoutes({ commonPrefix: false })).toBe(
      '├── /healthz (GET, HEAD)\n' +
      `└── /${TEST_BASE} (GET, HEAD)\n` +
      '    └── / (GET, HEAD)\n' +
      '        ├── bootstrap.js (GET, HEAD)\n' +
      '        ├── * (HEAD, GET)\n' +
      '        ├── api/auth/login (POST)\n' +
      '        │   └── /totp (POST)\n' +
      '        ├── api/auth/logout (POST)\n' +
      '        ├── api/auth/totp/enroll (POST)\n' +
      '        │   └── /verify (POST)\n' +
      '        ├── api/auth/step-up (POST)\n' +
      '        ├── api/auth/me (GET, HEAD)\n' +
      '        ├── api/audit (GET, HEAD)\n' +
      '        │   └── /verify (GET, HEAD)\n' +
      '        ├── api/sessions (GET, HEAD)\n' +
      '        │   ├── /revoke-others (POST)\n' +
      '        │   └── /:id (DELETE)\n' +
      '        ├── api/security/password (POST)\n' +
      '        ├── api/security/recovery-codes (POST)\n' +
      '        ├── api/security/2fa/disable (POST)\n' +
      '        ├── api/security/base-path/regenerate (POST)\n' +
      '        ├── api/secrets (GET, HEAD, PUT)\n' +
      '        │   └── /reveal (POST)\n' +
      '        ├── api/settings/locale (PATCH)\n' +
      '        ├── api/metrics (GET, HEAD)\n' +
      '        ├── api/notifications/telegram (GET, HEAD)\n' +
      '        ├── api/notifications/test (POST)\n' +
      '        ├── api/notifications/queue/:id (GET, HEAD)\n' +
      '        └── api/projects (GET, HEAD, POST)\n' +
      '            └── /:uuid (GET, HEAD, PATCH, DELETE)\n' +
      '                ├── /file (GET, HEAD, PUT, DELETE)\n' +
      '                │   └── s (GET, HEAD, PUT)\n' +
      '                │       ├── /mkdir (POST)\n' +
      '                │       └── /rename (POST)\n' +
      '                └── /download (GET, HEAD)\n',
    );
  });
});

describe('closed sets this commit pins', () => {
  it('the file.* audit events are exactly five', () => {
    expect(AUDIT_EVENTS.filter((e) => e.startsWith('file.'))).toEqual([
      'file.downloaded',
      'file.written',
      'file.renamed',
      'file.deleted',
      'file.uploaded',
    ]);
  });

  // The exact 28-code equality is asserted in error-codes.test.ts as well; the global
  // unaudited-writes set (exactly `PATCH /api/settings/locale`) is asserted in
  // audit-coverage.test.ts. Both were extended by this commit; this is the same pin
  // from the routes' own corner.
  it('ERROR_CODES is exactly the 28 codes', () => {
    expect(ERROR_CODES).toEqual([
      'unauthenticated', 'bad_credentials', 'step_up_required', 'csrf_invalid', 'forbidden',
      'rate_limited', 'auth_in_progress', 'weak_password', 'bad_request', 'not_found',
      'conflict', 'insufficient_storage', 'too_large', 'invalid_path', 'invalid_text',
      'symlink_refused', 'path_refused', 'not_a_file', 'not_a_directory', 'exists',
      'not_empty', 'unsupported_kind', 'binary', 'too_large_for_editor',
      'precondition_required', 'stale_version', 'io_failed', 'server_error',
    ]);
  });
});

describe('Content-Disposition construction (pure)', () => {
  it('the ASCII fallback replaces every byte that could end the quoted string', () => {
    expect(asciiFilename('سلام.txt')).toBe('________.txt');
    expect(asciiFilename('a"b\\c;d')).toBe('a_b_c_d');
    expect(asciiFilename('a\r\nb')).toBe('a__b');
    expect(asciiFilename('tab\there')).toBe('tab_here');
  });

  it('filename* is RFC 5987 byte-wise, uppercase hex, attr-chars untouched', () => {
    expect(rfc5987('سلام.txt')).toBe('%D8%B3%D9%84%D8%A7%D9%85.txt');
    expect(rfc5987('a"b;c')).toBe('a%22b%3Bc');
    expect(rfc5987("it's (fine) *")).toBe('it%27s%20%28fine%29%20%2A');
    expect(rfc5987('a b~c_d')).toBe('a%20b~c_d');
  });

  it('the whole header is the two spellings joined', () => {
    expect(contentDisposition('hello.txt')).toBe(`attachment; filename="hello.txt"; filename*=UTF-8''hello.txt`);
    expect(contentDisposition('a\r\nb.txt')).toBe(`attachment; filename="a__b.txt"; filename*=UTF-8''a%0D%0Ab.txt`);
  });
});
