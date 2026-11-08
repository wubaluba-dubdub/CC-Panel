import type {
  CreateProjectRequest,
  ErrorCode,
  ErrorResponse,
  ExportListResponse,
  FileListResponse,
  FileSaveResponse,
  FileTextResponse,
  ProjectDto,
  ProjectListResponse,
  StepUpResponse,
  UpdateProjectRequest,
} from '../../shared/types.js';
import { isErrorCode } from '../../shared/types.js';
import {
  MAX_ATTEMPTS,
  MAX_AUTO_RETRY_AFTER_SECONDS,
  MAX_STATUS_PROBES,
  RETRY_BACKOFF_MS,
  UploadAmbiguousError,
  UploadContractError,
  UploadDeadlineError,
  UploadPauseGate,
  UploadRateLimited,
  UploadRedirectError,
  UploadStalledError,
  UploadUnrecoverableError,
  abortError,
  abortableDelay,
  chunkLength,
  holdFromCleanup,
  isAbortError,
  isRetryableUploadFailure,
  parseUploadCommit,
  parseUploadView,
  releaseForCleanup,
  sentWithinChunk,
  sha256Hex,
  type ChunkUploadJob,
  type UploadCommit,
  uploadFigures,
  type UploadProgress,
  type UploadState,
  type UploadView,
} from './upload-state.js';

/**
 * The only place in the client that speaks HTTP.
 *
 * Everything a screen needs to get wrong lives here once: the base path, the CSRF pair, the
 * 401 that means *sign in again*, the 403 that means *confirm it is you*, and the 429 that
 * means *wait* rather than *failed*. A component that built its own `fetch` would have to get
 * all five right, and would get the fifth wrong.
 *
 * ── Four rules, none of them negotiable ─────────────────────────────────────
 *
 * 1. **The base path comes from `window.__BASE__`**, which `bootstrap.js` set. It is secret and
 *    per-installation; nothing in the bundle may contain it, and nothing but this file may
 *    build a URL.
 * 2. **The CSRF cookie is read by the name the server gave**, `window.__CSRF_COOKIE__`. It is
 *    `__Secure-panel_csrf` over https and `panel_csrf` over loopback http, and
 *    `plugins/cookies.ts` is the only file allowed to decide which — so a hard-coded name
 *    would work on one deployment and 403 on every mutation on the other, with a
 *    correct-looking cookie in the jar and nothing in the console.
 * 3. **No body is ever logged.** Not on failure, not in development. The bodies here include a
 *    password, a TOTP secret, ten recovery codes and a revealed credential; `console.log` in a
 *    browser is a buffer somebody else's extension can read.
 * 4. **`credentials: 'same-origin'`**, explicitly. The default for `fetch` is `same-origin`
 *    already, but the cookie *is* the authentication here and a default that changed under us
 *    would be a silent logout on every request.
 */

/** What a caller catches. Carries the code, never a server-written sentence. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ErrorCode;
  /** Whole seconds, from `Retry-After`, when the server said to wait. */
  readonly retryAfterSeconds: number | null;

  constructor(status: number, code: ErrorCode, retryAfterSeconds: number | null = null) {
    // The message is for a stack trace in a devtools pane, never for display: every sentence
    // the operator reads comes from the dictionary, keyed by `code`.
    super(`api ${status} ${code}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** The panel could not be reached at all — DNS, TLS, offline, a killed container. */
export class NetworkError extends Error {
  readonly code = 'network' as const;

  constructor() {
    // No cause, and no message from the underlying error: a `TypeError: Failed to fetch`
    // reads as a bug in the panel, and the operator's next move is the same either way.
    super('api unreachable');
    this.name = 'NetworkError';
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * What the client does when the server says the session is gone, or that this action needs a
 * fresh confirmation.
 *
 * Registered by the shell rather than imported by it, because the alternative is a circular
 * import between the API layer and the component that renders a dialog. `onUnauthenticated`
 * drops to the login screen; `onStepUpRequired` opens the prompt and resolves `true` once the
 * step-up succeeded.
 */
export interface ApiHandlers {
  onUnauthenticated?: () => void;
  onStepUpRequired?: () => Promise<boolean>;
}

let handlers: ApiHandlers = {};

export function setApiHandlers(next: ApiHandlers): void {
  handlers = next;
}

function basePath(): string {
  const base = window.__BASE__;
  if (typeof base !== 'string' || base === '') {
    // This is the failure that presents as a blank page: `bootstrap.js` did not run, or ran and
    // was blocked by the CSP. Saying so is worth more than a stack of 404s — **but only to
    // whoever reads a stack trace.** The request-path call sites sit inside `perform`'s `try`,
    // and its `catch` converts whatever is thrown here into the same generic `NetworkError` a
    // dead server produces, so this message never reaches the screen and never reaches
    // `onError`. The one call outside that path is `fileDownloadUrl`, whose URL a screen reads
    // at render time on a bundle that is equally unserviceable. Keep the message; do not expect
    // it to surface.
    throw new Error('panel: window.__BASE__ is missing — bootstrap.js did not run');
  }
  return base;
}

/**
 * The double-submit token, read from the cookie the server set.
 *
 * Returns null rather than throwing when it is absent: a `GET` does not need it, and a request
 * with no session has no token to send — the server exempts both, and answering 401 for the
 * second is the route's job rather than this function's.
 */
export function readCsrfToken(): string | null {
  const name = window.__CSRF_COOKIE__;
  if (typeof name !== 'string' || name === '') return null;
  // A cookie value is percent-encoded by the server's serialiser, so it has to be decoded
  // before it goes into a header the server compares byte for byte.
  for (const part of document.cookie.split(';')) {
    const [rawName, ...rest] = part.trim().split('=');
    if (rawName === name) {
      try {
        return decodeURIComponent(rest.join('='));
      } catch {
        return rest.join('=');
      }
    }
  }
  return null;
}

interface RequestOptions {
  /** Suppress the automatic step-up retry. Used by the step-up call itself. */
  noStepUp?: boolean;
  /**
   * Suppress the drop-to-login on 401. Used by `me()`, which asks *whether* there is one, and
   * by `requestStepUp()`, whose 401 means *wrong credentials* rather than *session gone*.
   */
  noRedirect?: boolean;
  /**
   * Suppress **both** automatic auth handlers: no sign-in redirect, no step-up challenge.
   *
   * One flag rather than two, because the only caller that wants it — a page that is on its
   * way out and is retiring a job as a courtesy — must never raise a dialog nobody is left to
   * answer, and never drop a screen that has already unmounted to a login form.
   */
  silent?: boolean;
  signal?: AbortSignal;
}

/** One request on the wire, shared by {@link send} and {@link sendRaw}. */
interface Wire {
  method: Method;
  /** Panel-relative, without the base path. */
  path: string;
  /** A JSON body. Excluded when `raw` is present. */
  body?: unknown;
  /** A raw body and its content type: `text/plain` for the editor, octet-stream for uploads. */
  raw?: { data: BodyInit; contentType: string };
  /** Extra request headers, merged over the defaults. */
  headers?: Record<string, string>;
  options?: RequestOptions;
}

/**
 * The single fetch; returns the parsed value **and** the `ETag` header, because the file
 * routes put the optimistic-concurrency validator there rather than in the body.
 */
async function perform<T>(wire: Wire): Promise<{ value: T; etag: string | null }> {
  const options = wire.options ?? {};
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (wire.raw !== undefined) {
    headers['Content-Type'] = wire.raw.contentType;
  } else if (wire.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  for (const [name, value] of Object.entries(wire.headers ?? {})) headers[name] = value;

  // Safe methods are exempt server-side, so the header is sent only where it is checked.
  if (wire.method !== 'GET') {
    const token = readCsrfToken();
    if (token !== null) headers['X-CSRF-Token'] = token;
  }

  const body =
    wire.raw !== undefined
      ? wire.raw.data
      : wire.body === undefined
        ? undefined
        : JSON.stringify(wire.body);

  let response: Response;
  try {
    response = await fetch(`${basePath()}${wire.path}`, {
      method: wire.method,
      headers,
      credentials: 'same-origin',
      // Never follow a redirect: every route answers JSON, and a redirect would mean
      // something sits in front of the panel that the CSP and origin check were not told about.
      redirect: 'error',
      cache: 'no-store',
      ...(body === undefined ? {} : { body }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
  } catch (err) {
    // An abort is the caller's own doing and must not be reported as the panel being down.
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new NetworkError();
  }

  if (response.ok) {
    // **Empty bodies are success, not parse failures.** mkdir `201`, rename `200` and
    // delete `204` answer with nothing, so the text is parsed only when there is text.
    const text = await response.text();
    const value = (text === '' ? undefined : (JSON.parse(text) as T)) as T;
    return { value, etag: response.headers.get('etag') };
  }

  const code = await codeOf(response);

  // ── 403 step_up_required: prompt, then retry exactly once ────────────────
  //
  // Once, and only for this code. A loop would turn a step-up the operator keeps cancelling
  // into a dialog they cannot escape, and retrying any other 403 would retry a CSRF failure
  // that will fail identically. The retry is marked `noStepUp` so a second 403 propagates.
  if (
    response.status === 403 &&
    code === 'step_up_required' &&
    options.noStepUp !== true &&
    options.silent !== true &&
    handlers.onStepUpRequired !== undefined
  ) {
    const granted = await handlers.onStepUpRequired();
    if (granted) return perform<T>({ ...wire, options: { ...options, noStepUp: true } });
  }

  if (response.status === 401 && options.noRedirect !== true && options.silent !== true) {
    // The session is gone — expired, revoked from another device, or rotated out from under a
    // stale tab. The shell drops to the login screen; the throw still happens, so the caller
    // does not carry on as though it had data.
    handlers.onUnauthenticated?.();
  }

  const retryAfter = response.headers.get('retry-after');
  const seconds = retryAfter === null ? null : Number.parseInt(retryAfter, 10);
  throw new ApiError(
    response.status,
    code,
    seconds !== null && Number.isFinite(seconds) ? seconds : null,
  );
}

async function send<T>(
  method: Method,
  path: string,
  body?: unknown,
  options: RequestOptions = {},
): Promise<T> {
  const { value } = await perform<T>(
    body === undefined ? { method, path, options } : { method, path, body, options },
  );
  return value;
}

/**
 * A request with a raw body and caller-chosen headers, returning the response's `ETag`.
 * The editor `PUT` sends `text/plain;charset=utf-8` with `If-Match` and never
 * `?overwrite=1`; the upload `PUT` sends `application/octet-stream` with no overwrite
 * parameter either. The `ETag` comes back because that is where the validator of the
 * version just written lives.
 */
async function sendRaw<T>(
  method: Method,
  path: string,
  data: BodyInit,
  contentType: string,
  headers: Record<string, string> = {},
  options: RequestOptions = {},
): Promise<{ data: T; etag: string | null }> {
  const done = await perform<T>({ method, path, raw: { data, contentType }, headers, options });
  return { data: done.value, etag: done.etag };
}

/**
 * The code, or the closest honest guess.
 *
 * The body is always `{error, code}` from `app.setErrorHandler` — but "always" is a claim about
 * the server, and this runs in a browser that may have been handed something else entirely by
 * a proxy in front of the panel. An unparseable body maps to the status rather than throwing a
 * second error on top of the first.
 */
async function codeOf(response: Response): Promise<ErrorCode> {
  let body = '';
  try {
    body = await response.text();
  } catch {
    /* a body that cannot be read is judged on its status alone */
  }
  return codeFrom(response.status, body);
}

/**
 * The same judgment, for a reply that did not arrive through {@link perform}.
 *
 * The chunked upload reads its bodies out of an `XMLHttpRequest`, which hands over text
 * rather than a `Response` — so the mapping from a status (and a body's own `code`) to the
 * closed set lives once, and a `409` on a chunk is the same `exists` the editor's `409` is.
 */
function codeFrom(status: number, body: string): ErrorCode {
  try {
    const parsed = JSON.parse(body) as ErrorResponse | null;
    if (parsed !== null && isErrorCode(parsed.code)) return parsed.code;
  } catch {
    /* not JSON, or empty */
  }
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthenticated';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 406:
      // Both 406s — binary and over the editor cap — mean download-only, never a text edit;
      // the body's own code is read first, and this is the fallback when a proxy ate it.
      return 'too_large_for_editor';
    case 409:
      return 'conflict';
    case 412:
      // `If-Match` did not match: the file changed under the editor (§4).
      return 'stale_version';
    case 413:
      return 'too_large';
    case 428:
      // A write with no `If-Match`: a bug, not a state, and never an unconditional overwrite.
      return 'precondition_required';
    case 429:
      return 'rate_limited';
    case 507:
      // The volume is full, over quota, read-only or failing (§4 atomic saves).
      return 'io_failed';
    default:
      return 'server_error';
  }
}

export const api = {
  get: <T>(path: string, options?: RequestOptions): Promise<T> =>
    send<T>('GET', path, undefined, options),
  post: <T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> =>
    send<T>('POST', path, body, options),
  put: <T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> =>
    send<T>('PUT', path, body, options),
  patch: <T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> =>
    send<T>('PATCH', path, body, options),
  del: <T>(path: string, options?: RequestOptions): Promise<T> =>
    send<T>('DELETE', path, undefined, options),
};

/**
 * `POST /api/auth/step-up`, with the two flags that make a wrong credential a wrong credential
 * rather than a lost session.
 *
 * The server answers **401 `bad_credentials`** for a wrong password, a wrong or replayed code
 * or a wrong recovery code, and deliberately leaves the full session standing. So the client
 * must not run its "the session is gone" path on it:
 *
 *  - `noRedirect`: a 401 here must not fire `onUnauthenticated`. That handler is what calls
 *    `forget()`, and firing it is what dropped the whole shell to the sign-in screen from
 *    inside the dialog that had just been opened — with the original destructive request still
 *    pending behind it. The 401 is thrown back to the dialog as an `ApiError` instead, and the
 *    dialog renders its own generic, localized message.
 *  - `noStepUp`: step-up must never prompt for step-up. The prompt it would open is *this*
 *    dialog, so re-opening it from its own submission would be a loop with no way out.
 *
 * Both flags live here rather than at the call site, so a second caller cannot get them half
 * right: this is the one request in the client whose 401 does not mean *signed out*.
 */
export function requestStepUp(password: string, code: string): Promise<StepUpResponse> {
  return api.post<StepUpResponse>(
    '/api/auth/step-up',
    { password, code },
    { noStepUp: true, noRedirect: true },
  );
}

/**
 * The project routes, as functions rather than as string paths a screen has to build.
 *
 * Five of them, one per route, and every request and response type is the shared one the
 * server serialises — so a screen cannot drift from the contract, and a screen cannot build a
 * URL either: `basePath()` is still the only thing that knows the prefix. `uuid` is passed
 * through `encodeURIComponent` not because a uuid needs it but because *every* path parameter
 * goes through it, and the day one stops being a uuid the rule will already be in place.
 *
 * `deleteProject` answers `204` with no body, so it resolves to `undefined` rather than to an
 * empty object a caller might `await` and then read a field off.
 */
export function listProjects(options?: RequestOptions): Promise<ProjectListResponse> {
  return api.get<ProjectListResponse>('/api/projects', options);
}

export function getProject(uuid: string, options?: RequestOptions): Promise<ProjectDto> {
  return api.get<ProjectDto>(`/api/projects/${encodeURIComponent(uuid)}`, options);
}

export function createProject(
  body: CreateProjectRequest,
  options?: RequestOptions,
): Promise<ProjectDto> {
  return api.post<ProjectDto>('/api/projects', body, options);
}

export function updateProject(
  uuid: string,
  body: UpdateProjectRequest,
  options?: RequestOptions,
): Promise<ProjectDto> {
  return api.patch<ProjectDto>(`/api/projects/${encodeURIComponent(uuid)}`, body, options);
}

/**
 * Irreversible, and the server answers `403 step_up_required` when the session has not
 * re-confirmed in five minutes. Nothing here needs to special-case that: `send` prompts,
 * retries once, and this resolves only after the deletion actually happened.
 */
export function deleteProject(uuid: string, options?: RequestOptions): Promise<void> {
  return api.del<void>(`/api/projects/${encodeURIComponent(uuid)}`, options);
}

/**
 * `GET /api/exports?cursor=` — one page of portable export **records**, the metadata
 * list from `docs/PORTABILITY.md` §11. This is not an export: nothing here creates,
 * downloads or restores a backup, and there is no client call that could.
 *
 * The cursor is the server's own opaque token, sent back exactly as it arrived and
 * through `encodeURIComponent` like every query value. It is never decoded, edited or
 * built here — the token is opaque on purpose, and a client that could construct one
 * could also skip records.
 */
export function listExports(
  cursor?: string,
  options?: RequestOptions,
): Promise<ExportListResponse> {
  const query = cursor === undefined ? '' : `?cursor=${encodeURIComponent(cursor)}`;
  return api.get<ExportListResponse>(`/api/exports${query}`, options);
}

// ── The file routes (docs/FILES.md §8) ─────────────────────────────────────
// Seven of the eight routes; the eighth is {@link fileDownloadUrl}, which returns a URL
// for a browser navigation rather than a fetch, so a download never becomes a `Blob` here.
// None of the eight is step-up gated, so no call takes `RequestOptions`. Every path
// parameter goes through `encodeURIComponent` exactly once, which is what keeps a Persian
// name, a `%`, a `+` and an `&` byte-identical end to end.

/** `GET /files?path=&cursor=` — one page of a directory, cursor by name. */
export function listFiles(uuid: string, dir: string, cursor?: string): Promise<FileListResponse> {
  const query = `?path=${encodeURIComponent(dir)}${
    cursor === undefined ? '' : `&cursor=${encodeURIComponent(cursor)}`
  }`;
  return api.get<FileListResponse>(`/api/projects/${encodeURIComponent(uuid)}/files${query}`);
}

/** `GET /file?path=` — the text, its ETag and its byte count; `406` when binary or over the cap. */
export function readFile(uuid: string, path: string): Promise<FileTextResponse> {
  return api.get<FileTextResponse>(
    `/api/projects/${encodeURIComponent(uuid)}/file?path=${encodeURIComponent(path)}`,
  );
}

/**
 * `PUT /file?path=` — the editor's save, as a raw `text/plain;charset=utf-8` body.
 * `If-Match` carries the ETag of the version loaded; a mismatch is `412` and no write, so
 * an agent's edit between load and save can never be overwritten. No code path in the
 * client sends `overwrite=1`: a lost race is the operator's decision, made with both
 * versions in front of them.
 */
export function writeFile(
  uuid: string,
  path: string,
  text: string,
  etag: string,
): Promise<FileSaveResponse> {
  return sendRaw<FileSaveResponse>(
    'PUT',
    `/api/projects/${encodeURIComponent(uuid)}/file?path=${encodeURIComponent(path)}`,
    text,
    'text/plain;charset=utf-8',
    { 'If-Match': etag },
  ).then((done) => done.data);
}

/** `PUT /files?path=` — one uploaded file as raw bytes. No `overwrite` parameter, ever. */
export function uploadFile(uuid: string, path: string, blob: Blob): Promise<FileSaveResponse> {
  return sendRaw<FileSaveResponse>(
    'PUT',
    `/api/projects/${encodeURIComponent(uuid)}/files?path=${encodeURIComponent(path)}`,
    blob,
    'application/octet-stream',
  ).then((done) => done.data);
}

/** `POST /files/mkdir` — `201` with an empty body. */
export function makeDir(uuid: string, path: string): Promise<void> {
  return send<void>('POST', `/api/projects/${encodeURIComponent(uuid)}/files/mkdir`, { path });
}

/** `POST /files/rename` — `{ from, to }`, both through §2; `200` with an empty body. */
export function renameFile(uuid: string, from: string, to: string): Promise<void> {
  return send<void>('POST', `/api/projects/${encodeURIComponent(uuid)}/files/rename`, { from, to });
}

/** `DELETE /file?path=` — a file, or an **empty** directory; never a recursive one (§8). */
export function deleteFile(uuid: string, path: string): Promise<void> {
  return send<void>(
    'DELETE',
    `/api/projects/${encodeURIComponent(uuid)}/file?path=${encodeURIComponent(path)}`,
  );
}

/**
 * The download URL, for an `<a href>` — a browser navigation, not a fetch, built through
 * `basePath()` like every other URL. The response is `Content-Disposition: attachment`
 * with an RFC 5987 `filename*`, `application/octet-stream` regardless of the real type and
 * `Cache-Control: no-store` — so navigating here cannot render a workspace `.html` on the
 * panel's own origin, which would be stored XSS with the session in reach.
 */
export function fileDownloadUrl(uuid: string, path: string): string {
  return `${basePath()}/api/projects/${encodeURIComponent(uuid)}/download?path=${encodeURIComponent(path)}`;
}

// ── The chunked upload (M2.3 P6c2) ──────────────────────────────────────────
//
// {@link uploadFile} stays exactly what it was: one `PUT`, used by "New file" and by anything
// that writes a body it already holds in memory. What follows is the *other* way a file gets
// into the workspace, and it is the only one the picker uses: `POST /uploads` opens a job,
// `PUT /uploads/:id/chunk?offset=` appends one advertised slice at a time, `POST
// /uploads/:id/finalize` commits it, and `POST /uploads/:id/abort` retires a job that will
// never be committed. The five routes and their bodies are `src/server/routes/uploads.ts`.
//
// ── Why the binary body alone may use XMLHttpRequest ─────────────────────────
//
// `fetch` cannot report the progress of an upload: it resolves when the *response* arrives,
// and there is no event between "the body was handed over" and "the server answered". A
// percentage the operator can trust therefore needs `xhr.upload`'s progress events, which is
// the single reason this file constructs an `XMLHttpRequest` — for one `PUT` of one chunk,
// and for nothing else. Everything else in this section is `fetch` through {@link perform},
// so the base path, the CSRF pair, the 401 that means *sign in again*, the 403 step-up and
// the `redirect: 'error'` rule are the same rules the rest of the panel lives by.
//
// ── The redirect limitation, stated rather than papered over ─────────────────
//
// `fetch` can refuse a redirect outright (`redirect: 'error'`). `XMLHttpRequest` cannot: it
// follows a same-origin redirect and reports the *final* answer, with no flag to consult and
// no event to intercept. What this transport does instead is **detect after the fact**: every
// completed request's `responseURL` is compared against the address that was asked for, and a
// reply whose origin, path or query differ is refused as {@link UploadRedirectError} before a
// byte of it is believed. That is detection after a redirect happened, *not* prevention of
// one — the bytes left the panel either way. Prevention is not available on this API; a
// transport that could refuse one would have to be a service worker, which this panel does
// not ship.
//
// ── Three budgets, and none of them is a deadline on the whole upload ────────
//
// 1. `CHUNK_IDLE_BUDGET_MS`: armed when a chunk's body starts, reset **only** by a strictly
//    increasing positive `xhr.upload` `loaded`. Bytes that stop moving for the whole budget
//    are a stalled body: the request is aborted and the chunk is retried. A slow link
//    trickling one chunk for minutes is *progress*, and never trips this.
// 2. `CHUNK_RESPONSE_BUDGET_MS`: armed when the body has been handed over. The reply must
//    arrive within it. Its expiry is an **ambiguous outcome**, not a failure: the bytes may
//    be on disk, so the job asks `GET /uploads/:id` how far the journal got.
// 3. `UPLOAD_CONTROL_BUDGET_MS`: one budget per control request (create, status, finalize,
//    abort), from the moment it is sent. No wall-clock deadline exists anywhere over a
//    running upload — the file's size is not a reason to fail it.

/** One control request's own response budget. */
const UPLOAD_CONTROL_BUDGET_MS = 300_000;
/**
 * The disposal request's own bound — the abort a page sends on its way out.
 *
 * Short on purpose: nobody is left to wait on it, so it must not hold a socket for the
 * interactive budget, and it is never the lifetime of the already-aborted batch signal,
 * which would cancel the courtesy before it left the tab.
 */
const DISPOSAL_BUDGET_MS = 10_000;
/** A chunk body that produces no payload progress for this long has stalled. */
const CHUNK_IDLE_BUDGET_MS = 30_000;
/** Once the body is handed over, the reply itself is bounded. */
const CHUNK_RESPONSE_BUDGET_MS = 300_000;

/** A signal nobody ever aborts, for callers that pass none. */
const NEVER_ABORTED: AbortSignal = new AbortController().signal;

/** The uploads routes, as paths. The only place a chunk URL is spelled. */
function uploadPath(uuid: string, suffix: string): string {
  return `/api/projects/${encodeURIComponent(uuid)}/uploads${suffix}`;
}

/** Absolute, the way `XMLHttpRequest` will resolve it: origin, base path, path. */
function absoluteUrl(path: string): string {
  const origin = typeof location === 'undefined' ? '' : location.origin;
  return `${origin}${basePath()}${path}`;
}

/** The document's origin, or `''` when this is driven outside a browser. */
function originOf(): string {
  return typeof location === 'undefined' ? '' : location.origin;
}

/**
 * The reply came from the address that was asked for.
 *
 * `responseURL` is the URL the request actually ended at, and it is the only handle
 * `XMLHttpRequest` gives on a redirect it has already followed. Origin, path **and** query
 * must all match: a proxy that answers the same path on another origin, or the same path with
 * a rewritten query, is a different endpoint and its answer is not this upload's answer.
 *
 * Without a document origin — this transport driven from a Node test with a stub — there is
 * no origin to compare and the path and query are the whole comparison. In a browser the
 * origin is always compared, and an empty `responseURL` is refused outright: a reply whose
 * address cannot be named cannot be checked.
 */
function sameEndpoint(finalUrl: string, requested: string): boolean {
  if (typeof finalUrl !== 'string' || finalUrl === '') return false;
  let got: URL;
  let asked: URL;
  try {
    got = new URL(finalUrl);
    asked = new URL(requested, `http://${originOf() === '' ? 'localhost' : originOf()}`);
  } catch {
    return false;
  }
  if (asked.pathname !== got.pathname || asked.search !== got.search) return false;
  if (originOf() === '') return true;
  return asked.origin === got.origin;
}

/** `Retry-After`, in whole seconds, when the header is one this client can act on. */
function retryAfterSeconds(header: string | null): number | null {
  if (header === null) return null;
  const seconds = Number.parseInt(header, 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
}

/**
 * Runs one control request behind a response budget.
 *
 * The budget is its own `AbortSignal`, joined to the caller's: a cancel stops at once, an
 * expiry becomes {@link UploadDeadlineError} — an ambiguous outcome the driver resolves by
 * reading status, never a failure it reports as "nothing happened".
 *
 * `budgetMs` is the request's **own** bound, not the batch's. The disposal path passes its
 * shorter figure so a request fired while a page unmounts is limited by its own clock rather
 * than by a batch signal — which, already aborted, would cancel it before it left the tab, and
 * which nobody is left to wait on.
 */
async function withControlBudget<T>(
  run: (signal: AbortSignal) => Promise<T>,
  caller: AbortSignal | undefined,
  budgetMs: number = UPLOAD_CONTROL_BUDGET_MS,
): Promise<T> {
  const controller = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
  }, budgetMs);
  const cancel = (): void => controller.abort();
  caller?.addEventListener('abort', cancel, { once: true });
  if (caller?.aborted === true) controller.abort();
  try {
    return await run(controller.signal);
  } catch (error) {
    if (expired) throw new UploadDeadlineError('control');
    throw error;
  } finally {
    clearTimeout(timer);
    caller?.removeEventListener('abort', cancel);
  }
}

/** One control request: the driver's cancel, and whether this request may raise an auth UI. */
interface ControlCall {
  readonly method: Method;
  readonly path: string;
  readonly body?: unknown;
  /** The driver's own cancel. Never an already-disposed batch signal's only lifetime. */
  readonly caller?: AbortSignal;
  /** Disposal: no sign-in redirect, no step-up challenge — this request happens alone. */
  readonly silent?: boolean;
  /** Disposal: a short bound of its own instead of the interactive response budget. */
  readonly budgetMs?: number;
}

function controlWire(call: ControlCall): Promise<unknown> {
  return withControlBudget(
    (signal) =>
      perform<unknown>({
        method: call.method,
        path: call.path,
        ...(call.body === undefined ? {} : { body: call.body }),
        options: { signal, ...(call.silent === true ? { silent: true } : {}) },
      }).then((done) => done.value),
    call.caller,
    call.budgetMs,
  );
}

/** `POST /uploads` — open a job, or answer an exact replay of the one this key already opened. */
function uploadCreate(
  uuid: string,
  body: { path: string; bytes: number; requestId: string },
  caller: AbortSignal | undefined,
): Promise<unknown> {
  return controlWire({ method: 'POST', path: uploadPath(uuid, ''), body, ...(caller === undefined ? {} : { caller }) });
}

/** `GET /uploads/:id` — the journal's own answer to "how far did it get?". */
function uploadStatus(
  uuid: string,
  uploadId: string,
  caller: AbortSignal | undefined,
): Promise<unknown> {
  return controlWire({
    method: 'GET',
    path: uploadPath(uuid, `/${encodeURIComponent(uploadId)}`),
    ...(caller === undefined ? {} : { caller }),
  });
}

/** `POST /uploads/:id/finalize` — the commit, answered only once it is proven. */
function uploadFinalize(
  uuid: string,
  uploadId: string,
  caller: AbortSignal | undefined,
): Promise<unknown> {
  return controlWire({
    method: 'POST',
    path: uploadPath(uuid, `/${encodeURIComponent(uploadId)}/finalize`),
    body: {},
    ...(caller === undefined ? {} : { caller }),
  });
}

/**
 * `POST /uploads/:id/abort` — idempotent by construction, and never sent after a finalize.
 *
 * The disposal half of the transport: `silent` keeps this one request from raising the
 * sign-in or step-up UI a page that is unmounting has nobody left to answer, and `budgetMs`
 * is its own bound — never the lifetime of an already-aborted batch signal, which would
 * cancel the courtesy before it left.
 */
function uploadAbort(
  uuid: string,
  uploadId: string,
  options: { readonly silent?: boolean; readonly budgetMs?: number } = {},
): Promise<unknown> {
  return controlWire({
    method: 'POST',
    path: uploadPath(uuid, `/${encodeURIComponent(uploadId)}/abort`),
    body: {},
    ...(options.silent === true ? { silent: true } : {}),
    ...(options.budgetMs === undefined ? {} : { budgetMs: options.budgetMs }),
  });
}

/** What one chunk `PUT` answered: its status, its body, its final address and its wait. */
interface ChunkReply {
  readonly status: number;
  readonly text: string;
  readonly responseUrl: string;
  readonly retryAfterSeconds: number | null;
}

/**
 * One chunk, as the only `XMLHttpRequest` in the client.
 *
 * Both timers are armed here and cleared on every exit path, so no timeout outlives the
 * request it belongs to. The inactivity timer is armed at send and reset by nothing but a
 * payload byte that moves the counter forward — a duplicate or a rewound progress event does
 * not extend a body that has stopped.
 */
function sendUploadChunk(input: {
  readonly path: string;
  readonly body: ArrayBuffer;
  readonly sha256: string;
  readonly signal: AbortSignal;
  /** The bytes this chunk has handed the network so far, strictly increasing. */
  readonly onSent: (loaded: number) => void;
}): Promise<ChunkReply> {
  const url = absoluteUrl(input.path);
  return new Promise<ChunkReply>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let responseTimer: ReturnType<typeof setTimeout> | null = null;
    let loaded = 0;
    let settled = false;
    let stopReason: Error | null = null;
    /**
     * The body has been handed over (`xhr.upload`'s `load`). From that moment no payload
     * figure is progress any more — the bytes are on the wire — and a late event must not
     * re-arm the payload inactivity clock the reply wait has already replaced.
     */
    let bodyHandedOver = false;
    /** The body this request actually holds: the ceiling any payload figure is checked against. */
    const bodyBytes = input.body.byteLength;

    const clearTimers = (): void => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      if (responseTimer !== null) clearTimeout(responseTimer);
      idleTimer = null;
      responseTimer = null;
    };
    const forget = (): void => {
      clearTimers();
      xhr.upload.removeEventListener('progress', onProgress);
      xhr.upload.removeEventListener('load', bodySent);
      xhr.removeEventListener('load', answered);
      xhr.removeEventListener('error', broken);
      xhr.removeEventListener('abort', aborted);
      input.signal.removeEventListener('abort', cancelled);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      forget();
      reject(error);
    };
    const succeed = (reply: ChunkReply): void => {
      if (settled) return;
      settled = true;
      forget();
      resolve(reply);
    };
    /**
     * Ends the request **and** the request's life: the reason is fixed first, the live
     * `XMLHttpRequest` is cancelled, and only then does the promise settle — once, with the
     * reason this code chose rather than the `AbortError` `xhr.abort()` itself produces.
     *
     * Cancelling matters as much as settling: a request left running after its response
     * budget expired would sit alongside the retry, keep a socket open for a reply nobody
     * is waiting on, and — if it answered anyway — carry a late event into state that has
     * already moved on. `fail` detaches every listener, so nothing after this line can
     * mutate anything.
     */
    const stopWith = (error: Error): void => {
      if (settled) return;
      stopReason = error;
      try {
        xhr.abort();
      } catch {
        /* nothing left to abort */
      }
      fail(error);
    };
    const armIdle = (): void => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => stopWith(new UploadStalledError()), CHUNK_IDLE_BUDGET_MS);
    };
    /** The caller's own cancel: an abort, and never a failure the row reports. */
    const cancelled = (): void => stopWith(abortError());

    /**
     * One payload figure, believed only when it is one this body could have produced.
     *
     * `xhr.upload` will hand over anything a number can hold, so a figure is checked
     * before it is trusted: finite, a whole number of bytes, strictly positive, no more
     * than the body this request actually holds, and past what this body already
     * reported. Anything else — an `Infinity`, a `NaN`, a negative, a duplicate, a
     * rewind, a claim of more bytes than were sent — reports nothing **and resets
     * nothing**: re-arming the inactivity clock on a figure that never moved a byte is
     * how a stalled body stays alive for the whole budget, and `loaded` poisoned with
     * `Infinity` would swallow every honest event behind it.
     */
    function onProgress(event: ProgressEvent): void {
      if (settled || bodyHandedOver) return;
      const next: unknown = event.loaded;
      if (typeof next !== 'number' || !Number.isFinite(next) || !Number.isInteger(next)) return;
      if (next <= 0 || next > bodyBytes || next <= loaded) return;
      loaded = next;
      armIdle();
      input.onSent(next);
    }

    function bodySent(): void {
      // The body is on the wire. Payload inactivity is no longer the question; the reply is.
      bodyHandedOver = true;
      if (idleTimer !== null) {
        clearTimeout(idleTimer);
        idleTimer = null;
      }
      if (responseTimer !== null) clearTimeout(responseTimer);
      responseTimer = setTimeout(
        // The deadline is an **ambiguous outcome**, so the error it settles with is the
        // deadline itself — never the caller's `AbortError`, which would read as a cancel the
        // operator did not ask for. `stopWith` cancels the live request first, so this reply
        // can never arrive late and write into state that has already moved on.
        () => stopWith(new UploadDeadlineError('response')),
        CHUNK_RESPONSE_BUDGET_MS,
      );
    }

    function answered(): void {
      const status = xhr.status;
      // `0` is "no status at all" — a dead connection, a refused socket. It is the network
      // failure the rest of the client already names, and never a 0 the row prints.
      if (status === 0) {
        fail(new NetworkError());
        return;
      }
      const responseUrl = typeof xhr.responseURL === 'string' ? xhr.responseURL : '';
      if (!sameEndpoint(responseUrl, url)) {
        fail(new UploadRedirectError());
        return;
      }
      succeed({
        status,
        text: typeof xhr.responseText === 'string' ? xhr.responseText : '',
        responseUrl,
        retryAfterSeconds: retryAfterSeconds(
          typeof xhr.getResponseHeader === 'function' ? xhr.getResponseHeader('retry-after') : null,
        ),
      });
    }

    function broken(): void {
      fail(stopReason ?? new NetworkError());
    }

    function aborted(): void {
      fail(stopReason ?? abortError());
    }

    if (input.signal.aborted) {
      reject(abortError());
      return;
    }
    input.signal.addEventListener('abort', cancelled, { once: true });

    try {
      xhr.open('PUT', url, true);
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.setRequestHeader('X-Upload-Sha256', input.sha256);
      // Read here rather than at batch start: a step-up or a rotation between two chunks must
      // not send the token that was current when the batch began.
      const token = readCsrfToken();
      if (token !== null) xhr.setRequestHeader('X-CSRF-Token', token);
      xhr.upload.addEventListener('progress', onProgress);
      xhr.upload.addEventListener('load', bodySent);
      xhr.addEventListener('load', answered);
      xhr.addEventListener('error', broken);
      xhr.addEventListener('abort', aborted);
      armIdle();
      xhr.send(input.body);
    } catch (error) {
      fail(error instanceof Error ? error : new NetworkError());
    }
  });
}

/** What one picked file's job needs from the screen while it runs. */
export interface ChunkUploadOptions {
  /** Cancelling stops the job at once; a blind abort is never sent on the way out. */
  readonly signal?: AbortSignal;
  /** The batch's shared backoff. One gate is made per batch, and per batch only. */
  readonly gate?: UploadPauseGate;
  /** Every change of phase or of bytes, as one set of figures that cannot double count. */
  readonly onProgress?: (progress: UploadProgress) => void;
}

/**
 * One picked file, end to end: create, every chunk, finalize.
 *
 * The `requestId` is the job's identity across every create attempt, so a create whose reply
 * was lost is the *same* create as far as the server is concerned and answers `200` with the
 * job that already exists rather than reserving a second one. A chunk whose outcome is not
 * known — a stalled body, a response budget that expired, a connection that dropped — is
 * asked about through `GET /uploads/:id` and never guessed: the offset moves only when the
 * journal says it moved, and it may never move backwards.
 *
 * Nothing here opens a second job. A retry reuses this one, and the last thing this does is
 * never an abort: once `finalize` has been attempted the outcome is the server's to state,
 * and an abort would be a guess about a commit that may already have happened.
 */
export async function uploadFileInChunks(
  job: ChunkUploadJob,
  options: ChunkUploadOptions = {},
): Promise<UploadCommit> {
  const signal = options.signal ?? NEVER_ABORTED;
  const gate = options.gate ?? new UploadPauseGate();
  const fileBytes = job.file.size;

  /** One figure set: the total, the durable prefix, and what has been handed over. */
  let sentBytes = job.acknowledgedBytes;
  const publish = (phase: UploadProgress['phase'], sent?: number): void => {
    if (sent !== undefined) sentBytes = sent;
    options.onProgress?.(uploadFigures(phase, fileBytes, job.acknowledgedBytes, sentBytes));
  };

  /** The run is over and the commit is proven: the one place a row is ever shown Done. */
  const publishDone = (commit: UploadCommit): UploadCommit => {
    publish('done', fileBytes);
    return commit;
  };

  const throwIfCancelled = (): void => {
    if (signal.aborted) throw abortError();
  };

  /**
   * The admission check every request in this run passes through, immediately before it is
   * dispatched: the first attempt, every retry, and every status read alike.
   *
   * A worker that has not failed asks this gate too, which is the whole point — a `429`
   * answered to *the other* worker must hold this one before its next `create`, `chunk`,
   * `status` or `finalize`, not merely while it is retrying something that already failed.
   * A request already in flight is never cancelled by someone else's pause; only the next
   * dispatch waits.
   */
  const admit = async (): Promise<void> => {
    await gate.wait(signal);
    throwIfCancelled();
  };

  /**
   * A rate limit, seen the moment any answer carries one — an exhausted attempt, a wait
   * long enough to stop automatic retry, or a `429` on a *read*.
   *
   * The shared clock is moved **before** the caller decides what to do with the failure, so
   * the pause is never conditioned on this worker surviving its own attempt: the other
   * worker, and a manual retry after it, are held for the server's own figure.
   */
  const observeRateLimit = (failure: unknown): number | null => {
    const named = (failure as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
    if (typeof named !== 'number' || !Number.isFinite(named) || named < 0) return null;
    gate.pause(named * 1000);
    return named;
  };

  /** The shared wait both workers read: the server's `Retry-After` over the backoff ladder. */
  const waitOf = (failure: unknown, attempt: number): number | null => {
    observeRateLimit(failure);
    if (!isRetryableUploadFailure(failure)) return null;
    const named = (failure as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
    const seconds =
      typeof named === 'number' && Number.isFinite(named) && named >= 0 ? named : null;
    if (seconds !== null && seconds > MAX_AUTO_RETRY_AFTER_SECONDS) {
      // Long enough to be a decision rather than a wait: the row stops and says how long the
      // server asked for. Truncating it would spend the next attempt on a bucket still empty.
      throw new UploadRateLimited(seconds);
    }
    const rung = RETRY_BACKOFF_MS[Math.min(attempt - 1, RETRY_BACKOFF_MS.length - 1)] ?? 0;
    return Math.max(rung, (seconds ?? 0) * 1000);
  };

  // ── What this run believes about the journal ──────────────────────────────
  //
  // Three facts, each of them moved **only** by a view that was parsed and judged: the
  // state the job is in, whether a commit has been proven, and whether the journal has
  // ever said an outcome cannot be proved. The last one is sticky for the run: once an
  // answer arrived saying `recovery: 'unknown'`, no mutation is sent again until a *read*
  // resolves it, and if no read resolves it the run stops with the truth.
  let state: UploadState = 'open';
  let proven: UploadCommit | null = null;
  let unknownSaid = false;
  /**
   * A **validated** status has said this job is `finalizing`, seen from inside `finalize`'s
   * own error branch.
   *
   * From that moment the commit is the server's to finish and this run sends nothing but
   * bounded status reads: no chunk, no create, and above all no second finalize — however
   * retryable the failure underneath was, and however many attempts the ladder had left.
   * Nothing resets it: not a retry, not a later answer, not a run that starts over.
   *
   * The entry path — {@link resolveFinalizing}, reached before *this* run has dispatched a
   * finalize of its own — is deliberately outside it, which is why the flag is moved only
   * in the one place below where a finalize has actually been asked and answered.
   */
  let finalizingLocked = false;
  /** The last failure a status read failed with, so an unresolved run never reports nothing. */
  let probeFailure: unknown = null;
  /**
   * The phase, read through a function so TypeScript does not narrow it across the awaits
   * that move it: `state` is changed inside `adopt`/`advance`, which run *after* the checks
   * the compiler can see, and a stale narrowing here would delete the branches that fail
   * closed on a terminal or committed answer.
   */
  const phase = (): UploadState => state;

  /**
   * The journal cannot prove this job's outcome, and this run now knows it.
   *
   * Two things move together, and neither is moved by anything else: the run stops
   * sending mutations until a *read* resolves it, and the job is held out of every
   * courtesy retirement the page makes on its way out. A retry, a new run, an exception,
   * a failed probe or a click lifts neither.
   */
  const markUnproved = (): void => {
    unknownSaid = true;
    holdFromCleanup(job);
  };

  /**
   * A failure this transport cannot attribute either way: a body whose bytes may have
   * landed, a reply that never came, an answer from an address that was not asked. Until
   * a validated read says what happened, holding the job out of cleanup is what keeps
   * "not confirmed" from being turned into the claim an abort would be.
   */
  const unattributable = (failure: unknown): boolean =>
    failure instanceof UploadAmbiguousError ||
    failure instanceof UploadDeadlineError ||
    failure instanceof UploadRedirectError;

  /**
   * Bounded read-only reconciliation: at most {@link MAX_STATUS_PROBES} reads, one attempt
   * each, and **every one of them admitted through the shared gate** — a `429` answered to a
   * read is waited out on the same clock a `429` answered to a chunk is, rather than being
   * retried after a fixed quarter of a second.
   *
   * Returns the journal's answer, or `null` when not one probe got an answer at all — a
   * caller may then retry the read or the bounded mutation, and still never assumes an
   * offset. When the journal itself said the outcome cannot be proven and no later probe
   * resolved it, this **throws** {@link UploadUnrecoverableError} rather than returning
   * `null`: an unknown verdict is the end of mutations, not a reason to ask a fourth time.
   */
  const reconcile = async (): Promise<UploadView | null> => {
    const uploadId = job.uploadId;
    if (uploadId === null) return null;
    probeFailure = null;
    for (let probe = 1; probe <= MAX_STATUS_PROBES; probe += 1) {
      if (probe > 1) await abortableDelay(RETRY_BACKOFF_MS[0] ?? 0, signal);
      await admit();
      throwIfCancelled();
      let raw: unknown;
      try {
        raw = await uploadStatus(job.uuid, uploadId, signal);
      } catch (error) {
        if (isAbortError(error)) throw error;
        // Honoured here too: a read the server rate-limited carries its own wait, and the
        // next read is admitted only when that wait is over.
        const wait = observeRateLimit(error);
        if (wait !== null && wait > MAX_AUTO_RETRY_AFTER_SECONDS) {
          // Long enough to be a decision rather than a wait: the row stops and says how
          // long the server asked for, and the gate holds the other worker meanwhile.
          throw new UploadRateLimited(wait);
        }
        probeFailure = error;
        // A status read that failed with an outcome nobody can attribute leaves the job
        // exactly as unproved as a chunk that did: held out of every courtesy retirement.
        if (unattributable(error)) holdFromCleanup(job);
        // A read that is refused terminally — an unknown job, a session that is gone — is the
        // answer, not an obstacle to probing again.
        if (!isRetryableUploadFailure(error)) throw error;
        continue;
      }
      const view = parseUploadView(raw, { bytes: fileBytes, uploadId });
      // The server says it cannot prove the outcome. Believing it would be the guess this
      // whole path exists to avoid, so the probe is spent and the next one is asked.
      if (view.recovery !== undefined) {
        markUnproved();
        continue;
      }
      return view;
    }
    // Nothing resolved it. An unknown verdict is never turned into a failure the row can
    // report as "nothing happened" — it is reported as what it is.
    if (unknownSaid) throw new UploadUnrecoverableError('recovery');
    return null;
  };

  /** Reads a view the reply just carried, or refuses it. A cast is not a check. */
  const viewOf = (raw: unknown): UploadView =>
    parseUploadView(raw, {
      bytes: fileBytes,
      ...(job.uploadId === null ? {} : { uploadId: job.uploadId }),
    });

  /**
   * Adopts a parsed view as what this run now believes about the journal — the one place a
   * state, a proven commit, or an acknowledged prefix is ever moved.
   *
   * Every view is judged here before anything is done with it, because a TypeScript type on
   * the reply is not a check: a commit is believed only with a validator under this file's
   * own byte count and the complete prefix behind it, a prefix only ever moves forward, and
   * an answer saying the outcome cannot be proved moves nothing at all — it marks the run
   * ({@link unknownSaid}), so no mutation is sent again until a *read* resolves it.
   */
  const adopt = (view: UploadView): void => {
    if (view.recovery !== undefined) {
      markUnproved();
      return;
    }
    // A resolved answer is what lifts the sticky mark: the read the flag demanded has
    // happened, and this run may act on what it said — this state, this prefix, this proof.
    // It is the only thing that lifts the job out of the cleanup hold as well, and it lifts
    // it only into a state a courtesy may retire: `open` again, never a committed,
    // finalizing or terminal job, which are never aborted as a courtesy.
    unknownSaid = false;
    releaseForCleanup(job, view.state);
    state = view.state;
    if (view.state === 'committed') {
      // The only proof this protocol has. `parseUploadCommit` refuses a missing validator or
      // a byte count that is not this file's, so "Done" is never shown on a claim.
      if (view.received !== fileBytes) throw new UploadContractError('received');
      proven = parseUploadCommit({ etag: view.etag, bytes: view.bytes }, fileBytes);
      job.committed = true;
      job.acknowledgedBytes = fileBytes;
      return;
    }
    if (view.chunkBytes > 0) job.chunkBytes = view.chunkBytes;
    if (view.state === 'open' && view.received > job.acknowledgedBytes) {
      job.acknowledgedBytes = view.received;
    }
  };

  /**
   * How a parsed view relates to the chunk this run is appending at `offset` — and whether
   * this run may still append at all.
   *
   * - `applied`: the journal recorded exactly this chunk; the prefix moved to its end.
   * - `unchanged`: the journal did not record it. The same bytes at the same offset may go
   *   again — the identical replay the server answers from its ledger — and nothing moved.
   * - `ended`: the job is past appending: committed (proven), finalizing (the commit is the
   *   server's to resolve), or terminal. The chunk loop is over either way.
   * - `unknown`: the journal cannot prove the outcome. No offset is ever taken from such an
   *   answer, and no further mutation is sent until a read resolves it.
   *
   * Anything the journal answers with besides `offset` or `offset + length` — ahead of what
   * this chunk could have recorded, behind where the run already is, or a partial append the
   * server never makes — is a figure this client never asked for and cannot attribute. The
   * client cannot tell it from a fabricated one, so it stops rather than slicing by it.
   */
  const advance = (
    view: UploadView,
    offset: number,
    length: number,
  ): 'applied' | 'unchanged' | 'ended' | 'unknown' => {
    if (view.recovery !== undefined) {
      adopt(view); // marks the run; moves no state, no prefix
      return 'unknown';
    }
    if (view.state !== 'open') {
      // Committed, finalizing, aborted, expired: none of them is permission to append, and a
      // superficially plausible `received` does not change that.
      adopt(view);
      return 'ended';
    }
    const received = view.received;
    if (received === offset + length) {
      adopt(view);
      return 'applied';
    }
    if (received === offset) {
      // Nothing was recorded. A replay of the identical bytes at the identical offset is
      // legitimate and answered from the ledger; it is not a reason to refuse.
      adopt(view);
      return 'unchanged';
    }
    throw new UploadUnrecoverableError('inconsistent');
  };

  /**
   * A non-2xx chunk reply, as the closed-set failure the rest of the client already maps.
   *
   * The sign-in drop is the *interactive* half and is gated on the caller's own signal: a
   * reply that lands after the batch was cancelled has no screen to drop, and raising one
   * would be a dialog on a page that is already gone.
   */
  const refused = (reply: ChunkReply): Error => {
    if (reply.status === 401 && !signal.aborted) handlers.onUnauthenticated?.();
    return new ApiError(reply.status, codeFrom(reply.status, reply.text), reply.retryAfterSeconds);
  };

  /** A chunk reply's body, read as the view it claims to be — or refused, never guessed. */
  const viewFromText = (text: string): unknown => {
    try {
      return text === '' ? {} : (JSON.parse(text) as unknown);
    } catch {
      throw new UploadContractError('view');
    }
  };

  /**
   * Opens the job — or finds the one this `requestId` already opened.
   *
   * Every dispatch, the first included, is admitted through the shared gate immediately
   * before it leaves: a `429` answered to the *other* worker holds this one before its
   * first create, not only while it is retrying something that already failed.
   */
  const create = async (): Promise<void> => {
    let attempt = 1;
    for (;;) {
      await admit();
      throwIfCancelled();
      let failure: unknown;
      try {
        const raw = await uploadCreate(
          job.uuid,
          { path: job.path, bytes: fileBytes, requestId: job.requestId },
          signal,
        );
        const view = viewOf(raw);
        if (view.uploadId === undefined) throw new UploadContractError('uploadId');
        // Captured before anything is judged: from here this job has one identity on the
        // server, and every later read and mutation uses this id — never a fresh one.
        job.uploadId = view.uploadId;
        if (view.recovery !== undefined) {
          // An answer saying the outcome cannot be proved. Ask with reads only, and stop
          // with the truth if no read can resolve it — `reconcile` throws in that case.
          adopt(view);
          const resolved = await reconcile();
          if (resolved === null) throw new UploadUnrecoverableError('recovery');
          adopt(resolved);
          return;
        }
        // A replayed create answers with the job that already exists, so the state it is in
        // — including a commit a lost reply never reported — is adopted rather than
        // restarted from. Anything inapplicable (terminal, finalizing) is decided by the
        // main flow from the state adopted here, never by sending a chunk at it.
        adopt(view);
        return;
      } catch (error) {
        failure = error;
      }
      if (isAbortError(failure)) throw failure;
      // A create whose reply cannot be attributed either way leaves the job unproved just
      // as a chunk does — the hold is the transport's, not one screen's reading of a label.
      if (unattributable(failure)) holdFromCleanup(job);
      const wait = waitOf(failure, attempt);
      if (wait === null || attempt >= MAX_ATTEMPTS) throw failure;
      publish('retrying', job.acknowledgedBytes);
      gate.pause(wait);
      await gate.wait(signal);
      attempt += 1;
    }
  };

  /**
   * A job that already has a server identity: a manual retry of a failed row, which keeps
   * this run's job object and with it the `requestId` and `uploadId` already in play.
   *
   * The journal is asked **before** anything is mutated, and its answer — not the cached
   * prefix — is what the chunk loop resumes from. Nothing here ever opens a second job: no
   * new `requestId`, no new `uploadId`, no create on a retry path at all.
   */
  const resume = async (): Promise<void> => {
    const seen = await reconcile();
    if (seen === null) {
      // Not one probe got an answer. The last failure is reported as it was; the offset is
      // never taken from a cache the journal has not just confirmed.
      throw probeFailure ?? new UploadAmbiguousError('chunk');
    }
    adopt(seen);
    if (seen.state === 'open') job.acknowledgedBytes = seen.received;
  };

  /**
   * One chunk, as far as this run may push it.
   *
   * Every attempt — the first included — is admitted through the shared gate immediately
   * before the `PUT` leaves. A chunk whose outcome cannot be proved is *asked about*, and
   * only the journal's answer moves the prefix; a chunk the journal refuses to account for
   * stops the job rather than being sliced by a number nobody can attribute.
   */
  const sendChunk = async (offset: number, length: number): Promise<void> => {
    const uploadId = job.uploadId;
    if (uploadId === null) throw new UploadContractError('uploadId');
    // Sliced and hashed once per chunk, outside the attempt loop: a retry retransmits the
    // very same bytes, which is what makes a duplicate chunk answerable from the ledger.
    const body = await job.file.slice(offset, offset + length).arrayBuffer();
    const digest = await sha256Hex(body);
    const path = `${uploadPath(job.uuid, `/${encodeURIComponent(uploadId)}/chunk`)}?offset=${offset}`;

    let attempt = 1;
    /** One interactive challenge per chunk, at most: a second 403 is a refusal, not a loop. */
    let challenged = false;
    for (;;) {
      await admit();
      throwIfCancelled();
      publish('uploading', job.acknowledgedBytes);
      let failure: unknown;
      try {
        const reply = await sendUploadChunk({
          path,
          body,
          sha256: digest,
          signal,
          onSent: (loaded) =>
            publish('uploading', sentWithinChunk(job.acknowledgedBytes, loaded, length)),
        });
        if (reply.status >= 200 && reply.status < 300) {
          const verdict = advance(viewOf(viewFromText(reply.text)), offset, length);
          if (verdict === 'applied' || verdict === 'ended') return;
          if (verdict === 'unchanged') {
            // A `200` that moved nothing: the bytes may or may not have landed, and the
            // journal is asked rather than the offset being advanced on a hunch.
            failure = new UploadAmbiguousError('chunk');
          }
          // `unknown`: `failure` stays whatever this iteration had — below, the sticky flag
          // sends this run to reads only, and no retry follows an unresolved verdict.
        } else {
          failure = refused(reply);
        }
      } catch (error) {
        failure = error;
      }

      if (!(failure instanceof Error)) {
        // A `200` that did not move the journal is the same unknown outcome a lost reply is.
        failure = new UploadAmbiguousError('chunk');
      }
      if (isAbortError(failure)) throw failure;
      // A body or a reply this transport cannot attribute either way holds the job out of
      // every courtesy retirement until a *validated* read resolves it.
      if (unattributable(failure)) holdFromCleanup(job);
      if (unknownSaid) {
        // The journal has said an outcome cannot be proved. A **read** decides whether this
        // run may send anything again: `reconcile` throws (`recovery`) when no probe can
        // resolve it — the end of mutations, not a reason to retry — and a resolved answer
        // is adopted, after which the identical replay may go again or the job is over.
        const view = await reconcile();
        if (view === null) throw probeFailure ?? new UploadUnrecoverableError('recovery');
        const verdict = advance(view, offset, length);
        if (verdict === 'applied' || verdict === 'ended') return;
      }
      if (failure instanceof UploadStalledError) publish('stalled', job.acknowledgedBytes);

      // ── 403 step_up_required: the interactive half, once per chunk ────────────
      //
      // The same bytes, the same offset, the same identity — the challenge was not a
      // failure of the upload, so no attempt is spent on it and no second job is opened.
      // The CSRF header is read fresh at the next `open`, from the cookie the successful
      // step-up just re-minted. A refused or cancelled challenge, or a second 403, ends
      // the job with the refusal itself rather than prompting again.
      if (
        failure instanceof ApiError &&
        failure.status === 403 &&
        failure.code === 'step_up_required' &&
        !challenged &&
        !signal.aborted &&
        handlers.onStepUpRequired !== undefined
      ) {
        challenged = true;
        if (await handlers.onStepUpRequired()) {
          publish('uploading', job.acknowledgedBytes);
          continue;
        }
        throw failure;
      }

      // The bytes may have landed. The offset is never advanced on a hunch: the journal is
      // asked, and only its answer moves anything.
      if (
        failure instanceof UploadStalledError ||
        failure instanceof UploadDeadlineError ||
        failure instanceof UploadAmbiguousError ||
        failure instanceof NetworkError
      ) {
        publish('waiting', job.acknowledgedBytes);
        const view = await reconcile();
        if (view !== null) {
          const verdict = advance(view, offset, length);
          if (verdict === 'applied' || verdict === 'ended') return;
        }
      }

      const wait = waitOf(failure, attempt);
      if (wait === null || attempt >= MAX_ATTEMPTS) throw failure;
      publish('retrying', job.acknowledgedBytes);
      gate.pause(wait);
      await gate.wait(signal);
      attempt += 1;
    }
  };

  /**
   * The commit — and only ever the commit: a reply is believed when it carries a validator
   * under this file's own byte count, and an outcome nobody can prove is *asked about*
   * rather than guessed in either direction.
   *
   * `job.finalizeAttempted` is set immediately before the first dispatch, not at entry: a
   * run waiting out a shared pause has sent nothing yet, and cleanup on an unmounting page
   * must still be allowed to retire a job that never left.
   */
  const finalize = async (): Promise<UploadCommit> => {
    const uploadId = job.uploadId;
    if (uploadId === null) throw new UploadContractError('uploadId');
    let attempt = 1;
    for (;;) {
      // Checked first, before admission and before anything is published: a run the
      // journal has already told "that commit is mine to finish" only ever reads.
      if (finalizingLocked) return await resolveFinalizing();
      await admit();
      throwIfCancelled();
      publish('finalizing', fileBytes);
      let failure: unknown;
      let commit: UploadCommit | null = null;
      try {
        job.finalizeAttempted = true;
        const raw = await uploadFinalize(job.uuid, uploadId, signal);
        commit = parseUploadCommit(raw, fileBytes);
      } catch (error) {
        failure = error;
      }
      if (commit !== null) {
        state = 'committed';
        proven = commit;
        job.committed = true;
        return commit;
      }
      if (!(failure instanceof Error)) throw new UploadContractError('commit');
      if (isAbortError(failure)) throw failure;
      // A finalize whose outcome cannot be attributed either way holds the job out of
      // every courtesy retirement, exactly as a chunk body that stopped does.
      if (unattributable(failure)) holdFromCleanup(job);

      // ── The server's own wait, taken the moment the error is seen ──────────────
      //
      // Before the status read, before any early return, and before any decision that
      // could let a second worker dispatch: a `429` answered to *this* finalize has to
      // hold the shared gate while this worker asks what happened, not after the asking
      // — and not only if this worker survives to the bottom of the loop. A wait long
      // enough to be a decision rather than a wait stops the run here: the gate has
      // already moved for everyone else, and the figure is reported whole rather than
      // waited out or truncated.
      const namedWait = observeRateLimit(failure);
      if (namedWait !== null && namedWait > MAX_AUTO_RETRY_AFTER_SECONDS) {
        throw new UploadRateLimited(namedWait);
      }

      // A lost reply is not a failed commit. The only proof this protocol has is a proven
      // commit, and status is what says whether it happened while nobody was looking. A
      // journal that says the outcome cannot be proved ends mutations here — `reconcile`
      // throws (`recovery`) rather than letting a fourth ask go out.
      const view = await reconcile();
      if (view !== null) {
        adopt(view);
        if (state === 'committed' && proven !== null) return proven;
        if (state === 'aborted' || state === 'expired') {
          throw new UploadUnrecoverableError('terminal');
        }
        if (state === 'finalizing') {
          // ── The journal has just forbidden every further mutation ──────────────
          // This answer is authoritative and it says the commit is the server's to
          // finish. From here this run reads and nothing else — a second `finalize` at
          // a job the server has already taken over is the guess this whole path exists
          // to avoid, and the retry ladder does not get a vote.
          finalizingLocked = true;
          return await resolveFinalizing();
        }
        // `open` again — and only with the whole file durable behind it. A partial prefix
        // is not permission to ask for a commit that cannot exist yet, so the run stops
        // rather than firing a finalize it already knows would be refused.
        if (view.received !== fileBytes) throw new UploadUnrecoverableError('inconsistent');
      }

      const wait = waitOf(failure, attempt);
      if (wait === null || attempt >= MAX_ATTEMPTS) throw failure;
      publish('retrying', fileBytes);
      gate.pause(wait);
      await gate.wait(signal);
      attempt += 1;
    }
  };

  /**
   * Resolves a job the journal calls `finalizing` — or proves it committed — with
   * **reads only**, and bounded by this one pass. A second finalize is never fired
   * blindly at a job in that state: the commit is the server's to finish, and the
   * client's only honest move is to ask whether it did, bounded, and report what the
   * journal says.
   *
   * Two callers reach this, and the difference between them is {@link finalizingLocked}.
   * The *entry* path arrives before this run has dispatched a finalize, so a journal that
   * moves `finalizing` → `open` is describing an interrupted commit that never landed and
   * the same idempotent finalize may go once more — with the complete prefix behind it,
   * never at a partial one. Once the lock is set this run has **sent** a finalize and been
   * told the job is the server's to finish: no later read turns that into permission to
   * send another, and an `open` answer that disagrees with what it just said is stopped
   * truthfully rather than acted on.
   */
  const resolveFinalizing = async (): Promise<UploadCommit> => {
    const view = await reconcile();
    if (view !== null) {
      adopt(view);
      if (phase() === 'committed' && proven !== null) return proven;
      if (phase() === 'aborted' || phase() === 'expired') {
        throw new UploadUnrecoverableError('terminal');
      }
      if (phase() === 'open') {
        // Two answers about a job this run has already asked to commit, disagreeing. It
        // does not ask again: an unresolved outcome is reported as exactly that.
        if (finalizingLocked) throw new UploadUnrecoverableError('inconsistent');
        // The interrupted finalize left the job open *and* the whole file durable, so the
        // commit it never got may go once more — the idempotent replay, not a new guess.
        if (view.received !== fileBytes) throw new UploadUnrecoverableError('inconsistent');
        return await finalize(); // the interrupted finalize never landed
      }
    }
    // Still `finalizing` after every probe: the outcome cannot be proved from here, and
    // guessing it — either way — is what this whole path exists to avoid.
    throw new UploadUnrecoverableError('recovery');
  };

  publish('preparing', job.acknowledgedBytes);
  // Identity first: a job that already has a server id is *reconciled before anything is
  // mutated* — never resumed from a cached offset, never re-opened under a fresh requestId.
  if (job.uploadId === null) await create();
  else await resume();

  // Appending runs only while the journal says the job is open for it. A view that moved
  // the state — committed, finalizing, terminal, or unknown — ends the loop here, and every
  // branch below is a decision about *that* state, never another chunk at it.
  while (phase() === 'open') {
    const length = chunkLength(fileBytes, job.acknowledgedBytes, job.chunkBytes);
    if (length === 0) break;
    await sendChunk(job.acknowledgedBytes, length);
  }

  if (unknownSaid) {
    // An answer said the outcome cannot be proved. One bounded read-only pass decides —
    // resolved answers are adopted; an unresolved one throws `recovery` inside `reconcile`.
    const view = await reconcile();
    if (view !== null) adopt(view);
    if (phase() === 'committed' && proven !== null) return publishDone(proven);
    if (phase() === 'aborted' || phase() === 'expired') throw new UploadUnrecoverableError('terminal');
  }
  if (phase() === 'committed') {
    if (proven === null) throw new UploadContractError('commit');
    return publishDone(proven);
  }
  if (phase() === 'aborted' || phase() === 'expired') throw new UploadUnrecoverableError('terminal');
  if (phase() === 'finalizing') return publishDone(await resolveFinalizing());

  const commit = await finalize();
  return publishDone(commit);
}

/**
 * Retires a job that will never be committed — the **disposal** path, and the only one.
 *
 * Called by the screen only while `finalizeAttempted` is false: after a finalize has been
 * *attempted*, the commit may have happened and an abort would be a guess about it. The
 * failure is deliberately swallowed by the caller — this is a courtesy to the server's
 * journal, and the row has already stopped.
 *
 * Silent and bounded by its own clock, never by the batch signal: it fires while a page is
 * unmounting, so it must not raise the sign-in or step-up UI nobody is left to answer, must
 * not be cancelled by the already-aborted batch signal before it leaves the tab, and must
 * not hold a socket for the interactive response budget. A `401`, a `403`, a rate limit or
 * a dead network are all simply the end of a courtesy — no retry loop follows any of them.
 */
export async function abortUpload(uuid: string, uploadId: string): Promise<void> {
  await uploadAbort(uuid, uploadId, { silent: true, budgetMs: DISPOSAL_BUDGET_MS });
}
