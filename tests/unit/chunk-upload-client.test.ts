import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {} from '../../src/client/global.js';
import {
  ApiError,
  NetworkError,
  abortUpload,
  setApiHandlers,
  uploadFileInChunks,
} from '../../src/client/lib/api.js';
import {
  MAX_ATTEMPTS,
  MAX_STATUS_PROBES,
  UPLOAD_ERROR_KEYS,
  UploadAmbiguousError,
  UploadContractError,
  UploadDeadlineError,
  UploadPauseGate,
  UploadRateLimited,
  UploadRedirectError,
  UploadStalledError,
  UploadUnrecoverableError,
  allUploadErrorKeysPresent,
  chunkLength,
  isAbortError,
  isRetryableUploadFailure,
  newChunkUploadJob,
  parseUploadCommit,
  parseUploadView,
  progressFraction,
  sentWithinChunk,
  uploadErrorKeyOf,
  type ChunkUploadJob,
  type UploadProgress,
} from '../../src/client/lib/upload-state.js';
import { errorKeyOf } from '../../src/client/lib/files.js';
import { en } from '../../src/client/i18n/en.js';
import fa from '../../src/client/i18n/fa.js';

/**
 * The chunked upload, driven from Node: one `File`, a scripted journal and a fake
 * `XMLHttpRequest`.
 *
 * The rules under test are the ones only a fast clock can show. `lib/api.ts` promises three
 * budgets and no deadline over the whole upload — a body that keeps moving for minutes must
 * still be progress rather than a stall, while a body that stops for thirty seconds must be
 * one. It promises that a reply nobody can account for is *asked about* rather than guessed,
 * that every attempt is bounded, and that a percentage can only ever be the durable prefix
 * plus the chunk currently on the wire. Those are timing and accounting claims, so this file
 * fakes the clock: `settle` advances it a second at a time until the job settles, and no test
 * here sleeps for real.
 *
 * What it does not see: React. Two workers, a disabled picker and "refresh only for a
 * committed success" are source assertions in `tests/integration/m23-ui.test.ts`.
 */

const BASE = '/panel';
/** The fake document's origin: chunk URLs are absolute the way a browser makes them. */
const ORIGIN = 'http://panel.test';
const CSRF_NAME = 'panel_csrf';
const CSRF_VALUE = 'csrf-token-from-the-cookie';
const UUID = '11111111-2222-4333-8444-555555555555';
/** `UploadsService.isValidId`:22 URL-safe characters. */
const UPLOAD_ID = 'abcdefghijklmnopqrstuw';
/** A fixed identity, so every create attempt of a job can be compared byte for byte. */
const REQUEST_ID = 'fixed-request-id-0001';
const ETag = '"sha256-0123456789abcdef"';

/** The fake clock's own step: coarse enough to be fast, fine enough to keep waits honest. */
const STEP_MS = 1_000;
/** 1,600 s of fake time — past the 300 s response wait, with room for retries behind it. */
const MAX_STEPS = 1_600;

// ── The journal this client is talking to ────────────────────────────────────

interface Server {
  bytes: number;
  chunkBytes: number;
  received: number;
  state: 'open' | 'finalizing' | 'committed' | 'aborted' | 'expired';
  etag: string;
  /** Set when the journal cannot prove an outcome — the answer `reconcile` refuses to act on. */
  recovery?: 'unknown';
  creates: number;
  statuses: number;
  finalizes: number;
  aborts: number;
  create: (server: Server) => Response;
  status: (server: Server) => Response;
  finalize: (server: Server) => Response;
  abort: (server: Server) => Response;
}

let srv: Server;

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** One journal view, the way every route writes one: no `uploadId` outside a create, and no
 * `etag` until there is a commit to name. */
const view = (server: Server, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  received: server.received,
  bytes: server.bytes,
  maxBytes: 10 * 1024 * 1024,
  chunkBytes: server.chunkBytes,
  state: server.state,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  ...(server.state === 'committed' ? { etag: server.etag } : {}),
  ...(server.recovery === undefined ? {} : { recovery: server.recovery }),
  ...extra,
});

function resetServer(bytes: number, chunkBytes = 1024): void {
  srv = {
    bytes,
    chunkBytes,
    received: 0,
    state: 'open',
    etag: ETag,
    creates: 0,
    statuses: 0,
    finalizes: 0,
    aborts: 0,
    create: (server) => {
      server.creates += 1;
      return json(server.creates === 1 ? 201 : 200, view(server, { uploadId: UPLOAD_ID }));
    },
    status: (server) => {
      server.statuses += 1;
      return json(200, view(server));
    },
    finalize: (server) => {
      server.finalizes += 1;
      if (server.received !== server.bytes) return json(409, { error: 'Conflict', code: 'conflict' });
      server.state = 'committed';
      return json(200, { etag: server.etag, bytes: server.bytes }, { etag: server.etag });
    },
    abort: (server) => {
      server.aborts += 1;
      server.state = 'aborted';
      return json(200, view(server));
    },
  };
}

// ── The wire: `fetch` for control calls, a fake XHR for chunk bodies ─────────

interface WireCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body?: string;
  /** The fake clock, when the call was made. */
  readonly at: number;
}

interface ChunkCall extends Omit<WireCall, 'body'> {
  readonly body: ArrayBuffer;
}

let wire: WireCall[] = [];
let chunkCalls: ChunkCall[] = [];
let unexpected: WireCall[] = [];
let planErrors: unknown[] = [];

const offsetOf = (url: string): number =>
  Number(new URL(url, 'http://panel.test').searchParams.get('offset'));

type Listener = (event: unknown) => void;

/** The two surfaces an `XMLHttpRequest` exposes, with only the parts this transport uses. */
class Emitter {
  #listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    const set = this.#listeners.get(type) ?? new Set<Listener>();
    set.add(listener);
    this.#listeners.set(type, set);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.#listeners.get(type)?.delete(listener);
  }

  emit(type: string, event: unknown = {}): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener(event);
  }
}

type ChunkPlan = (xhr: FakeXhr, call: ChunkCall) => void | Promise<void>;

let chunkPlans: ChunkPlan[] = [];

class FakeXhr extends Emitter {
  static readonly instances: FakeXhr[] = [];

  constructor() {
    super();
    FakeXhr.instances.push(this);
  }

  readonly upload = new Emitter();
  status = 0;
  responseText = '';
  responseURL = '';
  method = '';
  url = '';
  requestHeaders: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  body: ArrayBuffer | null = null;
  aborted = false;

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }

  setRequestHeader(name: string, value: string): void {
    this.requestHeaders[name.toLowerCase()] = value;
  }

  getResponseHeader(name: string): string | null {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }

  send(body: ArrayBuffer): void {
    this.body = body;
    const call: ChunkCall = {
      url: this.url,
      method: this.method,
      headers: { ...this.requestHeaders },
      body,
      at: Date.now(),
    };
    chunkCalls.push(call);
    const plan = chunkPlans.shift() ?? applyChunk;
    void Promise.resolve()
      .then(() => plan(this, call))
      .catch((error: unknown) => planErrors.push(error));
  }

  abort(): void {
    this.aborted = true;
    this.emit('abort', {});
  }

  /** Payload progress, exactly as `xhr.upload` reports it. */
  progress(loaded: number): void {
    this.upload.emit('progress', { loaded, lengthComputable: true, total: loaded });
  }

  /** The body has been handed over: payload inactivity stops being the question. */
  bodySent(): void {
    this.upload.emit('load', {});
  }

  /** The answer, from the address it was asked for unless the test says otherwise. */
  answer(status: number, body: unknown, opts: { responseURL?: string; retryAfter?: string } = {}): void {
    this.status = status;
    this.responseText = typeof body === 'string' ? body : JSON.stringify(body);
    this.responseURL = opts.responseURL ?? this.url;
    if (opts.retryAfter !== undefined) this.responseHeaders['retry-after'] = opts.retryAfter;
    this.bodySent();
    this.emit('load', {});
  }
}

/** What the ordinary chunk does: append at the offset that was asked for, and say how far it got. */
const applyChunk: ChunkPlan = (xhr, call) => {
  const offset = offsetOf(call.url);
  const length = call.body.byteLength;
  if (srv.state === 'open' && offset === srv.received) {
    srv.received = Math.min(srv.received + length, srv.bytes);
  }
  xhr.answer(200, view(srv));
};

/** A chunk answered by status alone — the closed set `lib/files.ts` already maps. */
const refuse =
  (status: number, body: unknown, opts: { retryAfter?: string } = {}): ChunkPlan =>
  (xhr) =>
    xhr.answer(status, body, opts);

/** A body that is on the wire and never answered: the response wait, not a stall. */
const swallowed: ChunkPlan = (xhr, call) => {
  const offset = offsetOf(call.url);
  const length = call.body.byteLength;
  if (srv.state === 'open' && offset === srv.received) {
    srv.received = Math.min(srv.received + length, srv.bytes);
  }
  xhr.progress(length);
  xhr.bodySent();
};

/** A body that stops dead: no payload event ever arrives, so the inactivity clock runs out. */
const neverAnswers: ChunkPlan = () => {
  /* nothing at all — that is the whole behaviour */
};

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

const globals = globalThis as unknown as {
  window?: unknown;
  document?: unknown;
  fetch?: unknown;
  XMLHttpRequest?: unknown;
  location?: unknown;
};
const originalFetch = globalThis.fetch;

function install(): void {
  globals.window = { __BASE__: BASE, __CSRF_COOKIE__: CSRF_NAME };
  globals.document = { cookie: `${CSRF_NAME}=${CSRF_VALUE}` };
  // A document origin, because a browser always has one: `absoluteUrl` and the responseURL
  // check are written for the browser's absolute URLs, and testing them against a relative
  // path would be testing a shape no browser ever produces.
  globals.location = { origin: ORIGIN };
  globals.XMLHttpRequest = FakeXhr;
  globals.fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = String(init?.method ?? 'GET');
    const raw = (init?.headers ?? {}) as Record<string, string>;
    // Header names lowercased on the way in: `fetch` keeps whatever case the caller used and
    // `setRequestHeader` does not, and a test that compared both would compare casing.
    const headers = Object.fromEntries(
      Object.entries(raw).map(([name, value]) => [name.toLowerCase(), value]),
    ) as Record<string, string>;
    const call: WireCall = {
      url,
      method,
      headers,
      ...(typeof init?.body === 'string' ? { body: init.body } : {}),
      at: Date.now(),
    };
    wire.push(call);
    const path = url.startsWith(BASE) ? url.slice(BASE.length) : url;
    const project = `/api/projects/${UUID}/uploads`;
    if (method === 'POST' && path === project) return srv.create(srv);
    if (method === 'GET' && path.startsWith(`${project}/`) && !path.includes('/finalize') && !path.includes('/abort')) {
      return srv.status(srv);
    }
    if (method === 'POST' && path === `${project}/${UPLOAD_ID}/finalize`) return srv.finalize(srv);
    if (method === 'POST' && path === `${project}/${UPLOAD_ID}/abort`) return srv.abort(srv);
    // Anything this client should not have sent: recorded, and answered with a refusal that
    // cannot be retried away, so the test fails on `unexpected` rather than on a hang.
    unexpected.push(call);
    return json(400, { error: 'Bad Request', code: 'bad_request' });
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  wire = [];
  chunkCalls = [];
  unexpected = [];
  planErrors = [];
  chunkPlans = [];
  FakeXhr.instances.length = 0;
  install();
  resetServer(2500);
});

afterEach(() => {
  setApiHandlers({});
  // Two invariants every test inherits: nothing outside the uploads routes was called, and no
  // scripted chunk misbehaved. A passing assertion inside a passing test proves less than
  // this does about the calls the test never looked at.
  expect(unexpected).toEqual([]);
  expect(planErrors).toEqual([]);
  vi.useRealTimers();
  delete globals.window;
  delete globals.document;
  delete globals.XMLHttpRequest;
  delete globals.location;
  globals.fetch = originalFetch;
});

// ── Driving one job to a verdict ─────────────────────────────────────────────

type Outcome<T> =
  | { settled: false }
  | { settled: true; ok: true; value: T }
  | { settled: true; ok: false; error: unknown };

/**
 * Advances the fake clock until every promise settles.
 *
 * Several jobs are driven by **one** loop on purpose: two loops each advancing the clock
 * would double its speed, and every timing claim in this file — a2-second `Retry-After`,
 * a shared gate held for five — is a claim about that one clock.
 */
async function driveAll<T>(promises: Promise<T>[]): Promise<Outcome<T>[]> {
  const states = promises.map(() => ({
    done: false,
    ok: false,
    value: undefined as T | undefined,
    error: undefined as unknown,
  }));
  promises.forEach((promise, index) => {
    void promise.then(
      (value) => {
        states[index]!.done = true;
        states[index]!.ok = true;
        states[index]!.value = value;
      },
      (error: unknown) => {
        states[index]!.done = true;
        states[index]!.error = error;
      },
    );
  });
  for (let step = 0; step < MAX_STEPS && states.some((state) => !state.done); step += 1) {
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(STEP_MS);
  }
  return states.map((state) =>
    state.done
      ? state.ok
        ? { settled: true, ok: true, value: state.value as T }
        : { settled: true, ok: false, error: state.error }
      : { settled: false },
  );
}

/** Runs one job to completion on the fake clock; a job that never settles fails the test. */
async function complete<T>(promise: Promise<T>): Promise<T> {
  const [outcome] = await driveAll([promise]);
  if (!outcome!.settled) throw new Error('the upload never settled on the fake clock');
  if (!outcome!.ok) throw outcome!.error;
  return outcome!.value;
}

/** Runs one job to its refusal on the fake clock; a job that resolves fails the test. */
async function rejected(promise: Promise<unknown>): Promise<unknown> {
  const [outcome] = await driveAll([promise]);
  if (!outcome!.settled) throw new Error('the upload never settled on the fake clock');
  if (outcome!.ok) throw new Error('expected the upload to refuse, but it resolved');
  return outcome!.error;
}

function newJob(file: Blob, path = 'uploads/پرونده.bin'): ChunkUploadJob {
  return newChunkUploadJob({ uuid: UUID, path, file, requestId: REQUEST_ID });
}

/** Deterministic content, so a chunk's digest can be computed independently of the client. */
function contentOf(size: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(size);
  for (let index = 0; index < size; index += 1) bytes[index] = (index * 31 + 7) % 256;
  return bytes;
}

/** The same digest node's own crypto computes — never the client's helper. */
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const offsets = (): number[] => chunkCalls.map((call) => offsetOf(call.url));

describe('one picked file, from the picker to a committed row', () => {
  it('opens one job, appends every advertised slice and commits — never the single-shot PUT', async () => {
    const content = contentOf(2500);
    resetServer(content.length, 1024);
    const events: UploadProgress[] = [];

    const commit = await complete(
      uploadFileInChunks(newJob(new Blob([content])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });

    // ── The create: one job, one identity, the folder the picker is looking at ──
    expect(wire).toHaveLength(2);
    const create = wire[0]!;
    expect(create.method).toBe('POST');
    expect(create.url).toBe(`${BASE}/api/projects/${UUID}/uploads`);
    expect(JSON.parse(create.body!)).toEqual({
      path: 'uploads/پرونده.bin',
      bytes: 2500,
      requestId: REQUEST_ID,
    });
    expect(create.headers['x-csrf-token']).toBe(CSRF_VALUE);
    expect(create.headers['content-type']).toBe('application/json');

    // ── The chunks: the advertised slices, in order, each one its own digest ────
    expect(offsets()).toEqual([0, 1024, 2048]);
    expect(chunkCalls.map((call) => call.body.byteLength)).toEqual([1024, 1024, 452]);
    for (const call of chunkCalls) {
      expect(call.method).toBe('PUT');
      expect(call.url).toBe(
        `${ORIGIN}${BASE}/api/projects/${UUID}/uploads/${UPLOAD_ID}/chunk?offset=${offsetOf(call.url)}`,
      );
      expect(call.headers['content-type']).toBe('application/octet-stream');
      expect(call.headers['accept']).toBe('application/json');
      // Read fresh for every chunk: a step-up between two chunks must not send a stale token.
      expect(call.headers['x-csrf-token']).toBe(CSRF_VALUE);
      const offset = offsetOf(call.url);
      const expected = sha256(content.subarray(offset, offset + call.body.byteLength));
      expect(call.headers['x-upload-sha256']).toBe(expected);
      expect(call.body.byteLength).toBeLessThanOrEqual(srv.chunkBytes);
    }

    // ── The commit, and the route the picker never touches ─────────────────────
    const finalize = wire[1]!;
    expect(finalize.method).toBe('POST');
    expect(finalize.url).toBe(`${BASE}/api/projects/${UUID}/uploads/${UPLOAD_ID}/finalize`);
    expect(finalize.body).toBe('{}');
    expect(wire.filter((call) => call.url.includes('/files?path='))).toEqual([]);
    expect(srv.finalizes).toBe(1);
    expect(srv.aborts).toBe(0);

    const phases = events.map((event) => event.phase);
    expect(phases[0]).toBe('preparing');
    expect(phases.at(-1)).toBe('done');
    expect(phases).toContain('uploading');
    expect(phases).toContain('finalizing');
    expect(events.at(-1)).toEqual({
      totalBytes: 2500,
      acknowledgedBytes: 2500,
      sentBytes: 2500,
      phase: 'done',
    });
  });

  it('adopts the prefix a replayed create already holds, and starts from it', async () => {
    const content = contentOf(2500);
    resetServer(content.length, 1024);
    // The exact idempotent replay: same key, same metadata, and a journal that already holds
    // a chunk — a client that restarted at zero would write the file twice.
    srv.create = (server) => {
      server.creates += 1;
      server.received = 1024;
      return json(200, view(server, { uploadId: UPLOAD_ID }));
    };

    const commit = await complete(uploadFileInChunks(newJob(new Blob([content]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(srv.creates).toBe(1);
    expect(offsets()).toEqual([1024, 2048]);
    expect(srv.received).toBe(2500);
  });

  it('commits a zero-byte file with no chunk at all', async () => {
    resetServer(0);
    const events: UploadProgress[] = [];

    const commit = await complete(
      uploadFileInChunks(newJob(new Blob([])), { onProgress: (progress) => events.push(progress) }),
    );

    expect(commit).toEqual({ etag: ETag, bytes: 0 });
    // A real upload that happens to hold no bytes: create, then commit, and a bar that reads
    // 0/0 without ever printing NaN on either screen.
    expect(chunkCalls).toEqual([]);
    expect(srv.creates).toBe(1);
    expect(srv.finalizes).toBe(1);
    expect(events.map((event) => event.phase)).toEqual(['preparing', 'finalizing', 'done']);
    expect(progressFraction(0, 0)).toBe(0);
    expect(progressFraction(0, 1)).toBe(0);
    expect(progressFraction(1, 0)).toBe(1);
    expect(chunkLength(0, 0, 1024)).toBe(0);
  });

  it('publishes one figure set a retry cannot inflate', async () => {
    const content = contentOf(2500);
    resetServer(content.length, 1024);
    const events: UploadProgress[] = [];
    // The second chunk is refused once, so the row goes back to "retrying" with the prefix it
    // has actually been acknowledged — and must not claim the bytes it is about to re-send.
    chunkPlans = [applyChunk, refuse(503, { error: 'Internal', code: 'server_error' })];

    await complete(
      uploadFileInChunks(newJob(new Blob([content])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    expect(chunkCalls).toHaveLength(4);
    expect(events.length).toBeGreaterThan(4);
    const totals = new Set(events.map((event) => event.totalBytes));
    expect([...totals]).toEqual([2500]);
    for (const event of events) {
      expect(event.sentBytes).toBeLessThanOrEqual(event.totalBytes);
      expect(event.sentBytes).toBeGreaterThanOrEqual(event.acknowledgedBytes);
      expect(event.acknowledgedBytes).toBeGreaterThanOrEqual(0);
    }
    const prefixes = events.map((event) => event.acknowledgedBytes);
    for (let index = 1; index < prefixes.length; index += 1) {
      expect(prefixes[index]!).toBeGreaterThanOrEqual(prefixes[index - 1]!);
    }
    const retry = events.find((event) => event.phase === 'retrying');
    expect(retry).toBeDefined();
    expect(retry!.sentBytes).toBe(retry!.acknowledgedBytes);
    expect(events.at(-1)).toEqual({
      totalBytes: 2500,
      acknowledgedBytes: 2500,
      sentBytes: 2500,
      phase: 'done',
    });
    // The clamps the row draws from, so a malformed progress event cannot outrun the chunk.
    expect(sentWithinChunk(1024, 4096, 1024)).toBe(2048);
    expect(sentWithinChunk(1024, -1, 1024)).toBe(1024);
    expect(sentWithinChunk(1024, Number.NaN, 1024)).toBe(1024);
    expect(progressFraction(3, 4)).toBe(0.75);
    expect(progressFraction(9, 4)).toBe(1);
  });
});

/** The control calls, in the order they went out. */
const creates = (): WireCall[] => wire.filter((call) => call.method === 'POST' && call.url.endsWith('/uploads'));
const statusCalls = (): WireCall[] => wire.filter((call) => call.method === 'GET');
const finalizes = (): WireCall[] => wire.filter((call) => call.url.endsWith('/finalize'));

describe('retries — bounded, shared, and never past the server’s own wait', () => {
  it('reuses one requestId for every create attempt, so a lost reply cannot open a second job', async () => {
    resetServer(2500, 1024);
    srv.create = (server) => {
      server.creates += 1;
      if (server.creates <= 2) return json(500, { error: 'Internal', code: 'server_error' });
      return json(201, view(server, { uploadId: UPLOAD_ID }));
    };

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    const bodies = creates().map((call) => JSON.parse(call.body!));
    expect(bodies).toHaveLength(3);
    for (const body of bodies) {
      expect(body).toEqual({ path: 'uploads/پرونده.bin', bytes: 2500, requestId: REQUEST_ID });
    }
    expect(offsets()).toEqual([0, 1024, 2048]);
    expect(finalizes()).toHaveLength(1);
  });

  it('stops create at the attempt ceiling, with no chunk and no commit behind it', async () => {
    resetServer(2500, 1024);
    srv.create = () => json(500, { error: 'Internal', code: 'server_error' });

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(500);
    expect(creates()).toHaveLength(MAX_ATTEMPTS);
    expect(chunkCalls).toEqual([]);
    expect(finalizes()).toEqual([]);
    expect(srv.aborts).toBe(0);
  });

  it('does not spend an attempt on a refusal the second request would receive again', async () => {
    resetServer(2500, 1024);
    srv.create = () => json(409, { error: 'Conflict', code: 'conflict' });

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect((error as ApiError).code).toBe('conflict');
    expect(creates()).toHaveLength(1);
    expect(chunkCalls).toEqual([]);
    // The closed list, as the driver reads it: 4xx that will not change, and 5xx that might.
    expect(isRetryableUploadFailure(new ApiError(409, 'conflict'))).toBe(false);
    expect(isRetryableUploadFailure(new ApiError(413, 'too_large'))).toBe(false);
    expect(isRetryableUploadFailure(new ApiError(400, 'invalid_path'))).toBe(false);
    expect(isRetryableUploadFailure(new ApiError(404, 'not_found'))).toBe(false);
    expect(isRetryableUploadFailure(new ApiError(403, 'forbidden'))).toBe(false);
    expect(isRetryableUploadFailure(new ApiError(408, 'bad_request'))).toBe(true);
    expect(isRetryableUploadFailure(new ApiError(429, 'rate_limited'))).toBe(true);
    expect(isRetryableUploadFailure(new ApiError(503, 'server_error'))).toBe(true);
    expect(isRetryableUploadFailure(new NetworkError())).toBe(true);
    expect(isRetryableUploadFailure(new UploadContractError('view'))).toBe(false);
    expect(isRetryableUploadFailure(new UploadUnrecoverableError('inconsistent'))).toBe(false);
  });

  it('gives a failing chunk exactly the attempt ceiling, and not one request more', async () => {
    resetServer(2500, 1024);
    chunkPlans = [
      refuse(503, { error: 'Internal', code: 'server_error' }),
      refuse(503, { error: 'Internal', code: 'server_error' }),
      refuse(503, { error: 'Internal', code: 'server_error' }),
    ];

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(503);
    expect(chunkCalls).toHaveLength(MAX_ATTEMPTS);
    expect(offsets()).toEqual([0, 0, 0]);
    // The same bytes, retransmitted: a retry resends one chunk, never a whole file.
    expect(chunkCalls[1]!.headers['x-upload-sha256']).toBe(chunkCalls[0]!.headers['x-upload-sha256']);
    expect(finalizes()).toEqual([]);
    expect(srv.received).toBe(0);
  });

  it('waits out the server’s own Retry-After instead of the ladder’s first rung', async () => {
    resetServer(2500, 1024);
    chunkPlans = [
      refuse(429, { error: 'Too many', code: 'rate_limited' }, { retryAfter: '2' }),
      applyChunk,
    ];

    await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(chunkCalls.length).toBeGreaterThanOrEqual(3);
    const first = chunkCalls[0]!.at;
    const second = chunkCalls[1]!.at;
    // Two seconds of clock, not the250 ms rung the ladder would have chosen alone.
    expect(second - first).toBeGreaterThanOrEqual(2_000);
    expect(second - first).toBeLessThan(5_000);
  });

  it('stops and says how long the server asked for when the wait is a decision', async () => {
    resetServer(2500, 1024);
    chunkPlans = [
      refuse(429, { error: 'Too many', code: 'rate_limited' }, { retryAfter: '120' }),
    ];

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadRateLimited);
    expect((error as UploadRateLimited).retryAfterSeconds).toBe(120);
    // One request: truncating the header and going early would spend the attempt on a bucket
    // that is still empty.
    expect(chunkCalls).toHaveLength(1);
    const key = uploadErrorKeyOf(error);
    if (key === null) throw new Error('the refusal had no key of its own');
    expect(key).toBe('error.rateLimited');
    expect(en[key]).toBeTruthy();
    expect(fa[key]).toBeTruthy();
    expect(fa[key]).not.toBe(en[key]);
  });

  it('holds one gate for both workers, so the slower of the two is the batch’s wait', async () => {
    resetServer(2500, 1024);
    const gate = new UploadPauseGate();
    let attempt = 0;
    srv.create = (server) => {
      attempt += 1;
      // Row A is rate limited for five seconds; row B fails with a plain500, whose own rung
      // is250 ms — B must wait out A's five seconds anyway, because the batch has one clock.
      if (attempt === 1) {
        return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '5' });
      }
      if (attempt === 2) return json(500, { error: 'Internal', code: 'server_error' });
      if (attempt === 4) return json(409, { error: 'Conflict', code: 'conflict' });
      return json(201, view(server, { uploadId: UPLOAD_ID }));
    };

    const first = uploadFileInChunks(newJob(new Blob([contentOf(2500)]), 'uploads/a.bin'), { gate });
    // Row A is taken to its backoff before row B is started at all, so the deadline this test
    // reads is the one A moved — the ordering, not the race, is the thing under test.
    for (let tick = 0; tick < 60 && gate.remaining() === 0; tick += 1) await Promise.resolve();
    expect(gate.remaining()).toBeGreaterThanOrEqual(5_000);
    const second = uploadFileInChunks(newJob(new Blob([contentOf(2500)]), 'uploads/b.bin'), { gate });
    const outcomes = await driveAll([first, second]);
    const a = outcomes[0];
    const b = outcomes[1];
    if (a?.settled !== true || a.ok !== true) throw new Error('the rate-limited row did not finish');
    if (b?.settled !== true || b.ok === true) throw new Error('the second row was not refused');
    expect(a.value).toEqual({ etag: ETag, bytes: 2500 });
    expect(b.error).toBeInstanceOf(ApiError);
    expect((b.error as ApiError).status).toBe(409);

    const times = creates().map((call) => call.at);
    expect(times).toHaveLength(4);
    const opened = times[0]!;
    // A's own wait: five seconds, from the header rather than from the ladder.
    expect(times[2]! - opened).toBeGreaterThanOrEqual(5_000);
    // B's retry is held to the same deadline although its own rung is a quarter of a second.
    expect(times[3]! - opened).toBeGreaterThanOrEqual(5_000);
    expect(times[3]! - opened).toBeLessThan(10_000);
  });
});

/** A body that keeps producing payload for minutes — progress, by the rule the budget states. */
const trickle: ChunkPlan = async (xhr, call) => {
  const length = call.body.byteLength;
  const step = Math.max(1, Math.floor(length / 6));
  for (let loaded = step; ; loaded += step) {
    const capped = Math.min(loaded, length);
    xhr.progress(capped);
    if (capped >= length) break;
    await sleep(10_000);
  }
  applyChunk(xhr, call);
};

/** Half a body on the wire and then the socket gone: the journal holds the bytes, the reply never comes. */
const droppedConnection: ChunkPlan = (xhr, call) => {
  const offset = offsetOf(call.url);
  const length = call.body.byteLength;
  if (srv.state === 'open' && offset === srv.received) {
    srv.received = Math.min(srv.received + length, srv.bytes);
  }
  xhr.progress(Math.floor(length / 2));
  xhr.emit('error', {});
};

/** A `200` that claims nothing: the journal did not move, so neither may the offset. */
const answersWithoutApplying: ChunkPlan = (xhr) => {
  xhr.progress(1);
  xhr.answer(200, view(srv));
};

describe('three clocks: inactivity, the reply wait, and no deadline at all', () => {
  it('aborts a body that stopped, asks the journal, and re-sends the same bytes once', async () => {
    resetServer(2500, 1024);
    chunkPlans = [neverAnswers];
    const events: UploadProgress[] = [];
    const started = Date.now();

    const commit = await complete(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    // The inactivity budget is what fired: a full thirty seconds, not a shorter guess.
    expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
    expect(FakeXhr.instances[0]!.aborted).toBe(true);
    expect(events.map((event) => event.phase)).toContain('stalled');
    expect(events.map((event) => event.phase)).toContain('waiting');
    // One probe, then the answer is acted on: the offset is still0, so the chunk goes again.
    expect(statusCalls()).toHaveLength(1);
    expect(offsets()).toEqual([0, 0, 1024, 2048]);
    expect(chunkCalls[1]!.headers['x-upload-sha256']).toBe(chunkCalls[0]!.headers['x-upload-sha256']);
    expect(srv.received).toBe(2500);
  });

  it('treats a body that keeps moving as progress, however long it takes', async () => {
    resetServer(2500, 1024);
    chunkPlans = [trickle];
    const events: UploadProgress[] = [];
    const started = Date.now();

    await complete(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    // Fifty seconds of payload, one tenth of it per ten seconds: no stall, no abort, and no
    // wall-clock deadline anywhere over the upload that a file's size could trip.
    expect(Date.now() - started).toBeGreaterThanOrEqual(45_000);
    expect(events.map((event) => event.phase)).not.toContain('stalled');
    expect(FakeXhr.instances[0]!.aborted).toBe(false);
    expect(chunkCalls).toHaveLength(3);
    expect(statusCalls()).toEqual([]);
    expect(srv.received).toBe(2500);
  });

  it('waits for the reply on its own clock, and reconciles when that one runs out', async () => {
    resetServer(2500, 1024);
    chunkPlans = [swallowed];
    const events: UploadProgress[] = [];
    const started = Date.now();

    await complete(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    // The body was handed over, so payload inactivity was no longer the question: the reply
    // wait is the budget that expired, and it is five minutes rather than thirty seconds.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300_000);
    expect(events.map((event) => event.phase)).not.toContain('stalled');
    expect(events.map((event) => event.phase)).toContain('waiting');
    expect(statusCalls()).toHaveLength(1);
    // The journal already holds those bytes, so the chunk is *not* sent a second time.
    expect(offsets()).toEqual([0, 1024, 2048]);
    expect(chunkCalls).toHaveLength(3);
  });

  it('reconciles a connection that dropped under a half-sent body', async () => {
    resetServer(2500, 1024);
    chunkPlans = [droppedConnection];

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(statusCalls()).toHaveLength(1);
    expect(offsets()).toEqual([0, 1024, 2048]);
    expect(chunkCalls).toHaveLength(3);
  });

  it('sends a chunk again when a `200` moved nothing — a success that claims no bytes is not one', async () => {
    resetServer(2500, 1024);
    chunkPlans = [answersWithoutApplying];

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    // The reply was read, judged against the journal, and refused: the offset only ever moves
    // on a `received` the server actually reported.
    expect(statusCalls()).toHaveLength(1);
    expect(offsets()).toEqual([0, 0, 1024, 2048]);
    expect(srv.received).toBe(2500);
  });
});

describe('an outcome nobody can prove', () => {
  it('proves a lost finalize through the journal instead of reporting a failure', async () => {
    resetServer(2500, 1024);
    srv.finalize = () => {
      // The reply is gone: the commit may well have happened before the connection did.
      srv.state = 'committed';
      throw new TypeError('Failed to fetch');
    };

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(1);
    expect(srv.state).toBe('committed');
  });

  it('reads a journal that says the job was retired as terminal, without another attempt', async () => {
    resetServer(2500, 1024);
    srv.finalize = () => json(500, { error: 'Internal', code: 'server_error' });
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, state: 'aborted' }));
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('terminal');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRefused');
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(1);
  });

  it('spends the probe ceiling on a journal that cannot say, and then stops', async () => {
    resetServer(2500, 1024);
    srv.finalize = () => json(409, { error: 'Conflict', code: 'conflict' });
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    // One attempt at the commit, single-attempt probes, and a refusal rather than a guess.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(MAX_STATUS_PROBES);
  });
});

/** The exact address a chunk is asked for, so a reply from anywhere else can be spelled out. */
const chunkUrl = (offset: number): string =>
  `${ORIGIN}${BASE}/api/projects/${UUID}/uploads/${UPLOAD_ID}/chunk?offset=${offset}`;

const answeredFrom = (responseURL: string): ChunkPlan => (xhr) => {
  xhr.progress(8);
  xhr.answer(200, view(srv), { responseURL });
};

describe('a reply the client refuses to act on', () => {
  it.each([
    ['another origin', () => chunkUrl(0).replace('http://', 'https://')],
    ['another path', () => `${ORIGIN}${BASE}/api/projects/${UUID}/uploads/zzzzzzzzzzzzzzzzzzzzzzzz/chunk?offset=0`],
    ['a rewritten query', () => `${chunkUrl(0)}&rewritten=1`],
    ['no address at all', () => ''],
  ])('refuses an answer from %s', async (_label, address) => {
    resetServer(2500, 1024);
    chunkPlans = [answeredFrom(address())];

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadRedirectError);
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRedirected');
    // Detection after a redirect happened, not prevention of one: the bytes left the panel,
    // and what came back is refused before a byte of it is believed. Nothing is probed and
    // nothing is retried — the second request would be sent to the same address.
    expect(chunkCalls).toHaveLength(1);
    expect(statusCalls()).toEqual([]);
    expect(finalizes()).toEqual([]);
    expect(srv.received).toBe(0);
  });

  it('drops to sign-in when a chunk answers 401, and spends no attempt on it', async () => {
    resetServer(2500, 1024);
    let dropped = 0;
    setApiHandlers({
      onUnauthenticated: () => {
        dropped += 1;
      },
    });
    chunkPlans = [refuse(401, { error: 'Unauthorized', code: 'unauthenticated' })];

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(dropped).toBe(1);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    // The chunk path maps its status through the same closed set `fetch` answers with, so the
    // row's fallback mapping is the one every other screen already uses.
    expect(errorKeyOf(error)).toBe('error.unauthenticated');
    expect(en['error.unauthenticated']).toBeTruthy();
    expect(chunkCalls).toHaveLength(1);
    expect(statusCalls()).toEqual([]);
  });

  it('stops rather than write a progress figure it never sent', async () => {
    resetServer(2500, 1024);
    chunkPlans = [
      (xhr, call) => {
        xhr.answer(200, view(srv, { received: offsetOf(call.url) + call.body.byteLength + 512 }));
      },
    ];

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('inconsistent');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadInconsistent');
    expect(chunkCalls).toHaveLength(1);
    expect(statusCalls()).toEqual([]);
    expect(srv.received).toBe(0);
  });

  it('refuses a body it cannot read, and a view that is not this upload', async () => {
    resetServer(2500, 1024);
    chunkPlans = [(xhr) => xhr.answer(200, 'this is not JSON')];

    const unreadable = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));
    expect(unreadable).toBeInstanceOf(UploadContractError);
    expect(uploadErrorKeyOf(unreadable)).toBe('files.uploadBadResponse');
    expect(chunkCalls).toHaveLength(1);

    resetServer(2500, 1024);
    chunkCalls = [];
    wire = [];
    chunkPlans = [(xhr) => xhr.answer(200, view(srv, { bytes: 9999 }))];

    const mismatched = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));
    expect(mismatched).toBeInstanceOf(UploadContractError);
    expect((mismatched as UploadContractError).field).toBe('bytes');
    expect(chunkCalls).toHaveLength(1);
  });

  it('makes no request at all when the batch was cancelled before it started', async () => {
    resetServer(2500, 1024);
    const controller = new AbortController();
    controller.abort();

    const error = await rejected(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), { signal: controller.signal }),
    );

    expect(isAbortError(error)).toBe(true);
    expect(wire).toEqual([]);
    expect(chunkCalls).toEqual([]);
  });

  it('stops mid-chunk with no probe, no retry and no retire request of its own', async () => {
    resetServer(2500, 1024);
    const controller = new AbortController();
    chunkPlans = [
      (xhr) => {
        xhr.progress(16);
        controller.abort();
      },
    ];

    const error = await rejected(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), { signal: controller.signal }),
    );

    expect(isAbortError(error)).toBe(true);
    expect(chunkCalls).toHaveLength(1);
    expect(FakeXhr.instances[0]!.aborted).toBe(true);
    // An abort is the caller's own doing: never reconciled, never retried, and never sent as
    // a request of its own — the screen decides that, and only while no finalize was tried.
    expect(statusCalls()).toEqual([]);
    expect(finalizes()).toEqual([]);
    expect(srv.aborts).toBe(0);
  });

  it('retires a job that will never be committed with exactly one abort POST', async () => {
    await complete(abortUpload(UUID, UPLOAD_ID));

    expect(wire).toHaveLength(1);
    expect(wire[0]!.method).toBe('POST');
    expect(wire[0]!.url).toBe(`${BASE}/api/projects/${UUID}/uploads/${UPLOAD_ID}/abort`);
    expect(wire[0]!.body).toBe('{}');
    expect(srv.aborts).toBe(1);
  });
});

describe('the reply contract, checked rather than cast', () => {
  const rawView = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    received: 0,
    bytes: 100,
    maxBytes: 1_000,
    chunkBytes: 1024,
    state: 'open',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...extra,
  });

  it('reads a well-formed view field by field', () => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString();

    const parsed = parseUploadView(
      rawView({ uploadId: UPLOAD_ID, state: 'committed', etag: ETag, expiresAt }),
      { bytes: 100 },
    );

    expect(parsed).toEqual({
      uploadId: UPLOAD_ID,
      received: 0,
      bytes: 100,
      maxBytes: 1_000,
      chunkBytes: 1024,
      state: 'committed',
      expiresAt,
      etag: ETag,
    });
  });

  it('refuses every field it is about to use, and never retries a refusal', () => {
    const cases: [string, unknown, string][] = [
      ['a body that is not an object', null, 'view'],
      ['a byte count that is a sentence', { ...rawView(), bytes: '100' }, 'bytes'],
      ['a negative prefix', { ...rawView(), received: -1 }, 'received'],
      ['a prefix past the file', { ...rawView(), received: 101 }, 'received'],
      ['a total past the cap', { ...rawView(), bytes: 2_000 }, 'bytes'],
      ['a chunk size of nothing', { ...rawView(), chunkBytes: 0 }, 'chunkBytes'],
      ['a chunk size nobody advertises', { ...rawView(), chunkBytes: 64 * 1024 * 1024 }, 'chunkBytes'],
      ['a state the journal has never had', { ...rawView(), state: 'running' }, 'state'],
      ['an expiry that is a sentence', { ...rawView(), expiresAt: 'tomorrow' }, 'expiresAt'],
      ['an answer about a different total', { ...rawView(), bytes: 999 }, 'bytes'],
      ['a recovery that is not "unknown"', { ...rawView(), recovery: 'maybe' }, 'recovery'],
      ['an id that is not a job id', { ...rawView(), uploadId: 'short' }, 'uploadId'],
      ['an etag that is not quoted', { ...rawView(), state: 'committed', etag: 'raw' }, 'etag'],
    ];
    for (const [label, raw, field] of cases) {
      let caught: unknown;
      try {
        parseUploadView(raw, { bytes: 100 });
      } catch (error) {
        caught = error;
      }
      expect(caught, label).toBeInstanceOf(UploadContractError);
      expect((caught as UploadContractError).field, label).toBe(field);
      // A body this client cannot read is a reason to stop, never a reason to ask again.
      expect(isRetryableUploadFailure(caught), label).toBe(false);
      expect(uploadErrorKeyOf(caught), label).toBe('files.uploadBadResponse');
    }
  });

  it('accepts a commit only when it is this file’s length under a real validator', () => {
    expect(parseUploadCommit({ etag: ETag, bytes: 100 }, 100)).toEqual({ etag: ETag, bytes: 100 });
    expect(() => parseUploadCommit({ etag: ETag, bytes: 99 }, 100)).toThrowError(UploadContractError);
    expect(() => parseUploadCommit({ etag: 'raw', bytes: 100 }, 100)).toThrowError(UploadContractError);
    expect(() => parseUploadCommit('nope', 100)).toThrowError(UploadContractError);
  });
});

describe('every failure a row can show', () => {
  it('is named by a key both dictionaries carry, in two languages', () => {
    const failures: [string, unknown][] = [
      ['a body that stopped', new UploadStalledError()],
      ['an outcome nobody can prove', new UploadAmbiguousError('chunk')],
      ['the reply wait', new UploadDeadlineError('response')],
      ['a body that is not a view', new UploadContractError('view')],
      ['an answer from elsewhere', new UploadRedirectError()],
      ['a journal that says no', new UploadUnrecoverableError('recovery')],
      ['a wait that is a decision', new UploadRateLimited(120)],
    ];
    for (const [label, failure] of failures) {
      const key = uploadErrorKeyOf(failure);
      if (key === null) throw new Error(`${label}: no key`);
      expect(en[key], label).toBeTruthy();
      expect(fa[key], label).toBeTruthy();
      expect(fa[key], label).not.toBe(en[key]);
    }

    // The closed list the dictionaries must cover, every entry in both.
    expect(allUploadErrorKeysPresent()).toBe(true);
    for (const key of UPLOAD_ERROR_KEYS) {
      expect(en[key], key).toBeTruthy();
      expect(fa[key], key).toBeTruthy();
      expect(fa[key], key).not.toBe(en[key]);
    }

    // A server reply is named by its code — the screen's own mapping, never a sentence the
    // reply body wrote — and the upload's helper says nothing about either.
    expect(uploadErrorKeyOf(new ApiError(409, 'conflict'))).toBeNull();
    expect(uploadErrorKeyOf(new NetworkError())).toBeNull();
    expect(errorKeyOf(new ApiError(409, 'conflict'))).toBe('error.conflict');
    expect(errorKeyOf(new NetworkError())).toBe('error.network');
  });
});

