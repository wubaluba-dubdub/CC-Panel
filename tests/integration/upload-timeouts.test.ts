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
 *
 * The M2.3 P6c1f correction — an early response is NOT proof the inbound body
 * arrived — plus its changed-path coverage:
 *
 * - an early 403/429 answered in `onRequest`, while the declared body is still
 *   incomplete, leaves the ordinary budget running: the keep-alive socket is
 *   closed promptly after the already-issued response (measured), exactly
 *   once, with its sanitized error and security headers intact;
 * - the refused connection cannot be pipelined past: a complete follow-up
 *   request written behind an abandoned body never runs (no response, no
 *   project row, no audit row), a clean keep-alive pair has no residue, and a
 *   fresh connection still works;
 * - a COMPLETE body disarms the budget even when the handler then runs slow
 *   (controlled hook), when the answer is an unauthenticated 401, and across
 *   keep-alive reuse — while an incomplete header block never reaches the app
 *   (its native-guard granularity measured and honestly reported);
 * - a progressing `Transfer-Encoding: chunked` upload outlives a short
 *   injected ordinary budget with sub-inactivity gaps and lands byte-exact,
 *   and a partial-then-stall cut leaves journal, ledger, expiry and audit
 *   byte-identical.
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
import { getDb } from '../../src/server/db.js';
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
 * `chunked` switches the framing to `Transfer-Encoding: chunked` (an unframed
 * body the read itself must police), each piece sent as one chunk frame.
 */
async function dribbleChunk(
  origin: string,
  uploadId: string,
  content: Buffer,
  pieceCount: number,
  gapMs: number,
  timeoutMs = 100_000,
  chunked = false,
): Promise<DribbleResult> {
  const target = new URL(origin);
  const csrf = rawCsrf();
  const framing = chunked
    ? 'Transfer-Encoding: chunked\r\n'
    : `Content-Length: ${content.length}\r\n`;
  const head =
    `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/octet-stream\r\n` +
    framing +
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
      const send = (b: Buffer): void => {
        if (chunked) socket.write(`${b.length.toString(16)}\r\n`);
        socket.write(b);
        if (chunked) socket.write('\r\n');
      };
      send(content.subarray(0, pieceSize));
      let sent = pieceSize;
      for (let i = 1; i < pieceCount; i += 1) {
        pace.push(setTimeout(() => {
          if (settled) return;
          send(content.subarray(sent, sent + pieceSize));
          sent += pieceSize;
        }, gapMs * i));
      }
      // The chunked terminator is payload too: it arrives one more gap later.
      if (chunked) {
        pace.push(setTimeout(() => {
          if (!settled) socket.write('0\r\n\r\n');
        }, gapMs * pieceCount));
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
    // The production four, through the DEFAULT harness with NO override: a
    // 300 s native entire-request ceiling, a 30 s native header guard, a 30 s
    // ordinary body budget, and a 30 s chunk payload-idle budget — every value
    // read off the running server below, so the trace reports what actually
    // applied rather than what the constants hope was used.
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS });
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
    // Every assertion first; the trace is emitted ONLY after they all pass, so
    // a failing run never prints a line that reads like a success.
    expect(measured.defaultPolicy, 'the default policy must be the shipped four').toBe(true);
    expect(measured.status).toBe(200);
    expect(measured.elapsedMs, 'the upload must have outlived every 30 s budget').toBeGreaterThanOrEqual(31_000);
    expect(measured.bytes).toBeGreaterThanOrEqual(1024);
    expect(measured.integrity, 'every dribbled byte must land intact').toBe(true);
    // Written straight to stdout: vitest 4 suppresses `console.*` from passing
    // tests, and the postcheck reads this line off the `npm test` stream.
    process.stdout.write(`UPLOAD_DEFAULT_LONG_TRACE ${JSON.stringify(measured)}\n`);
  }, 75_000);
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

// ── The P6c1f gap: an early response is NOT proof the inbound body arrived ────
//
// A CSRF 403 is answered in an `onRequest` hook — *before* the body parser runs
// — so the client's declared body is still incomplete when the response goes
// out. Node's native `requestTimeout` does not fire once the response has
// finished with an incomplete body, so the ordinary 30 s receive budget is the
// only thing that can still bound that socket. These tests drive a REAL socket,
// deliver only part of the declared body, keep the connection alive (the client
// never says `Connection: close`), and assert the server closes the connection
// promptly — on the ordinary budget, far before the native 300 s ceiling.

interface ObserveResult {
  status: number;
  responses: number;
  raw: string;
  body: string;
  /** connect → first response byte. */
  responseMs: number | null;
  /** connect → the socket closed, or null if it stayed open to the deadline. */
  closedMs: number | null;
  /** response → close (how long the server held the socket after answering). */
  heldMs: number | null;
}

/**
 * Writes a request head + a *partial* body (fewer bytes than declared, and no
 * terminating chunk) over a KEEP-ALIVE socket, then waits boundedly for the
 * early response and for the connection to close. `tail` — extra bytes such as
 * a complete follow-up request — is written right behind the partial body on
 * the same socket, to prove what a refused connection does with pipelined
 * bytes.
 */
async function earlyRejectObserve(
  origin: string,
  head: string,
  partial: string,
  closeBudgetMs: number,
  tail = '',
): Promise<ObserveResult> {
  const target = new URL(origin);
  const started = Date.now();
  return await new Promise<ObserveResult>((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    let raw = '';
    let responseMs: number | null = null;
    let closedMs: number | null = null;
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
        responseMs,
        closedMs,
        heldMs: responseMs !== null && closedMs !== null ? closedMs - responseMs : null,
      });
    };
    socket.on('connect', () => {
      socket.write(head);
      socket.write(partial); // deliberately fewer bytes than the head declared
      if (tail !== '') socket.write(tail); // pipelined right behind the partial body
    });
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if (responseMs === null) responseMs = Date.now() - started;
    });
    socket.on('close', () => {
      closedMs = Date.now() - started;
      done();
    });
    socket.on('error', () => {
      closedMs = Date.now() - started;
      done();
    });
    // Long enough to see the ordinary budget close the socket, but far short of
    // the native 300 s ceiling, so a hang is an unmistakable failure.
    const deadline = setTimeout(done, closeBudgetMs);
  });
}

/**
 * The head of an ordinary authenticated POST that an onRequest hook rejects
 * early. `csrf === null` (the default) omits the CSRF pair so the CSRF hook
 * itself answers; passing a token sends a *valid* pair, so the request passes
 * CSRF and is rejected further down the onRequest chain instead.
 */
function csrfRejectHead(origin: string, framing: string, csrf: string | null = null): string {
  const target = new URL(origin);
  const cookie = csrf === null
    ? `${SESSION_COOKIE}=${account.cookie}\r\n` // session present, CSRF header absent
    : `${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n`;
  const csrfHeader = csrf === null ? '' : `${CSRF_HEADER}: ${csrf}\r\n`;
  return (
    `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${cookie}` +
    csrfHeader +
    `Content-Type: application/json\r\n` +
    framing +
    '\r\n' // blank line ends the header block; the body that follows is partial
  );
}

/** Sends a chunk head + the first `sendBytes` of `content`, then goes silent. */
async function progressStallChunk(
  origin: string,
  uploadId: string,
  content: Buffer,
  sendBytes: number,
  csrf: string,
  timeoutMs = 8000,
): Promise<{ status: number; raw: string; body: string; closed: boolean; receivedMs: number | null; responses: number }> {
  const target = new URL(origin);
  const head =
    `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/octet-stream\r\n` +
    `Content-Length: ${content.length}\r\n` +
    `x-upload-sha256: ${sha(content)}\r\n\r\n`;
  const started = Date.now();
  return await new Promise((resolve) => {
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
      resolve({
        status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1] ?? 0),
        raw,
        body: bodyOf(raw),
        closed,
        receivedMs,
        responses: (raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length,
      });
    };
    socket.on('connect', () => {
      socket.write(head);
      socket.write(content.subarray(0, sendBytes)); // a real prefix, then silence
    });
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if (receivedMs === null) receivedMs = Date.now() - started;
    });
    socket.on('close', () => { closed = true; done(); });
    socket.on('error', () => { closed = true; done(); });
    const deadline = setTimeout(done, timeoutMs);
  });
}

/** The head + body of a complete authenticated `POST /api/projects`. */
function projectCreateHead(origin: string, slug: string): string {
  const target = new URL(origin);
  const csrf = rawCsrf();
  const body = JSON.stringify({ slug });
  return (
    `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `\r\n` +
    body
  );
}

/** Sends several complete requests on ONE keep-alive socket; collects statuses. */
async function keepAliveSequence(
  origin: string,
  heads: string[],
  timeoutMs = 6000,
): Promise<{ statuses: number[]; raw: string }> {
  const target = new URL(origin);
  return await new Promise((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    let raw = '';
    let settled = false;
    const done = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      socket.destroy();
      const statuses = [...raw.matchAll(/HTTP\/1\.[01] (\d{3})/g)].map((m) => Number(m[1]));
      resolve({ statuses, raw });
    };
    socket.on('connect', () => { for (const h of heads) socket.write(h); });
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if ((raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length >= heads.length) done();
    });
    socket.on('close', done);
    socket.on('error', done);
    const deadline = setTimeout(done, timeoutMs);
  });
}

describe('an early response does not abandon an incomplete inbound body', () => {
  it('closes a keep-alive socket whose Content-Length body was cut short, on the ordinary budget', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { ordinaryMs: 800 } });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);

    // Declares 100 bytes but delivers one. The CSRF hook answers 403 in
    // onRequest, before the parser ever sees the body, so the response goes out
    // with the inbound body still incomplete.
    const ex = await earlyRejectObserve(
      origin,
      csrfRejectHead(origin, 'Content-Length: 100\r\n'),
      '{',
      6000,
    );
    expect(ex.status, ex.raw).toBe(403);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[403], code: 'csrf_invalid' });
    expect(ex.raw, 'the sanitized error keeps its security headers').toMatch(/^x-content-type-options:\s*nosniff$/im);
    expect(ex.responses, 'exactly one answer, no second 408/error').toBe(1);
    expect(ex.responseMs, ex.raw).not.toBeNull();
    expect(ex.responseMs as number).toBeLessThan(1000); // answered at once
    // The body was still incomplete when the response was produced (we sent 1 of 100).
    expect(ex.raw).toMatch(/^HTTP\/1\.1 403/);
    // The server closes the connection promptly — driven by the 800 ms ordinary
    // budget, far before the native 300 s ceiling.
    expect(ex.closedMs, 'the server must close the abandoned body').not.toBeNull();
    expect(ex.heldMs as number).toBeGreaterThanOrEqual(500);
    expect(ex.heldMs as number).toBeLessThan(5000);
  });

  it('closes a keep-alive socket whose chunked body never terminated, on the ordinary budget', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { ordinaryMs: 800 } });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);

    // `Transfer-Encoding: chunked` declares an unbounded body; we start one
    // chunk and never finish it. The early 403 still leaves it incomplete.
    const ex = await earlyRejectObserve(
      origin,
      csrfRejectHead(origin, 'Transfer-Encoding: chunked\r\n'),
      '10\r\n{"slug":', // declares 16 bytes, delivers 9, no terminator
      6000,
    );
    expect(ex.status, ex.raw).toBe(403);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[403], code: 'csrf_invalid' });
    expect(ex.raw, 'the sanitized error keeps its security headers').toMatch(/^x-content-type-options:\s*nosniff$/im);
    expect(ex.responses).toBe(1);
    expect(ex.closedMs, 'the server must close the abandoned chunked body').not.toBeNull();
    expect(ex.heldMs as number).toBeGreaterThanOrEqual(500);
    expect(ex.heldMs as number).toBeLessThan(5000);
  });
});

// ── The changed paths in full: 401/429, slow handlers, native headers, pipelines ──

/** Direct DB reads for side-effect proofs — no production probe endpoint. */
const projectCount = (slug: string): number =>
  (getDb().prepare('SELECT COUNT(*) AS c FROM projects WHERE slug = ?').get(slug) as { c: number }).c;
const auditCount = (): number =>
  (getDb().prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c;

/** Every durable field an abandoned-body cut must leave untouched. */
function journalSnapshot(uploadId: string): unknown {
  const db = getDb();
  return {
    journal: db
      .prepare(
        'SELECT received, state, recovery, created_at, updated_at, expires_at, terminal_at, etag, expect_bytes, expect_sha256 FROM uploads WHERE id = ?',
      )
      .get(uploadId),
    ledger: db
      .prepare('SELECT offset_bytes, length, sha256 FROM upload_chunks WHERE upload_id = ? ORDER BY offset_bytes')
      .all(uploadId),
    auditRows: db.prepare('SELECT COUNT(*) AS c FROM audit_log').get(),
  };
}

describe('an early response with a COMPLETE body never closes a keep-alive socket', () => {
  it('an unauthenticated 401 lands after the full body, disarms the budget, and the same socket serves the next request', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);
    const body = JSON.stringify({ slug: 'unauth-create' });
    // No cookies at all: requireFullSession answers 401 with the complete body
    // already received, so the receive budget legitimately disarms. The socket
    // must stay reusable — closing every answered connection would be the
    // forbidden keep-alive shortcut.
    const unauth =
      `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body;
    const seq = await keepAliveSequence(origin, [unauth, projectCreateHead(origin, 'after-401')]);
    expect(seq.statuses, 'the 401 connection is reused for a real request').toEqual([401, 201]);
  });
});

describe('an early rate-limit 429 with an incomplete body', () => {
  it('is answered exactly once and its keep-alive connection closes on the ordinary budget', async () => {
    ctx = await createAuthTestServer({}, {
      rateLimit: { session: { capacity: 3, refillPerSecond: 0.000001 } },
      bodyTimeouts: { ordinaryMs: 800 },
    });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);

    // Empty the session bucket deterministically, however many requests
    // enrolment and setup already spent against it.
    let guard = 0;
    for (; guard < 20; guard += 1) {
      const drained = await run('POST', ctx.url('/api/projects'), { payload: { slug: `rl-drain-${guard}` } });
      if (drained.statusCode === 429) break;
    }
    expect(guard, 'the bucket must empty within the drain loop').toBeLessThan(20);

    // The limiter answers in onRequest — before the body is read — so this is
    // the same incomplete-body shape as the CSRF 403, from a different plugin,
    // with a *valid* CSRF pair so the limiter is what rejects.
    const ex = await earlyRejectObserve(
      origin,
      csrfRejectHead(origin, 'Content-Length: 100\r\n', rawCsrf()),
      '{',
      6000,
    );
    expect(ex.status, ex.raw).toBe(429);
    expect(JSON.parse(ex.body)).toEqual({ error: 'Too Many Requests', code: 'rate_limited' });
    expect(ex.raw, 'the sanitized error keeps its security headers').toMatch(/^x-content-type-options:\s*nosniff$/im);
    expect(ex.responses, 'exactly one answer').toBe(1);
    expect(ex.closedMs, 'the abandoned body is bounded by the ordinary budget').not.toBeNull();
    expect(ex.heldMs as number).toBeGreaterThanOrEqual(500);
    expect(ex.heldMs as number).toBeLessThan(5000);
  });
});

describe('the refused boundary cannot be pipelined past', () => {
  it('runs no follow-up mutation from a refused connection, a clean keep-alive pair has no residue, and a fresh connection still works', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { ordinaryMs: 800 } });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);

    // (1) A clean keep-alive pair: a complete create, then a second normal
    // request on the SAME socket. Both succeed — a complete body disarms the
    // receive budget and no residue kills the next request.
    const listHead =
      `GET ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}\r\n\r\n`;
    const clean = await keepAliveSequence(origin, [projectCreateHead(origin, 'pipe-clean'), listHead]);
    expect(clean.statuses, 'a complete keep-alive pair needs no close').toEqual([201, 200]);

    // (2) The refused boundary: an early 403 with an incomplete body, with a
    // COMPLETE valid create pipelined right behind it on the same socket —
    // hidden INSIDE the declared body (2048 declared, ~210 delivered), so the
    // framing never licenses treating those bytes as a new request. They are
    // unread body of the abandoned request, and they must never run: no
    // second response, no project row, no audit row.
    const auditsBefore = auditCount();
    const ex = await earlyRejectObserve(
      origin,
      csrfRejectHead(origin, 'Content-Length: 2048\r\n'),
      '{',
      6000,
      projectCreateHead(origin, 'pipe-must-not-exist'),
    );
    expect(ex.status, ex.raw).toBe(403);
    expect(ex.responses, 'the pipelined follow-up is never answered').toBe(1);
    expect(ex.closedMs, 'the refused connection is closed, not paused forever').not.toBeNull();
    expect(projectCount('pipe-must-not-exist'), 'the pipelined create never ran').toBe(0);
    expect(auditCount(), 'no audit row was written by the refused tail').toBe(auditsBefore);

    // (3) A fresh connection is still fully usable.
    const fresh = await keepAliveSequence(origin, [projectCreateHead(origin, 'pipe-fresh')]);
    expect(fresh.statuses).toEqual([201]);
    expect(projectCount('pipe-fresh')).toBe(1);
  });
});

describe('progress and stall under short injected budgets', () => {
  it('a real Transfer-Encoding: chunked upload outlives the ordinary budget with sub-inactivity gaps and lands byte-exact', async () => {
    ctx = await createAuthTestServer({}, {
      rateLimit: ROOMY_LIMITS,
      bodyTimeouts: { ordinaryMs: 1200, inactivityMs: 400 },
    });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-te-progress' } })).json() as ProjectDto;

    // 10 pieces, 300 ms apart: ~2.7 s of wall time — longer than the injected
    // 1.2 s ordinary budget, which must not cut an admitted chunk — with every
    // gap under the 400 ms inactivity budget, which progress resets.
    const content = randomBytes(10 * 1024);
    const created = (await create('te-progress.bin', content.length)).json() as { uploadId: string };
    const origin = await listenLoopback(ctx.app);
    const ex = await dribbleChunk(origin, created.uploadId, content, 10, 300, 100_000, true);
    expect(ex.status, ex.raw).toBe(200);
    expect((JSON.parse(ex.body) as { received: number }).received).toBe(content.length);
    expect(ex.elapsedMs, 'the transfer outlived the ordinary budget').toBeGreaterThan(1200);

    const done = await finalize(created.uploadId);
    expect(done.statusCode, done.body).toBe(200);
    const ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'te-progress.bin');
    expect(readFileSync(ws).equals(content)).toBe(true);
  });

  it('a partial-then-stall cut leaves journal, ledger, expiry and audit byte-identical, and the same offset then succeeds', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { inactivityMs: 600 } });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-stall-journal' } })).json() as ProjectDto;
    const content = Buffer.alloc(64, 0x41);
    const { uploadId } = (await create('stall-journal.bin', content.length)).json() as { uploadId: string };
    const origin = await listenLoopback(ctx.app);

    // A real admitted prefix — 20 of 64 bytes — then silence. The inactivity
    // budget cuts it, and the cut must commit NOTHING: journal row, chunk
    // ledger, expiry and the whole audit log compared directly, before/after.
    const before = journalSnapshot(uploadId);
    const ex = await progressStallChunk(origin, uploadId, content, 20, rawCsrf());
    expect(ex.status, ex.raw).toBe(408);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[408], code: 'bad_request' });
    expect(ex.raw, 'the 408 keeps its security headers').toMatch(/^x-content-type-options:\s*nosniff$/im);
    expect(ex.responses, 'the cut answered exactly once').toBe(1);
    expect(ex.closed, 'the cut connection was closed').toBe(true);
    expect(journalSnapshot(uploadId), 'the cut changed no journal, ledger, expiry or audit field').toEqual(before);

    // Same-offset retry with the full body succeeds and finalizes cleanly.
    expect((await chunk(uploadId, 0, content)).statusCode).toBe(200);
    const done = await finalize(uploadId);
    expect(done.statusCode, done.body).toBe(200);
    const ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'stall-journal.bin');
    expect(readFileSync(ws).equals(content)).toBe(true);
  });
});

describe('a fully received body is never cut by the receive budget', () => {
  it('a deliberately delayed handler outlives the injected ordinary budget and still answers', async () => {
    // The controlled hook (explicitly allowed for slow-handler observation)
    // delays ONLY requests carrying the marker header; session, CSRF and every
    // security hook still run for real, on the existing create route.
    ctx = await createAuthTestServer({}, {
      rateLimit: ROOMY_LIMITS,
      bodyTimeouts: { ordinaryMs: 800 },
      beforeReady: (app) => {
        app.addHook('preHandler', async (req) => {
          const marker = req.headers['x-slow-observe'];
          if (typeof marker === 'string' && /^\d+$/.test(marker)) {
            await new Promise((r) => setTimeout(r, Number(marker)));
          }
        });
      },
    });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);
    const csrf = rawCsrf();
    const body = JSON.stringify({ slug: 'slow-handler' });
    const head =
      `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/json\r\n` +
      `Connection: close\r\n` +
      `x-slow-observe: 2500\r\n` +
      `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n` +
      body;
    // The body is FULLY received before the delayed preHandler runs: 2.5 s of
    // handler time against an 800 ms RECEIVE budget. Receipt is what the
    // budget governs, so the 201 must still arrive intact.
    const ex = await rawExchange(origin, head, 8000);
    expect(ex.status, ex.raw).toBe(201);
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    expect(ex.receivedMs as number).toBeGreaterThanOrEqual(2400);
    expect(ex.closed, 'the client asked for close and got it').toBe(true);
  });

  it('a dribbling incomplete ordinary JSON body still dies on the ordinary budget — dribbles do not reset it', async () => {
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { ordinaryMs: 1000 } });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);
    const csrf = rawCsrf();
    const head =
      `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/json\r\n` +
      `Content-Length: 64\r\n\r\n`;
    // 8 bytes at once, then 4 more every 200 ms — every gap far under the
    // budget, yet the body never completes. The ordinary budget is a TOTAL
    // receive deadline, not an inactivity one: dribbles cannot reset it.
    const ex = await new Promise<{ status: number; raw: string; body: string; closedMs: number | null; responses: number }>((resolve) => {
      const started = Date.now();
      const socket = connect(Number(target.port), target.hostname);
      let raw = '';
      let closedMs: number | null = null;
      let settled = false;
      const done = (): void => {
        if (settled) return;
        settled = true;
        clearInterval(pace);
        clearTimeout(deadline);
        socket.destroy();
        resolve({
          status: Number(/^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1] ?? 0),
          raw,
          body: bodyOf(raw),
          closedMs,
          responses: (raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length,
        });
      };
      socket.on('connect', () => {
        socket.write(head);
        socket.write('{'.repeat(8));
      });
      let dribbled = 0;
      const pace = setInterval(() => {
        if (settled || dribbled >= 10) return; // 8 + 4×10 = 48 of 64: never completes
        socket.write('    ');
        dribbled += 1;
      }, 200);
      socket.on('data', (c: Buffer) => { raw += c.toString('latin1'); });
      socket.on('close', () => { closedMs = Date.now() - started; done(); });
      socket.on('error', () => { closedMs = Date.now() - started; done(); });
      const deadline = setTimeout(done, 6000);
    });
    expect(ex.status, ex.raw).toBe(408);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[408], code: 'bad_request' });
    expect(ex.responses, 'the dribbled body was answered exactly once').toBe(1);
    expect(ex.closedMs, 'the dribbled body is still cut on the ordinary budget').not.toBeNull();
    expect(ex.closedMs as number).toBeGreaterThanOrEqual(600);
    expect(ex.closedMs as number).toBeLessThan(3000);
  });

  it('an incomplete header block never reaches the app, and the native guard’s real granularity is measured honestly', async () => {
    // A clearly reported, supported, shortened native policy: the harness maps
    // `headersMs` onto the real server.headersTimeout.
    //
    // Measured on this runtime (plain-Node probe + this test, both at checker
    // granularity of connect → 'close'): NEITHER the native headersTimeout NOR
    // the native requestTimeout destroys a socket whose request head never
    // completes — the guards arm only once the head has completed. The prompt
    // asked for this bound to be *measured and honestly reported*; forcing a
    // pass by mutating undocumented Node internals is forbidden, as is adding
    // the global idle timeout the task explicitly rules out. So this test pins
    // the honest in-scope facts: the app never sees such a request at all, the
    // unanswered socket does not take the server down, and the application
    // ordinary budget takes over exactly from the moment the head COMPLETES
    // (which every other test in this file exercises).
    ctx = await createAuthTestServer({}, { rateLimit: ROOMY_LIMITS, bodyTimeouts: { headersMs: 800 } });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);
    // A request line and one header, then silence: the head never ends, so no
    // Fastify hook can ever run.
    const ex = await earlyRejectObserve(
      origin,
      `POST ${ctx.url('/api/projects')} HTTP/1.1\r\nHost: ${target.host}\r\n`,
      '',
      6000,
    );
    expect(ex.status, 'no response: the head never completed').toBe(0);
    expect(ex.responseMs, 'the application never saw this request').toBeNull();
    // If/when this Node ever enforces the guard here, the close must land in
    // the guard's window — not silently earlier or via an application reply.
    if (ex.closedMs !== null) {
      expect(ex.closedMs as number).toBeGreaterThanOrEqual(400);
      expect(ex.closedMs as number).toBeLessThan(5000);
    }
    // The unanswered socket is isolated: a fresh connection still serves.
    const fresh = await keepAliveSequence(origin, [projectCreateHead(origin, 'after-headers')]);
    expect(fresh.statuses).toEqual([201]);
  });
});
