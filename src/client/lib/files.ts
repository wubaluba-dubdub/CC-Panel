import { ApiError, NetworkError, readFile } from './api.js';
import { en, type TranslationKey } from '../i18n/en.js';
import type { FileEntry, FileKind } from '../../shared/types.js';

/**
 * The file browser's pure logic: name rules, path joining, the merge that keeps a paginated
 * listing free of duplicates, and the code-to-dictionary mapping every failure goes through.
 * The rules worth testing with no DOM live here, and `tests/unit/files-client.test.ts` drives
 * every one of them — including the byte-exact case a rendered screen could only hit by
 * accident (a 255-byte Persian name accepted, a 256-byte one refused). The control set
 * mirrors `src/server/utils/contain-path.ts` exactly, the byte budgets mirror
 * `src/server/services/files.service.ts`, and both are applied *before* the request goes
 * out. The client only ever anticipates: containment and every refusal stay the server's
 * decision, the server is still asked every time, and a disagreement fails on its side.
 */

/** The editor's byte budget, mirroring `EDITOR_MAX_BYTES` in `services/files.service.ts`. */
export const EDITOR_MAX_BYTES = 2 * 1024 * 1024;

/** Per-component name cap, in UTF-8 bytes (`docs/FILES.md` §2). */
export const NAME_MAX_BYTES = 255;

/** The §2 rejection list: C0, DEL and C1 — exactly the set `contain-path.ts` matches. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

const SEPARATOR = /[\\/]/;

const encoder = new TextEncoder();

/** Why a name is refused, as a closed set the dictionary maps one key each. */
export type NameProblem = 'empty' | 'separator' | 'control' | 'dot' | 'space' | 'trailingDot' | 'tooLong';

export type NameCheck = { ok: true; name: string } | { ok: false; reason: NameProblem };

/**
 * The last path component, treating both separators the way a browser hands a dropped or
 * picked file over: `<input type=file>` yields `C:\fakepath\photo.png` on one platform and
 * `/home/u/photo.png` on another, and the panel takes the name, never the path.
 */
export function baseName(raw: string): string {
  const cut = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'));
  return cut === -1 ? raw : raw.slice(cut + 1);
}

/**
 * The §2 syntactic rules, on one candidate name. `stripPath` is true for an uploaded file's
 * browser-supplied name (a full path may arrive) and false for a typed name, where a
 * separator is itself a refusal — the dialog creates one entry and must not build a path.
 * NFC-normalise first, as the server does per component, so one file rather than two.
 */
export function checkName(raw: string, stripPath: boolean): NameCheck {
  const name = (stripPath ? baseName(raw) : raw).normalize('NFC');
  if (name === '') return { ok: false, reason: 'empty' };
  if (!stripPath && SEPARATOR.test(name)) return { ok: false, reason: 'separator' };
  if (CONTROL.test(name)) return { ok: false, reason: 'control' };
  if (name === '.' || name === '..') return { ok: false, reason: 'dot' };
  // Leading or trailing whitespace: the server trims, which would silently rename.
  if (name.trim() !== name) return { ok: false, reason: 'space' };
  // A trailing dot is invisible, uncomparable, and refused by the server for the same reason.
  if (name.endsWith('.')) return { ok: false, reason: 'trailingDot' };
  if (encoder.encode(name).length > NAME_MAX_BYTES) return { ok: false, reason: 'tooLong' };
  return { ok: true, name };
}

/**
 * The dictionary key for any failure the file routes can produce. One mapping, used by every
 * catch in the browser: an `ApiError`'s closed-set code becomes `error.<camelCase>`, which
 * the dictionary has in both languages. Anything else falls back to `error.unknown` rather
 * than a server-written sentence; `server_error` folds onto the long-standing `error.server`.
 */
export function errorKeyOf(err: unknown): TranslationKey {
  if (err instanceof NetworkError) return 'error.network';
  if (!(err instanceof ApiError)) return 'error.unknown';
  if (err.code === 'server_error') return 'error.server';
  const key = `error.${err.code.replace(/_(\w)/g, (_, letter: string) => letter.toUpperCase())}`;
  return key in en ? (key as TranslationKey) : 'error.unknown';
}

/**
 * What the conflict comparison is able to show: the version now on disk, its absence, or a
 * refusal to show it at all. Three answers, because there are exactly three situations a
 * second `GET /file` can land in once a save has been refused with `412`.
 */
export type ConflictLoad =
  | { kind: 'changed'; text: string; etag: string; bytes: number }
  | { kind: 'gone' }
  | { kind: 'unreadable'; code: string };

/**
 * The one read the conflict screen makes: `GET /file`, once, and never a write.
 *
 * It exists so an operator who is about to overwrite an agent's edit can *see* that edit
 * first (`docs/FILES.md` §4). A `404 not_found` is `'gone'` — the file was deleted while it
 * was being edited — and a `406` (binary, over the editor cap) or any other `ApiError` is
 * `'unreadable'`: there is no text to compare against, so no overwrite is offered either.
 *
 * A `401` and a `NetworkError` are *not* conflict states: they propagate, the drop-to-login
 * on `401` still fires inside the API layer, and the editor reports them like any other
 * failed request.
 */
export async function loadConflict(uuid: string, path: string): Promise<ConflictLoad> {
  try {
    const file = await readFile(uuid, path);
    return { kind: 'changed', text: file.text, etag: file.etag, bytes: file.bytes };
  } catch (err) {
    if (err instanceof ApiError && err.status === 401) throw err;
    if (err instanceof ApiError && err.status === 404 && err.code === 'not_found') {
      return { kind: 'gone' };
    }
    if (err instanceof ApiError) return { kind: 'unreadable', code: err.code };
    throw err;
  }
}

/** A workspace-relative path from its parts. The listing's only path builder. */
export function joinPath(dir: string, name: string): string {
  return dir === '' ? name : `${dir}/${name}`;
}

/** The directory a path lives in, as the listing's own addressing: `''` for the root. */
export function parentPath(path: string): string {
  const cut = path.lastIndexOf('/');
  return cut === -1 ? '' : path.slice(0, cut);
}

/** Which controls a row offers: one answer per kind, so the JSX never re-decides it. */
export type RowActions = { open: boolean; download: boolean; rename: boolean; delete: boolean };

/**
 * The row's controls, decided by kind alone — pure, so the rule is unit-testable with no DOM.
 * A `file` carries everything; a `dir` carries everything but download (it has no bytes to
 * send). A symlink and `'other'` (a device, a socket) carry nothing at all: containment
 * refuses any symlink component for every operation, so a button here would be one the
 * server answers `403 symlink_refused` — an action offered and then refused.
 */
export function actionsFor(kind: FileKind): RowActions {
  if (kind === 'file') return { open: true, download: true, rename: true, delete: true };
  if (kind === 'dir') return { open: true, download: false, rename: true, delete: true };
  return { open: false, download: false, rename: false, delete: false };
}

/**
 * What the name cell may open: a directory is navigated into, a file opens in the editor.
 * A symlink is listed as text and nothing else — following one out of the workspace is the
 * containment hazard — and `'other'` is listed as text and nothing else. Just `open`, so a
 * whole row answers to `actionsFor`.
 */
export function canOpen(entry: FileEntry): boolean {
  return actionsFor(entry.kind).open;
}

/** Directories first, then by name — the order the server's own pages arrive in. */
export function compareEntries(a: FileEntry, b: FileEntry): number {
  const aDir = a.kind === 'dir';
  const bDir = b.kind === 'dir';
  if (aDir !== bDir) return aDir ? -1 : 1;
  return a.name.localeCompare(b.name);
}

/**
 * Merge a freshly fetched page into what is already listed, by name. The listing paginates
 * at 1000 entries and "load more" appends, while a save, an upload or a rename may already
 * have put a row on screen that the next page contains again — one row per name, keyed, is
 * what keeps the table from showing one file twice with two different sizes.
 */
export function mergeEntries(
  existing: readonly FileEntry[],
  incoming: readonly FileEntry[],
): FileEntry[] {
  const byName = new Map(existing.map((entry) => [entry.name, entry] as const));
  for (const entry of incoming) byName.set(entry.name, entry);
  return [...byName.values()].sort(compareEntries);
}
