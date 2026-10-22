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
  abortError,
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

/**
 * What one scripted route may answer — possibly only later.
 *
 * A `Promise` here is how a test holds a reply the way a slow network would: the request is
 * on the wire, the answer does not exist yet, and the case can leave in between.
 */
type Reply = Response | Promise<Response>;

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
  create: (server: Server, call: WireCall) => Reply;
  status: (server: Server, call: WireCall) => Reply;
  finalize: (server: Server) => Reply;
  abort: (server: Server) => Reply;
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
    const answer = async (): Promise<Response> => {
      if (method === 'POST' && path === project) return srv.create(srv, call);
      if (method === 'GET' && path.startsWith(`${project}/`) && !path.includes('/finalize') && !path.includes('/abort')) {
        return srv.status(srv, call);
      }
      if (method === 'POST' && path === `${project}/${UPLOAD_ID}/finalize`) return srv.finalize(srv);
      if (method === 'POST' && path === `${project}/${UPLOAD_ID}/abort`) return srv.abort(srv);
      // Anything this client should not have sent: recorded, and answered with a refusal that
      // cannot be retried away, so the test fails on `unexpected` rather than on a hang.
      unexpected.push(call);
      return json(400, { error: 'Bad Request', code: 'bad_request' });
    };
    const signal = init?.signal ?? null;
    // A cancel is honoured by the fake the way a browser honours one: a request whose signal
    // aborts never receives its answer, even if the script behind it is still holding one.
    // That is what makes "the page left in the middle of a read" a thing this file can drive.
    if (signal === null) return await answer();
    if (signal.aborted) throw abortError();
    return await new Promise<Response>((resolve, reject) => {
      const onAbort = (): void => reject(abortError());
      signal.addEventListener('abort', onAbort, { once: true });
      answer().then(
        (response) => {
          signal.removeEventListener('abort', onAbort);
          resolve(response);
        },
        (error: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(error);
        },
      );
    });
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
 * One turn of the **real** event loop, held before any fake timer replaced the global one.
 *
 * The driver below advances the fake clock while the transport's genuine asynchronous
 * work — slicing a `Blob`, digesting its bytes — is still queued on the real loop. Each
 * step must therefore give that queue its due *first*: without it, a loaded machine turns
 * the gap into fake seconds that pass before the first real figure lands (a timing window
 * that misses its own start), or worse, into a run whose real work never gets a turn at
 * all before the step ceiling is spent. Fake time still advances by exactly `STEP_MS` per
 * step, so every clock claim in this file is measured the same way it always was — only
 * the drift between the two clocks is removed.
 */
const realSetImmediate: typeof setImmediate = setImmediate;
const realTurn = (): Promise<void> => new Promise<void>((done) => realSetImmediate(done));
/** Real turns per step: enough for a queued digest to land, cheap enough to spend 1600×. */
const REAL_TURNS_PER_STEP = 4;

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
    // The real queue first, so pending work outside this clock settles *before* fake time
    // moves again; then the one fake step, exactly as it always advanced.
    for (let turn = 0; turn < REAL_TURNS_PER_STEP; turn += 1) await realTurn();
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
    // Row A is rate limited for five seconds; row B fails with a plain500, whose own rung
    // is250 ms — B must wait out A's five seconds anyway, because the batch has one clock.
    // Keyed on the file each create is *for*, so the script stays deterministic however
    // admission interleaves the two workers' attempts.
    const opens = new Map<string, number>();
    srv.create = (server, call) => {
      const path = JSON.parse(call.body!).path as string;
      const seen = (opens.get(path) ?? 0) + 1;
      opens.set(path, seen);
      if (path === 'uploads/a.bin' && seen === 1) {
        return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '5' });
      }
      if (path === 'uploads/b.bin' && seen === 1) return json(500, { error: 'Internal', code: 'server_error' });
      if (path === 'uploads/b.bin') return json(409, { error: 'Conflict', code: 'conflict' });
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

    const mine = (path: string): WireCall[] =>
      creates().filter((call) => (JSON.parse(call.body!).path as string) === path);
    const aCreates = mine('uploads/a.bin');
    const bCreates = mine('uploads/b.bin');
    expect(aCreates).toHaveLength(2);
    expect(bCreates).toHaveLength(2);
    const opened = aCreates[0]!.at;
    // A's own wait: five seconds, from the header rather than from the ladder.
    expect(aCreates[1]!.at - opened).toBeGreaterThanOrEqual(5_000);
    // The finding this gate rework exists for: the *healthy* row's first dispatch waited out
    // the other row's wait. Admission runs before every create, not only before a retry.
    expect(bCreates[0]!.at - opened).toBeGreaterThanOrEqual(5_000);
    expect(bCreates[0]!.at - opened).toBeLessThan(10_000);
    // B's own rung (250 ms) is added to the shared deadline, never measured from t0.
    expect(bCreates[1]!.at - opened).toBeGreaterThanOrEqual(5_000);
    expect(bCreates[1]!.at - opened).toBeLessThan(10_000);
  });
});

describe('the shared retry gate — one clock, re-read after every wake', () => {
  it('re-reads the shared deadline after every sleep, so a pause issued mid-wait still holds', async () => {
    const gate = new UploadPauseGate();
    gate.pause(1_000);
    let resolved = false;
    const waiting = gate.wait(new AbortController().signal).then(() => {
      resolved = true;
    });
    // Mid-sleep, the *other* worker's failure moves the deadline out to four seconds. A
    // waiter that remembered the sleep it started on would wake at one second and dispatch
    // into a wait the server has not finished with.
    gate.pause(3_000);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(resolved, 'the waiter is still held after its first sleep ran out').toBe(false);
    await vi.advanceTimersByTimeAsync(3_100);
    await waiting;
    expect(resolved).toBe(true);
  });

  it('holds a status read’s own 429 on the same clock as a chunk’s', async () => {
    resetServer(2500, 1024);
    // The chunk's bytes landed but its reply never came: the journal is asked, and the
    // *first* read is rate limited. The read's wait belongs to the batch, so the chunk's
    // retry — whose own rung is a quarter of a second — is held for the server's three.
    chunkPlans = [droppedConnection, applyChunk];
    let probes = 0;
    srv.status = (server) => {
      server.statuses += 1;
      probes += 1;
      if (probes === 1) {
        return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '3' });
      }
      return json(200, view(server));
    };

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(chunkCalls[1]!.at - chunkCalls[0]!.at).toBeGreaterThanOrEqual(3_000);
    // The second probe waited the read's own Retry-After out on the shared gate, and those
    // two probes are all the journal was asked before the offset was believed.
    expect(statusCalls()).toHaveLength(2);
    expect(offsets()).toEqual([0, 1024, 2048]);
  });

  it('holds the whole batch for a Retry-After long enough to be a decision', async () => {
    resetServer(2500, 1024);
    const gate = new UploadPauseGate();
    srv.create = (server, call) => {
      const path = JSON.parse(call.body!).path as string;
      // Row A's wait is two minutes: past the ceiling that makes waiting a *decision*, so
      // the row stops and says the figure — but the shared clock still moves, and the
      // healthy row is held for every second of it rather than walking into the same bucket.
      if (path === 'uploads/a.bin') {
        return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '120' });
      }
      return json(201, view(server, { uploadId: UPLOAD_ID }));
    };

    const first = uploadFileInChunks(newJob(new Blob([contentOf(2500)]), 'uploads/a.bin'), { gate });
    for (let tick = 0; tick < 60 && gate.remaining() === 0; tick += 1) await Promise.resolve();
    expect(gate.remaining()).toBeGreaterThanOrEqual(115_000);
    const second = uploadFileInChunks(newJob(new Blob([contentOf(2500)]), 'uploads/b.bin'), { gate });
    const outcomes = await driveAll([first, second]);
    const a = outcomes[0];
    const b = outcomes[1];

    if (a?.settled !== true || a.ok) throw new Error('the rate-limited row did not stop');
    expect(a.error).toBeInstanceOf(UploadRateLimited);
    expect((a.error as UploadRateLimited).retryAfterSeconds).toBe(120);
    if (b?.settled !== true || !b.ok) throw new Error('the healthy row was not held to the wait');
    expect(b.value).toEqual({ etag: ETag, bytes: 2500 });

    const mine = (path: string): WireCall[] =>
      creates().filter((call) => (JSON.parse(call.body!).path as string) === path);
    // One attempt for the row that stopped: a decision is not waited on, and not retried.
    expect(mine('uploads/a.bin')).toHaveLength(1);
    const bCreates = mine('uploads/b.bin');
    expect(bCreates).toHaveLength(1);
    expect(bCreates[0]!.at - mine('uploads/a.bin')[0]!.at).toBeGreaterThanOrEqual(115_000);
  });

  it('lands an abort on a shared wait at once, and sends nothing behind it', async () => {
    resetServer(2500, 1024);
    const gate = new UploadPauseGate();
    let limited = false;
    srv.create = (server, call) => {
      const path = JSON.parse(call.body!).path as string;
      if (path === 'uploads/a.bin' && !limited) {
        limited = true;
        return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '5' });
      }
      return json(201, view(server, { uploadId: UPLOAD_ID }));
    };

    const first = uploadFileInChunks(newJob(new Blob([contentOf(2500)]), 'uploads/a.bin'), { gate });
    for (let tick = 0; tick < 60 && gate.remaining() === 0; tick += 1) await Promise.resolve();
    expect(gate.remaining()).toBeGreaterThanOrEqual(5_000);
    const cancelled = new AbortController();
    const second = uploadFileInChunks(newJob(new Blob([contentOf(2500)]), 'uploads/b.bin'), {
      gate,
      signal: cancelled.signal,
    });
    // The operator leaves one second into the five-second wait: the wait is abortable, so
    // this settles at once — and the request it was waiting to send never leaves.
    setTimeout(() => cancelled.abort(), 1_000);
    const outcomes = await driveAll([first, second]);
    const a = outcomes[0];
    const b = outcomes[1];

    if (a?.settled !== true || a.ok !== true) throw new Error('the first row did not finish');
    expect(a.value).toEqual({ etag: ETag, bytes: 2500 });
    if (b?.settled !== true || b.ok) throw new Error('the cancelled row did not stop with the abort');
    expect(isAbortError(b.error)).toBe(true);
    const bCreates = creates().filter((call) => (JSON.parse(call.body!).path as string) === 'uploads/b.bin');
    expect(bCreates, 'a wait the signal cut short dispatched nothing behind it').toEqual([]);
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

  it('aborts the live request when the reply wait runs out, and a late answer changes nothing', async () => {
    resetServer(2500, 1024);
    /** The body goes out whole, the journal records nothing, and the reply arrives far too late. */
    const lateAnswer: ChunkPlan = async (xhr, call) => {
      const offset = offsetOf(call.url);
      const length = call.body.byteLength;
      xhr.progress(length);
      xhr.bodySent();
      await sleep(310_000);
      xhr.answer(200, view(srv, { received: offset + length }));
    };
    chunkPlans = [lateAnswer, applyChunk];
    const started = Date.now();

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    // The reply wait is what fired — five minutes, not the thirty-second payload clock —
    // and it cancelled the request it was waiting on rather than leaving it running.
    expect(Date.now() - started).toBeGreaterThanOrEqual(300_000);
    expect(FakeXhr.instances[0]!.aborted).toBe(true);
    // The journal held nothing, so the identical chunk went again; the answer that arrived
    // after the budget expired moved no offset and settled nothing a second time.
    expect(offsets()).toEqual([0, 0, 1024, 2048]);
    expect(statusCalls()).toHaveLength(1);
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

    // The journal said the outcome cannot be proved. The probes are spent, and the run
    // stops with *that* truth — a fourth mutation would be a guess about a commit that may
    // already have happened, and the 409 behind it is never reported as if it were the end.
    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    // One attempt at the commit, single-attempt probes, and a refusal rather than a guess.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(MAX_STATUS_PROBES);
  });

  it('stops after unknown status following a *retriable* finalize failure — no fourth mutation', async () => {
    resetServer(2500, 1024);
    // The failure this regression exists for: the commit fails with a `503` the old driver
    // would retry, while every status read says the outcome cannot be proved. The probes
    // decide, and their verdict ends mutations — the retry ladder is not walked past it.
    srv.finalize = () => json(503, { error: 'Internal', code: 'server_error' });
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    // Exactly one finalize ever left: the read-only probes, and nothing after them.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(MAX_STATUS_PROBES);
    expect(chunkCalls).toHaveLength(3);
  });

  it('stops after unknown status following a chunk network failure — nothing re-sent', async () => {
    resetServer(2500, 1024);
    // The bytes may or may not have landed, and every read says the journal cannot prove
    // the outcome. The run stops there: this chunk is not re-sent, and no later chunk is
    // started on a prefix nobody can confirm.
    chunkPlans = [droppedConnection];
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    // One chunk ever left, one attempt's worth of reads, and no mutation after them.
    expect(chunkCalls).toHaveLength(1);
    expect(statusCalls()).toHaveLength(MAX_STATUS_PROBES);
    expect(finalizes()).toEqual([]);
  });

  it('fails closed on a create reply that already says the outcome cannot be proved', async () => {
    resetServer(2500, 1024);
    // A `201` whose body cannot prove what the job is: the identity is captured, reads-only
    // decides, and not one chunk is ever sent at a job in doubt.
    srv.create = (server) => {
      server.creates += 1;
      return json(201, view({ ...server, recovery: 'unknown' }, { uploadId: UPLOAD_ID }));
    };
    // Not one read can resolve it either: the probes must end in the same truth, and the
    // run must stop there rather than falling back to a chunk on a job in doubt.
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };
    const job = newJob(new Blob([contentOf(2500)]));

    const error = await rejected(uploadFileInChunks(job));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    expect(chunkCalls).toEqual([]);
    expect(finalizes()).toEqual([]);
    expect(creates()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(MAX_STATUS_PROBES);
    // The same job — same identity, no fresh create — is what a later bounded read keeps.
    expect(job.uploadId).toBe(UPLOAD_ID);
    expect(job.committed).toBe(false);
  });

  it('reads a terminal answer past a chunk claiming a plausible offset, and stops', async () => {
    resetServer(2500, 1024);
    // A `200` carrying a terminal view whose `received` sits exactly where this chunk would
    // have put it. The state is the answer: a plausible prefix never turns a retired job
    // back into one that may be appended to.
    const retired: ChunkPlan = (xhr, call) => {
      const offset = offsetOf(call.url);
      const length = call.body.byteLength;
      xhr.progress(length);
      xhr.answer(200, view({ ...srv, state: 'aborted' }, { received: offset + length }));
    };
    chunkPlans = [retired];

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('terminal');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRefused');
    // One chunk, no probe, and nothing appended: the state ended the run, not the numbers.
    expect(chunkCalls).toHaveLength(1);
    expect(statusCalls()).toEqual([]);
    expect(srv.received).toBe(0);
  });

  it('resumes a known job from the journal’s figure, never from a stale cached offset', async () => {
    resetServer(2500, 1024);
    // A failed row's manual retry: the job kept its identity, and its cached prefix (2048)
    // is *ahead* of what the journal actually holds (1024). The journal is asked first, and
    // only its answer is where the bytes go — never the cache.
    const job = newJob(new Blob([contentOf(2500)]));
    job.uploadId = UPLOAD_ID;
    job.acknowledgedBytes = 2048;
    srv.status = (server) => {
      server.statuses += 1;
      server.received = 1024;
      return json(200, view(server));
    };

    const commit = await complete(uploadFileInChunks(job));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    // The stale 2048 was never sent: the first chunk went at the journal's 1024, and the
    // second at 2048 behind it. A resume that trusted the cache would have sliced past a
    // gap the server cannot attribute.
    expect(offsets()).toEqual([1024, 2048]);
    expect(creates()).toEqual([]);
    expect(statusCalls()).toHaveLength(1);
  });

  it('resolves a row the journal already calls finalizing with reads only — no blind finalize', async () => {
    resetServer(2500, 1024);
    srv.received = 2500;
    srv.state = 'finalizing';
    const job = newJob(new Blob([contentOf(2500)]));
    job.uploadId = UPLOAD_ID;
    job.acknowledgedBytes = 2500;
    // Every probe agrees the commit is the server's to finish. The client's only honest
    // move is to say so: a second finalize would be a guess at a commit that may exist.
    const error = await rejected(uploadFileInChunks(job));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    // Reads only, all the way through: no chunk, no create, and no second finalize fired
    // blindly at a job the journal is already resolving.
    expect(chunkCalls).toEqual([]);
    expect(creates()).toEqual([]);
    expect(finalizes()).toEqual([]);
    expect(statusCalls().length).toBeGreaterThanOrEqual(1);
  });

  it('stops on a manual retry whose journal can only say the outcome is unknown', async () => {
    resetServer(2500, 1024);
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };
    const job = newJob(new Blob([contentOf(2500)]));
    job.uploadId = UPLOAD_ID;

    const error = await rejected(uploadFileInChunks(job));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    // The identity the retry kept is still the only one in play, and nothing went out.
    expect(job.uploadId).toBe(UPLOAD_ID);
    expect(job.committed).toBe(false);
    expect(creates()).toEqual([]);
    expect(chunkCalls).toEqual([]);
    expect(finalizes()).toEqual([]);
    expect(statusCalls()).toHaveLength(MAX_STATUS_PROBES);
  });

  it('refuses a committed claim whose prefix is not the whole file — Done is never shown on it', async () => {
    resetServer(2500, 1024);
    // Every chunk landed, the finalize answers with a conflict, and the journal's own read
    // then claims the job is committed with a validator — but 452 bytes never reached it.
    // A commit proof without the complete prefix behind it is refused, not reported.
    srv.finalize = () => json(409, { error: 'Conflict', code: 'conflict' });
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, state: 'committed', received: 2048 }));
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadContractError);
    expect((error as UploadContractError).field).toBe('received');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadBadResponse');
    // The commit was never proven, so nothing published Done: one finalize, one read.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(1);
    expect(srv.state).toBe('open');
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

describe('an interactive challenge, and a disposal nobody may answer', () => {
  it('answers one step-up challenge with the same bytes at the same offset, and opens no second job', async () => {
    resetServer(2500, 1024);
    // The first chunk is answered with the interactive challenge; the replay after the
    // handler's verdict goes up as the *same* bytes, at the *same* offset, under the same
    // job — the challenge was not a failure of the upload, so no attempt was spent on it.
    chunkPlans = [refuse(403, { error: 'Forbidden', code: 'step_up_required' }), applyChunk];
    let challenges = 0;
    setApiHandlers({
      onStepUpRequired: () => {
        challenges += 1;
        return Promise.resolve(true);
      },
    });

    const commit = await complete(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(challenges, 'the challenge was put to the operator exactly once').toBe(1);
    // The refused attempt spent nothing: the identical slice went again — same offset,
    // same digest — and the next two slices followed it under the one job.
    expect(offsets()).toEqual([0, 0, 1024, 2048]);
    expect(chunkCalls[1]!.headers['x-upload-sha256']).toBe(chunkCalls[0]!.headers['x-upload-sha256']);
    // The CSRF header is read fresh at the replay's own `open`, from the cookie the
    // successful step-up just re-minted.
    expect(chunkCalls[1]!.headers['x-csrf-token']).toBeTruthy();
    expect(creates(), 'the challenge never opened a second job').toHaveLength(1);
    expect(statusCalls()).toEqual([]);
  });

  it('ends with the refusal when the challenge is declined, and never prompts in a loop', async () => {
    resetServer(2500, 1024);
    chunkPlans = [refuse(403, { error: 'Forbidden', code: 'step_up_required' })];
    let challenges = 0;
    setApiHandlers({
      onStepUpRequired: () => {
        challenges += 1;
        // The operator declined, or closed the prompt: either way the job stops here.
        return Promise.resolve(false);
      },
    });

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    // Asked once, answered once: the refusal itself ends the job — no second prompt, no
    // attempt burned on asking the same question again.
    expect(challenges).toBe(1);
    expect(chunkCalls).toHaveLength(1);
    expect(creates()).toHaveLength(1);
    expect(statusCalls()).toEqual([]);
  });

  it('treats a second challenge on the same chunk as a refusal, not a prompt', async () => {
    resetServer(2500, 1024);
    chunkPlans = [
      refuse(403, { error: 'Forbidden', code: 'step_up_required' }),
      refuse(403, { error: 'Forbidden', code: 'step_up_required' }),
    ];
    let challenges = 0;
    setApiHandlers({
      onStepUpRequired: () => {
        challenges += 1;
        return Promise.resolve(true);
      },
    });

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(403);
    // One challenge per chunk, at most. The second 403 is the refusal it has always been.
    expect(challenges).toBe(1);
    expect(chunkCalls).toHaveLength(2);
  });

  it('retires silently: no sign-in drop and no step-up prompt is ever raised for it', async () => {
    resetServer(2500, 1024);
    let dropped = 0;
    let challenged = 0;
    setApiHandlers({
      onUnauthenticated: () => {
        dropped += 1;
      },
      onStepUpRequired: () => {
        challenged += 1;
        return Promise.resolve(true);
      },
    });
    // The retirement is answered with the one reply that would raise a screen anywhere
    // else. This call fires while a page is unmounting: there is nobody left to answer.
    srv.abort = () => json(401, { error: 'Unauthorized', code: 'unauthenticated' });

    // The failure is *reported* to the caller — the screen swallows it — but it is never
    // turned into a screen of its own on the way out.
    const error = await rejected(abortUpload(UUID, UPLOAD_ID));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(401);
    expect(dropped, 'the disposal never drops a page to sign-in').toBe(0);
    expect(challenged, 'the disposal never puts a challenge to an operator').toBe(0);
    expect(wire).toHaveLength(1);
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

// ── F1 — the commit the journal has taken over ──────────────────────────────
//
// Every case below starts **inside `finalize`'s error branch**: a finalize was sent, it did
// not come back a commit, and the failure is on the table. What the journal then says about
// the job decides everything that follows, and a `finalizing` view forbids the second
// finalize outright — reads only, bounded, and a truthful stop when they cannot resolve it.

describe('a commit the journal has taken over — the error branch never asks twice', () => {
  it('lets the server finish: one finalize, bounded reads, and the commit they prove', async () => {
    resetServer(0);
    const job = newJob(new Blob([]));
    srv.finalize = (server) => {
      server.finalizes += 1;
      if (server.finalizes === 1) {
        server.state = 'finalizing';
        return json(503, { error: 'Internal', code: 'server_error' });
      }
      // A second finalize would land here and "succeed" — the guess this run must not make.
      server.state = 'committed';
      return json(200, { etag: server.etag, bytes: server.bytes }, { etag: server.etag });
    };
    srv.status = (server) => {
      server.statuses += 1;
      if (server.statuses === 1) return json(200, view(server)); // finalizing
      return json(200, {
        ...view(server),
        state: 'committed',
        received: server.bytes,
        etag: server.etag,
      }); // the server finished it on its own
    };

    const commit = await complete(uploadFileInChunks(job));

    expect(commit).toEqual({ etag: ETag, bytes: 0 });
    // Exactly one mutation ever left: the failed finalize. Everything after it was reads.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(2);
    expect(chunkCalls).toEqual([]);
    expect(srv.creates).toBe(1);
    expect(job.finalizeAttempted).toBe(true);
    expect(job.committed).toBe(true);
    // A committed job is never a candidate for a courtesy retirement.
    expect(job.retirable).toBe(false);
  });

  it('answers a network failure under that commit with reads, and still never a second finalize', async () => {
    resetServer(0);
    srv.finalize = (server) => {
      server.finalizes += 1;
      server.state = 'finalizing';
      throw new TypeError('Failed to fetch');
    };
    srv.status = (server) => {
      server.statuses += 1;
      if (server.statuses === 1) return json(200, view(server)); // finalizing
      return json(200, {
        ...view(server),
        state: 'committed',
        received: server.bytes,
        etag: server.etag,
      });
    };

    const commit = await complete(uploadFileInChunks(newJob(new Blob([]))));

    expect(commit).toEqual({ etag: ETag, bytes: 0 });
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(2);
  });

  it('stops truthfully when the journal keeps saying finalizing — one finalize, no guess', async () => {
    resetServer(0);
    const job = newJob(new Blob([]));
    srv.finalize = (server) => {
      server.finalizes += 1;
      server.state = 'finalizing';
      return json(503, { error: 'Internal', code: 'server_error' });
    };
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view(server)); // always finalizing
    };

    const error = await rejected(uploadFileInChunks(job));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRecoveryUnknown');
    // Bounded to this one pass: one finalize, two reads, and no fourth mutation anywhere.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(2);
    expect(chunkCalls).toEqual([]);
    // The job still says a finalize was attempted, so cleanup on an unmounting page keeps
    // its hands off it — the commit may already have happened.
    expect(job.finalizeAttempted).toBe(true);
    expect(job.committed).toBe(false);
    expect(job.retirable).toBe(false);
  });

  it('reads behind the lock too, and reports a retirement as the truth it is', async () => {
    resetServer(0);
    srv.finalize = (server) => {
      server.finalizes += 1;
      server.state = 'finalizing';
      return json(503, { error: 'Internal', code: 'server_error' });
    };
    srv.status = (server) => {
      server.statuses += 1;
      if (server.statuses === 1) return json(200, view(server)); // finalizing
      return json(200, view({ ...server, state: 'aborted' })); // retired while we read
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('terminal');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadRefused');
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(2);
  });

  it('still allows the interrupted finalize the journal itself calls open — once, with the whole file', async () => {
    resetServer(0);
    srv.finalize = (server) => {
      server.finalizes += 1;
      if (server.finalizes === 1) {
        return json(503, { error: 'Internal', code: 'server_error' });
      }
      server.state = 'committed';
      return json(200, { etag: server.etag, bytes: server.bytes }, { etag: server.etag });
    };
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view(server)); // open, and the whole file is durable
    };

    const commit = await complete(uploadFileInChunks(newJob(new Blob([]))));

    expect(commit).toEqual({ etag: ETag, bytes: 0 });
    // This run never saw a finalize answered by `finalizing`, so there is no lock: the
    // idempotent replay is exactly once behind the complete prefix, never at a partial one.
    expect(finalizes()).toHaveLength(2);
    expect(statusCalls()).toHaveLength(1);
  });

  it('refuses to finalize behind a prefix the journal says is not the whole file', async () => {
    resetServer(2500, 1024);
    srv.finalize = (server) => {
      server.finalizes += 1;
      return json(503, { error: 'Internal', code: 'server_error' });
    };
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, received: 2048 })); // open, 452 bytes short
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([contentOf(2500)]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('inconsistent');
    expect(uploadErrorKeyOf(error)).toBe('files.uploadInconsistent');
    // An open answer with a partial prefix is not permission to ask for a commit: one
    // finalize, one read, and no ladder walked past what the journal just said.
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(1);
    expect(srv.received).toBe(2500);
  });

  it('lets one later open answer disagree with the lock, and stops instead of asking again', async () => {
    resetServer(0);
    srv.finalize = (server) => {
      server.finalizes += 1;
      if (server.finalizes === 1) {
        server.state = 'finalizing';
        return json(503, { error: 'Internal', code: 'server_error' });
      }
      server.state = 'committed';
      return json(200, { etag: server.etag, bytes: server.bytes }, { etag: server.etag });
    };
    let reads = 0;
    srv.status = (server) => {
      server.statuses += 1;
      reads += 1;
      if (reads === 1) return json(200, view(server)); // finalizing — the lock is set
      // …and now it says open. Two answers about a job this run asked to commit: it does
      // not get to ask a third time.
      return json(200, view({ ...server, state: 'open', received: server.bytes }));
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([]))));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('inconsistent');
    expect(finalizes()).toHaveLength(1);
    expect(statusCalls()).toHaveLength(2);
  });
});

// ── F2 — the server's own wait on a finalize, taken where it is seen ────────

describe('a `Retry-After` answered to a finalize, honoured before anything else', () => {
  it('holds the shared gate and the status read for the whole wait, measured on the wire', async () => {
    resetServer(0);
    const gate = new UploadPauseGate();
    srv.finalize = (server) => {
      server.finalizes += 1;
      if (server.finalizes === 1) {
        return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '5' });
      }
      server.state = 'committed';
      return json(200, { etag: server.etag, bytes: server.bytes }, { etag: server.etag });
    };
    srv.status = (server) => {
      server.statuses += 1;
      // The commit is proven, but only the *state* is claimed here: the shared server's own
      // state stays open so the healthy second worker still has a job to open.
      return json(200, {
        ...view(server),
        state: 'committed',
        received: server.bytes,
        etag: server.etag,
      });
    };

    const first = uploadFileInChunks(newJob(new Blob([])), { gate });
    for (let tick = 0; tick < 600 && gate.remaining() === 0; tick += 1) await Promise.resolve();
    expect(gate.remaining(), 'the finalize’s own wait reached the shared gate').toBeGreaterThan(0);
    // A healthy second worker, started while the bucket is still empty: its very first
    // dispatch has to sit out the other row's server-chosen wait.
    const second = uploadFileInChunks(newJob(new Blob([]), 'uploads/b.bin'), { gate });
    const outcomes = await driveAll([first, second]);
    const a = outcomes[0];
    const b = outcomes[1];
    if (a?.settled !== true || !a.ok) throw new Error('the rate-limited row did not commit');
    expect(a.value).toEqual({ etag: ETag, bytes: 0 });
    if (b?.settled !== true || !b.ok) throw new Error('the healthy second worker did not commit');
    expect(b.value).toEqual({ etag: ETag, bytes: 0 });

    const aFinalize = finalizes()[0];
    if (aFinalize === undefined) throw new Error('no finalize was sent at all');
    // On the wire, not only in the gate's fields: the read that answered the failure was
    // admitted only after the server's five seconds.
    const firstRead = statusCalls()[0];
    if (firstRead === undefined) throw new Error('the status read never went out');
    expect(firstRead.at - aFinalize.at, 'the status read waited the server’s own five seconds').toBeGreaterThanOrEqual(5_000);
    // And the other worker's first dispatch did too.
    const bCreate = creates().find((call) => (JSON.parse(call.body!).path as string) === 'uploads/b.bin');
    if (bCreate === undefined) throw new Error('the second worker never created');
    expect(bCreate.at - aFinalize.at, 'the healthy worker waited out the held bucket').toBeGreaterThanOrEqual(5_000);
    expect(bCreate.at - aFinalize.at, 'and not for longer than the wait itself').toBeLessThan(10_000);
    expect(finalizes()).toHaveLength(2); // the one refusal, and the healthy worker's own commit
    expect(statusCalls()).toHaveLength(1);
  });

  it('stops with the whole figure when the wait is a decision, and reads nothing first', async () => {
    resetServer(0);
    const gate = new UploadPauseGate();
    srv.finalize = (server) => {
      server.finalizes += 1;
      return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '120' });
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([])), { gate }));

    expect(error).toBeInstanceOf(UploadRateLimited);
    expect((error as UploadRateLimited).retryAfterSeconds).toBe(120);
    // The decision is made the moment the header is seen: no status read is spent learning
    // what a bucket that empty has to say, and the whole batch is held meanwhile.
    expect(statusCalls()).toEqual([]);
    expect(gate.remaining(), 'the shared gate carries the whole figure').toBeGreaterThanOrEqual(115_000);
    expect(finalizes()).toHaveLength(1);
  });

  it('measures every status read after the server’s own wait, through the attempt ceiling', async () => {
    resetServer(0);
    srv.finalize = (server) => {
      server.finalizes += 1;
      return json(429, { error: 'Too many', code: 'rate_limited' }, { 'retry-after': '5' });
    };
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view(server)); // open, and the whole (zero-byte) file is durable
    };

    const error = await rejected(uploadFileInChunks(newJob(new Blob([]))));

    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(429);
    expect(finalizes()).toHaveLength(MAX_ATTEMPTS);
    expect(statusCalls()).toHaveLength(MAX_ATTEMPTS);
    const reads = statusCalls().map((call) => call.at);
    const asks = finalizes().map((call) => call.at);
    for (let index = 0; index < MAX_ATTEMPTS; index += 1) {
      expect(
        reads[index]! - asks[index]!,
        `status read #${index + 1} was admitted only after the server’s five seconds`,
      ).toBeGreaterThanOrEqual(5_000);
    }
  });
});

// ── F3 — the verdict cleanup listens to ─────────────────────────────────────
//
// `job.retirable` is the screen's only voice about a courtesy retirement, and the transport
// is its only writer: a reply nobody can attribute or a read the journal cannot resolve
// holds it, and only a validated authoritative answer may lift it — never a click, never a
// failed probe, never a page leaving in the middle of one.

describe('a job whose outcome is in doubt, as the retirement path sees it', () => {
  it('holds a job the journal cannot prove, and keeps holding it while every read fails', async () => {
    resetServer(2500, 1024);
    const job = newJob(new Blob([contentOf(2500)]));
    chunkPlans = [droppedConnection];
    let reads = 0;
    srv.status = (server) => {
      server.statuses += 1;
      reads += 1;
      if (reads === 1) return json(200, view({ ...server, recovery: 'unknown' }));
      return json(500, { error: 'Internal', code: 'server_error' }); // reads that keep failing
    };

    const error = await rejected(uploadFileInChunks(job));

    expect(error).toBeInstanceOf(UploadUnrecoverableError);
    expect((error as UploadUnrecoverableError).reason).toBe('recovery');
    expect(job.retirable, 'the unproved job is held out of every courtesy retirement').toBe(false);
    expect(job.committed).toBe(false);

    // Unknown with nobody retrying it: silence. No probe, no mutation, no retirement — a
    // doubt nobody resolves is a doubt that stays exactly where it is.
    const atRest = wire.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wire).toHaveLength(atRest);
    expect(job.retirable).toBe(false);
  });

  it('leaves a delayed read before it answers, and sends nothing behind the retry', async () => {
    resetServer(2500, 1024);
    const job = newJob(new Blob([contentOf(2500)]));
    chunkPlans = [droppedConnection];
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };
    const first = await rejected(uploadFileInChunks(job));
    expect((first as UploadUnrecoverableError).reason).toBe('recovery');
    expect(job.retirable).toBe(false);
    expect(job.uploadId).toBe(UPLOAD_ID);

    // The manual retry: the journal is asked first, and this answer is slow to arrive.
    const before = { wire: wire.length, chunks: chunkCalls.length, creates: creates().length, finalizes: finalizes().length, aborts: srv.aborts };
    let release: (() => void) | null = null;
    srv.status = (server) => {
      server.statuses += 1;
      return new Promise<Response>((resolve) => {
        release = () => resolve(json(200, view(server)));
      });
    };
    const controller = new AbortController();
    const retry = uploadFileInChunks(job, { signal: controller.signal });
    for (let tick = 0; tick < 600 && release === null; tick += 1) await Promise.resolve();
    expect(release, 'the delayed read is on the wire').not.toBeNull();
    // While the journal is deciding, the retry has sent exactly one request — the read —
    // and no mutation of any kind behind it: no create for a second identity, no chunk, no
    // finalize, no abort.
    expect(wire.length, 'one read and nothing else').toBe(before.wire + 1);
    expect(creates(), 'no duplicate identity').toHaveLength(before.creates);
    expect(chunkCalls).toHaveLength(before.chunks);
    expect(finalizes()).toHaveLength(before.finalizes);
    expect(srv.aborts).toBe(before.aborts);
    expect(job.retirable, 'still held while the answer is outstanding').toBe(false);

    // The page leaves before the reply exists.
    controller.abort();
    const error = await rejected(retry);
    expect(isAbortError(error), 'the run stopped with the leave, not with a late answer').toBe(true);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(job.retirable, 'the leave lifted nothing').toBe(false);
    expect(chunkCalls, 'no chunk behind the retry').toHaveLength(before.chunks);
    expect(creates(), 'no create behind the retry').toHaveLength(before.creates);
    expect(finalizes(), 'no finalize behind the retry').toHaveLength(before.finalizes);
    expect(srv.aborts, 'and no abort for a job whose outcome is still unproved').toBe(before.aborts);
    expect(job.uploadId).toBe(UPLOAD_ID);
  });

  it('lifts the hold only for a read the transport has judged, and continues under one identity', async () => {
    resetServer(2500, 1024);
    const job = newJob(new Blob([contentOf(2500)]));
    job.uploadId = UPLOAD_ID;
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view({ ...server, recovery: 'unknown' }));
    };
    const first = await rejected(uploadFileInChunks(job));
    expect((first as UploadUnrecoverableError).reason).toBe('recovery');
    expect(job.retirable).toBe(false);
    expect(job.uploadId).toBe(UPLOAD_ID);

    // The retry's read answers with what the journal actually holds — a validated, judged,
    // authoritative `open` — and that alone is what may lift the hold.
    srv.status = (server) => {
      server.statuses += 1;
      return json(200, view(server));
    };
    const commit = await complete(uploadFileInChunks(job));

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(job.retirable, 'a judged open read lifted the hold').toBe(true);
    expect(creates(), 'never a second identity').toEqual([]);
    expect(job.uploadId).toBe(UPLOAD_ID);
    // Safe continuation: the journal's own prefix is where the bytes went — the offset the
    // dropped body never proved, then the slice behind it, and no replay of the first.
    expect(offsets()).toEqual([0, 1024, 2048]);
    expect(chunkCalls).toHaveLength(3);
    expect(job.committed).toBe(true);
  });
});

// ── F4 — one payload figure, believed only when the body could have made it ─

describe('a payload figure the transport believes, and the ones it refuses', () => {
  it('refuses NaN, ±Infinity, negative, duplicate, rewound and above-body figures — and still shows the honest one', async () => {
    resetServer(2500, 1024);
    const poison: ChunkPlan = (xhr, call) => {
      const length = call.body.byteLength;
      xhr.progress(Number.NaN);
      xhr.progress(-1);
      xhr.progress(Number.NEGATIVE_INFINITY);
      xhr.progress(Number.POSITIVE_INFINITY);
      xhr.progress(length + 1); // more than this body holds
      xhr.progress(Math.floor(length / 2));
      xhr.progress(Math.floor(length / 2)); // a duplicate: no new bytes, no new claim
      xhr.progress(1); // a rewind
      xhr.progress(length); // the honest figure
      xhr.progress(length + 1); // still above the body
      applyChunk(xhr, call);
    };
    chunkPlans = [poison];
    const events: UploadProgress[] = [];

    const commit = await complete(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    // The honest figure reached the row: this chunk, at its real length, before any of it
    // was acknowledged.
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'uploading', acknowledgedBytes: 0, sentBytes: 1024 }),
    );
    // And no poisoned figure ever did — not a NaN, not an Infinity, not a claim of more
    // bytes than the body this request holds.
    for (const event of events) {
      expect(Number.isFinite(event.sentBytes)).toBe(true);
      expect(event.sentBytes).toBeGreaterThanOrEqual(0);
      expect(event.sentBytes).toBeLessThanOrEqual(event.totalBytes);
    }
  });

  it('cannot keep a stalled body alive with a figure that never moved a byte', async () => {
    resetServer(2500, 1024);
    const poisonThenSilence: ChunkPlan = async (xhr, call) => {
      const length = call.body.byteLength;
      xhr.progress(Math.floor(length / 2)); // honest: the inactivity clock starts from here
      await sleep(10_000);
      xhr.progress(Number.POSITIVE_INFINITY);
      xhr.progress(length + 1);
      xhr.progress(Math.floor(length / 2));
      xhr.progress(1);
      // …and then nothing at all: the body has stopped.
    };
    chunkPlans = [poisonThenSilence, applyChunk];
    let stalledAt: number | null = null;
    /** The fake clock's own reading when a figure that actually moved bytes arrived — the
     * point the inactivity timer is armed from, and the only start this claim needs. */
    let armedAt: number | null = null;

    const commit = await complete(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), {
        onProgress: (progress) => {
          if (armedAt === null && progress.phase === 'uploading' && progress.sentBytes > 0) {
            armedAt = Date.now();
          }
          if (progress.phase === 'stalled' && stalledAt === null) stalledAt = Date.now();
        },
      }),
    );

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(stalledAt, 'the stopped body was called stalled').not.toBeNull();
    expect(armedAt, 'a figure moved bytes before the body went silent').not.toBeNull();
    const waited = (stalledAt ?? 0) - (armedAt ?? 0);
    // Thirty seconds from the last figure that actually moved bytes — the poisoned events
    // ten seconds in bought the body no grace at all. Measured between the two arrivals on
    // this one clock, so the window is exact: a re-arm by any poison event would land at
    // forty, and a missing arm would never land at all.
    expect(waited, 'a full thirty seconds of silence').toBeGreaterThanOrEqual(30_000);
    expect(waited, 'and not one second more for figures that moved nothing').toBeLessThan(31_000);
  });

  it('ignores a payload figure that arrives after the body was handed over', async () => {
    resetServer(2500, 1024);
    const handover: ChunkPlan = async (xhr, call) => {
      const offset = offsetOf(call.url);
      const length = call.body.byteLength;
      if (srv.state === 'open' && offset === srv.received) {
        srv.received = Math.min(srv.received + length, srv.bytes);
      }
      xhr.progress(Math.floor(length / 2));
      xhr.bodySent(); // the body is on the wire: the reply wait, not the payload clock
      await sleep(10_000);
      xhr.progress(length); // a late figure for bytes nobody is still sending
      xhr.progress(Number.POSITIVE_INFINITY);
      await sleep(30_000);
      xhr.answer(200, view(srv)); // the reply comes on the reply's own clock
      xhr.progress(length); // and a figure after the request is over changes nothing
    };
    chunkPlans = [handover];
    const events: UploadProgress[] = [];

    const commit = await complete(
      uploadFileInChunks(newJob(new Blob([contentOf(2500)])), {
        onProgress: (progress) => events.push(progress),
      }),
    );

    expect(commit).toEqual({ etag: ETag, bytes: 2500 });
    expect(events.map((event) => event.phase), 'a body on the wire never stalls').not.toContain(
      'stalled',
    );
    expect(FakeXhr.instances[0]!.aborted, 'and nothing re-armed the payload clock under it').toBe(false);
    // The late figures published nothing: `sentBytes` never claims the whole chunk from an
    // event that arrived after `upload.load`.
    expect(
      events.filter(
        (event) => event.phase === 'uploading' && event.acknowledgedBytes === 0 && event.sentBytes === 1024,
      ),
    ).toEqual([]);
  });
});
