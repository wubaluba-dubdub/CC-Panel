/**
 * The chunked-upload protocol over real HTTP (M2.3 P6b2): the five routes, their
 * exact success and refusal shapes, the session/project scoping that makes an upload
 * id unguessable across owners, the `?offset=`/`X-Upload-Sha256` frame, idempotent
 * retries, and the admission/CSRF/Origin gates. `tests/unit/uploads.service.test.ts`
 * carries the state machine and crash recovery; this file carries the wire contract
 * and proves the legacy single-request `PUT /files` is untouched by it.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { STATUS_CODES } from 'node:http';
import type { Response as InjectResponse } from 'light-my-request';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ERROR_CODES, type ProjectDto } from '../../src/shared/types.js';
import { CSRF_HEADER, csrfTokenFor } from '../../src/server/services/csrf.service.js';
import { hashToken } from '../../src/server/services/session.service.js';
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  createAuthTestServer,
  enrollAccount,
  loginFully,
  postLogin,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';
import { listenLoopback } from '../helpers/curl.js';

const OCTET = { 'content-type': 'application/octet-stream' };
const sha = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

let ctx: AuthTestContext;
let account: EnrolledAccount;
let project: ProjectDto;

async function boot(): Promise<void> {
  ctx = await createAuthTestServer({}, { rateLimit: { session: { capacity: 100000, refillPerSecond: 1000 } } });
  account = await enrollAccount(ctx);
  const res = await ctx.inject({
    method: 'POST',
    url: ctx.url('/api/projects'),
    cookies: { [SESSION_COOKIE]: account.cookie },
    payload: { slug: 'uploads-a' },
  });
  expect(res.statusCode, res.body).toBe(201);
  project = res.json() as ProjectDto;
}

beforeEach(boot);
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

/** The raw wire, no CSRF pair — for proving the admission gates themselves. */
function runRaw(
  method: 'GET' | 'POST' | 'PUT',
  url: string,
  extra: { payload?: string | Buffer | Record<string, unknown>; headers?: Record<string, string>; cookies?: Record<string, string> } = {},
): Promise<InjectResponse> {
  return ctx.app.inject({
    method,
    url,
    ...(extra.payload !== undefined ? { payload: extra.payload } : {}),
    headers: extra.headers ?? {},
    ...(extra.cookies !== undefined ? { cookies: extra.cookies } : {}),
  });
}

let rseq = 0;
function reqId(): string {
  rseq += 1;
  return `int-request-${String(rseq).padStart(6, '0')}`;
}

/** POST /uploads — open a job. */
function create(path: string, bytes: number, requestId = reqId(), cookies = cookieOf(account.cookie)): Promise<InjectResponse> {
  return run('POST', base(), { payload: { path, bytes, requestId }, cookies });
}

/** PUT /uploads/:id/chunk?offset=N — one framed chunk. */
function chunk(
  id: string,
  offset: number,
  body: Buffer,
  opts: { cookies?: Record<string, string>; digest?: string; declared?: string } = {},
): Promise<InjectResponse> {
  const headers: Record<string, string> = { ...OCTET, 'x-upload-sha256': opts.digest ?? sha(body) };
  if (opts.declared !== undefined) headers['content-length'] = opts.declared;
  return run('PUT', `${base()}/${id}/chunk?offset=${offset}`, { payload: body, headers, ...(opts.cookies ? { cookies: opts.cookies } : {}) });
}

const statusOf = (id: string, cookies = cookieOf(account.cookie)): Promise<InjectResponse> =>
  run('GET', `${base()}/${id}`, { cookies });
const finalize = (id: string, cookies = cookieOf(account.cookie)): Promise<InjectResponse> =>
  run('POST', `${base()}/${id}/finalize`, { cookies });
const abort = (id: string, cookies = cookieOf(account.cookie)): Promise<InjectResponse> =>
  run('POST', `${base()}/${id}/abort`, { cookies });

/** One call for the whole error contract: status, closed-set code, exact body, no leaks. */
function expectError(res: InjectResponse, status: number, code: string): void {
  expect(res.statusCode, res.body).toBe(status);
  expect(ERROR_CODES, `code ${code} not in ERROR_CODES`).toContain(code);
  expect(res.json()).toEqual({ error: STATUS_CODES[status], code });
  for (const leak of [ctx.dataDir, 'ENOENT', 'EACCES', 'ENOTDIR', 'EEXIST', 'EISDIR']) {
    expect(res.body, `error body leaked ${leak}`).not.toContain(leak);
  }
}

describe('the happy path, over the wire', () => {
  it('opens, streams chunks, finalizes into the workspace, and reports a strong etag', async () => {
    const content = Buffer.from('a chunked file, streamed in two pieces over HTTP');
    const created = await create('wire.bin', content.length);
    expect(created.statusCode, created.body).toBe(201);
    const { uploadId, received, bytes, chunkBytes, state, expiresAt } = created.json() as Record<string, unknown>;
    expect(received).toBe(0);
    expect(bytes).toBe(content.length);
    expect(chunkBytes).toBeGreaterThan(0);
    expect(state).toBe('open');
    expect(typeof expiresAt).toBe('string');

    // A file smaller than the chunk ceiling is one full chunk: the protocol fills
    // `min(chunkBytes, remaining)` per append, so a partial chunk is refused.
    const mid = content.length;
    expect((await chunk(uploadId as string, 0, content)).statusCode).toBe(200);
    const st = await statusOf(uploadId as string);
    expect((st.json() as { received: number }).received).toBe(mid);

    const done = await finalize(uploadId as string);
    expect(done.statusCode, done.body).toBe(200);
    const { etag, bytes: finBytes } = done.json() as { etag: string; bytes: number };
    expect(etag).toBe(`"sha256-${sha(content)}"`);
    expect(done.headers.etag).toBe(etag);
    expect(finBytes).toBe(content.length);

    // The bytes landed in the workspace through the file browser's own read.
    const ws = join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'wire.bin');
    expect(readFileSync(ws).equals(content)).toBe(true);
    // A replayed finalize answers the same etag, idempotently.
    const again = await finalize(uploadId as string);
    expect((again.json() as { etag: string }).etag).toBe(etag);
  });

  it('answers an idempotent create retry with 200 and the same id, and a changed key with 409', async () => {
    const rid = reqId();
    const first = await create('idem.bin', 20, rid);
    expect(first.statusCode).toBe(201);
    const retry = await create('idem.bin', 20, rid);
    expect(retry.statusCode).toBe(200);
    expect((retry.json() as { uploadId: string }).uploadId).toBe((first.json() as { uploadId: string }).uploadId);
    // Same key, different immutable metadata: 409, never a silent second upload.
    expectError(await create('other.bin', 20, rid), 409, 'conflict');
    expectError(await create('idem.bin', 21, rid), 409, 'conflict');
  });

  it('rejects an over-cap create with 413 and refuses unknown keys (including overwrite)', async () => {
    expectError(await create('huge.bin', 104857601), 413, 'too_large');
    // A strict body: an extra key — even `overwrite` — is a 400, never silently dropped.
    const extra = await run('POST', base(), { payload: { path: 'x.bin', bytes: 10, requestId: reqId(), overwrite: true } });
    expectError(extra, 400, 'bad_request');
  });

  it('frames a chunk: ?offset= and X-Upload-Sha256 decide the append, and a bad digest is 409', async () => {
    const body = Buffer.alloc(16, 0x41);
    const { uploadId } = (await create('frame.bin', body.length)).json() as { uploadId: string };
    // A digest the bytes do not hash to: 409, nothing advanced.
    expectError(await chunk(uploadId, 0, body, { digest: 'a'.repeat(64) }), 409, 'conflict');
    // A malformed digest header: 400 before a byte is read.
    expectError(await chunk(uploadId, 0, body, { digest: 'not-a-digest' }), 400, 'bad_request');
    // A declared Content-Length over the chunk ceiling is refused up front.
    expectError(await chunk(uploadId, 0, body, { declared: '999999999' }), 413, 'too_large');
    // The honest chunk lands, and a byte-identical resend is answered from the ledger.
    expect((await chunk(uploadId, 0, body)).statusCode).toBe(200);
    expect((await chunk(uploadId, 0, body)).statusCode).toBe(200);
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(body.length);
  });

  it('aborts an open upload, is idempotent, and refuses to abort a committed one', async () => {
    const { uploadId } = (await create('abort.bin', 8)).json() as { uploadId: string };
    await chunk(uploadId, 0, Buffer.alloc(8, 0x42));
    expect((await abort(uploadId)).statusCode).toBe(200);
    expect(((await statusOf(uploadId)).json() as { state: string }).state).toBe('aborted');
    expect((await abort(uploadId)).statusCode).toBe(200); // idempotent

    const keep = (await create('keep.bin', 8)).json() as { uploadId: string };
    await chunk(keep.uploadId, 0, Buffer.alloc(8, 0x43));
    await finalize(keep.uploadId);
    expectError(await abort(keep.uploadId), 409, 'conflict');
  });
});

describe('ownership: an upload id is scoped to its session and project', () => {
  it('answers another session\'s id exactly like one that never existed', async () => {
    const { uploadId } = (await create('scope.bin', 8)).json() as { uploadId: string };
    // A second session for the same account cannot see, chunk, finalize or abort it.
    const other = await loginFully(ctx, account.secret);
    const otherCookies = cookieOf(other.cookie);
    expectError(await statusOf(uploadId, otherCookies), 404, 'not_found');
    expectError(await chunk(uploadId, 0, Buffer.alloc(8, 1), { cookies: otherCookies }), 404, 'not_found');
    expectError(await finalize(uploadId, otherCookies), 404, 'not_found');
    expectError(await abort(uploadId, otherCookies), 404, 'not_found');
    // …and the original session still owns it.
    expect((await statusOf(uploadId)).statusCode).toBe(200);
  });

  it('does not carry an upload id across projects', async () => {
    const { uploadId } = (await create('cross.bin', 8)).json() as { uploadId: string };
    const other = (await ctx.inject({
      method: 'POST', url: ctx.url('/api/projects'), cookies: { [SESSION_COOKIE]: account.cookie },
      payload: { slug: 'uploads-b' },
    })).json() as ProjectDto;
    // The same session, a different project: the id is not found there.
    expectError(await run('GET', `${base(other.uuid)}/${uploadId}`), 404, 'not_found');
  });

  it('refuses a malformed uuid and a malformed upload id', async () => {
    expectError(await run('POST', ctx.url('/api/projects/not-a-uuid/uploads'), { payload: { path: 'a.bin', bytes: 1, requestId: reqId() } }), 400, 'bad_request');
    expectError(await run('GET', `${base()}/not-an-id`), 404, 'not_found');
  });
});

describe('the five routes sit behind the existing admission gates', () => {
  const probes = (): Array<{ method: 'GET' | 'POST' | 'PUT'; url: string; payload?: Record<string, unknown> | Buffer; headers?: Record<string, string> }> => [
    { method: 'POST', url: base(), payload: { path: 'g.bin', bytes: 1, requestId: reqId() } },
    { method: 'PUT', url: `${base()}/x/chunk?offset=0`, payload: Buffer.alloc(1), headers: { ...OCTET, 'x-upload-sha256': 'b'.repeat(64) } },
    { method: 'GET', url: `${base()}/x` },
    { method: 'POST', url: `${base()}/x/finalize` },
    { method: 'POST', url: `${base()}/x/abort` },
  ];

  it('no session -> 401 on all five', async () => {
    for (const p of probes()) {
      expectError(await runRaw(p.method, p.url, { ...(p.payload !== undefined ? { payload: p.payload } : {}), headers: p.headers ?? {} }), 401, 'unauthenticated');
    }
  });

  it('mutations without the CSRF header are 403', async () => {
    for (const p of probes().filter((x) => x.method !== 'GET')) {
      expectError(await runRaw(p.method, p.url, { ...(p.payload !== undefined ? { payload: p.payload } : {}), headers: p.headers ?? {}, cookies: cookieOf(account.cookie) }), 403, 'csrf_invalid');
    }
  });

  it('a foreign Origin is 403 on every mutation', async () => {
    for (const p of probes().filter((x) => x.method !== 'GET')) {
      expectError(await run(p.method, p.url, { ...(p.payload !== undefined ? { payload: p.payload } : {}), headers: { ...(p.headers ?? {}), origin: 'https://evil.example.com' } }), 403, 'forbidden');
    }
  });
});

describe('the legacy single-request upload is untouched', () => {
  it('PUT /files still writes bytes and answers {bytes, etag}, including a zero-byte file', async () => {
    const url = (p: string) => ctx.url(`/api/projects/${project.uuid}/files?path=${encodeURIComponent(p)}`);
    const body = Buffer.from('legacy bytes');
    const res = await run('PUT', url('legacy.bin'), { payload: body, headers: OCTET });
    expect(res.statusCode, res.body).toBe(201);
    expect(Object.keys(res.json() as object).sort()).toEqual(['bytes', 'etag']);
    expect(readFileSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'legacy.bin')).equals(body)).toBe(true);

    // The zero-byte "New file" path is byte-for-byte what it was before P6b2.
    const zero = await run('PUT', url('empty.bin'), { payload: Buffer.alloc(0), headers: OCTET });
    expect(zero.statusCode, zero.body).toBe(201);
    expect((zero.json() as { bytes: number }).bytes).toBe(0);
    expect(readFileSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'empty.bin')).length).toBe(0);
  });
});

describe('admission and framing edges', () => {
  it('accepts a zero-length upload and finalizes an empty file', async () => {
    const { uploadId } = (await create('zero.bin', 0)).json() as { uploadId: string };
    const done = await finalize(uploadId);
    expect(done.statusCode, done.body).toBe(200);
    expect((done.json() as { bytes: number }).bytes).toBe(0);
    expect(readFileSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'zero.bin')).length).toBe(0);
  });

  it('does NOT deduplicate two distinct jobs of the same path and size — only the requestId does', async () => {
    const a = (await create('same.bin', 10)).json() as { uploadId: string };
    const b = (await create('same.bin', 10)).json() as { uploadId: string };
    expect(a.uploadId).not.toBe(b.uploadId);
    // (A distinct requestId with identical path+size is a second job; the identical
    // requestId retry returning 200 + the same id is asserted above.)
  });

  it('a chunk claimed from a later offset does not leave a hole: refused, received unchanged', async () => {
    const body = Buffer.alloc(32, 0x45);
    const { uploadId } = (await create('gap.bin', body.length)).json() as { uploadId: string };
    // Claim offset 16 while the server is still at 0: a forward gap is refused
    // as the protocol conflict it is — the offset must equal the acknowledged
    // prefix — before any byte of the body is read or counted. No hole is left
    // and nothing advances.
    expectError(await chunk(uploadId, 16, body.subarray(0, 16)), 409, 'conflict');
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(0);
    // The contiguous send from offset 0 still works and advances normally.
    expect((await chunk(uploadId, 0, body)).statusCode).toBe(200);
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(32);
  });

  it('an unknown project is 404, and a bad CSRF token is 403', async () => {
    const ghost = '00000000-0000-4000-8000-000000000000';
    expectError(await run('GET', `${ctx.url(`/api/projects/${ghost}/uploads`)}/0000000000000000000000`), 404, 'not_found');
    // The raw wire: `ctx.inject` would quietly repair the CSRF pair, so a forged pair
    // has to be sent through `ctx.app.inject` to reach the validator as an attacker's would.
    const bad = await runRaw('POST', base(), {
      payload: { path: 'csrf.bin', bytes: 1, requestId: reqId() },
      headers: { 'x-csrf-token': 'not-the-token' },
      cookies: { [SESSION_COOKIE]: account.cookie, [CSRF_COOKIE]: 'not-the-token' },
    });
    expectError(bad, 403, 'csrf_invalid');
  });

  it('a pre-session (password accepted, second factor not yet) is 401', async () => {
    const pre = ctx.cookieFrom(await postLogin(ctx));
    expect(pre, 'login should leave a pre-session').not.toBeNull();
    expectError(await statusOf('0000000000000000000000', cookieOf(pre as string)), 401, 'unauthenticated');
  });

  it('a revoked session loses its own uploads — 404, and nothing leaks', async () => {
    const { uploadId } = (await create('revoked.bin', 4)).json() as { uploadId: string };
    expect((await statusOf(uploadId)).statusCode).toBe(200);
    const session = ctx.app.auth.sessions.resolve(account.cookie);
    expect(session, 'no session for the enrolled account').not.toBeNull();
    expect(ctx.app.auth.sessions.revoke((session as { id: number }).id)).toBe(true);
    // Revocation invalidates the session itself, so the request never reaches the
    // route: 401, and the upload is unreachable — nothing leaks either way.
    expectError(await statusOf(uploadId), 401, 'unauthenticated');
    expectError(await finalize(uploadId), 401, 'unauthenticated');
  });
});

describe('the unchanged session limiter charges the new endpoints', () => {
  const TINY = { anonymous: { capacity: 3, refillPerSecond: 0.5 }, session: { capacity: 3, refillPerSecond: 4 } };

  it('empties the session bucket on an upload route, answers 429 with Retry-After, and refills', async () => {
    const tiny = await createAuthTestServer({}, { rateLimit: TINY });
    try {
      const acct = await enrollAccount(tiny);
      const cookies = { [SESSION_COOKIE]: acct.cookie };
      const proj = (await tiny.inject({
        method: 'POST', url: tiny.url('/api/projects'), cookies, payload: { slug: 'rl' },
      })).json() as ProjectDto;
      const ghost = randomBytes(16).toString('base64url');
      const url = tiny.url(`/api/projects/${proj.uuid}/uploads/${ghost}`);
      // Refill the session bucket to full after enrolment/login spend.
      tiny.clock.advance(60_000);

      for (let i = 0; i < TINY.session.capacity; i += 1) {
        const r = await tiny.inject({ method: 'GET', url, cookies });
        expect(r.statusCode, `request ${i + 1}`).toBe(404); // charged, then the route's own answer
      }
      const limited = await tiny.inject({ method: 'GET', url, cookies });
      expect(limited.statusCode).toBe(429);
      expect(limited.json()).toEqual({ error: 'Too Many Requests', code: 'rate_limited' });
      expect(limited.headers['retry-after']).toBe('1');
      // A little over a token's worth of refill and the route answers normally again.
      tiny.clock.advance(1_100);
      expect((await tiny.inject({ method: 'GET', url, cookies })).statusCode).toBe(404);
    } finally {
      await tiny.cleanup();
    }
  });
});

// ── raw-socket discipline (P6b1's early 413, over a real connection) ──────────
//
// `ctx.inject` hands the body over in-process, so it cannot prove that a reply was
// delivered *before* any body byte, nor that the connection then closed cleanly.
// Only a real socket that we deliberately under-fill can show that.

const rawCsrfOf = (cookie: string): string => {
  const session = ctx.app.auth.sessions.resolve(cookie);
  if (session === null) throw new Error('no session for the cookie');
  return csrfTokenFor(session.id, hashToken(cookie));
};

const rawCsrf = (): string => rawCsrfOf(account.cookie);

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

interface RawExchange {
  status: number;
  responses: number;
  raw: string;
  body: string;
  /** connect → the reply was complete, or null. */
  receivedMs: number | null;
  closed: boolean;
  bytesWritten: number;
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
      const bytesWritten = socket.bytesWritten;
      socket.destroy();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1];
      resolve({
        status: status === undefined ? 0 : Number(status),
        responses: (raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length,
        raw,
        body: bodyOf(raw),
        receivedMs,
        closed,
        bytesWritten,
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

/** A headers-only, over-ceiling chunk request: never a body byte follows it. */
function overCeilingHead(origin: string, uploadId: string, declared: string, csrf: string): string {
  const target = new URL(origin);
  const path = ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`);
  return (
    `PUT ${path} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/octet-stream\r\n` +
    `Content-Length: ${declared}\r\n` +
    `x-upload-sha256: ${'0'.repeat(64)}\r\n\r\n`
  );
}

describe('the chunk route keeps P6b1’s early-413 flush-and-close', () => {
  it('delivers 413 before any body byte, closes safely, and leaves received untouched', async () => {
    // A real upload with an acknowledged chunk, so "received unchanged" is meaningful.
    const { uploadId, chunkBytes } = (await create('early.bin', 8)).json() as { uploadId: string; chunkBytes: number };
    expect((await chunk(uploadId, 0, Buffer.alloc(8, 0x46))).statusCode).toBe(200);
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(8);

    const origin = await listenLoopback(ctx.app);
    const csrf = rawCsrf();
    const ex = await rawExchange(origin, overCeilingHead(origin, uploadId, String(chunkBytes + 1), csrf));
    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.responses, 'a connection that must not be recycled answers once').toBe(1);
    // Seconds, not the 30-second ordinary receive budget (nor the native
    // ceiling above it): the early 413 never waits on a body at all.
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    expect(ex.receivedMs as number).toBeLessThan(3000);
    // Not one body byte crossed the wire: this side wrote the header block alone,
    // so the 413 was decided without reading the body it declared.
    expect(ex.bytesWritten, 'no body byte was transmitted').toBe(Buffer.byteLength(overCeilingHead(origin, uploadId, String(chunkBytes + 1), csrf)));
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    // The journal is untouched: no status-0 swallowed, received still where it was.
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(8);
    expect(existsSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'early.bin'))).toBe(false);
  });
});

/** A raw request whose body (and optional pipelined follow-on) we control byte by byte. */
async function rawRequest(
  origin: string,
  parts: { head: string; payload?: string | Buffer; after?: string },
  timeoutMs = 4000,
): Promise<RawExchange> {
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
      const bytesWritten = socket.bytesWritten;
      socket.destroy();
      const status = /^HTTP\/1\.[01] (\d{3})/.exec(raw)?.[1];
      resolve({
        status: status === undefined ? 0 : Number(status),
        responses: (raw.match(/HTTP\/1\.[01] \d{3}/g) ?? []).length,
        raw,
        body: bodyOf(raw),
        receivedMs,
        closed,
        bytesWritten,
      });
    };
    socket.on('connect', () => {
      socket.write(parts.head);
      if (parts.payload !== undefined) socket.write(parts.payload);
      if (parts.after !== undefined) socket.write(parts.after);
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

/** Everything a chunk PUT's head needs; the owner's session by default. */
interface ChunkHeadSpec {
  readonly uploadId: string;
  readonly offset: number;
  readonly framing: { contentLength?: string; chunked?: boolean };
  readonly digest: string;
  /** The session cookie to present — another full session, to prove scoping. */
  readonly cookie?: string;
  /** Its CSRF half; derived from `cookie` when omitted. */
  readonly csrf?: string;
}

/** The head of a chunk PUT, with either a declared length or a chunked transfer. */
function chunkHeadFor(origin: string, spec: ChunkHeadSpec): string {
  const target = new URL(origin);
  const cookie = spec.cookie ?? account.cookie;
  const csrf = spec.csrf ?? rawCsrfOf(cookie);
  const path = ctx.url(`/api/projects/${project.uuid}/uploads/${spec.uploadId}/chunk?offset=${spec.offset}`);
  const body =
    `PUT ${path} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/octet-stream\r\n`;
  const frame =
    spec.framing.chunked === true
      ? `Transfer-Encoding: chunked\r\n`
      : `Content-Length: ${spec.framing.contentLength ?? '0'}\r\n`;
  return body + frame + `x-upload-sha256: ${spec.digest}\r\n\r\n`;
}

/** The head of a chunk PUT, with either a declared length or a chunked transfer. */
function chunkHead(
  origin: string,
  uploadId: string,
  offset: number,
  framing: { contentLength?: string; chunked?: boolean },
  digest: string,
): string {
  return chunkHeadFor(origin, { uploadId, offset, framing, digest });
}

/** A pipelined follow-on: a mutation whose execution would be visible in the journal. */
function abortHead(origin: string, uploadId: string): string {
  const target = new URL(origin);
  const path = ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/abort`);
  return (
    `POST ${path} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${rawCsrf()}\r\n` +
    `${CSRF_HEADER}: ${rawCsrf()}\r\n` +
    `Content-Length: 0\r\n\r\n`
  );
}

/**
 * A pipelined mutation in a DIFFERENT plugin: `POST /api/projects` really creates
 * a project, so its execution is visible in the project list rather than only in
 * the upload journal.
 */
function projectPostHead(origin: string, slug: string): string {
  const target = new URL(origin);
  const csrf = rawCsrf();
  const payload = JSON.stringify({ slug });
  return (
    `POST ${ctx.url('/api/projects')} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}; ${CSRF_COOKIE}=${csrf}\r\n` +
    `${CSRF_HEADER}: ${csrf}\r\n` +
    `Content-Type: application/json\r\n` +
    `Content-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`
  );
}

/** A plain GET on its own connection, opting out of keep-alive: a liveness probe. */
function getHead(origin: string, path: string): string {
  const target = new URL(origin);
  return (
    `GET ${ctx.url(path)} HTTP/1.1\r\n` +
    `Host: ${target.host}\r\n` +
    `Cookie: ${SESSION_COOKIE}=${account.cookie}\r\n` +
    `Connection: close\r\n\r\n`
  );
}

/** `Transfer-Encoding: chunked` framing for `payload` — three counted chunks. */
function chunked(payload: Buffer, size = 8): string {
  let out = '';
  for (let i = 0; i < payload.length; i += size) {
    const part = payload.subarray(i, i + size);
    out += `${part.length.toString(16)}\r\n`;
    out += part.toString('latin1');
    out += '\r\n';
  }
  return `${out}0\r\n\r\n`;
}

const journalOf = async (id: string): Promise<{ received: number; state: string }> =>
  ((await statusOf(id)).json()) as { received: number; state: string };

/**
 * The same framed chunk, retried until the upload is no longer mid-operation.
 *
 * A request that arrives while this process is still unwinding an operation on
 * the same upload is refused `409 conflict` by design (finding B: bounded
 * single-flight, never an unbounded queue). A client that has just walked away
 * from one connection and immediately opened another is exactly such a caller,
 * and the server learns the first socket died only when the kernel tells it —
 * so the refusal is transient and retryable, not a failure. Bounded by a
 * deadline: a lock that never cleared would fail the test rather than hang it.
 */
async function chunkWhenSettled(
  id: string,
  offset: number,
  body: Buffer,
  deadlineMs = 4000,
): Promise<InjectResponse> {
  const until = Date.now() + deadlineMs;
  for (;;) {
    const res = await chunk(id, offset, body);
    if (res.statusCode !== 409) return res;
    expect(res.json(), 'a busy refusal is the closed-set conflict').toEqual({
      error: STATUS_CODES[409],
      code: 'conflict',
    });
    if (Date.now() >= until) return res;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('the append offset must equal the acknowledged prefix, on the wire', () => {
  it('refuses a complete correctly-hashed body claimed from a later offset with 409 and advances nothing', async () => {
    const body = Buffer.alloc(32, 0x61);
    const { uploadId } = (await create('wire-gap.bin', body.length)).json() as { uploadId: string };
    const before = await journalOf(uploadId);

    expectError(await chunk(uploadId, 16, body), 409, 'conflict');

    const after = await journalOf(uploadId);
    expect(after.received).toBe(before.received);
    expect(after.state).toBe(before.state);
    // The contiguous send still lands.
    expect((await chunk(uploadId, 0, body)).statusCode).toBe(200);
    expect((await journalOf(uploadId)).received).toBe(body.length);
  });
});

describe('early rejection on the body-bearing chunk route, over a real socket', () => {
  it('a declared length over the remaining allowance but under the ceiling is 413, closed, with no pipelined action', async () => {
    const { uploadId, chunkBytes } = (await create('early-remain.bin', 16)).json() as { uploadId: string; chunkBytes: number };
    const declared = 17; // > min(chunkBytes, 16) = 16, and far below the chunk ceiling
    expect(declared).toBeLessThan(chunkBytes);
    const origin = await listenLoopback(ctx.app);
    const payload = Buffer.alloc(declared, 0x62);
    const followOn = abortHead(origin, uploadId);

    const ex = await rawRequest(origin, {
      head: chunkHead(origin, uploadId, 0, { contentLength: String(declared) }, '0'.repeat(64)),
      payload,
      after: followOn,
    });

    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    // The unread body must never become a keep-alive/pipelined request.
    expect(ex.responses, 'unread bytes were parsed as a second request').toBe(1);
    expect((await journalOf(uploadId)).state, 'the pipelined follow-on executed').toBe('open');
    expect((await journalOf(uploadId)).received).toBe(0);
    expect(existsSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'early-remain.bin'))).toBe(false);
  });

  it('an unknown-length body that overruns the allowance answers a delivered 413 and changes nothing', async () => {
    const { uploadId } = (await create('early-chunked.bin', 16)).json() as { uploadId: string };
    const origin = await listenLoopback(ctx.app);
    const body = Buffer.alloc(40, 0x63); // 40 bytes for an allowance of 16

    const ex = await rawRequest(origin, {
      head: chunkHead(origin, uploadId, 0, { chunked: true }, sha(body)),
      payload: chunked(body),
    });

    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.responses, 'the rejected connection answered exactly once').toBe(1);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    expect(ex.receivedMs as number).toBeLessThan(3000);

    const journal = await journalOf(uploadId);
    expect(journal.received).toBe(0);
    expect(journal.state).toBe('open');
    expect(existsSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'early-chunked.bin'))).toBe(false);
    // The service is still healthy for the next, honest request.
    expect((await statusOf(uploadId)).statusCode).toBe(200);
  });

  it('a client that walks away mid-body leaves the journal untouched and the server serving', async () => {
    const { uploadId } = (await create('early-abort.bin', 64)).json() as { uploadId: string };
    const origin = await listenLoopback(ctx.app);
    const head = chunkHead(origin, uploadId, 0, { chunked: true }, '0'.repeat(64));
    const target = new URL(origin);

    await new Promise<void>((resolve) => {
      const socket = connect(Number(target.port), target.hostname);
      socket.on('connect', () => {
        socket.write(head);
        socket.write(`20\r\n${'a'.repeat(32)}\r\n`); // a third of the allowance, then gone
        setTimeout(() => { socket.destroy(); resolve(); }, 50);
      });
      socket.on('error', () => resolve());
    });

    const journal = await journalOf(uploadId);
    expect(journal.received).toBe(0);
    expect(journal.state).toBe('open');
    // One more request on the same server: nothing was left dangling. The
    // abandoned read may still be unwinding when this arrives — the kernel
    // tells the server the socket died on its own schedule — so the first
    // attempt may be refused the by-design transient `409 conflict` and is
    // retried until the upload is idle again. What must hold either way is
    // that the walk-away advanced nothing and the honest chunk lands once.
    const follow = await chunkWhenSettled(uploadId, 0, Buffer.alloc(64, 0x65));
    expect(follow.statusCode, follow.body).toBe(200);
    expect((await journalOf(uploadId)).received).toBe(64);
  });
});

describe('concurrent operations are single-flighted per upload', () => {
  it('a second chunk racing the first is refused 409, and the ledger advances exactly once', async () => {
    const body = Buffer.alloc(8, 0x47);
    const { uploadId } = (await create('race.bin', body.length)).json() as { uploadId: string };

    // Two simultaneous appends of the same offset. `#locked` admits one and refuses the
    // other with an immediate 409 (or, if the loser lands after the winner commits,
    // answers it as a verified replay). Either way nothing double-counts and no
    // conflicting loser is mistaken for success.
    const appended = await Promise.all([chunk(uploadId, 0, body), chunk(uploadId, 0, body)]);
    for (const r of appended) expect([200, 409], r.body).toContain(r.statusCode);
    expect(appended.some((r) => r.statusCode === 200), 'at least one chunk must land').toBe(true);
    for (const r of appended.filter((r) => r.statusCode === 409)) {
      expect(r.json()).toEqual({ error: STATUS_CODES[409], code: 'conflict' });
    }
    expect(((await statusOf(uploadId)).json() as { received: number }).received).toBe(8);

    // Two simultaneous finalizes of a complete upload: one commits, the other is either
    // refused (still busy) or answered with the same etag — and exactly one
    // file.uploaded row is written either way.
    const finalized = await Promise.all([finalize(uploadId), finalize(uploadId)]);
    for (const r of finalized) expect([200, 409], r.body).toContain(r.statusCode);
    const etags = finalized.filter((r) => r.statusCode === 200).map((r) => (r.json() as { etag: string }).etag);
    expect(etags.length, 'the winning finalize must answer an etag').toBeGreaterThanOrEqual(1);
    expect(new Set(etags).size, 'every successful finalize agrees on the validator').toBe(1);
    expect(readFileSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'race.bin')).equals(body)).toBe(true);

    const audit = await ctx.inject({ method: 'GET', url: ctx.url('/api/audit?limit=50'), cookies: cookieOf(account.cookie) });
    const uploaded = (audit.json() as { entries: { event: string; meta: Record<string, unknown> }[] }).entries
      .filter((e) => e.event === 'file.uploaded' && e.meta.path === 'race.bin');
    expect(uploaded.length, 'exactly one file.uploaded audit row').toBe(1);
  });
});

// ── every body-refusing path answers, closes, and leaks no oracle (P6b2g) ─────
//
// Finding 2: the job-specific bound must be judged only after a full session is
// admitted and ownership is resolved, so a 413-vs-404 difference can never be
// probed by a session that does not own the job; every path that refuses before
// consuming a body must answer a delivered JSON error (never a status-0 reset)
// and close the connection so the unread bytes cannot become a pipelined
// request — in this plugin or any other.

/** The full status view of an upload, for before/after equality. */
const viewOf = async (id: string): Promise<unknown> => (await statusOf(id)).json();

describe('every body-refusing path answers, closes, and leaks no oracle (P6b2g)', () => {
  it('an authorized owner over the job bound is refused 413 headers-only, before a body byte', async () => {
    // A job of 1 byte: a Content-Length of 2 fits the public chunk ceiling but
    // not this job's remaining allowance of 1 — the exact refusal that must be
    // reachable by the owner alone.
    const { uploadId } = (await create('bound-early.bin', 1)).json() as { uploadId: string };
    const before = await viewOf(uploadId);
    const origin = await listenLoopback(ctx.app);
    const head = chunkHeadFor(origin, {
      uploadId,
      offset: 0,
      framing: { contentLength: '2' },
      digest: sha(Buffer.from('ab')),
    });

    // Head only: the declared body is never sent, yet the reply must arrive —
    // the bound was judged without reading a byte of it.
    const ex = await rawExchange(origin, head);

    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.bytesWritten, 'no body byte was transmitted').toBe(Buffer.byteLength(head));
    expect(ex.responses, 'the refused connection answered exactly once').toBe(1);
    expect(ex.receivedMs, ex.raw).not.toBeNull();
    expect(ex.receivedMs as number).toBeLessThan(3000);
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    // The journal is untouched — even its deadline.
    expect(await viewOf(uploadId)).toEqual(before);
    expect(before).toMatchObject({ received: 0, state: 'open' });
  });

  it('another full session and an unknown id answer the same 404, byte for byte, with the bound as bait', async () => {
    // The same 1-byte job: a Content-Length of 2 would be a 413 for the owner.
    // If the bound were judged before ownership, the foreign session's answer
    // would differ from the unknown id's — an existence/size oracle. The owner
    // below proves the bait is real.
    const { uploadId } = (await create('scoping.bin', 1)).json() as { uploadId: string };
    const origin = await listenLoopback(ctx.app);
    const other = (await loginFully(ctx, account.secret)).cookie;
    const unknownId = randomBytes(16).toString('base64url');
    const body = Buffer.from('ab');
    const bait = { offset: 0, framing: { contentLength: '2' }, digest: sha(body) } as const;

    // The owner, same request, via inject: the bound refuses it.
    expectError(await chunk(uploadId, 0, body, { declared: '2' }), 413, 'too_large');

    // A different full session, on the real wire, with the body actually sent.
    const foreign = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId, ...bait, cookie: other }),
      payload: body,
    });
    // A well-formed id that exists nowhere, same request.
    const missing = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId: unknownId, ...bait }),
      payload: body,
    });

    expect(foreign.status, foreign.raw).toBe(404);
    expect(missing.status, missing.raw).toBe(404);
    expect(JSON.parse(foreign.body)).toEqual({ error: STATUS_CODES[404], code: 'not_found' });
    expect(foreign.body, 'another session’s 404 must be indistinguishable from a missing id’s').toBe(missing.body);
    for (const ex of [foreign, missing]) {
      expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
      expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
      expect(ex.responses, 'the refused connection answered exactly once').toBe(1);
    }
    // The real job advanced nothing.
    expect(await viewOf(uploadId)).toMatchObject({ received: 0, state: 'open' });
  });

  it('no session and a pre-session cookie are the same delivered 401, never a bound 413', async () => {
    const { uploadId } = (await create('auth-gate.bin', 1)).json() as { uploadId: string };
    const before = await viewOf(uploadId);
    const origin = await listenLoopback(ctx.app);
    const pre = ctx.cookieFrom(await postLogin(ctx));
    expect(pre, 'the password step must set a pre-session cookie').not.toBeNull();

    const headBare =
      `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
      `Host: ${new URL(origin).host}\r\n` +
      `Content-Type: application/octet-stream\r\n` +
      `Connection: close\r\n` +
      `Content-Length: 2\r\n` +
      `x-upload-sha256: ${sha(Buffer.from('ab'))}\r\n\r\n`;
    const csrf = rawCsrfOf(pre as string);
    const headPre =
      `PUT ${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk?offset=0`)} HTTP/1.1\r\n` +
      `Host: ${new URL(origin).host}\r\n` +
      `Cookie: ${SESSION_COOKIE}=${pre}; ${CSRF_COOKIE}=${csrf}\r\n` +
      `${CSRF_HEADER}: ${csrf}\r\n` +
      `Content-Type: application/octet-stream\r\n` +
      `Connection: close\r\n` +
      `Content-Length: 2\r\n` +
      `x-upload-sha256: ${sha(Buffer.from('ab'))}\r\n\r\n`;

    const bare = await rawExchange(origin, headBare);
    const partial = await rawExchange(origin, headPre);

    for (const ex of [bare, partial]) {
      expect(ex.status, ex.raw).toBe(401);
      expect(ex.receivedMs, 'the established auth answer is delivered, not reset').not.toBeNull();
      expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
      expect(ex.responses, 'the refused connection answered exactly once').toBe(1);
    }
    expect(JSON.parse(bare.body)).toEqual({ error: STATUS_CODES[401], code: 'unauthenticated' });
    expect(partial.body, 'a partial session answers exactly like no session').toBe(bare.body);
    // Neither refusal ever reached the job bound, so nothing was marked or moved.
    expect(await viewOf(uploadId)).toEqual(before);
    expect(before).toMatchObject({ received: 0, state: 'open' });
  });

  it('an oversized replay with a counted length answers 413 too_large — never conflict — and closes', async () => {
    // received = 8 (a chunk must carry the full allowance); a resend of offset 0
    // carrying 9 bytes claims to replay the recorded 8-byte chunk but carries
    // one more. The overflow must be a 413 with the connection closed, not a
    // 409 that would leave unread bytes to become a pipelined request.
    const { uploadId } = (await create('replay-cl.bin', 8)).json() as { uploadId: string };
    expect((await chunk(uploadId, 0, Buffer.alloc(8, 0x72))).statusCode).toBe(200);
    const before = await viewOf(uploadId);
    const origin = await listenLoopback(ctx.app);
    const body = Buffer.alloc(9, 0x72);

    const ex = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId, offset: 0, framing: { contentLength: '9' }, digest: sha(body) }),
      payload: body,
    });

    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    expect(ex.responses, 'the refused connection answered exactly once').toBe(1);
    expect(await viewOf(uploadId)).toEqual(before);
    expect(before).toMatchObject({ received: 8, state: 'open' });
  });

  it('an oversized replay under an unknown-length body answers 413 too_large — never conflict — and closes', async () => {
    // The same overflow without a Content-Length to judge early: a chunked
    // resend of 9 bytes over the recorded 8. The reader counts the overflow,
    // and the refusal still marks and closes the connection.
    const { uploadId } = (await create('replay-te.bin', 8)).json() as { uploadId: string };
    expect((await chunk(uploadId, 0, Buffer.alloc(8, 0x72))).statusCode).toBe(200);
    const before = await viewOf(uploadId);
    const origin = await listenLoopback(ctx.app);
    const body = Buffer.alloc(9, 0x72);

    const ex = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId, offset: 0, framing: { chunked: true }, digest: sha(body) }),
      payload: chunked(body),
    });

    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.raw.slice(0, ex.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);
    expect(ex.responses, 'the refused connection answered exactly once').toBe(1);
    expect(await viewOf(uploadId)).toEqual(before);
    expect(before).toMatchObject({ received: 8, state: 'open' });
  });

  it('a forward gap and a malformed digest refuse the unread body, each with its own code, and close', async () => {
    const { uploadId } = (await create('early-gap.bin', 32)).json() as { uploadId: string };
    const before = await viewOf(uploadId);
    const origin = await listenLoopback(ctx.app);

    // A gap: offset 8 is ahead of the acknowledged prefix 0. The body is here,
    // fully sent — and must never be read to decide.
    const gapBody = Buffer.alloc(16, 0x67);
    const gap = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId, offset: 8, framing: { contentLength: '16' }, digest: sha(gapBody) }),
      payload: gapBody,
    });
    expect(gap.status, gap.raw).toBe(409);
    expect(JSON.parse(gap.body)).toEqual({ error: STATUS_CODES[409], code: 'conflict' });
    expect(gap.raw.slice(0, gap.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(gap.closed, 'the rejected connection was not closed safely').toBe(true);
    expect(gap.responses, 'the refused connection answered exactly once').toBe(1);

    // A digest header that is not 64 hex characters: a 400, also before the
    // body is read, also closing the connection behind its unread bytes.
    const badBody = Buffer.alloc(16, 0x64);
    const bad = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId, offset: 0, framing: { contentLength: '16' }, digest: 'z'.repeat(64) }),
      payload: badBody,
    });
    expect(bad.status, bad.raw).toBe(400);
    expect(JSON.parse(bad.body)).toEqual({ error: STATUS_CODES[400], code: 'bad_request' });
    expect(bad.raw.slice(0, bad.raw.indexOf('\r\n\r\n'))).toMatch(/^connection:\s*close$/im);
    expect(bad.closed, 'the rejected connection was not closed safely').toBe(true);
    expect(bad.responses, 'the refused connection answered exactly once').toBe(1);

    expect(await viewOf(uploadId)).toEqual(before);
    expect(before).toMatchObject({ received: 0, state: 'open' });
  });

  it('a refused body executes neither a pipelined follow-on nor another plugin’s mutation, and the server keeps serving', async () => {
    const { uploadId } = (await create('pipeline.bin', 1)).json() as { uploadId: string };
    const before = await viewOf(uploadId);
    const origin = await listenLoopback(ctx.app);
    const body = Buffer.from('ab');

    // One segment: the refused chunk (Content-Length 2 over the allowance of
    // 1), its body, a same-plugin abort, and a real other-plugin mutation.
    const ex = await rawRequest(origin, {
      head: chunkHeadFor(origin, { uploadId, offset: 0, framing: { contentLength: '2' }, digest: sha(body) }),
      payload: body,
      after: abortHead(origin, uploadId) + projectPostHead(origin, 'pipeline-ghost'),
    });

    expect(ex.status, ex.raw).toBe(413);
    expect(JSON.parse(ex.body)).toEqual({ error: STATUS_CODES[413], code: 'too_large' });
    expect(ex.responses, 'unread bytes were executed as another request').toBe(1);
    expect(ex.closed, 'the rejected connection was not closed safely').toBe(true);

    // Same plugin: the upload was not aborted.
    expect(await viewOf(uploadId)).toEqual(before);
    // Other plugin: the project was not created.
    const list = await run('GET', ctx.url('/api/projects'));
    const slugs = (list.json() as { projects: ProjectDto[] }).projects.map((p) => p.slug);
    expect(slugs, 'the pipelined project create executed').not.toContain('pipeline-ghost');
    const audit = await run('GET', ctx.url('/api/audit?limit=50'));
    const uploaded = (audit.json() as { entries: { event: string; meta: Record<string, unknown> }[] }).entries
      .filter((e) => e.event === 'file.uploaded' && e.meta.path === 'pipeline.bin');
    expect(uploaded.length, 'no upload was committed by the refused pipeline').toBe(0);

    // A fresh connection is served normally: the guard lives on the refused
    // connection, not on the server.
    const probe = await rawExchange(origin, getHead(origin, '/api/projects'));
    expect(probe.status, probe.raw).toBe(200);
  });
});

// ── a disconnect before the service reader starts (P6b2h) ────────────────────
//
// Residual 1 over the real wire: the terminal events of a request body can be
// emitted *before* `readBoundedChunk` ever attaches — a listener added after
// `close`/`aborted` will never be called — and a reader that waits for them
// anyway waits forever, holding the per-upload guard with it. The hold seam
// below is what makes that window deterministic: the service parks inside the
// guard, immediately before the reader attaches, and only then does the client
// disappear. The seam is taken and cleared around this one request.

describe('a disconnect before the service reader starts (P6b2h)', () => {
  it('settles without a permanent busy lock or pending handler, advances nothing, and the server keeps serving', async () => {
    const mod = (await import('../../src/server/services/uploads.service.js')) as {
      holdBodyReadsForTest?: (hold: (() => Promise<void>) | undefined) => void;
    };
    const hold = mod.holdBodyReadsForTest;
    expect(typeof hold, 'the deterministic pre-read hold is what makes this window reachable').toBe('function');
    if (hold === undefined) throw new Error('the pre-read hold seam is missing');
    const setHold = hold;

    const body = Buffer.alloc(64, 0x68);
    const { uploadId } = (await create('disconnect-before-read.bin', body.length)).json() as { uploadId: string };
    const origin = await listenLoopback(ctx.app);
    const target = new URL(origin);

    let release: (() => void) | undefined;
    let reachedHold = false;
    setHold(() => {
      reachedHold = true;
      return new Promise<void>((resolve) => {
        release = resolve;
      });
    });
    try {
      const socket = connect(Number(target.port), target.hostname);
      socket.on('error', () => {
        /* the client vanishing is the point of this test */
      });
      await new Promise<void>((resolve) => socket.on('connect', () => resolve()));
      socket.write(chunkHead(origin, uploadId, 0, { chunked: true }, sha(body)));
      socket.write(`20\r\n${body.subarray(0, 32).toString('latin1')}\r\n`); // a third of the chunk

      const deadline = Date.now() + 4000;
      while (!reachedHold && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      expect(reachedHold, 'the service must reach the pre-read hold').toBe(true);

      // The client is gone before a single body byte was read by the service.
      socket.destroy();
      await new Promise((r) => setTimeout(r, 100)); // let the close reach the server
      release?.(); // the hold was reached above, so this always resolves the reader
    } finally {
      setHold(undefined);
      release?.();
    }

    // The abandoned request advanced nothing: no acknowledged prefix, no file.
    expect((await journalOf(uploadId)).received, 'no chunk was acknowledged').toBe(0);
    expect(existsSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'disconnect-before-read.bin'))).toBe(false);

    // And it left nothing behind: the per-upload guard was released, so a
    // follow-on request is not refused forever. A guard that never cleared would
    // answer 409 until this bounded retry gave up.
    const follow = await chunkWhenSettled(uploadId, 0, body, 4000);
    expect(follow.statusCode, follow.body).toBe(200);
    expect((await journalOf(uploadId)).received).toBe(body.length);

    const done = await finalize(uploadId);
    expect(done.statusCode, done.body).toBe(200);
    expect(existsSync(join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'disconnect-before-read.bin'))).toBe(true);

    // Exactly one commit, from the follow-on request and from nothing else.
    const audit = await ctx.inject({
      method: 'GET',
      url: ctx.url('/api/audit?limit=50'),
      cookies: cookieOf(account.cookie),
    });
    const uploaded = (audit.json() as { entries: { event: string; meta: Record<string, unknown> }[] }).entries
      .filter((e) => e.event === 'file.uploaded' && e.meta.path === 'disconnect-before-read.bin');
    expect(uploaded.length, 'exactly one file.uploaded row').toBe(1);
  });
});
