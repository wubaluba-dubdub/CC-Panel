import { createHash, randomBytes } from 'node:crypto';
import { type Dirent, type Stats, constants, fstat } from 'node:fs';
import { chmod, link, lstat, mkdir, open, readdir, rename as renameFs, rmdir, unlink, type FileHandle } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { type Clock, systemClock } from '../utils/clock.js';
import { PathEscape, resolveInProject, type PathIntent } from '../utils/contain-path.js';
import { AuditEvent, AuditMetaError, AuditService, type AuditEventName, type AuditMeta } from './audit.service.js';
import { ProjectsRepository } from './projects.service.js';
import { ProjectStoreService } from './project-store.service.js';

/**
 * The file service: every filesystem operation the file browser (R4) performs, with its
 * limits, its typed errors and its audit events. docs/FILES.md §2's one rule as code:
 * **this class never joins a user's path itself** — every method resolves the workspace
 * root, calls `resolveInProject(root, relativePath, intent)` and uses only the returned
 * `absolute`. TOCTOU: contain-path "returns a path, not a handle — the caller must open
 * with O_NOFOLLOW", so every open below passes `O_NOFOLLOW` and what was opened is
 * decided from that descriptor's `fstat`. `FileError` carries a closed `code` P3 maps
 * to HTTP, `PathEscape` passes through unchanged, nothing raw escapes (asServiceError).
 */
export type FileErrorCode =
  | 'project_not_found' | 'not_found' | 'not_a_file' | 'not_a_directory' | 'exists' | 'not_empty'
  | 'binary' | 'too_large_for_editor' | 'too_large' | 'precondition_required' | 'stale_version'
  | 'unsupported_kind' | 'io_failed' | 'hardlinked';
/** Fixed text per code. Never the root, the path, the input, or errno's own words. */
const MESSAGE: Readonly<Record<FileErrorCode, string>> = {
  project_not_found: 'project not found', not_found: 'not found', not_a_file: 'not a regular file',
  not_a_directory: 'not a directory', exists: 'already exists', not_empty: 'directory not empty',
  binary: 'binary file', too_large_for_editor: 'file too large for the editor',
  too_large: 'file too large', precondition_required: 'if-match required',
  stale_version: 'stale version', unsupported_kind: 'unsupported file kind',
  io_failed: 'storage error', hardlinked: 'file is hardlinked',
};
/** The only error this module throws itself. `code` is what a caller branches on. */
export class FileError extends Error {
  readonly code: FileErrorCode;
  constructor(code: FileErrorCode) {
    super(MESSAGE[code]);
    this.name = 'FileError';
    this.code = code;
  }
}
/** Every limit docs/FILES.md §5 sets, in one place, so P3 never restates them. */
export const EDITOR_MAX_BYTES = 2 * 1024 * 1024;
export const LIST_PAGE_SIZE = 1000;
export const BINARY_SNIFF_BYTES = 8000;
export const NEW_FILE_MODE = 0o644;
export const NEW_DIR_MODE = 0o755;
export type FileKind = 'file' | 'dir' | 'symlink' | 'other';
export interface FileEntry {
  readonly name: string;
  readonly kind: FileKind;
  /** 0 for a directory: directory sizes are never computed (docs/FILES.md §5). */
  readonly bytes: number;
  readonly mtime: string;
  /** Permission bits only: `st_mode & 0o777`. */
  readonly mode: number;
}
export interface ListPage {
  readonly entries: FileEntry[];
  /** The last name of this page, exclusive. Null when the listing is complete. */
  readonly nextCursor: string | null;
}
export interface TextContent { readonly text: string; readonly etag: string; readonly bytes: number; }
export interface Saved { readonly etag: string; readonly bytes: number; }
export interface UploadOptions {
  readonly maxBytes: number;
  readonly overwrite?: boolean | undefined;
  readonly ifMatch?: string | undefined;
}
export interface Download {
  readonly stream: Readable;
  readonly bytes: number;
  readonly etag: string;
  /** The last path component. P3 builds `Content-Disposition` from it. */
  readonly filename: string;
}
/**
 * The errno vocabulary this service can name. Anything else fails closed.
 *
 * The last four are *storage* failures, not path rejections: a full, over-quota,
 * unreadable or read-only volume is a fact about the disk the operator has to hear
 * about (507 `io_failed` once P3 maps it), and `outside_root` — which exists to say
 * "your path left the workspace" — would say the opposite of the truth. EACCES still
 * fails closed: a permission refusal names the path's surroundings as much as it names
 * the mode bits, and contain-path's `denied` step already refused that shape once.
 */
const ERRNO: Readonly<Record<string, FileErrorCode>> = {
  ENOENT: 'not_found', ENOTDIR: 'not_a_directory', EEXIST: 'exists',
  ENOTEMPTY: 'not_empty', EISDIR: 'not_a_file',
  ENOSPC: 'io_failed', EDQUOT: 'io_failed', EIO: 'io_failed', EROFS: 'io_failed',
  // Only reachable from `linkExclusive` below: the chunked-upload protocol stages
  // outside the workspace and links in, so a volume layout that separates the two
  // is a storage fact — a full disk's neighbour, not a path that left the root.
  // No legacy path can produce it (its temp file lives in the target directory),
  // so this row changes nothing that already existed.
  EXDEV: 'io_failed',
};
/**
 * errno → {@link FileErrorCode}, exported so `tests/unit/files.service.test.ts` can
 * give each of the four storage errnos a test of its own without having to make a real
 * volume run out of space to produce one.
 */
export function fileErrorForErrno(errno: string | undefined): FileErrorCode | undefined {
  return errno === undefined ? undefined : ERRNO[errno];
}
function errnoOf(err: unknown): string | undefined {
  if (typeof err !== 'object' || err === null || !('code' in err)) return undefined;
  const code: unknown = (err as { code: unknown }).code;
  return typeof code === 'string' ? code : undefined;
}
/**
 * Anything thrown during I/O becomes a `FileError` or a `PathEscape`; nothing raw
 * escapes. An `AuditMetaError` passes through untouched: it is the *deliberate* loud
 * failure docs/FILES.md §7 asks for — a file named `sk-ant-…` fails the operation
 * loudly rather than being laundered into an append-only log.
 */
function asServiceError(err: unknown): Error {
  if (err instanceof FileError || err instanceof PathEscape || err instanceof AuditMetaError) return err;
  const errno = errnoOf(err);
  // O_NOFOLLOW answers ELOOP when the final component became a symlink after
  // containment checked it: the TOCTOU window, named as what it is.
  if (errno === 'ELOOP') return new PathEscape('symlink');
  const code = fileErrorForErrno(errno);
  if (code !== undefined) return new FileError(code);
  // EACCES — an errno this vocabulary does not name — fails closed with fixed text,
  // exactly as contain-path's `denied` step does.
  return new PathEscape('outside_root');
}
/** One catch for a whole method body; see {@link asServiceError}. */
async function guard<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (err) { throw asServiceError(err); }
}
async function openNoFollow(path: string, flags: number, mode?: number): Promise<FileHandle> {
  try { return mode === undefined ? await open(path, flags) : await open(path, flags, mode); }
  catch (err) { throw asServiceError(err); }
}
/** `null` only for ENOENT: "not here" is a state, not an escape. */
async function lstatOrNull(path: string): Promise<Stats | null> {
  try { return await lstat(path); }
  catch (err) { if (errnoOf(err) === 'ENOENT') return null; throw asServiceError(err); }
}
/** fstat of the descriptor: the path is never stat'ed again once the fd exists. */
const fstatFd = promisify(fstat);
async function fstatOf(fh: FileHandle): Promise<Stats> {
  try { return await fstatFd(fh.fd); } catch (err) { throw asServiceError(err); }
}
/**
 * fstat of the descriptor, plus the hardlink rule (docs/FILES.md §2): a **regular** file
 * whose link count is above one is not served — neither its text to the editor nor its
 * bytes as a download. `st.nlink` is read off the fd `O_NOFOLLOW` opened and before any
 * byte of the file is, so the path is never stat'ed a second time and the check has no
 * TOCTOU window; a `link(2)` that lands *after* this fstat only adds a name for the bytes
 * already being read, never a different file. Directories are exempt by construction —
 * every subdirectory names its parent, so theirs is always at least two.
 */
async function fstatServed(fh: FileHandle): Promise<Stats> {
  const st = await fstatOf(fh);
  if (st.isFile() && st.nlink > 1) throw new FileError('hardlinked');
  return st;
}
/** A close that fails must not replace the error already on its way out. */
const closeQuietly = (fh: FileHandle): Promise<void> => fh.close().catch(() => undefined);
/** Byte-wise order of UTF-8 names — not `localeCompare`, which is locale-dependent. */
const byName = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
const sha256Hex = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
/** A strong validator, quoted, exactly as docs/FILES.md §4 spells it. */
const etagOf = (hex: string): string => `"sha256-${hex}"`;
/** Invalid UTF-8 is refused exactly like a NUL: the editor never round-trips it. */
function decodeUtf8(bytes: Buffer): string | null {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
}
const kindOf = (st: Stats): FileKind =>
  st.isSymbolicLink() ? 'symlink' : st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other';
/** Writes a whole buffer, tolerating the short write `write(2)` is allowed to do. */
async function writeAll(fh: FileHandle, bytes: Buffer): Promise<void> {
  let offset = 0;
  while (offset < bytes.length) {
    const { bytesWritten } = await fh.write(bytes, offset, bytes.length - offset);
    if (bytesWritten === 0) throw new Error('write made no progress');
    offset += bytesWritten;
  }
}
/** The directory fsync of docs/FILES.md §4: a rename is durable only once this is. */
export async function fsyncDir(dir: string): Promise<void> {
  const dh = await openNoFollow(dir, constants.O_RDONLY | constants.O_DIRECTORY);
  try { await dh.sync(); } finally { await closeQuietly(dh); }
}
export interface FilesServiceOptions {
  /** The database-backed project lookup: an unknown uuid is refused before any I/O. */
  readonly projects: ProjectsRepository;
  /** Supplies `workspaceDir(uuid)` — the production uuid → root mapping, reused not rebuilt. */
  readonly store: ProjectStoreService;
  readonly audit: AuditService;
  readonly clock?: Clock | undefined;
  /**
   * TEST SEAM: fails one save between its `fsync` and its commit — the instant at which
   * the old bytes are still the file's. Production passes none and no `src/` file reads
   * it; P3's wiring must not either. It exists so the test file can assert that the
   * original bytes survive and no `.tmp` is left behind.
   */
  readonly failBeforeRename?: boolean | undefined;
}
export class FilesService {
  readonly #projects: ProjectsRepository;
  readonly #store: ProjectStoreService;
  readonly #audit: AuditService;
  readonly #clock: Clock;
  readonly #failBeforeRename: boolean;
  constructor(opts: FilesServiceOptions) {
    this.#projects = opts.projects;
    this.#store = opts.store;
    this.#audit = opts.audit;
    this.#clock = opts.clock ?? systemClock;
    this.#failBeforeRename = opts.failBeforeRename ?? false;
  }
  /**
   * Project row first, then the path — always. The row is a database read and happens
   * before `workspaceDir` names a path or `resolveInProject` walks one, so an unknown
   * uuid is `project_not_found` even for input containment would have refused.
   */
  async #locate(projectUuid: string, relativePath: string, intent: PathIntent):
    Promise<{ absolute: string; relative: string }> {
    if (this.#projects.getByUuid(projectUuid) === null) throw new FileError('project_not_found');
    return resolveInProject(this.#store.workspaceDir(projectUuid), relativePath, intent);
  }
  /**
   * Validates audit metadata **before** the filesystem is mutated. `AuditService.write`
   * validates as well, but after the change — so a file named `sk-ant-…` would have been
   * renamed before the log refused it, leaving a change nothing recorded. Each mutating
   * method therefore validates what it is about to write first, writes it once done.
   */
  #precheck(meta: Readonly<Record<string, unknown>>): void {
    this.#audit.validateMeta(meta);
  }
  #record(event: AuditEventName, meta: AuditMeta): void {
    this.#audit.write({ event, outcome: 'success', meta });
  }
  async #requireParent(dir: string): Promise<void> {
    const st = await lstatOrNull(dir);
    if (st === null) throw new FileError('not_found');
    if (!st.isDirectory()) throw new FileError('not_a_directory');
  }
  async #requireMissing(target: string): Promise<void> {
    if ((await lstatOrNull(target)) !== null) throw new FileError('exists');
  }
  async #requireExisting(target: string): Promise<Stats> {
    const st = await lstatOrNull(target);
    if (st === null) throw new FileError('not_found');
    return st;
  }
  /** Bytes on disk and the mode of the file, opened `O_NOFOLLOW`, decided on the fd. */
  async #current(target: string): Promise<{ bytes: Buffer; mode: number }> {
    const fh = await openNoFollow(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const st = await fstatOf(fh);
      if (!st.isFile()) throw new FileError('not_a_file');
      return { bytes: await fh.readFile(), mode: st.mode };
    } finally {
      await closeQuietly(fh);
    }
  }
  /** The staging half: an exclusive `.name.hex.tmp` in the target's own directory. */
  async #openTmp(dir: string, name: string, mode: number): Promise<{ fh: FileHandle; tmp: string }> {
    const tmp = join(dir, `.${name}.${randomBytes(8).toString('hex')}.tmp`);
    const fh = await openNoFollow(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, mode);
    try {
      await fh.chmod(mode & ~0o111); // `open` masks with umask; the panel's mode is not advice
      return { fh, tmp };
    } catch (err) {
      await closeQuietly(fh);
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
  }
  /**
   * The committing half of the atomic save (docs/FILES.md §4): fsync, link-or-rename,
   * then fsync the directory — a half-written `settings.json` can never exist. `exclusive`
   * swaps `rename(2)` for `link(2)` + `unlink(2)`, which is how a creation guarantees it
   * never replaces an existing file. Failure at any point leaves the original bytes.
   */
  async #commit(tmp: string, dir: string, target: string, exclusive: boolean): Promise<void> {
    let committed = false;
    try {
      if (this.#failBeforeRename) throw new Error('injected failure between fsync and rename');
      if (exclusive) {
        // Residual race: a target that appears between the existence check and this
        // call loses — the loser gets `exists`, not an overwrite.
        await link(tmp, target);
        committed = true;
        await unlink(tmp).catch(() => undefined);
      } else {
        await renameFs(tmp, target);
        committed = true;
      }
    } finally {
      if (!committed) await unlink(tmp).catch(() => undefined);
    }
    await fsyncDir(dir);
  }
  /** The atomic save of docs/FILES.md §4, over `bytes` already in hand. */
  async #atomicSave(o: { dir: string; name: string; target: string; bytes: Buffer; mode: number; exclusive: boolean }): Promise<void> {
    const { fh, tmp } = await this.#openTmp(o.dir, o.name, o.mode);
    let staged = false;
    try {
      await writeAll(fh, o.bytes);
      await fh.sync();
      staged = true;
    } finally {
      await closeQuietly(fh);
      if (!staged) await unlink(tmp).catch(() => undefined);
    }
    await this.#commit(tmp, o.dir, o.target, o.exclusive);
  }
  /**
   * Narrow reuse for the chunked-upload protocol (M2.3 P6b2): the project row
   * first, containment for a **creation** target, and the two facts the protocol
   * has to decide from — is anything already there, and does the parent exist.
   *
   * Deliberately returns facts rather than throwing them: the legacy paths decide
   * `exists` vs `not_found` inside `upload`/`createFile`, and the upload protocol
   * makes the same two decisions from the same two `lstat`s at a different point
   * in its own state machine. Returning them keeps one containment implementation
   * (`#locate`) and one set of `O_NOFOLLOW` rules without either path having to
   * re-derive them, and it lets a *reconcile* re-resolve a target that now exists
   * without that being an error.
   *
   * Nothing here mutates the filesystem and nothing here audits: it is the
   * preflight half only.
   */
  async uploadTarget(projectUuid: string, relativePath: string): Promise<{
    absolute: string;
    relative: string;
    /** Something — file, directory, symlink, … — already occupies the target. */
    exists: boolean;
    /** The target's parent directory exists and is a directory. */
    parent: boolean;
  }> {
    const { absolute, relative } = await this.#locate(projectUuid, relativePath, 'create');
    const existing = await lstatOrNull(absolute);
    const parent = await lstatOrNull(dirname(absolute));
    return {
      absolute,
      relative,
      exists: existing !== null,
      parent: parent !== null && parent.isDirectory(),
    };
  }

  /**
   * The exclusive half of the atomic create, on its own: `link(2)` from an
   * already-fsync'd staging file into a freshly revalidated target, then the
   * directory fsync that makes the new name durable.
   *
   * Split out of {@link FilesService.upload} because the chunked protocol must
   * **keep** the staging link after this returns — it is the evidence recovery
   * uses to prove the destination is the file this process staged — and only
   * unlink it once the database commit is durable. `EEXIST` is the residual race
   * every creation loses honestly: the loser is answered `exists`, never an
   * overwrite. `EXDEV` becomes `io_failed` (see {@link ERRNO}).
   */
  async linkExclusive(source: string, target: string): Promise<void> {
    await guard(async () => {
      await link(source, target);
      await fsyncDir(dirname(target));
    });
  }

  /** 1. Listing: one `readdir`, one `lstat` per entry, never `stat`, never a recursion. */
  async list(projectUuid: string, relativePath: string, cursor?: string | undefined): Promise<ListPage> {
    return guard(async () => {
      const { absolute } = await this.#locate(projectUuid, relativePath, 'list');
      const dirents: Dirent[] = await readdir(absolute, { withFileTypes: true });
      const entries: FileEntry[] = [];
      for (const dirent of dirents) {
        const st = await lstatOrNull(join(absolute, dirent.name));
        if (st === null) continue; // gone since readdir: not an error, not an entry
        const kind = kindOf(st);
        entries.push({ name: dirent.name, kind, bytes: kind === 'dir' ? 0 : st.size,
          mtime: new Date(st.mtimeMs).toISOString(), mode: st.mode & 0o777 });
      }
      entries.sort((a, b) => byName(a.name, b.name));
      const from = typeof cursor === 'string' && cursor !== '' ? cursor : null;
      const after = from === null ? entries : entries.filter((e) => byName(e.name, from) > 0);
      const page = after.slice(0, LIST_PAGE_SIZE);
      const last = page[page.length - 1];
      return { entries: page,
        nextCursor: after.length > LIST_PAGE_SIZE && last !== undefined ? last.name : null };
    });
  }
  /** 2. Editor read, not audited — docs/FILES.md §7 excludes reads on purpose. */
  async readText(projectUuid: string, relativePath: string): Promise<TextContent> {
    return guard(async () => {
      const { absolute } = await this.#locate(projectUuid, relativePath, 'read');
      const fh = await openNoFollow(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const st = await fstatServed(fh);
        if (!st.isFile()) throw new FileError('not_a_file');
        if (st.size > EDITOR_MAX_BYTES) throw new FileError('too_large_for_editor');
        const bytes = await fh.readFile();
        if (bytes.subarray(0, BINARY_SNIFF_BYTES).includes(0)) throw new FileError('binary');
        const text = decodeUtf8(bytes);
        if (text === null) throw new FileError('binary');
        return { text, etag: etagOf(sha256Hex(bytes)), bytes: bytes.length };
      } finally {
        await closeQuietly(fh);
      }
    });
  }
  /** 3. Download: audited **before** the stream exists — an unrecorded one must not start. */
  async openDownload(projectUuid: string, relativePath: string): Promise<Download> {
    return guard(async () => {
      const { absolute, relative } = await this.#locate(projectUuid, relativePath, 'read');
      const fh = await openNoFollow(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
      let handedOff = false;
      try {
        const st = await fstatServed(fh);
        if (!st.isFile()) throw new FileError('not_a_file');
        // Hashed once over the open descriptor, so the ETag describes these bytes. No
        // size cap and no binary rule: a download is how a 40 MB file leaves the panel.
        const hash = createHash('sha256');
        const buf = Buffer.allocUnsafe(64 * 1024);
        let position = 0;
        for (;;) {
          const { bytesRead } = await fh.read(buf, 0, buf.length, position);
          if (bytesRead === 0) break;
          hash.update(buf.subarray(0, bytesRead));
          position += bytesRead;
        }
        this.#record(AuditEvent.FileDownloaded, { projectUuid, path: relative, bytes: position });
        const stream = fh.createReadStream({ start: 0, autoClose: true });
        handedOff = true;
        return { stream, bytes: position, etag: etagOf(hash.digest('hex')), filename: basename(absolute) };
      } finally {
        if (!handedOff) await closeQuietly(fh);
      }
    });
  }
  /** 4. Editor save: optimistic concurrency, atomic save, then the row. */
  async writeText(projectUuid: string, relativePath: string, text: string, ifMatch: string | undefined): Promise<Saved> {
    return guard(async () => {
      // Never an unconditional overwrite (docs/FILES.md §4).
      if (typeof ifMatch !== 'string' || ifMatch.length === 0) throw new FileError('precondition_required');
      const { absolute, relative } = await this.#locate(projectUuid, relativePath, 'write');
      const current = await this.#current(absolute);
      // Exact string equality: a weak `W/…` validator, or any other spelling, is a
      // mismatch — and nothing is written when it is.
      if (ifMatch !== etagOf(sha256Hex(current.bytes))) throw new FileError('stale_version');
      const bytes = Buffer.from(text, 'utf8');
      const sha256 = sha256Hex(bytes);
      const meta = { projectUuid, path: relative, bytes: bytes.length, sha256 };
      this.#precheck(meta); // before anything is written
      await this.#atomicSave({ dir: dirname(absolute), name: basename(absolute), target: absolute,
        bytes, mode: current.mode & 0o666 & ~0o111, exclusive: false });
      this.#record(AuditEvent.FileWritten, meta);
      return { etag: etagOf(sha256), bytes: bytes.length };
    });
  }
  /** 5. Create a file: `link`+`unlink`, so an existing file is never replaced. */
  async createFile(projectUuid: string, relativePath: string, text: string): Promise<Saved> {
    return guard(async () => {
      const { absolute, relative } = await this.#locate(projectUuid, relativePath, 'create');
      const dir = dirname(absolute);
      await this.#requireParent(dir);
      await this.#requireMissing(absolute);
      const bytes = Buffer.from(text, 'utf8');
      const sha256 = sha256Hex(bytes);
      const meta = { projectUuid, path: relative, bytes: bytes.length, sha256, created: true };
      this.#precheck(meta);
      await this.#atomicSave({ dir, name: basename(absolute), target: absolute, bytes,
        mode: NEW_FILE_MODE, exclusive: true });
      this.#record(AuditEvent.FileWritten, meta);
      return { etag: etagOf(sha256), bytes: bytes.length };
    });
  }
  /** 6. Upload: streamed to a same-directory tmp file, hashed as it goes. */
  async upload(projectUuid: string, relativePath: string, source: Readable, opts: UploadOptions): Promise<Saved> {
    const overwrite = opts.overwrite === true;
    return guard(async () => {
      const { absolute, relative } = await this.#locate(projectUuid, relativePath, overwrite ? 'write' : 'create');
      // The strings that will be audited are validated before a byte is staged.
      const head = { projectUuid, path: relative, overwrite };
      this.#precheck(head);
      const dir = dirname(absolute);
      let mode = NEW_FILE_MODE;
      let exclusive = true;
      const existing = await lstatOrNull(absolute);
      if (existing !== null) {
        if (!overwrite) throw new FileError('exists');
        // Overwriting a file that exists takes `If-Match`, exactly as writeText does. A
        // target that does not exist is a creation however the flag is set, and there is
        // nothing for a validator to be stale against.
        if (typeof opts.ifMatch !== 'string' || opts.ifMatch.length === 0) throw new FileError('precondition_required');
        const current = await this.#current(absolute);
        if (opts.ifMatch !== etagOf(sha256Hex(current.bytes))) throw new FileError('stale_version');
        mode = current.mode & 0o666 & ~0o111;
        exclusive = false;
      } else {
        await this.#requireParent(dir);
      }
      const { fh, tmp } = await this.#openTmp(dir, basename(absolute), mode);
      const hash = createHash('sha256');
      let bytes = 0;
      let staged = false;
      try {
        for await (const chunk of source) {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk);
          bytes += buf.length;
          // Abort the instant the cap is passed; nothing is staged past it.
          if (bytes > opts.maxBytes) {
            source.destroy();
            throw new FileError('too_large');
          }
          hash.update(buf);
          await writeAll(fh, buf);
        }
        await fh.sync();
        staged = true;
      } finally {
        await closeQuietly(fh);
        if (!staged) await unlink(tmp).catch(() => undefined);
      }
      await this.#commit(tmp, dir, absolute, exclusive);
      const meta = { ...head, bytes, sha256: hash.digest('hex') };
      this.#record(AuditEvent.FileUploaded, meta);
      return { etag: etagOf(meta.sha256), bytes };
    });
  }
  /** 7. One directory, non-recursive, audited as `file.written` with `kind: 'dir'`. */
  async mkdir(projectUuid: string, relativePath: string): Promise<void> {
    return guard(async () => {
      const { absolute, relative } = await this.#locate(projectUuid, relativePath, 'create');
      await this.#requireParent(dirname(absolute));
      await this.#requireMissing(absolute);
      const meta = { projectUuid, path: relative, kind: 'dir' as const };
      this.#precheck(meta);
      await mkdir(absolute, { mode: NEW_DIR_MODE });
      await chmod(absolute, NEW_DIR_MODE); // `mkdir` masks with umask; the mode is not advice
      this.#record(AuditEvent.FileWritten, meta);
    });
  }
  /** 8. Rename: both ends through containment, destination never replaced. */
  async rename(projectUuid: string, from: string, to: string): Promise<void> {
    return guard(async () => {
      const src = await this.#locate(projectUuid, from, 'write');
      const dst = await this.#locate(projectUuid, to, 'create');
      await this.#requireExisting(src.absolute);
      await this.#requireMissing(dst.absolute);
      const meta = { projectUuid, from: src.relative, to: dst.relative };
      this.#precheck(meta);
      await renameFs(src.absolute, dst.absolute); // same workspace: `rename(2)` is atomic
      this.#record(AuditEvent.FileRenamed, meta);
    });
  }
  /** 9. Remove: a file, or an *empty* directory. Never recursive, not once. */
  async remove(projectUuid: string, relativePath: string): Promise<void> {
    return guard(async () => {
      const { absolute, relative } = await this.#locate(projectUuid, relativePath, 'write');
      const kind = kindOf(await this.#requireExisting(absolute));
      // A symlink never reaches here: `resolveInProject` refused it already.
      if (kind !== 'file' && kind !== 'dir') throw new FileError('unsupported_kind');
      const meta = { projectUuid, path: relative, kind };
      this.#precheck(meta);
      if (kind === 'dir') await rmdir(absolute); // ENOTEMPTY → `not_empty`
      else await unlink(absolute);
      this.#record(AuditEvent.FileDeleted, meta);
    });
  }
}
