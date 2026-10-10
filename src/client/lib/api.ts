import type {
  CreateProjectRequest,
  ErrorCode,
  ErrorResponse,
  FileListResponse,
  FileSaveResponse,
  FileTextResponse,
  ProjectDto,
  ProjectListResponse,
  StepUpResponse,
  UpdateProjectRequest,
} from '../../shared/types.js';
import { isErrorCode } from '../../shared/types.js';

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
    handlers.onStepUpRequired !== undefined
  ) {
    const granted = await handlers.onStepUpRequired();
    if (granted) return perform<T>({ ...wire, options: { ...options, noStepUp: true } });
  }

  if (response.status === 401 && options.noRedirect !== true) {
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
  try {
    const body = (await response.json()) as ErrorResponse;
    if (isErrorCode(body.code)) return body.code;
  } catch {
    /* not JSON, or empty */
  }
  switch (response.status) {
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
