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
 * - HTTP-looking bytes written behind an abandoned body are still BODY bytes:
 *   a complete follow-up request hidden INSIDE the declared body never runs
 *   (no response, no project row, no audit row), a clean keep-alive pair has
 *   no residue, and a fresh connection still works;
 * - a follow-up that is correctly FRAMED — its own head, its own
 *   Content-Length, written after the EXACT first body boundary on a
 *   connection already refused and marked — runs no mutation either: the
 *   first 408 is held at the flush point, the exact remaining body bytes plus
 *   an independently valid cross-plugin create go out while that response is
 *   still staged, and the identical bytes succeed on a fresh connection;
 * - a COMPLETE body disarms the budget even when the handler then runs slow
 *   (controlled hook), when the answer is an unauthenticated 401, and across
 *   keep-alive reuse — while an incomplete header block never reaches the app
 *   and is closed by the NATIVE header guard inside one full default 30 s
 *   connections-checking cycle, on this runtime's real Fastify server
 *   (measured, not assumed);
 * - a progressing `Transfer-Encoding: chunked` upload outlives a short
 *   injected ordinary budget with sub-inactivity gaps and lands byte-exact,
 *   and a partial-then-stall cut leaves journal, ledger, expiry and audit
 *   byte-identical.
 */
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { performance } from 'node:perf_hooks';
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
 * the same socket, still INSIDE the declared body, to show that unread body
 * bytes stay body bytes no matter what they look like. A follow-up framed on
 * its own after the body's exact boundary is proved separately, by
 * `refusedBoundaryObserve` below.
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

/**
 * A one-shot signal a test can await and fire from inside a hook. Both the wait
 * and the release are bounded by the caller; this holds no timer of its own.
 */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let settle: () => void = () => {};
  const promise = new Promise<void>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: () => settle() };
}

interface NativeHeaderResult {
  status: number;
  responses: number;
  raw: string;
  body: string;
  /** connect → first response byte, monotonic. */
  responseMs: number | null;
  /** connect → the SERVER's close, monotonic, or null if it never came. */
  closedMs: number | null;
  /** True only if the TEST's observation window ended first — a failure, never proof. */
  deadlineFired: boolean;
  /** Client-side socket error, if any: never counted as a normal server close. */
  socketError: string | null;
}

/**
 * Sends `head` over a real loopback socket and then stays silent FOR GOOD: no
 * `end()`, no shutdown, no abort, nothing the server could mistake for a
 * client deadline. Everything is measured from a monotonic clock, because the
 * close time is the evidence this test exists to produce.
 *
 * `observationMs` is the TEST's bounded window — deliberately longer than one
 * whole default `connectionsCheckingInterval` cycle (30 000 ms), so the
 * server's own checker gets its turn before the window closes. If the window
 * expires first, `deadlineFired` comes back true and that is a FAILED native
 * guard: a client deadline is never reported as server-enforced closure.
 */
async function nativeHeaderObserve(
  origin: string,
  head: string,
  observationMs: number,
): Promise<NativeHeaderResult> {
  const target = new URL(origin);
  const started = performance.now();
  return await new Promise<NativeHeaderResult>((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    let raw = '';
    let responseMs: number | null = null;
    let closedMs: number | null = null;
    let deadlineFired = false;
    let socketError: string | null = null;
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
        deadlineFired,
        socketError,
      });
    };
    socket.on('connect', () => socket.write(head)); // deliberately never ended
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if (responseMs === null) responseMs = performance.now() - started;
    });
    socket.on('close', () => {
      closedMs = performance.now() - started;
      done();
    });
    socket.on('error', (e: Error) => {
      socketError = (e as { code?: string }).code ?? e.message;
      closedMs = performance.now() - started;
      done();
    });
    const deadline = setTimeout(() => {
      deadlineFired = true;
      done();
    }, observationMs);
  });
}

interface BoundaryObserveResult {
  status: number;
  responses: number;
  raw: string;
  body: string;
  /** connect → first response byte, monotonic. */
  responseMs: number | null;
  /** connect → the SERVER's close, monotonic. */
  closedMs: number | null;
  /** True only if the TEST's window ended first — a failure, not a close. */
  deadlineFired: boolean;
  /** Bytes of `remainder + followUp` actually handed to an OPEN socket. */
  tailBytes: number;
  /** The socket was verified open and writable at the moment the tail went out. */
  tailWrittenOpen: boolean;
  /** Client-side socket error, if any: never counted as a normal server close. */
  socketError: string | null;
}

/**
 * The refused-connection sequence, in three phases — none of them a sleep near
 * a presumed timer deadline:
 *
 *  1. `head` plus the first `prefix` bytes of the declared body go out on
 *     connect, and the request then stalls;
 *  2. `staged` resolves only from the test-only `onSend` hook that sees the
 *     FIRST 408 already staged for flush — i.e. strictly after the connection
 *     was marked refused — at which point the socket is verified open and the
 *     tail is written: exactly the bytes the first body still needed (reaching
 *     its declared boundary to the byte), then one complete, independently
 *     framed follow-up request;
 *  3. `release()` lets that held 408 flush, and the server's close is observed
 *     boundedly. `observationMs` failing the job sets `deadlineFired`, which
 *     the caller must treat as a failed assertion.
 */
async function refusedBoundaryObserve(
  origin: string,
  head: string,
  prefix: Buffer,
  remainder: Buffer,
  followUp: string,
  staged: Promise<void>,
  release: () => void,
  observationMs = 12_000,
): Promise<BoundaryObserveResult> {
  const target = new URL(origin);
  const started = performance.now();
  return await new Promise<BoundaryObserveResult>((resolve) => {
    const socket = connect(Number(target.port), target.hostname);
    let raw = '';
    let responseMs: number | null = null;
    let closedMs: number | null = null;
    let deadlineFired = false;
    let socketError: string | null = null;
    let tailBytes = 0;
    let tailWrittenOpen = false;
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
        deadlineFired,
        tailBytes,
        tailWrittenOpen,
        socketError,
      });
    };
    socket.on('connect', () => {
      socket.write(head);
      socket.write(prefix); // a real prefix of the declared body, then a stall
    });
    socket.on('data', (c: Buffer) => {
      raw += c.toString('latin1');
      if (responseMs === null) responseMs = performance.now() - started;
    });
    socket.on('close', () => {
      closedMs = performance.now() - started;
      done();
    });
    socket.on('error', (e: Error) => {
      socketError = (e as { code?: string }).code ?? e.message;
      closedMs = performance.now() - started;
      done();
    });
    const deadline = setTimeout(() => {
      deadlineFired = true;
      done();
    }, observationMs);

    staged.then(() => {
      if (settled) return;
      // The tail must reach an OPEN connection, or it proves nothing: a write
      // into a socket the server already tore down is not a boundary attempt.
      if (socket.destroyed || !socket.writable || socket.connecting) {
        tailWrittenOpen = false;
        done();
        return;
      }
      tailWrittenOpen = true;
      const before = socket.bytesWritten;
      socket.write(remainder); // exactly the rest of the FIRST body
      socket.write(followUp); // then one whole, separately framed request
      tailBytes = socket.bytesWritten - before;
      release();
    }).catch((err: unknown) => {
      socketError = err instanceof Error ? err.message : String(err);
      done();
    });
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

describe('HTTP-looking bytes behind an abandoned body are body bytes, not a request', () => {
  it('never runs a complete request hidden inside the declared body, keeps a clean keep-alive pair usable, and still serves a fresh connection', async () => {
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

    // (2) Body isolation — and only that claim. An early 403 with an
    // incomplete body, with a COMPLETE valid create written right behind it on
    // the same socket — hidden INSIDE the declared body (2048 declared, ~210
    // delivered), so those bytes are still UNREAD BODY of the abandoned
    // request, never a second request head: no second response, no project
    // row, no audit row. What this case does NOT show is a follow-up framed on
    // its own after the body's exact boundary — that is the next test, on a
    // connection refused by policy rather than by an early 403.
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

// ── The other half of the boundary: a follow-up that is correctly framed ──────
//
// The case above hides the second request INSIDE the first request's declared
// body, so it proves body isolation only. This one puts one whole, independently
// valid request AFTER the exact end of the first body — its own request line,
// its own header block, its own Content-Length — on the SAME TCP connection,
// and only once the first request has actually been refused and its connection
// marked. What it demonstrates is deterministic connection closure BEFORE any
// dispatch: the parser is paused and the socket is torn down with the first
// answer, so the tail is never parsed. It does not claim to have watched the
// API ancestor's hijack hook fire — that hook is never reached from here.

describe('a separately framed follow-up after the exact body boundary never runs', () => {
  it('writes the exact remaining body plus a valid cross-plugin create onto a refused connection, sees no mutation, and the same bytes work fresh', async () => {
    // Test-only coordination, registered on the built app in this file alone.
    // Session, CSRF, ownership and every security hook still run for real —
    // neither hook is a route, a bypass or a change to any product path:
    //
    //  - `dispatches` records every request that reaches the root `onRequest`
    //    chain, which runs before the API ancestor's own hooks; the refused
    //    attempt may add exactly ONE line (its own chunk head) and nothing else;
    //  - the `onSend` hold intercepts the FIRST 408 at the flush point — after
    //    the refusal has been marked — which is both the deterministic "the
    //    policy refused this connection" signal and the window the tail is
    //    written into. It records the two refusal marks this test CAN see (the
    //    `Connection: close` header `markRefused` sets, and the paused parser
    //    socket) and releases itself after 5 s even if this test dies. The
    //    shared refused set itself lives on the policy instance, which the app
    //    does not decorate — `app.bodyTimeouts` is the resolved NUMBERS — so
    //    membership is not claimed here, only what is actually observable.
    const dispatches: string[] = [];
    const staged = deferred();
    const release = deferred();
    let holdTaken = false;
    let refusalHeaderAtHold: unknown = null;
    let socketPausedAtHold: boolean | null = null;

    ctx = await createAuthTestServer({}, {
      rateLimit: ROOMY_LIMITS,
      bodyTimeouts: { inactivityMs: 600 },
      beforeReady: (app) => {
        app.addHook('onRequest', async (req) => {
          dispatches.push(`${req.method} ${req.url}`);
        });
        app.addHook('onSend', async (req, reply, payload) => {
          if (holdTaken || reply.statusCode !== 408 || req.method !== 'PUT') return payload;
          holdTaken = true;
          refusalHeaderAtHold = reply.getHeader('connection');
          const socket = req.raw.socket as { isPaused?: () => boolean };
          socketPausedAtHold = typeof socket.isPaused === 'function' && socket.isPaused();
          staged.resolve();
          await Promise.race([
            release.promise,
            new Promise((r) => setTimeout(r, 5000)),
          ]);
          return payload;
        });
      },
    });
    account = await enrollAccount(ctx);
    project = (await run('POST', ctx.url('/api/projects'), { payload: { slug: 'uto-boundary' } })).json() as ProjectDto;
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);
    const csrf = rawCsrf();

    // ── The first request: an ADMITTED chunk whose payload then stops ───────
    // Declared body exactly 1024 bytes; only the first 64 leave the client
    // before the stall, so the 600 ms payload-inactivity budget is what refuses
    // it — after session, CSRF, job ownership and the frame's own shape passed.
    const DECLARED = 1024;
    const PREFIX = 64;
    const content = randomBytes(DECLARED);
    const created = (await create('boundary.bin', DECLARED)).json() as { uploadId: string };
    const firstHead =
      `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${created.uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
      `Host: ${target.host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/octet-stream\r\n` +
      `Content-Length: ${DECLARED}\r\n` +
      `x-upload-sha256: ${sha(content)}\r\n\r\n`;

    // ── The follow-up: one whole request in a DIFFERENT API plugin ──────────
    // Projects, not uploads. Its own framing, its own Content-Length, valid
    // session cookie and CSRF pair — so non-execution can never be explained
    // away by bad auth or a malformed frame. Built ONCE: the refused attempt
    // and the positive control send byte-identical text.
    const followUp = projectCreateHead(origin, 'boundary-framed-must-not-run');
    const remainder = content.subarray(PREFIX);
    const followUpBytes = Buffer.byteLength(followUp);

    const jobBefore = journalSnapshot(created.uploadId);
    const auditsBefore = auditCount();
    const dispatchedBefore = dispatches.length;

    let ex: BoundaryObserveResult;
    try {
      ex = await refusedBoundaryObserve(
        origin,
        firstHead,
        content.subarray(0, PREFIX),
        remainder,
        followUp,
        staged.promise,
        release.resolve,
      );
    } finally {
      release.resolve(); // bounded cleanup: never leave the held 408 staged
    }

    // ── Refusal first, tail second, flush last — each step observed ─────────
    expect(holdTaken, 'the first 408 must reach the test-only hold').toBe(true);
    expect(refusalHeaderAtHold, 'markRefused sets Connection: close on that same reply').toBe('close');
    expect(socketPausedAtHold, 'the paused receive body cannot consume the staged bytes').toBe(true);
    expect(ex.tailWrittenOpen, 'the tail went out while the server still held the connection open').toBe(true);
    expect(
      PREFIX + remainder.length,
      'the tail begins at exactly the first body boundary: 64 + 960 declared bytes',
    ).toBe(DECLARED);
    expect(
      ex.tailBytes,
      'the exact remaining body bytes plus the whole follow-up left this socket',
    ).toBe(remainder.length + followUpBytes);
    expect(ex.socketError, 'no client-side error may stand in for a server close').toBeNull();
    expect(ex.deadlineFired, 'the TEST window must never be what ended this observation').toBe(false);

    // ── The original answer completes and the connection closes boundedly ────
    expect(ex.status, ex.raw).toBe(408);
    expect(ex.responses, 'the refused connection answered exactly once — the follow-up got no reply').toBe(1);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[408], code: 'bad_request' });
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.responseMs, ex.raw).not.toBeNull();
    expect(ex.responseMs as number).toBeGreaterThanOrEqual(400); // the 600 ms budget decided this
    expect(ex.responseMs as number).toBeLessThan(5000);
    expect(ex.closedMs, 'the refused connection is closed, not paused forever').not.toBeNull();
    expect(ex.closedMs as number).toBeGreaterThanOrEqual(400);
    expect(ex.closedMs as number).toBeLessThan(10_000);

    // ── No side effect of any kind on the refused connection ────────────────
    expect(dispatches.length, 'no second dispatch reached the app on that socket').toBe(dispatchedBefore + 1);
    expect(projectCount('boundary-framed-must-not-run'), 'the framed follow-up created nothing').toBe(0);
    expect(auditCount(), 'the refused tail wrote no audit row').toBe(auditsBefore);
    expect(journalSnapshot(created.uploadId), 'the stalled chunk committed nothing').toEqual(jobBefore);

    // ── Positive control: the SAME bytes, on a fresh connection ─────────────
    // Without this, an invalid frame or a bad token could explain the silence
    // above just as well as the refusal did.
    const control = await keepAliveSequence(origin, [followUp]);
    expect(control.statuses, 'the identical follow-up works when nothing refuses the socket').toEqual([201]);
    expect(projectCount('boundary-framed-must-not-run'), 'the control creates exactly one row').toBe(1);
    expect(dispatches.length, 'the control dispatched exactly its own request').toBe(dispatchedBefore + 2);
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

  it('an incomplete header block never reaches the app, and the native header guard closes it inside the default checker cycle', async () => {
    // ── What actually runs here ──────────────────────────────────────────────
    // The shipped app, built by the DEFAULT harness with exactly one explicit
    // change: the header budget shortened to 800 ms through the `headersMs`
    // seam the harness already exposes. The native request ceiling and the
    // connections-checking interval are left exactly as Node sets them — and
    // all three are READ BACK from the running server below, not assumed.
    //
    // A head that never completes is policed by Node's connections checker:
    // `server.connectionsCheckingInterval`, DEFAULT 30 000 ms, armed when the
    // server starts listening. That interval is independent of the header
    // timeout NUMBER: the guard fires at the first tick on which the socket is
    // already older than the header budget, so the close must be expected in
    // order of 30 s, never in order of 800 ms. The observation window below is
    // 40 s — longer than one whole default cycle — and the test's own timeout
    // is 55 s, both local to this test.
    //
    // This replaces the earlier version of this case, which waited 6 s (under
    // the default cycle) and accepted `status === 0` WITH `closedMs === null`.
    // That shape could never fail: a socket left open FOREVER satisfied it, so
    // it proved neither closure nor its absence, and the comment drew from it a
    // conclusion the window could not support — that the native guards cannot
    // police an incomplete head. They can, and do: measured below, on this
    // VM's Node 22.22.2 and this VM's Fastify, with no interval touched after
    // construction, no private symbol or parser internals, no global socket
    // timer, and no client abort or `end()` standing in for a server close.
    let dispatched = 0;
    ctx = await createAuthTestServer({}, {
      rateLimit: ROOMY_LIMITS,
      bodyTimeouts: { headersMs: 800 },
      beforeReady: (app) => {
        // Test-only counter on the test-built server: ANY dispatch of any kind
        // through the root chain increments it, so "the app never saw this"
        // becomes an assertion instead of an inference.
        app.addHook('onRequest', async () => {
          dispatched += 1;
        });
      },
    });
    account = await enrollAccount(ctx);
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);

    const headersTimeoutMs = ctx.app.server.headersTimeout;
    const requestTimeoutMs = ctx.app.server.requestTimeout;
    const checkerIntervalMs = (ctx.app.server as unknown as { connectionsCheckingInterval?: number })
      .connectionsCheckingInterval;
    expect(headersTimeoutMs, 'the shortened native header guard is what this server runs').toBe(800);
    expect(requestTimeoutMs, 'the native request ceiling stays at the shipped 300 s').toBe(
      HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
    );
    expect(checkerIntervalMs, "Node's default connections-checking interval, unchanged").toBe(30_000);

    const OBSERVATION_MS = 40_000; // one full default checker cycle is 30 000 ms
    const dispatchedBefore = dispatched;
    // A valid request line and Host, each line CRLF-terminated, but NEVER the
    // final CRLFCRLF: there is no complete head, so routing cannot resolve one
    // and no route can exist for it. No payload follows — the client stays
    // connected, silent, and never shuts the socket down.
    const ex = await nativeHeaderObserve(
      origin,
      `POST ${ctx.url('/api/projects')} HTTP/1.1\r\nHost: ${target.host}\r\n`,
      OBSERVATION_MS,
    );

    // ── Why this test fails when the guard is absent ─────────────────────────
    // Every bound below is unconditional. With native header enforcement
    // disabled or never armed, NO response and NO server close ever arrive:
    // the window runs out at 40 s, `deadlineFired` comes back true, `closedMs`
    // stays null and `status` stays 0 — so the deadline, close, duration,
    // status and body assertions all fail. There is no `if (closed)` branch,
    // no status-0 acceptance, no `.skip`, and no client deadline is ever
    // allowed to read as server-enforced closure.
    expect(ex.deadlineFired, 'the 40 s window is the TEST deadline: it ending first is a failed guard').toBe(false);
    expect(ex.socketError, 'a client-side socket error is not a server close').toBeNull();
    expect(ex.closedMs, 'the SERVER must close the incomplete-head socket').not.toBeNull();
    expect(ex.closedMs as number).toBeGreaterThanOrEqual(400);
    expect(ex.closedMs as number).toBeLessThan(OBSERVATION_MS);
    expect(ex.status, ex.raw).toBe(408);
    expect(ex.responses, 'the refusal is answered exactly once').toBe(1);
    expect(responseComplete(ex.raw), 'the native answer arrives complete').toBe(true);
    expect(ex.raw).toMatch(/^HTTP\/1\.1 408 Request Timeout\r\n/);
    // The ONE mapping Fastify's own existing `clientError` handler makes for
    // `ERR_HTTP_REQUEST_TIMEOUT` (its `defaultClientErrorHandler`: 408 plus a
    // fixed body, then destroy). It is deliberately NOT the panel's generic
    // error body and NOT a route answer — which is what identifies the source
    // of this response as the native guard rather than the application.
    expect(JSON.parse(ex.body)).toEqual({
      error: STATUS_CODES[408],
      message: 'Client Timeout',
      statusCode: 408,
    });
    expect(ex.responseMs, ex.raw).not.toBeNull();
    expect(ex.closedMs as number).toBeGreaterThanOrEqual(ex.responseMs as number);
    expect(
      dispatched,
      'no route and no onRequest hook ever ran for a head that never completed',
    ).toBe(dispatchedBefore);

    // The unanswered socket stayed isolated: after the native refusal a fresh
    // connection is still served normally, and it dispatches exactly once.
    const fresh = await keepAliveSequence(origin, [projectCreateHead(origin, 'after-native-header')]);
    expect(fresh.statuses, 'the server still serves after a native refusal').toEqual([201]);
    expect(dispatched, 'the control request dispatches exactly once').toBe(dispatchedBefore + 1);

    // Written only after every assertion above passed — a failing run never
    // prints a line that reads like a success. Straight to stdout, because
    // vitest 4 suppresses `console.*` from passing tests and the postcheck
    // reads this line off the full `npm test` stream. Nothing is canned:
    // `elapsedMs` is the measured monotonic connect→close duration, `status` is
    // the response that actually arrived, the two guards are what the running
    // server reported, and the flags are what this execution observed.
    process.stdout.write(`HEADER_NATIVE_GUARD_TRACE ${JSON.stringify({
      elapsedMs: Math.round(ex.closedMs as number),
      status: ex.status,
      closed: ex.closedMs !== null,
      headersTimeoutMs,
      requestTimeoutMs,
      serverCloseObserved: ex.closedMs !== null && !ex.deadlineFired && ex.socketError === null,
      localDeadlineFired: ex.deadlineFired,
    })}\n`);
  }, 55_000);
});
