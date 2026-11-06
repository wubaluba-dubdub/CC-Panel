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
import { asciiFilename, contentDisposition, declaredLengthExceeds, rfc5987 } from '../../src/server/routes/files.js';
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

/** Has the whole reply arrived — by its own framing, chunked or counted? */
function responseComplete(raw: string): boolean {
  const cut = raw.indexOf('\r\n\r\n');
  if (cut < 0) return false;
  const headText = raw.slice(0, cut);
  const rest = raw.slice(cut + 4);
  if (/^transfer-encoding:\s*chunked$/im.test(headText)) return /(?:^|\r\n)0\r\n\r\n/.test(rest);
  const length = /^content-length:\s*(\d+)$/im.exec(headText);
  if (length === null) return true; // no framed body (Node's bare 400): the head is the answer
  return Buffer.byteLength(rest, 'latin1') >= Number(length[1]);
}

/** The reply's body, de-chunked when the reply is chunked, verbatim when it is counted. */
function replyBody(raw: string): string {
  const cut = raw.indexOf('\r\n\r\n');
  if (cut < 0) return '';
  const headText = raw.slice(0, cut);
  const rest = raw.slice(cut + 4);
  if (!/^transfer-encoding:\s*chunked$/im.test(headText)) return rest;
  let out = '';
  let restText = rest;
  for (;;) {
    const nl = restText.indexOf('\r\n');
    if (nl < 0) return out;
    const size = Number.parseInt(restText.slice(0, nl), 16);
    if (!Number.isFinite(size) || size === 0) return out;
    out += restText.slice(nl + 2, nl + 2 + size);
    restText = restText.slice(nl + 2 + size + 2);
  }
}

interface Exchange {
  /** Everything the socket received, latin1, headers and body together. */
  raw: string;
  /** The status line's code, or 0 when no status line ever arrived. */
  status: number;
  /** How many complete status lines arrived — a keep-alive server that answered twice would show 2. */
  responses: number;
  body: string;
  /** connect → the reply was complete, or null if it never was. */
  receivedMs: number | null;
  /** connect → the socket closed (server close or error), or null. */
  closedMs: number | null;
  closed: boolean;
  /** Everything this side put on the wire: `head` alone, unless a test writes more. */
  bytesWritten: number;
}

/**
 * One exchange over a **real socket**, collecting the reply instead of discarding it.
 *
 * `openRaw` resumes a socket whose bytes nobody reads — right for "does the server cut
 * me off", wrong for "what exactly did it answer and when". This reads the reply,
 * measures it, and then waits *boundedly* for the close: a reply the policy says must
 * be followed by `Connection: close` is asserted on the socket's own event, and one
 * that carries no such promise (`closeWaitMs: 0`) resolves the moment its framing is
 * complete. Every path ends: `timeoutMs` settles the promise with whatever arrived, so
 * a server that goes silent fails a status assertion instead of hanging the run — and
 * there is no fixed sleep anywhere, only socket events and bounded timers.
 */
async function exchange(
  origin: string,
  head: string,
  opts: { send?: (socket: ReturnType<typeof connect>) => void; closeWaitMs?: number; timeoutMs?: number } = {},
): Promise<Exchange> {
  const target = new URL(origin);
  const closeWaitMs = opts.closeWaitMs ?? 1500;
  const started = Date.now();
  return await new Promise<Exchange>((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    let raw = '';
    let receivedMs: number | null = null;
    let closedMs: number | null = null;
    let closeTimer: NodeJS.Timeout | undefined;
    let deadline: NodeJS.Timeout;
    let settled = false;

    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (closeTimer !== undefined) clearTimeout(closeTimer);
      const bytesWritten = socket.bytesWritten;
      socket.destroy();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1];
      resolve({
        raw,
        status: status === undefined ? 0 : Number(status),
        responses: (raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length,
        body: replyBody(raw),
        receivedMs,
        closedMs,
        closed: closedMs !== null,
        bytesWritten,
      });
    };

    const received = (): void => {
      receivedMs = Date.now() - started;
      if (closedMs !== null) {
        done();
        return;
      }
      closeTimer = setTimeout(done, closeWaitMs);
    };

    deadline = setTimeout(done, opts.timeoutMs ?? 5000);
    socket.once('connect', () => {
      socket.write(head);
      opts.send?.(socket);
    });
    socket.on('data', (chunk: Buffer) => {
      raw += chunk.toString('latin1');
      if (receivedMs === null && responseComplete(raw)) received();
    });
    socket.once('close', () => {
      closedMs = Date.now() - started;
      if (receivedMs !== null) done();
    });
    socket.once('error', () => {
      closedMs ??= Date.now() - started;
      done();
    });
  });
}

/** A well-formed headers-only request for `route`, as the admission gates must see it. */
function uploadHead(route: string, origin: string, contentLength: string, auth: 'full' | 'no-session' | 'no-csrf' | 'bad-csrf'): string {
  const target = new URL(origin);
  const csrf = rawCsrf();
  const cookie =
    auth === 'no-session'
      ? ''
      : `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${auth === 'bad-csrf' ? 'not-the-token' : csrf}\r\n`;
  const header = auth === 'no-session' || auth === 'no-csrf' ? '' : `${CSRF_HEADER}: ${auth === 'bad-csrf' ? 'not-the-token' : csrf}\r\n`;
  return (
    `PUT ${route} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    cookie +
    header +
    `Content-Type: application/octet-stream\r\n` +
    `Content-Length: ${contentLength}\r\n\r\n`
  );
}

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

  // ── declared-length admission (M2.3-P6b1) ──────────────────────────────────
  //
  // The narrow fix, over a **real socket** every time: an over-cap `Content-Length`
  // is answered before the body is read, before the target is looked up and before
  // any temp file exists. The properties being proven — *prompt, before the body,
  // then a safe close, and only on this reply* — do not exist on a request whose
  // body the transport already handed over, so `ctx.inject` cannot prove them.

  it('over-cap declared length: 413 before any body byte, then the connection closes safely', async () => {
    const origin = await listenLoopback(ctx.app);
    const head = uploadHead(u('files', '?path=early.bin'), origin, String(ctx.env.PANEL_UPLOAD_MAX_BYTES + 1), 'full');
    const ex = await exchange(origin, head);
    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.responses, 'a connection that must not be recycled answers once').toBe(1);
    // Seconds, not the 30-second requestTimeout this stage deliberately keeps.
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    expect(ex.receivedMs as number).toBeLessThan(3000);
    // Not one body byte crossed the wire: what this side wrote *is* the header block.
    expect(ex.bytesWritten, 'no body byte was transmitted').toBe(Buffer.byteLength(head));
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    expect(ex.closedMs as number).toBeLessThan(3000);
    // Nothing staged, nothing created, nothing audited.
    expect(existsSync(join(ws, 'early.bin'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(await auditMeta('file.uploaded')).toEqual([]);
  });

  it('huge declared lengths: past MAX_SAFE_INTEGER is our 413; past u64 is Node’s 400, honestly', async () => {
    const origin = await listenLoopback(ctx.app);
    // Both sit inside Node's framing grammar and both are absurdly over the cap —
    // and `18446744073709551615` is the one `Number()` cannot even represent exactly.
    for (const value of ['10000000000000000000', '18446744073709551615']) {
      const ex = await exchange(origin, uploadHead(u('files', '?path=huge.bin'), origin, value, 'full'));
      expect(ex.status, `${value}: ${ex.raw}`).toBe(413);
      expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
      expect(ex.receivedMs, value).not.toBeNull();
      expect(ex.receivedMs as number).toBeLessThan(3000);
      expect(ex.closed, value).toBe(true);
    }
    expect(existsSync(join(ws, 'huge.bin'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    // 10^30 does not fit the u64 content-length grammar: Node's parser refuses the
    // *framing* with its own 400 before a handler exists to answer. That is Node's
    // answer, not an application 413, and it is never relabelled as one.
    const beyond = await exchange(origin, uploadHead(u('files', '?path=beyond.bin'), origin, '1000000000000000000000000000000', 'full'));
    expect(beyond.status, beyond.raw).toBe(400);
    expect(beyond.raw, 'Node’s parse refusal is not our too_large').not.toContain('too_large');
    // The body is Fastify's generic `clientError` answer to a framing the Node parser
    // refused before any route or hook ran — never the application's `{error, code}` shape.
    const clientError = JSON.parse(beyond.body) as Record<string, unknown>;
    expect(clientError.statusCode).toBe(400);
    expect(clientError.code).toBeUndefined();
    expect(beyond.responses).toBe(1);
    expect(existsSync(join(ws, 'beyond.bin'))).toBe(false);
  });

  it('admission still wins: an over-cap header is 401 without a session and 403 without CSRF, never a bare 413', async () => {
    const origin = await listenLoopback(ctx.app);
    const route = u('files', '?path=gate.bin');
    const over = String(ctx.env.PANEL_UPLOAD_MAX_BYTES + 1);
    const anon = await exchange(origin, uploadHead(route, origin, over, 'no-session'), { closeWaitMs: 0 });
    expect(anon.status, anon.raw).toBe(401);
    expect(JSON.parse(anon.body)).toEqual({ error: STATUS_CODES[401], code: 'unauthenticated' });
    expect(anon.raw, 'an anonymous request must not learn the upload cap').not.toContain('too_large');
    const noCsrf = await exchange(origin, uploadHead(route, origin, over, 'no-csrf'), { closeWaitMs: 0 });
    expect(noCsrf.status, noCsrf.raw).toBe(403);
    expect(JSON.parse(noCsrf.body)).toEqual({ error: STATUS_CODES[403], code: 'csrf_invalid' });
    expect(noCsrf.raw).not.toContain('too_large');
    const badCsrf = await exchange(origin, uploadHead(route, origin, over, 'bad-csrf'), { closeWaitMs: 0 });
    expect(badCsrf.status, badCsrf.raw).toBe(403);
    expect(JSON.parse(badCsrf.body)).toEqual({ error: STATUS_CODES[403], code: 'csrf_invalid' });
    expect(badCsrf.raw).not.toContain('too_large');
    expect(existsSync(join(ws, 'gate.bin'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('at the cap: exactly cap is admitted byte-for-byte; the same cap+1 chunked is the service byte counter', async () => {
    await ctx.cleanup();
    await boot({ PANEL_UPLOAD_MAX_BYTES: 1048576 });
    expect(ctx.env.PANEL_UPLOAD_MAX_BYTES).toBe(1048576);
    // (a) declared length == cap: admitted, and the bytes on disk are the bytes sent.
    const atCap = Buffer.alloc(ctx.env.PANEL_UPLOAD_MAX_BYTES, 0x63);
    const ok = await ctx.inject({ method: 'PUT', url: u('files', '?path=at-cap.bin'), cookies: cookieOf(cookie()), headers: OCTET, payload: atCap });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json()).toEqual({ etag: sha(atCap), bytes: atCap.length });
    const onDisk = readFileSync(join(ws, 'at-cap.bin'));
    expect(onDisk.length).toBe(atCap.length);
    expect(createHash('sha256').update(onDisk).digest('hex')).toBe(createHash('sha256').update(atCap).digest('hex'));
    // (b) cap+1 with no content-length to admit: an unknown-length chunked stream.
    //     Header admission has nothing to judge (an absent/irregular content-length
    //     is Node's framing decision, never this guard's), so here the rejection is
    //     the service's actual-byte counter, and it must leave no final file and no
    //     temp file. That counter aborts the request socket the instant the cap is
    //     passed, so over a real connection the client sees the connection closed
    //     with no HTTP reply — the pre-existing FilesService behavior, unchanged
    //     here — while (a) proves a body that fits still gets its full response.
    const cap = ctx.env.PANEL_UPLOAD_MAX_BYTES;
    const origin = await listenLoopback(ctx.app);
    const csrf = rawCsrf();
    const target = new URL(origin);
    const head =
      `PUT ${u('files', '?path=chunked.bin')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/octet-stream\r\n` +
      `Transfer-Encoding: chunked\r\n\r\n`;
    const ex = await exchange(origin, head, {
      closeWaitMs: 0,
      send: (socket) => {
        const piece = Buffer.alloc(64 * 1024, 0x64);
        let sent = 0;
        while (sent <= cap) {
          const size = Math.min(piece.length, cap + 1 - sent);
          socket.write(`${size.toString(16)}\r\n`);
          socket.write(piece.subarray(0, size));
          socket.write('\r\n');
          sent += size;
        }
        socket.write('0\r\n\r\n');
      },
    });
    expect(ex.status, `no HTTP reply survives the counter's abort: ${ex.raw}`).toBe(0);
    expect(ex.responses, 'not one status line was delivered').toBe(0);
    expect(ex.raw, 'not one response byte was delivered').toBe('');
    expect(ex.closed, 'the server closed the connection mid-body').toBe(true);
    expect(ex.receivedMs, 'no complete response was ever received').toBeNull();
    expect(existsSync(join(ws, 'chunked.bin'))).toBe(false);
    expect(readdirSync(ws).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    const metas = await auditMeta('file.uploaded');
    expect(metas, 'only the exact-cap upload is a file.uploaded row').toHaveLength(1);
    expect(metas[0]).toMatchObject({ projectUuid: project.uuid, path: 'at-cap.bin', bytes: cap });
  });

  it('zero bytes is a body, not an oversize: Content-Length 0 creates the file, a small upload follows', async () => {
    const origin = await listenLoopback(ctx.app);
    const zero = await exchange(origin, uploadHead(u('files', '?path=zero.bin'), origin, '0', 'full'), { closeWaitMs: 0 });
    expect(zero.status, zero.raw).toBe(201);
    expect(JSON.parse(zero.body)).toEqual({ etag: sha(Buffer.alloc(0)), bytes: 0 });
    expect(zero.receivedMs).not.toBeNull();
    expect(zero.receivedMs as number).toBeLessThan(3000);
    const abs = join(ws, 'zero.bin');
    expect(existsSync(abs)).toBe(true);
    expect(statSync(abs).size).toBe(0);
    const payload = Buffer.from('small payload');
    const small = await ctx.inject({ method: 'PUT', url: u('files', '?path=small.bin'), cookies: cookieOf(cookie()), headers: OCTET, payload });
    expect(small.statusCode, small.body).toBe(201);
    expect(small.json()).toEqual({ etag: sha(payload), bytes: payload.length });
    expect(readFileSync(join(ws, 'small.bin')).equals(payload)).toBe(true);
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

  // ── receive timeouts (M2.3 P6c1: 30 s ordinary protection, effective) ─────
  it('the ordinary receive budget is 30 s, and a stalled legacy upload is cut by it', async () => {
    // Shipped configuration, read off the running server rather than the
    // constant: the native entire-request ceiling, the header guard set directly
    // on the Node server, and the two application-level budgets every request is
    // armed with. A default test server now inherits the REAL buildServer
    // defaults — no implicit native 30 s pin.
    expect(REQUEST_TIMEOUT_MS).toBe(30_000);
    const server = ctx.app.server as unknown as { requestTimeout: number; headersTimeout: number };
    expect(server.requestTimeout).toBe(300_000);
    expect(server.headersTimeout).toBe(30_000);
    expect(ctx.app.bodyTimeouts).toEqual({
      requestMs: 300_000,
      headersMs: 30_000,
      ordinaryMs: 30_000,
      inactivityMs: 30_000,
    });

    // The effective half: a second server whose ordinary budget is shortened to
    // 400 ms through the `ServerConfig` seam (production passes nothing, and no
    // environment variable reaches any of these numbers). A stalled legacy
    // `PUT /files` — headers and a partial body, then silence — must be cut by
    // the *application* ordinary budget: a 408 on the wire, `Connection:
    // close`, and no file left behind. This is the same protection the old
    // native 30 s `requestTimeout` gave this route, now answered while the
    // client is still connected instead of by destroying the socket.
    const shortCtx = await createAuthTestServer(
      {},
      {
        bodyTimeouts: { ordinaryMs: 400 },
        rateLimit: { session: { capacity: 100000, refillPerSecond: 1000 } },
      },
    );
    try {
      const shortAccount = await enrollAccount(shortCtx);
      const created = await shortCtx.inject({
        method: 'POST',
        url: shortCtx.url('/api/projects'),
        cookies: { [SESSION_COOKIE]: shortAccount.cookie },
        payload: { slug: 'files-timeout' },
      });
      expect(created.statusCode, created.body).toBe(201);
      const shortProject = created.json() as ProjectDto;
      const shortWs = join(shortCtx.dataDir, 'projects', shortProject.uuid, 'workspace');
      const session = shortCtx.app.auth.sessions.resolve(shortAccount.cookie);
      if (session === null) throw new Error('no session for the enrolled account');
      const csrf = csrfTokenFor(session.id, hashToken(shortAccount.cookie));

      const origin = await listenLoopback(shortCtx.app);
      const target = new URL(origin);
      const head =
        `PUT ${shortCtx.url(`/api/projects/${shortProject.uuid}/files`)}?path=stalled.bin HTTP/1.1\r\n` +
        `Host: ${target.host}\r\n` +
        `Cookie: ${SESSION_COOKIE}=${shortAccount.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
        `${CSRF_HEADER}: ${csrf}\r\n` +
        `Content-Type: application/octet-stream\r\n` +
        `Content-Length: 100000\r\n\r\n`;
      // Collected rather than discarded, because the assertion is about the
      // *answer*: a 408 delivered on the open socket, not a silent cut.
      const socket = connect(Number(target.port), target.hostname);
      let wire = '';
      socket.on('data', (chunk) => {
        wire += chunk.toString('latin1');
      });
      const closed = new Promise<void>((resolve) => {
        socket.once('close', () => resolve());
        socket.once('error', () => resolve());
      });
      socket.once('connect', () => {
        socket.write(head);
        socket.write(Buffer.alloc(500, 0x61)); // headers and a partial body, then silence
      });
      const outcome = await Promise.race([closed.then(() => 'cut' as const), sleep(3000).then(() => 'open' as const)]);
      expect(outcome, 'the server did not cut the stalled upload').toBe('cut');
      expect(wire, wire).toContain('HTTP/1.1 408');
      expect(/^connection:\s*close$/im.test(wire), 'the 408 must refuse the connection').toBe(true);
      expect(wire, 'the 408 body is the generic one').toContain('"code":"bad_request"');
      await sleep(200);
      expect(existsSync(join(shortWs, 'stalled.bin'))).toBe(false);
      expect(readdirSync(shortWs).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    } finally {
      await shortCtx.cleanup();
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
      // ── The export list (M2.4 P17) ────────────────────────────────────────
      // One read-only route over the `exports` table, pinned identically in
      // `secret-leak.test.ts`.
      '        ├── api/exports (GET, HEAD)\n' +
      '        └── api/projects (GET, HEAD, POST)\n' +
      '            └── /:uuid (GET, HEAD, PATCH, DELETE)\n' +
      '                ├── /file (GET, HEAD, PUT, DELETE)\n' +
      '                │   └── s (GET, HEAD, PUT)\n' +
      '                │       ├── /mkdir (POST)\n' +
      '                │       └── /rename (POST)\n' +
      '                ├── /download (GET, HEAD)\n' +
      '                └── /uploads (POST)\n' +
      '                    └── /:uploadId (GET, HEAD)\n' +
      '                        ├── /chunk (PUT)\n' +
      '                        ├── /finalize (POST)\n' +
      '                        └── /abort (POST)\n',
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

/**
 * The admission comparison itself, where "compare robustly without Number rounding or
 * overflow on very large decimal values" is shown rather than argued: every case
 * `Number()` gets wrong (or could) is a case these assertions pin to digits.
 */
describe('declaredLengthExceeds (pure): digits, never Number()', () => {
  const cap = 104857600; // env.ts's clamp makes this the shape of any real cap

  it('admits at or under the cap and refuses one byte over, however the digits are spelled', () => {
    expect(declaredLengthExceeds(String(cap), cap)).toBe(false);
    expect(declaredLengthExceeds(String(cap - 1), cap)).toBe(false);
    expect(declaredLengthExceeds('1', cap)).toBe(false);
    expect(declaredLengthExceeds(undefined, cap)).toBe(false); // absent: chunked or empty body
    expect(declaredLengthExceeds('0', cap)).toBe(false);
    expect(declaredLengthExceeds('000', cap)).toBe(false);
    expect(declaredLengthExceeds('0104857600', cap)).toBe(false); // leading zero, exactly cap
    expect(declaredLengthExceeds(String(cap + 1), cap)).toBe(true);
    expect(declaredLengthExceeds('104857601', cap)).toBe(true);
    expect(declaredLengthExceeds('000000104857601', cap)).toBe(true); // longer, still one byte over
    expect(declaredLengthExceeds('0104857601', cap)).toBe(true);
    expect(declaredLengthExceeds(String(cap * 10), cap)).toBe(true);
  });

  it('is exact above Number.MAX_SAFE_INTEGER, where Number() is somebody’s rounding', () => {
    // 2^53 + 1: Number() rounds it *down* to 2^53 — the direction that could only ever
    // help a dishonest length look smaller than it is. The digit comparison never asks.
    const justPastSafe = '9007199254740993';
    expect(Number(justPastSafe)).toBe(9007199254740992);
    expect(declaredLengthExceeds(justPastSafe, cap)).toBe(true);
    expect(declaredLengthExceeds('9007199254740992', cap)).toBe(true); // exactly 2^53
    expect(declaredLengthExceeds('18446744073709551615', cap)).toBe(true); // u64 max: Number() rounds up
    expect(declaredLengthExceeds('1' + '0'.repeat(30), cap)).toBe(true); // 10^30
    expect(declaredLengthExceeds('9'.repeat(400), cap)).toBe(true); // no overflow, no throw, no NaN
    expect(declaredLengthExceeds('1'.repeat(17), cap)).toBe(true);
  });

  it('does not judge what Node already judged: anything that is not one decimal field falls through', () => {
    expect(declaredLengthExceeds(['104857601', '104857601'] as string[], cap)).toBe(false);
    expect(declaredLengthExceeds('104857601 ', cap)).toBe(false);
    expect(declaredLengthExceeds('104857601.5', cap)).toBe(false);
    expect(declaredLengthExceeds('+104857601', cap)).toBe(false);
    expect(declaredLengthExceeds('-1', cap)).toBe(false);
    expect(declaredLengthExceeds('1e9', cap)).toBe(false);
    expect(declaredLengthExceeds('104857601MB', cap)).toBe(false);
    expect(declaredLengthExceeds('', cap)).toBe(false);
    // Falling through is not "allowed": such a request still reaches the service's
    // actual-byte counter, which is the gate that never trusts a header at all.
  });
});
