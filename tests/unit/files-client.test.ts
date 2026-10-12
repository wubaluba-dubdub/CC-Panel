import type {} from '../../src/client/global.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApiError,
  NetworkError,
  deleteFile,
  fileDownloadUrl,
  listFiles,
  makeDir,
  readFile,
  renameFile,
  setApiHandlers,
  uploadFile,
  writeFile,
} from '../../src/client/lib/api.js';
import {
  EDITOR_MAX_BYTES,
  NAME_MAX_BYTES,
  actionsFor,
  baseName,
  canOpen,
  checkName,
  compareEntries,
  errorKeyOf,
  joinPath,
  loadConflict,
  mergeEntries,
  parentPath,
} from '../../src/client/lib/files.js';
import { en } from '../../src/client/i18n/en.js';
import fa from '../../src/client/i18n/fa.js';
import type { FileEntry } from '../../src/shared/types.js';

/**
 * The file routes as the client speaks them, in Node with a stubbed `fetch`.
 *
 * The rules under test are the ones a browser click could only prove by accident: that a
 * Persian name arrives byte-identical because each path component is encoded exactly once;
 * that the editor's save carries `If-Match` and a raw `text/plain` body and never
 * `overwrite=1`; that the three empty-bodied successes (mkdir `201`, rename `200`, delete
 * `204`) are read as success rather than as a JSON parse failure; and that a `409`, a `406`
 * and a `412` arrive as the closed-set codes the dictionary maps in both languages.
 *
 * What it does not see: React. That `FileEditor` renders a `412` as a two-pane comparison
 * and that `FileBrowser` routes a dirty editor through one leave dialog are source assertions
 * in `tests/integration/m23-ui.test.ts`, because this suite has no DOM.
 */

const BASE = '/panel';
const CSRF_NAME = 'panel_csrf';
const CSRF_VALUE = 'token-from-the-cookie';
const UUID = '11111111-2222-4333-8444-555555555555';

interface Call {
  url: string;
  init: RequestInit;
}

let calls: Call[] = [];
let replies: Response[] = [];
let networkFails = false;

const globals = globalThis as unknown as {
  window?: unknown;
  document?: unknown;
  fetch?: unknown;
};
const originalFetch = globalThis.fetch;

function install(cookieValue: string = CSRF_VALUE): void {
  globals.window = { __BASE__: BASE, __CSRF_COOKIE__: CSRF_NAME };
  globals.document = { cookie: `${CSRF_NAME}=${cookieValue}` };
  globals.fetch = async (input: unknown, init?: RequestInit): Promise<Response> => {
    if (networkFails) throw new TypeError('Failed to fetch');
    calls.push({ url: String(input), init: init ?? {} });
    const reply = replies.shift();
    if (reply === undefined) throw new Error(`unexpected request: ${String(input)}`);
    return reply;
  };
}

beforeEach(() => {
  calls = [];
  replies = [];
  networkFails = false;
  install();
});

afterEach(() => {
  delete globals.window;
  delete globals.document;
  globals.fetch = originalFetch;
  setApiHandlers({});
});

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

/** A success with no body — the mkdir `201`, rename `200` and delete `204` of §8. */
const empty = (status: number): Response => new Response(null, { status });

const header = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];

const entry = (name: string, kind: FileEntry['kind'], bytes = 0): FileEntry => ({
  name,
  kind,
  bytes,
  mtime: '2026-01-01T00:00:00.000Z',
  mode: 0o644,
});

/** The fourteen codes `docs/FILES.md` §2 lists for the file routes. */
const FILE_CODES = [
  'invalid_path',
  'invalid_text',
  'symlink_refused',
  'path_refused',
  'not_a_file',
  'not_a_directory',
  'exists',
  'not_empty',
  'unsupported_kind',
  'binary',
  'too_large_for_editor',
  'precondition_required',
  'stale_version',
  'io_failed',
] as const;

describe('the file routes, on the wire', () => {
  it('addresses a directory with one encodeURIComponent per component, on a GET with no CSRF', async () => {
    replies = [json(200, { entries: [], nextCursor: null })];
    const dir = 'پرونده‌ها/گزارش & final #1 100%';

    const page = await listFiles(UUID, dir, 'پرونده‌ها+بعدی');

    expect(page).toEqual({ entries: [], nextCursor: null });
    const url = calls[0]!.url;
    expect(url).toBe(
      `${BASE}/api/projects/${UUID}/files?path=${encodeURIComponent(dir)}&cursor=${encodeURIComponent('پرونده‌ها+بعدی')}`,
    );
    const [pathPart, cursorPart] = url.split('?path=')[1]!.split('&cursor=');
    // Decoding once returns the original, so nothing was encoded twice — and the `/` inside
    // the directory arrived as `%2F` rather than as a second, literal path segment.
    expect(decodeURIComponent(pathPart!)).toBe(dir);
    expect(decodeURIComponent(cursorPart!)).toBe('پرونده‌ها+بعدی');
    expect(pathPart).toContain('%2F');
    expect(pathPart).not.toContain('%252F');
    const init = calls[0]!.init;
    expect(init.method).toBe('GET');
    expect(init.credentials).toBe('same-origin');
    expect(header(init, 'Accept')).toBe('application/json');
    // A safe method carries no token and no body.
    expect(header(init, 'X-CSRF-Token')).toBeUndefined();
    expect(header(init, 'Content-Type')).toBeUndefined();
  });

  it('reads a file as its text, its ETag and its byte count', async () => {
    replies = [json(200, { text: 'سلام', etag: '"sha256-a"', bytes: 8 }, { etag: '"sha256-a"' })];

    const file = await readFile(UUID, 'docs/یادداشت.txt');

    expect(file).toEqual({ text: 'سلام', etag: '"sha256-a"', bytes: 8 });
    expect(calls[0]!.url).toBe(
      `${BASE}/api/projects/${UUID}/file?path=${encodeURIComponent('docs/یادداشت.txt')}`,
    );
  });

  it('saves as raw text with If-Match, and reads the new ETag back out of the body', async () => {
    replies = [json(200, { etag: '"sha256-b"', bytes: 12 }, { etag: '"sha256-b"' })];
    const text = 'خط دوم\n& 100%';

    const saved = await writeFile(UUID, 'docs/یادداشت.txt', text, '"sha256-a"');

    const init = calls[0]!.init;
    expect(init.method).toBe('PUT');
    expect(calls[0]!.url).toBe(
      `${BASE}/api/projects/${UUID}/file?path=${encodeURIComponent('docs/یادداشت.txt')}`,
    );
    expect(header(init, 'Content-Type')).toBe('text/plain;charset=utf-8');
    // The validator of the version that was loaded, never an unconditional write.
    expect(header(init, 'If-Match')).toBe('"sha256-a"');
    expect(header(init, 'X-CSRF-Token')).toBe(CSRF_VALUE);
    // The raw string, not a JSON document: a text body stays the bytes the operator typed.
    expect(init.body).toBe(text);
    expect(calls[0]!.url).not.toContain('overwrite');
    expect(saved).toEqual({ etag: '"sha256-b"', bytes: 12 });
  });

  it('uploads the very Blob it was handed, as octet-stream and with no overwrite parameter', async () => {
    const blob = new Blob([new Uint8Array([0x89, 0x50])], { type: 'application/x-discard' });
    replies = [json(201, { etag: '"sha256-c"', bytes: 2 })];

    const saved = await uploadFile(UUID, 'img/نگاره.png', blob);

    const init = calls[0]!.init;
    expect(init.body).toBe(blob);
    expect(header(init, 'Content-Type')).toBe('application/octet-stream');
    expect(calls[0]!.url).toBe(
      `${BASE}/api/projects/${UUID}/files?path=${encodeURIComponent('img/نگاره.png')}`,
    );
    expect(calls[0]!.url).not.toContain('overwrite');
    expect(saved).toEqual({ etag: '"sha256-c"', bytes: 2 });
  });

  it('reads the three empty-bodied successes as success rather than as a parse failure', async () => {
    replies = [empty(201), empty(200), empty(204)];

    await expect(makeDir(UUID, 'پوشه‌ها/تازه')).resolves.toBeUndefined();
    await expect(renameFile(UUID, 'a.txt', 'b.txt')).resolves.toBeUndefined();
    await expect(deleteFile(UUID, 'b.txt')).resolves.toBeUndefined();

    expect(calls.map((call) => call.init.method)).toEqual(['POST', 'POST', 'DELETE']);
    const [mkdir, rename, del] = calls;
    expect(header(mkdir!.init, 'Content-Type')).toBe('application/json');
    expect(JSON.parse(String(mkdir!.init.body))).toEqual({ path: 'پوشه‌ها/تازه' });
    expect(JSON.parse(String(rename!.init.body))).toEqual({ from: 'a.txt', to: 'b.txt' });
    expect(header(del!.init, 'X-CSRF-Token')).toBe(CSRF_VALUE);
    expect(del!.init.body).toBeUndefined();
    expect(calls[2]!.url).toBe(
      `${BASE}/api/projects/${UUID}/file?path=${encodeURIComponent('b.txt')}`,
    );
  });

  it('turns a lost race into 412 stale_version and a key both dictionaries carry', async () => {
    replies = [json(412, { error: 'Precondition Failed', code: 'stale_version' })];

    const err = await writeFile(UUID, 'a.txt', 'x', '"sha256-old"').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(412);
    expect((err as ApiError).code).toBe('stale_version');
    const key = errorKeyOf(err);
    expect(key).toBe('error.staleVersion');
    expect(en[key]).toBeTruthy();
    expect(fa[key]).toBeTruthy();
    expect(fa[key]).not.toBe(en[key]);
  });

  it('still answers 412 stale_version when a proxy ate the body', async () => {
    replies = [empty(412)];

    const err = await writeFile(UUID, 'a.txt', 'x', '"sha256-old"').catch((e: unknown) => e);

    expect((err as ApiError).code).toBe('stale_version');
  });

  it('reads 409 as the body’s `exists`, and as `conflict` only when the body is gone', async () => {
    replies = [json(409, { error: 'Conflict', code: 'exists' }), empty(409)];

    const first = await uploadFile(UUID, 'a.bin', new Blob([])).catch((e: unknown) => e);
    const second = await uploadFile(UUID, 'b.bin', new Blob([])).catch((e: unknown) => e);

    expect((first as ApiError).code).toBe('exists');
    expect(errorKeyOf(first)).toBe('error.exists');
    expect((second as ApiError).code).toBe('conflict');
  });

  it('reads 406 as download-only: over the cap by status, binary by the body’s own code', async () => {
    replies = [empty(406), json(406, { error: 'Not Acceptable', code: 'binary' })];

    const tooBig = await readFile(UUID, 'big.log').catch((e: unknown) => e);
    const binary = await readFile(UUID, 'shot.png').catch((e: unknown) => e);

    expect((tooBig as ApiError).code).toBe('too_large_for_editor');
    expect(errorKeyOf(tooBig)).toBe('error.tooLargeForEditor');
    expect((binary as ApiError).code).toBe('binary');
    expect(errorKeyOf(binary)).toBe('error.binary');
  });

  it('drops to the login screen on a file route too, when the session is gone', async () => {
    let dropped = 0;
    setApiHandlers({
      onUnauthenticated: () => {
        dropped += 1;
      },
    });
    replies = [json(401, { error: 'Unauthorized', code: 'unauthenticated' })];

    const err = await listFiles(UUID, '').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect(errorKeyOf(err)).toBe('error.unauthenticated');
    expect(dropped).toBe(1);
  });

  it('reports an unreachable panel as the one network failure, not as a server error', async () => {
    networkFails = true;

    const err = await readFile(UUID, 'a.txt').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NetworkError);
    expect(errorKeyOf(err)).toBe('error.network');
  });

  it('sends the CSRF token as the cookie spells it, percent-decoding included', async () => {
    install('tok%2Fen');
    replies = [empty(201)];

    await makeDir(UUID, 'x');

    expect(header(calls[0]!.init, 'X-CSRF-Token')).toBe('tok/en');
  });

  it('builds the download URL once-encoded, for a link rather than a fetch', () => {
    const path = 'پرونده‌ها/گزارش & final #2 100%+.txt';

    const url = fileDownloadUrl(UUID, path);

    expect(url).toBe(`${BASE}/api/projects/${UUID}/download?path=${encodeURIComponent(path)}`);
    expect(decodeURIComponent(url.split('?path=')[1]!)).toBe(path);
    // The literal `%` in the name arrived as `%25` — once, not as `%2525`.
    expect(url).toContain('%25');
    expect(url).not.toContain('%2525');
  });
});

describe('loadConflict — the one read the comparison is allowed to make', () => {
  it('answers a 200 with the disk text, its ETag and its bytes: one GET, zero writes', async () => {
    replies = [json(200, { text: 'نسخهٔ دیسک', etag: '"sha256-e2"', bytes: 22 }, { etag: '"sha256-e2"' })];

    const loaded = await loadConflict(UUID, 'docs/یادداشت.txt');

    expect(loaded).toEqual({ kind: 'changed', text: 'نسخهٔ دیسک', etag: '"sha256-e2"', bytes: 22 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe('GET');
    expect(calls[0]!.url).toBe(
      `${BASE}/api/projects/${UUID}/file?path=${encodeURIComponent('docs/یادداشت.txt')}`,
    );
  });

  it('reads a 404 not_found as gone, which is the pane that is never drawn', async () => {
    replies = [json(404, { error: 'Not Found', code: 'not_found' })];

    await expect(loadConflict(UUID, 'a.txt')).resolves.toEqual({ kind: 'gone' });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.init.method).toBe('GET');
  });

  it('reads both 406 refusals as unreadable with the code that named them', async () => {
    replies = [
      json(406, { error: 'Not Acceptable', code: 'binary' }),
      json(406, { error: 'Not Acceptable', code: 'too_large_for_editor' }),
      empty(406),
    ];

    await expect(loadConflict(UUID, 'shot.png')).resolves.toEqual({
      kind: 'unreadable',
      code: 'binary',
    });
    await expect(loadConflict(UUID, 'big.log')).resolves.toEqual({
      kind: 'unreadable',
      code: 'too_large_for_editor',
    });
    // A proxy that ate the body still lands in the same state, under the status's own guess.
    await expect(loadConflict(UUID, 'big.log')).resolves.toEqual({
      kind: 'unreadable',
      code: 'too_large_for_editor',
    });
    expect(calls.map((call) => call.init.method)).toEqual(['GET', 'GET', 'GET']);
  });

  it('drops to the login screen on a 401, and rejects rather than inventing a conflict', async () => {
    let dropped = 0;
    setApiHandlers({
      onUnauthenticated: () => {
        dropped += 1;
      },
    });
    replies = [json(401, { error: 'Unauthorized', code: 'unauthenticated' })];

    const err = await loadConflict(UUID, 'a.txt').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(401);
    expect(dropped).toBe(1);
  });

  it('lets a network failure propagate, as every other request does', async () => {
    networkFails = true;

    const err = await loadConflict(UUID, 'a.txt').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(0);
  });

  it('drives PUT 412 → GET → PUT, and the second PUT carries exactly the ETag the GET returned', async () => {
    replies = [
      json(412, { error: 'Precondition Failed', code: 'stale_version' }),
      json(200, { text: 'نسخهٔ دیسک', etag: '"sha256-e2"', bytes: 16 }, { etag: '"sha256-e2"' }),
      json(200, { etag: '"sha256-e3"', bytes: 12 }, { etag: '"sha256-e3"' }),
    ];

    const refused = await writeFile(UUID, 'a.txt', 'mine', '"sha256-e1"').catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).status).toBe(412);
    expect((refused as ApiError).code).toBe('stale_version');

    const shown = await loadConflict(UUID, 'a.txt');
    expect(shown).toEqual({
      kind: 'changed',
      text: 'نسخهٔ دیسک',
      etag: '"sha256-e2"',
      bytes: 16,
    });
    const shownEtag = shown.kind === 'changed' ? shown.etag : '';

    const saved = await writeFile(UUID, 'a.txt', 'mine', shownEtag);

    expect(calls.map((call) => call.init.method)).toEqual(['PUT', 'GET', 'PUT']);
    expect(header(calls[2]!.init, 'If-Match')).toBe('"sha256-e2"');
    expect(shownEtag).toBe('"sha256-e2"');
    // Nothing re-read between the comparison and the write: the GET is the only read in the
    // sequence, and its ETag is the one the second PUT sent.
    expect(calls.filter((call) => call.init.method === 'GET')).toHaveLength(1);
    expect(saved).toEqual({ etag: '"sha256-e3"', bytes: 12 });
  });
});

/** The §2 rejection list's invisible members, spelled out rather than pasted in. */
const NUL = String.fromCharCode(0);
const DEL = String.fromCharCode(0x7f);
/** C1, the range the server's `contain-path.ts` refuses and the client used not to. */
const NEL = String.fromCharCode(0x85);
const APC = String.fromCharCode(0x9f);
/** U+00A0: whitespace, but neither C0, DEL nor C1 — the set stops where the server's does. */
const NBSP = String.fromCharCode(0xa0);

describe('the rules the browser applies before any request goes out', () => {
  it('refuses every name the server would refuse, with the reason it will show', () => {
    const refused: [string, string][] = [
      ['', 'empty'],
      ['a/b', 'separator'],
      ['a\\b', 'separator'],
      [`a${NUL}b`, 'control'],
      [`bell${DEL}`, 'control'],
      // The C1 range the server's `contain-path.ts` refuses: NEL and the last of it.
      [`nel${NEL}`, 'control'],
      [`c1${APC}`, 'control'],
      ['.', 'dot'],
      ['..', 'dot'],
      [' lead', 'space'],
      ['trail ', 'space'],
      ['name.', 'trailingDot'],
      // 256 UTF-8 bytes for 128 Persian letters; the cap is 255 bytes, not 255 characters.
      ['ا'.repeat(128), 'tooLong'],
      ['a'.repeat(256), 'tooLong'],
    ];
    for (const [raw, reason] of refused) {
      expect(checkName(raw, false), JSON.stringify(raw)).toEqual({ ok: false, reason });
    }
  });

  it('accepts a no-break space and a Persian name — neither is a control character', () => {
    // U+00A0 is outside the set the server matches (C0 + DEL + C1), so refusing it here
    // would be a rule the panel's own names would then have to obey.
    expect(checkName(`a${NBSP}b.txt`, false)).toEqual({ ok: true, name: `a${NBSP}b.txt` });
    expect(checkName('یادداشت.txt', false)).toEqual({ ok: true, name: 'یادداشت.txt' });
  });

  it('accepts a 255-byte Persian name and normalises a decomposed one to NFC', () => {
    // 127 Persian letters are 254 bytes: one byte under the cap, and refused only on the 128th.
    expect(checkName('ا'.repeat(127), false)).toEqual({ ok: true, name: 'ا'.repeat(127) });
    expect(checkName('a'.repeat(255), false)).toEqual({ ok: true, name: 'a'.repeat(255) });
    expect(checkName('é.txt', false)).toEqual({ ok: true, name: 'é.txt' });
    expect(NAME_MAX_BYTES).toBe(255);
    expect(EDITOR_MAX_BYTES).toBe(2 * 1024 * 1024);
  });

  it('takes the last component of a picked file’s path, and refuses a separator in a typed name', () => {
    expect(checkName('C:\\fakepath\\photo.png', true)).toEqual({ ok: true, name: 'photo.png' });
    expect(checkName('/home/u/پرونده.txt', true)).toEqual({ ok: true, name: 'پرونده.txt' });
    expect(checkName('dir/..', true)).toEqual({ ok: false, reason: 'dot' });
    expect(checkName('C:\\fakepath\\na.txt', true)).toEqual({ ok: true, name: 'na.txt' });
  });

  it('maps every file-route code to a key both dictionaries carry', () => {
    for (const code of FILE_CODES) {
      const key = errorKeyOf(new ApiError(400, code));
      expect(key, code).not.toBe('error.unknown');
      expect(en[key], code).toBeTruthy();
      expect(fa[key], code).toBeTruthy();
      expect(fa[key], code).not.toBe(en[key]);
    }
  });

  it('folds server_error onto the long-standing key and everything else onto error.unknown', () => {
    expect(errorKeyOf(new ApiError(500, 'server_error'))).toBe('error.server');
    expect(errorKeyOf(new ApiError(428, 'precondition_required'))).toBe('error.preconditionRequired');
    expect(errorKeyOf(new ApiError(507, 'io_failed'))).toBe('error.ioFailed');
    // No dictionary entry, no server sentence: the generic key is the whole answer.
    expect(errorKeyOf(new ApiError(403, 'forbidden'))).toBe('error.unknown');
    expect(errorKeyOf(new Error('boom'))).toBe('error.unknown');
  });

  it('takes the last component of either separator', () => {
    expect(baseName('plain.txt')).toBe('plain.txt');
    expect(baseName('a/b/c.txt')).toBe('c.txt');
    expect(baseName('C:\\fakepath\\photo.png')).toBe('photo.png');
  });

  it('joins and splits paths the way the listing addresses its entries', () => {
    expect(joinPath('', 'a.txt')).toBe('a.txt');
    expect(joinPath('docs/2026', 'a.txt')).toBe('docs/2026/a.txt');
    expect(parentPath('a.txt')).toBe('');
    expect(parentPath('docs/a.txt')).toBe('docs');
    expect(parentPath('docs/2026/a.txt')).toBe('docs/2026');
  });

  it('opens only what the routes would open', () => {
    expect(canOpen(entry('a.txt', 'file'))).toBe(true);
    expect(canOpen(entry('docs', 'dir'))).toBe(true);
    // A symlink and an `'other'` entry are listed as text, with no action at all.
    expect(canOpen(entry('link', 'symlink'))).toBe(false);
    expect(canOpen(entry('null', 'other'))).toBe(false);
  });

  it('gives a row only the actions the routes would accept, by kind alone', () => {
    expect(actionsFor('file')).toEqual({ open: true, download: true, rename: true, delete: true });
    // A directory has no bytes to send, so no download; it is navigated into, not opened.
    expect(actionsFor('dir')).toEqual({ open: true, download: false, rename: true, delete: true });
    // Containment refuses any symlink component for every operation, and `'other'` (a
    // device, a socket) is listed and nothing else — no action is offered to be refused.
    expect(actionsFor('symlink')).toEqual({ open: false, download: false, rename: false, delete: false });
    expect(actionsFor('other')).toEqual({ open: false, download: false, rename: false, delete: false });
    // One source: the name cell's gate is the same `open` the detail row draws from.
    expect(canOpen(entry('link', 'symlink'))).toBe(actionsFor('symlink').open);
    expect(canOpen(entry('docs', 'dir'))).toBe(actionsFor('dir').open);
  });

  it('sorts directories first, and merges a fresh page by name rather than by position', () => {
    const dir = entry('docs', 'dir');
    const file = entry('a.txt', 'file', 1);
    const updated = entry('a.txt', 'file', 99);
    const later = entry('b.txt', 'file', 3);

    expect([file, dir].sort(compareEntries).map((e) => e.name)).toEqual(['docs', 'a.txt']);
    const merged = mergeEntries([dir, file], [updated, later]);
    expect(merged.map((e) => e.name)).toEqual(['docs', 'a.txt', 'b.txt']);
    // One row per name, and the newer one wins — a listing never shows the same file twice.
    expect(merged.find((e) => e.name === 'a.txt')!.bytes).toBe(99);
  });
});
