import { validateRelativePath } from './contain-path.js';

/**
 * M2.4 — lexical validation of **one prospective import entry path**
 * (docs/PORTABILITY.md §7.1). Disconnected: no route, service or runtime path
 * imports it yet, and being disconnected is the point of this increment.
 *
 * It takes a path string and nothing else. No entry contents, no root, no
 * intent, no filesystem call — this module never opens, stats, resolves or
 * writes anything, and it never normalises or rewrites its input: an invalid
 * path is refused, not repaired, because a silently rewritten spelling is the
 * "two spellings of one path" failure §7.1 exists to prevent.
 *
 * **What is reused.** The rules that §7.1 shares with containment — controls,
 * NFC, leading `/`, backslashes, byte limits, depth, empty / `.` / `..`
 * components, leading space, trailing space or dot, component bytes — are not
 * re-implemented here: they are `validateRelativePath` from
 * `src/server/utils/contain-path.ts`, called directly and left to throw its own
 * `PathEscape`. That function is documented as pure and synchronous (it touches
 * no filesystem), which is exactly what is safe to reuse; the *containment*
 * half of that module — `resolveInProject`, with its `lstat`/`realpath` walk —
 * is deliberately not called, because this helper must not follow symlinks,
 * stat anything, or claim any containment property.
 *
 * Three checks are specific to a prospective **import entry** and are therefore
 * added on top, each throwing {@link ImportEntryPathError} with a fixed message:
 *
 * - the empty path. `validateRelativePath('')` means "the root itself", which is
 *   a legal answer for a directory listing and is not an entry.
 * - a Windows drive prefix (`C:/...`, `C:\...`, `C:folder`, bare `C:`). The
 *   backslash form is already refused by the shared validator; the slash and
 *   drive-relative forms are not, and §7.1's first row names absolute paths
 *   while drive-relative strings resolve against a per-drive working directory
 *   and are not portable root-relative entry names.
 * - an unpaired UTF-16 surrogate, rejected **before** any UTF-8 encoding. Byte
 *   lengths are computed on the way through, and encoding a lone surrogate
 *   silently substitutes `U+FFFD`, which would let a length or a normalisation
 *   decision be made about bytes the input never spelled.
 *
 * **A leading dot is allowed.** `.env`, `.env.example`,
 * `.claude/settings.json` and `.git/config` are eligible path strings — that is
 * the §7.1 correction this helper implements. Eligibility is lexical only: it
 * is not a promise that arbitrary `.git` content is exported, not an exemption
 * from secret protection, and not a statement that anything is safe to write.
 *
 * What this deliberately is not — so it cannot be mistaken for a defence:
 *
 * - **no filesystem containment.** Nothing here resolves against a root, so it
 *   cannot say a path stays inside one. Actual extraction requires the existing
 *   `resolveInProject` against the real root, plus a symlink- and race-safe
 *   strategy around the eventual open (see docs/FILES.md §2).
 * - **no archive semantics.** No duplicate or case-fold collision detection, no
 *   reserved-platform or device names, no entry-type check, no directory
 *   creation, no decompression, no budgets, no all-entries preflight, no
 *   restore transaction, no ordering guarantee. Those are remaining design work
 *   for the reader, not for this string check.
 * - **no safety claim.** A path that passes here has only been spelled
 *   consistently. It says nothing about symlink targets, permissions, existing
 *   files, or whether the entry should be imported at all.
 *
 * The result is the component list; `parts.join('/')` is the portable
 * root-relative path in `/` separators, and it is byte-for-byte the input.
 */

/** Which import-entry-specific rule refused the path. A fixed vocabulary. */
export type ImportEntryPathCode =
  | 'invalid_type'
  | 'empty_path'
  | 'drive_path'
  | 'unpaired_surrogate';

/**
 * Fixed text per code, and nothing else ever reaches `Error.message`: never the
 * input, a component of it, a type name, or a value the caller supplied. A
 * rejection is the kind of thing a future route logs and renders, so an
 * interpolated path would be an unvalidated string in an audit row.
 */
const MESSAGE: Readonly<Record<ImportEntryPathCode, string>> = {
  invalid_type: 'entry path must be a string',
  empty_path: 'entry path is empty',
  drive_path: 'entry path has a drive prefix',
  unpaired_surrogate: 'entry path has an unpaired surrogate',
};

/** The error this module throws for its own three-plus-one rules. */
export class ImportEntryPathError extends Error {
  readonly code: ImportEntryPathCode;

  constructor(code: ImportEntryPathCode) {
    super(MESSAGE[code]);
    this.name = 'ImportEntryPathError';
    this.code = code;
  }
}

/**
 * `^[A-Za-z]:` — a Windows drive prefix, with or without a following separator.
 * Covers `C:/data`, `C:\data`, `C:folder` and bare `C:`. The backslash form is
 * also refused by the shared validator; this check runs after it so backslash
 * paths report `PathEscape` first, and catches the slash and drive-relative
 * forms that are not portable root-relative entry names.
 */
const DRIVE_PREFIX = /^[A-Za-z]:/;

/**
 * True when `value` contains a high surrogate not followed by a low one, or a
 * low surrogate not preceded by a high one. Code-unit scan, so a lone
 * surrogate is caught regardless of position — and crucially *before*
 * `Buffer.byteLength` or `String.prototype.normalize` see it.
 */
function hasUnpairedSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const unit = value.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i += 1; // a valid pair: skip the low surrogate
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return true;
    }
  }
  return false;
}

/**
 * Validates one prospective import entry path, or throws.
 *
 * @throws {ImportEntryPathError} `invalid_type` — the argument is not a string.
 * @throws {ImportEntryPathError} `empty_path` — `""` names no entry.
 * @throws {ImportEntryPathError} `drive_path` — `C:/...`, `C:\...`, `C:folder` or bare `C:`.
 * @throws {ImportEntryPathError} `unpaired_surrogate` — a lone UTF-16
 * surrogate, caught before any UTF-8 encoding happens.
 * @throws {import('./contain-path.js').PathEscape} `invalid_path` — from the shared
 * `validateRelativePath`, for every rule the two lists share: controls, NFC,
 * leading `/`, backslashes, over-long path or component, over-deep paths,
 * empty / `.` / `..` components, leading space, trailing space or dot.
 *
 * @returns the components; `parts.join('/')` equals the input exactly.
 */
export function validateImportEntryPath(entryPath: string): string[] {
  if (typeof entryPath !== 'string') throw new ImportEntryPathError('invalid_type');
  if (entryPath === '') throw new ImportEntryPathError('empty_path');
  // Before the shared validator, which measures UTF-8 bytes: encoding a lone
  // surrogate would silently substitute U+FFFD instead of refusing.
  if (hasUnpairedSurrogate(entryPath)) {
    throw new ImportEntryPathError('unpaired_surrogate');
  }
  // The shared lexical rules run first, and are not caught: PathEscape is the
  // documented result for everything §7.1 and docs/FILES.md §2 already agree
  // on — absolute Unix paths, backslashes (so `C:\...` lands here), controls,
  // NFC, byte limits, `.` / `..` / empty components, spaces and trailing dots.
  const parts = validateRelativePath(entryPath);
  // The drive-prefix form the shared rules do not fully cover: `C:/...` has no
  // backslash for them to see, and `C:folder` or bare `C:` are drive-relative
  // strings that resolve against a per-drive working directory rather than a
  // portable root-relative entry name. Backslash paths already landed in the
  // shared validator above, so this check runs after it on purpose.
  if (DRIVE_PREFIX.test(entryPath)) throw new ImportEntryPathError('drive_path');
  return parts;
}