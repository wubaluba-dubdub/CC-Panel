/**
 * The M2.3 P6c1 receive-timeout contract, over real loopback sockets
 * (`tests/unit/request-body-timeouts.test.ts` owns the state machine itself;
 * this file proves the shipped wiring):
 *
 * - the DEFAULT policy — 300 s native entire-request ceiling, 30 s native
 *   header guard, 30 s ordinary body budget, 30 s admitted-chunk payload-idle
 *   budget — lets a *progressing* upload run well past 30 s and lands every
 *   byte intact, traced as `UPLOAD_DEFAULT_LONG_TRACE` with the numbers read
 *   off the running server;
 * - an ADMITTED chunk that stops sending payload bytes is cut at the
 *   inactivity budget with the closed-set 408, and its per-upload single-flight
 *   lock is released so the same offset succeeds afterwards;
 * - an ORDINARY route keeps the ordinary budget no matter how generous the
 *   inactivity budget is, and a request that was never admitted (no session)
 *   is answered by the ordinary chain, never by the upload policy.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { STATUS_CODES } from 'node:http';
import type { Response as InjectResponse } from 'light-my-request';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES, type ProjectDto } from '../../src/shared/types.js';
import {
  HEADER_RECEIVE_TIMEOUT_MS,
  HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
  REQUEST_TIMEOUT_MS,
  UPLOAD_INACTIVITY_TIMEOUT_MS,
} from '../../src/server/utils/request-body-timeouts.js';
import { CSRF_HEADER, csrfTokenFor } from '../../src/server/services/csrf.service.js';
import { hashToken } from '../../src/server/services/session.service.js';
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  createAuthTestServer,
  enrollAccount,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';
import { listenLoopback } from '../helpers/curl.js';

const OCTET = { 'content-type': 'application/octet-stream' };
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
/** Generous buckets: these tests spend minutes of wall time, not rate-limit tokens. */
const ROOMY_LIMITS = { session: { capacity: 100000, refillPerSecond: 1000 } };

let ctx: AuthTestContext;
let account: EnrolledAccount;
let project: ProjectDto;

afterEach(async () => { if (ctx) await ctx.cleanup(); });

const cookieOf = (value: string): Record<string, string> => ({ [SESSION_COOKIE]: value });
const base = (uuid = project.uuid): string => ctx.url(`/api/projects/${uuid}/uploads`);

/** `ctx.inject`: session cookie + CSRF pair, the shape a browser request arrives in. */
function run(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  extra: { payload?: string | Buffer | Record<string, unknown>; headers?: Record<string, string>; cookies?: Record<string, string> } = {},
): Promise<InjectResponse> {
  return ctx.inject({
    method,
    url,
    ...(extra.payload !== undefined ? { payload: extra.payload } : {}),
    headers: extra.headers ?? {},
    cookies: extra.cookies ?? cookieOf(account.cookie),
  });
}

let rseq = 0;
/** POST /uploads — open a job. */
function create(path: string, bytes: number): Promise<InjectResponse> {
  rseq += 1;
  return run('POST', base(), { payload: { path, bytes, requestId: `uto-request-${String(rseq).padStart(6, '0')}` } });
}

/** PUT /uploads/:id/chunk?offset=N — one framed chunk, over `ctx.inject`. */
function chunk(id: string, offset: number, body: Buffer): Promise<InjectResponse> {
  return run('PUT', `${base()}/${id}/chunk?offset=${offset}`, {
    payload: body,
    headers: { ...OCTET, 'x-upload-sha256': sha(body) },
  });
}

const statusOf = (id: string): Promise<InjectResponse> => run('GET', `${base()}/${id}`);
const finalize = (id: string): Promise<InjectResponse> => run('POST', `${base()}/${id}/finalize`);

const rawCsrf = (): string => {
  const session = ctx.app.auth.sessions.resolve(account.cookie);
  if (session === null) throw new Error('no session for the cookie');
  return csrfTokenFor(session.id, hashToken(account.cookie));
};

/** The reply's body, de-chunked when the reply is chunked, verbatim when counted. */
function bodyOf(raw: string): string {
  const cut = raw.indexOf('\r\n\r\n');
  if (cut < 0) return '';
  const headText = raw.slice(0, cut);
  const rest = raw.slice(cut + 4);
  if (!/^transfer-encoding:\s*chunked$/im.test(headText)) return rest;
  let out = '';
  let text = rest;
  for (;;) {
    const nl = text.indexOf('\r\n');
    if (nl < 0) return out;
    const size = Number.parseInt(text.slice(0, nl), 16);
    if (!Number.isFinite(size) || size === 0) return out;
    out += text.slice(nl + 2, nl + 2 + size);
    text = text.slice(nl + 2 + size + 2);
  }
}

/** True once the raw text holds a complete response (head + counted/chunked body). */
function responseComplete(raw: string): boolean {
  const cut = raw.indexOf('\r\n\r\n');
  if (cut < 0) return false;
  const headText = raw.slice(0, cut);
  const rest = raw.slice(cut + 4);
  if (/^transfer-encoding:\s*chunked$/im.test(headText)) return rest.includes('\r\n0\r\n\r\n');
  const counted = /^content-length:\s*(\d+)$/im.exec(headText);
  return counted !== null && Buffer.byteLength(rest) >= Number(counted[1]);
}

interface RawExchange {
  status: number;
  responses: number;
  raw: string;
  body: string;
  /** connect → the reply was complete, or null. */
  receivedMs: number | null;
  closed: boolean;
}

/** Sends `head` (and nothing more) over a real socket; waits boundedly for reply and close. */
async function rawExchange(origin: string, head: string, timeoutMs = 4000): Promise<RawExchange> {
  const target = new URL(origin);
  const started = Date.now();
  return await new Promise<RawExchange>((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    let raw = '';
    let receivedMs: number | null = null;
    let closed = false;
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1];
      resolve({
        status: status === undefined ? 0 : Number(status),
        responses: (raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length,
        raw,
        body: bodyOf(raw),
        receivedMs,
        closed,
      });
    };
    socket.on('connect', () => socket.write(head));
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if (receivedMs === null) receivedMs = Date.now() - started;
    });
    socket.on('close', () => { closed = true; done(); });
    socket.on('error', () => { closed = true; done(); });
    const deadline = setTimeout(done, timeoutMs);
  });
}

/** The head of an admitted-shape chunk PUT whose body then stalls forever. */
function stalledChunkHead(origin: string, uploadId: string, declared: number, csrf: string | null): string {
  const target = new URL(origin);
  const cookie = csrf === null ? '' : `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n`;
  const csrfHeader = csrf === null ? '' : `${CSRF_HEADER}: ${csrf}\r\n`;
  return (
    `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    cookie +
    csrfHeader +
    `Content-Type: application/octet-stream\r\n` +
    `Connection: close\r\n` +
    `Content-Length: ${declared}\r\n` +
    `x-upload-sha256: ${'0'.repeat(64)}\r\n\r\n`
  );
}

interface DribbleResult {
  status: number;
  raw: string;
  body: string;
  elapsedMs: number;
  bytesSent: number;
  closed: boolean;
}

/**
 * A chunk PUT whose payload dribbles in over real time: `pieceCount` pieces of
 * the full declared body, the first on connect and each next one `gapMs`
 * later. Every gap is far under the inactivity budget, so the request is
 * *progressing* the whole way — a policy that still cut it would be wrong.
 */
async function dribbleChunk(
  origin: string,
  uploadId: string,
  content: Buffer,
  pieceCount: number,
  gapMs: number,
  timeoutMs = 100_000,
): Promise<DribbleResult> {
  const target = new URL(origin);
  const csrf = rawCsrf();
  const head =
    `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/octet-stream\r\n` +
    `Content-Length: ${content.length}\r\n` +
    `x-upload-sha256: ${sha(content)}\r\n\r\n`;
  const pieceSize = Math.ceil(content.length / pieceCount);
  const started = Date.now();
  return await new Promise<DribbleResult>((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    const pace: ReturnType<typeof setTimeout>[] = [];
    let raw = '';
    let closed = false;
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      for (const t of pace) clearTimeout(t);
      socket.destroy();
      resolve({
        status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1] ?? 0),
        raw,
        body: bodyOf(raw),
        elapsedMs: Date.now() - started,
        bytesSent: socket.bytesWritten,
        closed,
      });
    };
    socket.on('connect', () => {
      socket.write(head);
      socket.write(content.subarray(0, pieceSize));
      let sent = pieceSize;
      for (let i = 1; i < pieceCount; i += 1) {
        pace.push(setTimeout(() => {
          if (settled) return;
          socket.write(content.subarray(sent, sent + pieceSize));
          sent += pieceSize;
        }, gapMs * i));
      }
    });
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if (responseComplete(raw)) done();
    });
    socket.on('close', () => { closed = true; done(); });
    socket.on('error', () => { closed = true; done(); });
    const deadline = setTimeout(done, timeoutMs);
  });
}

describe('the shipped default policy, over real sockets', () => {
  it('lets a progressing upload run past 30 s, lands every byte intact, and traces the measured actuals', async () => {
    // The production four: 300 s native entire-request ceiling, 30 s native
    // header guard, 30 s ordinary body budget, 30 s chunk payload-idle budget.
    ctx = await createAuthTestServer({}, {
      rateLimit: ROOMY_LIMITS,
      bodyTimeouts: {
        requestMs: HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
        headersMs: HEADER_RECEIVE_TIMEOUT_MS,
        ordinaryMs: REQUEST_TIMEOUT_MS,
        inactivityMs: UPLOAD_INACTIVITY_TIMEOUT_MS,
      },
    });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-long' } })).json() as ProjectDto;

    // Nine pieces, each gap 4 s: the payload keeps moving for >31 s of wall
    // time, every gap far under the 30 s inactivity budget.
    const pieceCount = 9;
    const gapMs = 4000;
    const content = randomBytes(pieceCount * 1024);
    const created = (await create('default-long.bin', content.length)).json() as { uploadId: string; chunkBytes: number };
    expect(created.chunkBytes).toBeGreaterThanOrEqual(content.length);

    const origin = await listenLoopback(ctx.app);
    const ex = await dribbleChunk(origin, created.uploadId, content, pieceCount, gapMs);
    expect(ex.status, ex.raw).toBe(200);
    expect((JSON.parse(ex.body) as { received: number }).received).toBe(content.length);

    const done = await finalize(created.uploadId);
    expect(done.statusCode, done.body).toBe(200);
    expect((done.json() as { etag: string }).etag).toBe(`"sha256-${sha(content)}"`);
    const ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'default-long.bin');
    const landed = readFileSync(ws);

    // Every number below is read off the running server — the native ceilings
    // off `app.server`, the budgets off the decorated policy — so the trace
    // reports what actually applied, not what the constants hope was used.
    const measured = {
      elapsedMs: ex.elapsedMs,
      bytes: content.length,
      status: ex.status,
      integrity: landed.equals(content),
      requestTimeoutMs: ctx.app.server.requestTimeout,
      headersTimeoutMs: ctx.app.server.headersTimeout,
      ordinaryTimeoutMs: ctx.app.bodyTimeouts.ordinaryMs,
      inactivityTimeoutMs: ctx.app.bodyTimeouts.inactivityMs,
      defaultPolicy:
        ctx.app.server.requestTimeout === HTTP_REQUEST_RECEIVE_TIMEOUT_MS &&
        ctx.app.server.headersTimeout === HEADER_RECEIVE_TIMEOUT_MS &&
        ctx.app.bodyTimeouts.ordinaryMs === REQUEST_TIMEOUT_MS &&
        ctx.app.bodyTimeouts.inactivityMs === UPLOAD_INACTIVITY_TIMEOUT_MS,
    };
    // Written straight to stdout: vitest 4 suppresses `console.*` from passing
    // tests, and the postcheck reads this line off the `npm test` stream.
    process.stdout.write(`UPLOAD_DEFAULT_LONG_TRACE ${JSON.stringify(measured)}\n`);
    expect(measured.defaultPolicy, 'the default policy must be the shipped four').toBe(true);
    expect(measured.status).toBe(200);
    expect(measured.elapsedMs, 'the upload must have outlived every 30 s budget').toBeGreaterThanOrEqual(31_000);
    expect(measured.bytes).toBeGreaterThanOrEqual(1024);
    expect(measured.integrity, 'every dribbled byte must land intact').toBe(true);
  }, 120_000);
});

describe('an admitted chunk that stops sending payload', () => {
  it('is cut at the inactivity budget with the closed-set 408, and its single-flight lock is released', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { inactivityMs: 500 } });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-stall' } })).json() as ProjectDto;
    const { uploadId } = (await create('stall.bin', 64)).json() as { uploadId: string };

    const origin = await listenLoopback(ctx.app);
    // Fully admitted frame (session, CSRF, owned job, ceiling, shape) — then
    // not one payload byte ever arrives, so the inactivity clock runs out.
    const ex = await rawExchange(origin, stalledChunkHead(origin, uploadId, 64, rawCsrf()));
    expect(ex.status, ex.raw).toBe(408);
    expect(ERROR_CODES).toContain('bad_request');
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[408], code: 'bad_request' });
    expect(ex.responses, 'the cut connection answered exactly once').toBe(1);
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the cut connection was closed safely').toBe(true);
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    // The 500 ms inactivity budget decided this — seconds sooner than the
    // 30 s ordinary budget or any native ceiling could have.
    expect(ex.receivedMs as number).toBeGreaterThanOrEqual(350);
    expect(ex.receivedMs as number).toBeLessThan(5000);

    // The journal never advanced and the job is still open.
    expect(((await statusOf(uploadId)).json() as { received: number; state: string })).toMatchObject({ received: 0, state: 'open' });

    // The per-upload single-flight lock was released by the failing read's
    // `finally`: the very same offset now succeeds, and the file finalizes.
    const body = Buffer.alloc(64, 0x5a);
    expect((await chunk(uploadId, 0, body)).statusCode).toBe(200);
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(64);
    expect((await finalize(uploadId)).statusCode).toBe(200);
    const ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'stall.bin');
    expect(readFileSync(ws).equals(body)).toBe(true);
  });
});

describe('the ordinary budget is untouched by the upload policy', () => {
  it('cuts a stalled JSON body on an ordinary route even with an hour-long inactivity budget', async () => {
    ctx = await createAuthTestServer({}, {
      rateLimit: ROOMY_LIMITS,
      bodyTimeouts: { ordinaryMs: 500, inactivityMs: 3_600_000 },
    });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-ordinary' } })).json() as ProjectDto;

    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);
    const csrf = rawCsrf();
    const head =
      `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/json\r\n` +
      `Connection: close\r\n` +
      `Content-Length: 64\r\n\r\n`;
    const ex = await rawExchange(origin, head);
    expect(ex.status, ex.raw).toBe(408);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[408], code: 'bad_request' });
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    // The 500 ms ordinary budget decided this, not the hour-long inactivity
    // one: path-adjacent or not, only the chunk handler's admission upgrades.
    expect(ex.receivedMs as number).toBeLessThan(3000);
    expect(ex.closed, 'the cut connection was closed safely').toBe(true);
    // No upload was created or touched by the refusal.
    expect((await create('never.bin', 4)).statusCode).toBe(201);
  });

  it('never upgrades a stalled chunk whose admission never happened: an unauthenticated 401 arrives at once', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { inactivityMs: 3_600_000 } });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-noadmit' } })).json() as ProjectDto;
    const { uploadId } = (await create('noadmit.bin', 8)).json() as { uploadId: string };

    const origin = await listenLoopback(ctx.app);
    // No session cookie: the request can never be admitted, so there is no
    // inactivity policy to wait on — however long it is configured to be.
    const ex = await rawExchange(origin, stalledChunkHead(origin, uploadId, 8, null));
    expect(ex.status, ex.raw).toBe(401);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[401], code: 'unauthenticated' });
    expect(ex.responses, 'the rejected connection answered exactly once').toBe(1);
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    expect(ex.receivedMs as number).toBeLessThan(3000);
    expect(ex.closed, 'the rejected connection was closed safely').toBe(true);
    // The job bound was never reached: nothing was marked or moved.
    expect(((await statusOf(uploadId)).json() as { received: number; state: string })).toMatchObject({ received: 0, state: 'open' });
  });
});
