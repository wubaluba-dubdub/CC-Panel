import { en, type TranslationKey } from '../i18n/en.js';

/**
 * The chunk upload's **state**: what a row is, what a server reply is allowed to say,
 * and how many bytes may be claimed on screen. Nothing else.
 *
 * ── What this file deliberately cannot do ────────────────────────────────────
 *
 * It never speaks HTTP, never constructs a network URL and never reads a bootstrap
 * global. `window.__BASE__` and `window.__CSRF_COOKIE__` belong to `lib/api.ts` and
 * `lib/router.tsx` alone, and every byte that goes over a socket leaves through
 * `lib/api.ts` — so this module is drivable from a Node test with no DOM, no window
 * and no server, which is exactly what `tests/unit/chunk-upload-client.test.ts` does.
 *
 * What lives here is the half that is easy to get wrong *silently*: the runtime check
 * on a server reply (a TypeScript cast is not a check), the byte accounting that keeps
 * wire progress and acknowledged bytes from being added to each other, and the two
 * helpers a job's identity rests on — a request id that is stable across create
 * retries, and the SHA-256 of a chunk.
 *
 * ── Wire bytes vs acknowledged bytes ─────────────────────────────────────────
 *
 * | figure | meaning | set by |
 * | :--- | :--- | :--- |
 * | `totalBytes` | the file's length, once, from the picker | the browser |
 * | `acknowledgedBytes` | the durable prefix the server has recorded | a validated `received` |
 * | `sentBytes` | `acknowledgedBytes` + this chunk's own progress | `xhr.upload` events |
 *
 * `sentBytes` is what the browser has *handed the network*, never what is on disk. A
 * retry resets it to `acknowledgedBytes`, because retransmitted bytes are not new file
 * bytes and a bar that only ever climbs during a retry would be a lie.
 */

/** The nine states a row is in while a batch runs. Words the screen prints. */
export type UploadPhase =
  | 'queued'
  | 'preparing'
  | 'uploading'
  | 'waiting'
  | 'retrying'
  | 'stalled'
  | 'finalizing'
  | 'done'
  | 'failed';

/**
 * Everything a row needs to draw itself, with no possibility of double counting:
 * one total, one acknowledged prefix, one speculative figure derived from them.
 */
export interface UploadProgress {
  readonly totalBytes: number;
  readonly acknowledgedBytes: number;
  readonly sentBytes: number;
  readonly phase: UploadPhase;
}

/**
 * The one constructor of a figure set.
 *
 * `lib/api.ts` is the only file that talks to the server, and its own scan (M2.2's, which
 * reads every client file for field names the *project* API does not return) forbids the
 * first figure's name from appearing there at all. Building the set here keeps both true:
 * the driver passes four numbers, and the names they are published under live in the one
 * file that owns this shape.
 *
 * @param total the file's length, once, from the picker — never re-read from a reply
 * @param acknowledged the durable prefix, moved only by a validated `received`
 * @param sent the speculative figure the driver has already derived from the two above;
 *   this function adds nothing to it, so no caller can produce a sum of wire and durable bytes
 */
export function uploadFigures(
  phase: UploadPhase,
  total: number,
  acknowledged: number,
  sent: number,
): UploadProgress {
  return { totalBytes: total, acknowledgedBytes: acknowledged, sentBytes: sent, phase };
}

/** The five states the journal can be in (`UploadsService.UploadState`). */
export type UploadState = 'open' | 'finalizing' | 'committed' | 'aborted' | 'expired';

/**
 * `UploadView`, redeclared for the browser.
 *
 * The server's own type lives in `src/server/services/uploads.service.ts` and no
 * browser file may import it — that would pull `node:fs` into the bundle. The two are
 * kept honest by `parseUploadView`, which is the check the type cannot be: every field
 * is read at runtime and refused if it is not a shape this client may loop on.
 */
export interface UploadView {
  readonly uploadId?: string;
  readonly received: number;
  readonly bytes: number;
  readonly maxBytes: number;
  readonly chunkBytes: number;
  readonly state: UploadState;
  readonly expiresAt: string;
  readonly etag?: string;
  /** Present only when reconciliation could not prove the outcome. */
  readonly recovery?: 'unknown';
}

/** `POST /finalize`'s body: the only evidence a commit happened. */
export interface UploadCommit {
  readonly etag: string;
  readonly bytes: number;
}

/**
 * A reply this client may not act on.
 *
 * Raised **before** any subsequent mutation, never turned into a retry: a body the
 * panel cannot parse is a reason to stop rather than a reason to ask again, because
 * the second answer would have to be believed for the same lack of reason.
 */
export class UploadContractError extends Error {
  constructor(readonly field: string) {
    // The field name is a bug's worth of detail for a stack trace and never reaches the
    // screen: the row shows a dictionary key, not a shape assertion.
    super(`upload contract: ${field}`);
    this.name = 'UploadContractError';
  }
}

/** A terminal refusal that has no dictionary code of its own: `recovery` was `unknown`. */
export class UploadUnrecoverableError extends Error {
  constructor(readonly reason: 'recovery' | 'redirect' | 'inconsistent' | 'terminal') {
    super(`upload stopped: ${reason}`);
    this.name = 'UploadUnrecoverableError';
  }
}

/**
 * The request's local deadline expired — the 300-second response budget of a control
 * call, or the response wait after a chunk body completed.
 *
 * This is an **ambiguous outcome, not a cancel**: the panel does not know whether the
 * server did the work, so the job keeps its identity and the answer is sought by
 * reading status. It is never the caller's `AbortError` and never reported as one.
 */
export class UploadDeadlineError extends Error {
  constructor(readonly phase: 'control' | 'response') {
    super(`upload deadline: ${phase}`);
    this.name = 'UploadDeadlineError';
  }
}

/** A chunk body that stopped producing progress for the whole inactivity budget. */
export class UploadStalledError extends Error {
  constructor() {
    super('upload stalled');
    this.name = 'UploadStalledError';
  }
}

/**
 * The outcome of a request is not known: the reply never arrived, or it arrived
 * saying nothing happened when the body was fully sent.
 *
 * Ambiguity is never resolved by *guessing* the other way round — the offset is not
 * advanced and no new job is opened. The driver asks this same job how far it got and
 * acts only on the answer.
 */
export class UploadAmbiguousError extends Error {
  constructor(readonly operation: 'chunk' | 'finalize') {
    super(`upload outcome unknown: ${operation}`);
    this.name = 'UploadAmbiguousError';
  }
}

/** The reply arrived from a different address than the one requested. See `lib/api.ts`. */
export class UploadRedirectError extends Error {
  constructor() {
    super('upload answered from an unexpected address');
    this.name = 'UploadRedirectError';
  }
}

/** A 429. Carries the server's own wait so it can be shown rather than guessed. */
export class UploadRateLimited extends Error {
  constructor(readonly retryAfterSeconds: number | null) {
    super('upload rate limited');
    this.name = 'UploadRateLimited';
  }
}

// ── The runtime contract ─────────────────────────────────────────────────────

/** A job id: 22 URL-safe base64 characters, `UploadsService.isValidId`. */
const UPLOAD_ID = /^[A-Za-z0-9_-]{22}$/;

/** A strong validator as the file routes write one: a quoted opaque string. */
const ETAG = /^"[^"\r\n]+"$/;

const STATES: readonly UploadState[] = ['open', 'finalizing', 'committed', 'aborted', 'expired'];

/**
 * The ceiling on an advertised chunk size, in bytes.
 *
 * Not a protocol constant — the server says what it wants — but a bound on what this
 * client will *believe* before it slices a `Blob` that many bytes at a time. The
 * version in the field advertises 256 KiB; anything an order of magnitude past that is
 * a reply from something that is not this panel, and slicing for it would be the
 * mistake that loses the file.
 */
export const MAX_ADVERTISED_CHUNK_BYTES = 16 * 1024 * 1024;

function count(raw: unknown, field: string, min: number, max: number): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw)) throw new UploadContractError(field);
  if (raw < min || raw > max) throw new UploadContractError(field);
  return raw;
}

/**
 * Reads a view, or refuses it.
 *
 * Every field is checked because every field is about to be used: `received` indexes a
 * slice, `chunkBytes` sizes it, `bytes` decides when the loop ends, and `state` decides
 * whether the loop may run at all. `expect` pins the two figures this client already
 * knows — the file's own length and the id it captured once — because a server that
 * answers with a *different* total is not this upload, whatever it says its id is.
 */
export function parseUploadView(
  raw: unknown,
  expect?: { readonly bytes?: number; readonly uploadId?: string },
): UploadView {
  if (typeof raw !== 'object' || raw === null) throw new UploadContractError('view');
  const view = raw as Record<string, unknown>;

  const bytes = count(view.bytes, 'bytes', 0, Number.MAX_SAFE_INTEGER);
  const maxBytes = count(view.maxBytes, 'maxBytes', 0, Number.MAX_SAFE_INTEGER);
  const received = count(view.received, 'received', 0, Number.MAX_SAFE_INTEGER);
  const chunkBytes = count(view.chunkBytes, 'chunkBytes', 1, MAX_ADVERTISED_CHUNK_BYTES);

  if (bytes > maxBytes) throw new UploadContractError('bytes');
  if (received > bytes) throw new UploadContractError('received');
  if (expect?.bytes !== undefined && expect.bytes !== bytes) throw new UploadContractError('bytes');

  const state = view.state;
  if (typeof state !== 'string' || !STATES.includes(state as UploadState)) {
    throw new UploadContractError('state');
  }
  if (typeof view.expiresAt !== 'string' || Number.isNaN(Date.parse(view.expiresAt))) {
    throw new UploadContractError('expiresAt');
  }
  if (view.recovery !== undefined && view.recovery !== 'unknown') {
    throw new UploadContractError('recovery');
  }
  if (view.etag !== undefined && (typeof view.etag !== 'string' || !ETAG.test(view.etag))) {
    throw new UploadContractError('etag');
  }

  let uploadId: string | undefined;
  if (view.uploadId !== undefined) {
    if (typeof view.uploadId !== 'string' || !UPLOAD_ID.test(view.uploadId)) {
      throw new UploadContractError('uploadId');
    }
    uploadId = view.uploadId;
  }
  if (expect?.uploadId !== undefined && uploadId !== undefined && uploadId !== expect.uploadId) {
    throw new UploadContractError('uploadId');
  }

  return {
    ...(uploadId === undefined ? {} : { uploadId }),
    received,
    bytes,
    maxBytes,
    chunkBytes,
    state: state as UploadState,
    expiresAt: view.expiresAt,
    ...(view.etag === undefined ? {} : { etag: view.etag as string }),
    ...(view.recovery === undefined ? {} : { recovery: 'unknown' as const }),
  };
}

/**
 * The commit, or nothing.
 *
 * A finalize answer is the one reply this protocol treats as proof, so it is the one
 * that is checked hardest: the byte count must be this file's own length, and the
 * validator must be a validator. Anything else means the outcome is still unproven and
 * the client re-reads status rather than declaring a success it cannot show.
 */
export function parseUploadCommit(raw: unknown, expectBytes: number): UploadCommit {
  if (typeof raw !== 'object' || raw === null) throw new UploadContractError('commit');
  const body = raw as Record<string, unknown>;
  const bytes = count(body.bytes, 'commit.bytes', 0, Number.MAX_SAFE_INTEGER);
  if (bytes !== expectBytes) throw new UploadContractError('commit.bytes');
  if (typeof body.etag !== 'string' || !ETAG.test(body.etag)) throw new UploadContractError('commit.etag');
  return { etag: body.etag, bytes };
}

// ── Bytes ────────────────────────────────────────────────────────────────────

/**
 * The next chunk's exact length: `min(chunkBytes, total - received)`.
 *
 * Every append fills the advertised chunk, except the last one, which is whatever is
 * left. There is no smaller sub-chunking: the server's allowance is computed from the
 * same two numbers, and a short write inside the allowance would be answered `409` for
 * a gap the client invented.
 */
export function chunkLength(total: number, received: number, chunkBytes: number): number {
  if (total <= received) return 0;
  return Math.min(chunkBytes, total - received);
}

/**
 * Bytes to show while one chunk is in flight: the acknowledged prefix plus this
 * chunk's own progress, clamped to the chunk.
 *
 * `event.total` and `lengthComputable` are never consulted — a browser that cannot
 * compute a length would report a total of 0 and turn a moving bar into a stuck one.
 * An event that claims more than the chunk holds is clamped to the chunk, so a
 * malformed progress event can show 100% of the chunk but never 100% of the file.
 */
export function sentWithinChunk(acknowledged: number, loaded: number, chunk: number): number {
  if (!Number.isFinite(loaded) || loaded <= 0) return acknowledged;
  return acknowledged + Math.min(loaded, chunk);
}

/**
 * The fraction the bar shows, as `sent / total`.
 *
 * A zero-byte file is a real upload — `create` then `finalize`, no chunk — and its
 * fraction is 0 until it is committed and 1 afterwards. Division is guarded rather
 * than special-cased at the call site, because `0 / 0` is `NaN` and a `NaN` reaches
 * `Intl.NumberFormat` as `NaN%` on both screens.
 */
export function progressFraction(sent: number, total: number): number {
  if (total <= 0) return sent > 0 ? 1 : 0;
  const ratio = sent / total;
  if (!Number.isFinite(ratio)) return 0;
  return Math.min(1, Math.max(0, ratio));
}

// ── Identity and digests ─────────────────────────────────────────────────────

/** The `requestId` alphabet: `uploadCreateBody`'s own `^[A-Za-z0-9_-]{16,64}$`. */
const REQUEST_ID = /^[A-Za-z0-9_-]{16,64}$/;

/**
 * One id per picked file, generated once and reused by every create attempt.
 *
 * This is what makes a lost create reply safe: the second request is the *same*
 * request as far as the server's idempotency key is concerned, so it answers `200`
 * with the job that already exists instead of reserving a second one. `Math.random`
 * is not used and neither is anything derived from the path, the size or the clock —
 * a key that a collision could produce is a key that could merge two jobs.
 *
 * The encoding is base64url over 18 random bytes: 24 characters, inside the 16..64
 * window, drawn from the accepted set with no padding to strip.
 */
export function newUploadRequestId(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) out += BASE64URL.charAt(byte & 63);
  return out;
}

const BASE64URL = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

/** True for an id this client could have produced — checked before it is reused. */
export function isUploadRequestId(value: unknown): value is string {
  return typeof value === 'string' && REQUEST_ID.test(value);
}

/**
 * SHA-256 of exactly these bytes, as lower-case hex: the `X-Upload-Sha256` the server
 * re-hashes the body it read and compares byte for byte.
 *
 * Web Crypto, in the browser; no dependency, no worker, no own implementation of a
 * primitive whose whole value is that it is not one somebody wrote.
 */
export async function sha256Hex(data: ArrayBuffer | Uint8Array<ArrayBuffer>): Promise<string> {
  // A view is passed through as a view: `BufferSource` honours its own offset and
  // length, and copying first would allocate a second buffer per chunk for nothing.
  const digest = await crypto.subtle.digest('SHA-256', data);
  let out = '';
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, '0');
  return out;
}

// ── The shared pause between the two workers ─────────────────────────────────

/**
 * The one backoff clock both upload workers read.
 *
 * Two workers that each retry on their own schedule retry *together* — the thundering
 * herd a rate limit exists to prevent. Pausing is therefore a property of the batch
 * rather than of a row: whichever worker backs off first moves this deadline, and the
 * other waits it out before its own next attempt. The delay is abortable, so leaving
 * the page during a wait is instant rather than up to a full backoff.
 */
export class UploadPauseGate {
  #until = 0;

  /** Moves the shared deadline forward. Never shortens an existing wait. */
  pause(ms: number): void {
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.#until = Math.max(this.#until, Date.now() + ms);
  }

  /** Milliseconds the shared deadline still holds — for a UI that wants to show a wait. */
  remaining(now: number = Date.now()): number {
    return Math.max(0, this.#until - now);
  }

  /**
   * Resolves once the shared deadline has passed **as it stands when this call wakes**;
   * rejects at once if `signal` aborts.
   *
   * The deadline is re-read after every sleep rather than snapshotted once: another worker
   * is free to move it *while* this one is asleep, and a waiter that resolved against the
   * figure it took at entry would be admitted to a bucket the server is still refusing —
   * which is precisely the herd a shared clock exists to prevent. Each sleep is a single
   * `abortableDelay`, so every exit path clears its timer and its listener, and an abort
   * lands between two sleeps rather than at the end of one.
   */
  async wait(signal: AbortSignal): Promise<void> {
    for (;;) {
      if (signal.aborted) throw abortError();
      const wait = this.remaining();
      if (wait === 0) return;
      await abortableDelay(wait, signal);
      // Loop: the deadline may have moved while this waiter slept.
    }
  }
}

/** The one `AbortError` shape: a `DOMException` where one exists, an Error elsewhere. */
export function abortError(): Error {
  if (typeof DOMException === 'function') return new DOMException('aborted', 'AbortError');
  const err = new Error('aborted');
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

/**
 * A delay that stops the moment `signal` aborts, leaving no timer behind.
 *
 * Every exit path here clears the timeout *and* the listener: a backoff that outlived
 * the batch would keep a Node event loop — or a tab — alive for a wait nobody is
 * waiting for any more.
 */
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortError());
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      reject(abortError());
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

// ── What may be tried again ──────────────────────────────────────────────────

/** Attempts allowed per operation — create, chunk, finalize — the first one included. */
export const MAX_ATTEMPTS = 3;

/** Attempts allowed of the status reads that reconcile an ambiguous outcome. */
export const MAX_STATUS_PROBES = 3;

/**
 * A 429 is waited out automatically only while the wait is short enough to be a wait
 * rather than a decision. Past this, the server's own `Retry-After` is shown, the row
 * stops, and the retry is the operator's next click — truncating the header and going
 * early would spend the next attempt on a bucket that is still empty.
 */
export const MAX_AUTO_RETRY_AFTER_SECONDS = 30;

/** The shared backoff ladder. Short: the bound is the attempt count, not the delay. */
export const RETRY_BACKOFF_MS: readonly number[] = [250, 1000];

/**
 * May this failure be attempted again, on the **same** job?
 *
 * The list is closed on purpose. A `409` from a name that is taken, a `413` from a
 * file over the cap, an `invalid_path`, a `403` that is not the existing step-up
 * rule and an unknown job are all answers the second request would receive again —
 * retrying them is a loop that ends only by burning every attempt. What is here is
 * what a brief network loss or a momentary outage produces: no status at all, the
 * local deadline, a stalled body, a `408`, a `429`, or a transient `5xx`.
 *
 * `UploadUnrecoverableError` and `UploadContractError` are absent by construction:
 * neither is ever a reason to ask again.
 */
export function isRetryableUploadFailure(err: unknown): boolean {
  if (isAbortError(err)) return false;
  if (err instanceof UploadContractError) return false;
  if (err instanceof UploadUnrecoverableError) return false;
  if (err instanceof UploadDeadlineError) return true;
  if (err instanceof UploadStalledError) return true;
  if (err instanceof UploadAmbiguousError) return true;
  if (err instanceof UploadRateLimited) return true;
  // `ApiError` and `NetworkError` arrive structurally: an object with a numeric status,
  // or one with the `network` code. Importing them here would be a cycle, and the shape
  // is the contract `lib/api.ts` already publishes.
  const candidate = err as { status?: unknown; code?: unknown } | null;
  if (candidate === null || typeof candidate !== 'object') return false;
  if (candidate.code === 'network') return true;
  if (typeof candidate.status !== 'number') return false;
  if (candidate.status === 408 || candidate.status === 429) return true;
  return candidate.status >= 500 && candidate.status <= 599;
}

/**
 * A row's failure, as a key both dictionaries carry.
 *
 * The upload's own failures are named here; everything else — an `ApiError`'s closed
 * code, a network failure — is left to `lib/files.ts`'s `errorKeyOf`, which is the
 * mapping every other screen already uses. Never a server-written sentence: the reply
 * body is read for a *code*, and the words on screen come from the dictionary.
 */
export function uploadErrorKeyOf(err: unknown): TranslationKey | null {
  if (err instanceof UploadUnrecoverableError) {
    switch (err.reason) {
      case 'recovery':
        return 'files.uploadRecoveryUnknown';
      case 'redirect':
        return 'files.uploadRedirected';
      case 'inconsistent':
        return 'files.uploadInconsistent';
      default:
        return 'files.uploadRefused';
    }
  }
  if (err instanceof UploadContractError) return 'files.uploadBadResponse';
  // The one reply this transport refuses *after* the fact: the address it came from is not
  // the address that was asked for, and the row says so rather than falling through to the
  // generic "something went wrong" every other failure maps to.
  if (err instanceof UploadRedirectError) return 'files.uploadRedirected';
  if (err instanceof UploadStalledError) return 'files.uploadStalled';
  if (err instanceof UploadAmbiguousError) return 'files.uploadNoReply';
  if (err instanceof UploadDeadlineError) return 'files.uploadNoReply';
  if (err instanceof UploadRateLimited) return 'error.rateLimited';
  // A dictionary key that does not exist would render its own name; nothing reaches
  // the screen that `en` does not hold.
  return null;
}

/** Every key `uploadErrorKeyOf` can return, so the dictionaries are checkable in one place. */
export const UPLOAD_ERROR_KEYS: readonly TranslationKey[] = [
  'files.uploadRecoveryUnknown',
  'files.uploadRedirected',
  'files.uploadInconsistent',
  'files.uploadRefused',
  'files.uploadBadResponse',
  'files.uploadStalled',
  'files.uploadNoReply',
  'error.rateLimited',
];

/** Every key exists, in both languages, and says something. Checked by the unit suite. */
export function allUploadErrorKeysPresent(): boolean {
  return UPLOAD_ERROR_KEYS.every((key) => typeof en[key] === 'string' && en[key].trim() !== '');
}

// ── One picked file, one job ─────────────────────────────────────────────────

/**
 * Everything this row's explicit retry needs, **in memory and for this session only**.
 *
 * Nothing here is written to `localStorage` or IndexedDB, and nothing could be: a
 * `File`, a job id and a cookie are exactly the three things a page must not persist.
 * There is therefore no claim of resuming across a reload — a reload loses the batch,
 * and the server's own TTL reaps what no client came back for.
 *
 * Matching is never by name or size. `requestId` is the only thing that ties a retry to
 * its job, and a freshly picked file gets a fresh one: two files called `dump.sql` are
 * two jobs, and a completed row is never reopened because a later pick looks like it.
 */
export interface ChunkUploadJob {
  readonly uuid: string;
  readonly path: string;
  /** The `File` object as the picker handed it over. One snapshot, kept for every retry. */
  readonly file: Blob;
  /** Stable across every create attempt — the server's idempotency key. */
  readonly requestId: string;
  /** Captured once from the create reply. Null while no job exists yet. */
  uploadId: string | null;
  /** The advertised request size, from the first reply that carried it. */
  chunkBytes: number;
  /** The durable prefix. Moved only by a validated `received`, never by a progress event. */
  acknowledgedBytes: number;
  /** A finalize has been attempted: after this, an abort is a guess and is not sent. */
  finalizeAttempted: boolean;
  /** A commit has been proven — the only state in which a row may say "done". */
  committed: boolean;
  /**
   * May a *courtesy* abort still be sent for this job when the page retires it?
   *
   * This is the transport's own verdict, and the only one cleanup is allowed to read:
   * a UI label, an exception, a click, a new run or an aborted probe never moves it.
   * `lib/api.ts` holds it down the moment a reply leaves the outcome unproved — the
   * journal said it could not prove itself, or a failure arrived that cannot be
   * attributed either way — and lifts it only when a **validated authoritative view**
   * resolves the uncertainty *and* the state it names is one a courtesy may retire
   * (`open`). A committed, finalizing or terminal job is never retired as a courtesy.
   */
  retirable: boolean;
}

/**
 * A new job for one picked file: a fresh `requestId`, an empty acknowledged prefix and
 * no id, because no request has been made yet.
 */
export function newChunkUploadJob(input: {
  readonly uuid: string;
  readonly path: string;
  readonly file: Blob;
  readonly requestId?: string;
}): ChunkUploadJob {
  return {
    uuid: input.uuid,
    path: input.path,
    file: input.file,
    requestId: input.requestId ?? newUploadRequestId(),
    uploadId: null,
    chunkBytes: 0,
    acknowledgedBytes: 0,
    finalizeAttempted: false,
    committed: false,
    retirable: true,
  };
}

/**
 * The **narrow update contract** for {@link ChunkUploadJob.retirable}: two named verbs,
 * and no third way to move the flag.
 *
 * The point is that the decision lives in one module. A screen that could flip the flag
 * itself could flip it for the wrong reason — on a click, on an exception, on a label the
 * dictionary happens to print — and the whole question this state exists for is whether
 * the *transport* has proved anything. `lib/api.ts` is therefore the only caller, and it
 * calls it only from the two places that have the evidence: a reply that cannot be
 * attributed, and a view that was parsed and judged.
 */
export function holdFromCleanup(job: ChunkUploadJob): void {
  job.retirable = false;
}

/**
 * The outcome is proved again: a validated authoritative view resolved the uncertainty
 * and named a state. `open` is the only state a courtesy abort may be sent for, so that
 * is the only state this lifts protection for — a committed, finalizing or terminal job
 * stays held, whatever the run does next.
 */
export function releaseForCleanup(job: ChunkUploadJob, state: UploadState): void {
  job.retirable = state === 'open';
}
