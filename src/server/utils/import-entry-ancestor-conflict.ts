/**
 * M2.4-P33 — an in-memory ANCESTOR CONFLICT check for import entry paths in
 * which **every** input path represents a regular file.
 *
 * P31 found that {@link checkImportEntryMetadata} rejects exact duplicate
 * paths but accepts the regular-file pair `a` and `a/b`: a future import that
 * represents BOTH entries as regular files cannot create that tree
 * consistently, because `a` cannot be a file and a directory at the same
 * time. This module is the focused, container-independent answer to that one
 * gap. It rejects `a` together with `a/b` **in either input order**, at
 * arbitrary valid depth, using exact, case-sensitive, component-boundary
 * matching — while allowing `a` with `ab`, `a.txt` with `a.txt.bak`, and
 * sibling paths under a shared directory.
 *
 * **How it is built.** One call to the existing {@link checkImportEntryMetadata}
 * runs first, unchanged, so record shape, path validation (via
 * {@link validateImportEntryPath}), exact duplicates, the entry-count ceiling,
 * the declared-bytes budget and the cumulative validated UTF-8 path-byte
 * budget are all enforced by the existing checker before a single trie node
 * is allocated. Only then is the conflict index built, in a second pass that
 * re-validates each path immediately before comparing it. The existing
 * checker's signature is suitable as-is, so it is composed rather than
 * duplicated; nothing in it was weakened, and no existing API, behaviour or
 * test was changed.
 *
 * **Scope — regular files only.** This check is for collections in which
 * EVERY input path represents a regular file, not a mixture of file and
 * directory records. No caller may rely on it to decide collisions for
 * directory entries: a directory entry legitimately occupies the same
 * component a file entry would name, and this helper would report that as a
 * conflict by design. Exact duplicates are still rejected by the existing
 * checker's `duplicate_path` policy, not here.
 *
 * **Case-sensitive, and that is not a portability guarantee.** Components are
 * compared exactly, as strings. `A` and `a/b` therefore do NOT conflict, and
 * neither do `A/b` and `a/b`. This is deliberately NOT a case-fold check:
 * it makes no claim that a set which passes is free of collisions on a
 * case-insensitive target filesystem, and it must never be described as safe
 * on every target. It performs no case folding of any kind — ordinary
 * JavaScript lowercasing is not Unicode case folding and is not used here —
 * and it makes no claim about any particular script or filename: Persian and
 * other valid Unicode paths are accepted and compared exactly like any other
 * path, because the repository's existing validator accepts them.
 *
 * **Disconnected, and not an import validation.** No route, service or
 * runtime path imports this module; being disconnected is the point of this
 * increment. It performs no filesystem, database or network I/O, reads no
 * environment, adds no dependency, and knows nothing about archives,
 * manifests, encryption or restore. A success means only: the existing
 * metadata checks passed AND no validated file path is a strict
 * component-wise ancestor of another. It does not check case-fold
 * collisions, Unicode case folding, filesystem aliasing, symlink races,
 * reserved names, Windows behaviour, or actual destination containment, and
 * it infers no archive or manifest format. It is one narrow layer of a
 * future multi-layer defence, never a complete import validation.
 *
 * **Trusted limits only.** The limits argument is passed straight to
 * {@link checkImportEntryMetadata}, which requires three explicit
 * non-negative safe integers and enforces the hard entry-count ceiling of
 * {@link IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP} (100 000) plus the cumulative
 * path-byte budget, regardless of what the caller asks for. There is no
 * default, no environment variable, no config lookup and no
 * archive-controlled ceiling. The conflict index is constructed only after
 * those checks have succeeded, so the index is bounded by an entry count of
 * at most 100 000 and by `maxTotalPathBytes` total validated path bytes.
 *
 * **Cost.** Time and space are linear in the validated input: one split per
 * path, one trie node per path component, and one hash-map lookup per
 * component. There is no pairwise comparison, no sort, and no repeated
 * prefix string construction — component strings are never re-joined into
 * ancestor prefixes. See {@link checkImportEntryAncestorConflicts} for the
 * exact bounds. Big-O alone is not a memory guarantee; the practical bound
 * comes from the enforced entry ceiling and path-byte budget, and per-node
 * map overhead is a constant factor that is not quantified here.
 */

import { checkImportEntryMetadata } from './import-entry-metadata.js';
import { ImportEntryMetadataCheckError } from './import-entry-metadata.js';
import type {
  ImportEntryMetadataRecord,
  ImportEntryMetadataSummary,
} from './import-entry-metadata.js';
import { validateImportEntryPath } from './import-entry-path.js';

/**
 * Which rule refused the set. A fixed vocabulary of one, so a caller can
 * branch on the code without parsing a message, and so a future rule can be
 * added without changing what this one means.
 */
export type ImportEntryAncestorConflictCode = 'ancestor_conflict';

/**
 * Fixed text per code, and nothing else ever reaches `Error.message`: never a
 * path, never a component of one, never a count, never anything the caller
 * supplied. A rejection is the kind of thing a future route logs and renders,
 * so an interpolated path would be an unvalidated string in an audit row.
 */
const MESSAGE: Readonly<Record<ImportEntryAncestorConflictCode, string>> = {
  ancestor_conflict:
    'import entry paths contain a file path that is an ancestor of another file path',
};

/**
 * The error this module throws for its own one rule. Every other rejection
 * surfaces unchanged from the existing checker it composes —
 * {@link ImportEntryMetadataCheckError}, `ImportEntryPathError` or
 * `PathEscape` — so their codes and fixed messages keep their exact meaning.
 */
export class ImportEntryAncestorConflictError extends Error {
  readonly code: ImportEntryAncestorConflictCode;

  constructor(code: ImportEntryAncestorConflictCode) {
    super(MESSAGE[code]);
    this.name = 'ImportEntryAncestorConflictError';
    this.code = code;
  }
}

/**
 * One trie node per validated path component. `children` is keyed by the
 * exact component string — case-sensitive, no normalisation, no folding — so
 * `A` and `a` are different nodes, which is the documented scope above.
 */
interface TrieNode {
  readonly children: Map<string, TrieNode>;
  /** True when a validated file path ENDS at this node. */
  isFile: boolean;
}

function createNode(): TrieNode {
  return { children: new Map<string, TrieNode>(), isFile: false };
}

/**
 * Checks an array of caller-supplied entry records — every one of which is
 * understood to represent a regular file — for exact, case-sensitive,
 * component-boundary ancestor conflicts, after running every existing
 * metadata check first. Synchronous, pure, in-memory only.
 *
 * Rejects when a validated file path is a strict component-wise ancestor of
 * another validated file path (`a` with `a/b`), in either input order and at
 * any valid depth. Accepts `a` with `ab`, prefix-sharing siblings, and
 * same-depth paths; exact duplicates are rejected earlier by the existing
 * checker as `duplicate_path`.
 *
 * @param records - The entries to check. Not mutated. After this function's
 * first phase succeeds, every element is a record the existing checker has
 * already validated; each path is validated AGAIN immediately before it is
 * inserted, so no path reaches the index without passing the repository's
 * import path validation in the pass that compared it.
 * @param limits - Caller-supplied safe-integer limits, forwarded unchanged
 * to {@link checkImportEntryMetadata}: `maxEntries` (hard-capped at
 * {@link IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP}), `maxDeclaredBytes` and
 * `maxTotalPathBytes`. Not mutated. No ceiling is read from data.
 * @returns The existing checker's frozen summary — `entryCount`,
 * `declaredBytes` and `totalPathBytes` — which is also how the enforced
 * entry count and cumulative path bytes are reported to the caller.
 * @throws {ImportEntryAncestorConflictError} `ancestor_conflict` when one
 * file path is an ancestor of another. The message is fixed and never
 * contains either path.
 * @throws {import('./import-entry-metadata.js').ImportEntryMetadataCheckError}
 * for `invalid_limits`, `invalid_record`, `invalid_path_length`,
 * `duplicate_path` or `budget_exceeded` — always before any conflict is
 * considered, because the existing checker runs to completion first.
 * @throws {import('./import-entry-path.js').ImportEntryPathError} and
 * {@link import('./contain-path.js').PathEscape} exactly as the existing
 * checker does, for a path its validation refuses.
 *
 * **Complexity.** Let `n` be the entry count, `B` the total UTF-8 bytes of
 * the validated paths, and `d` the per-path depth (bounded by the shared
 * validator's depth limit). The first phase costs what the existing checker
 * costs, `O(n + B)`. The second phase splits each path once — `O(B)` copied
 * string data — and performs one hash-map lookup per component, each hashing
 * only that component, so the total is `O(B + n)`; no path is compared
 * against any other path, no list is sorted, and no ancestor prefix is ever
 * built by concatenation. Space is `O(B + S)` where `S <= n * d` is the
 * total number of components: one node (a small object plus a map) per
 * component position, sharing prefixes. Because phase 1 has already
 * enforced `n <= 100 000` and `B <= maxTotalPathBytes`, the index can only
 * be built for input inside those explicit trusted limits; that is the
 * bound, not the big-O expression, and it is not a hard memory limit for
 * the host.
 */
export function checkImportEntryAncestorConflicts(
  records: unknown,
  limits: unknown,
): ImportEntryMetadataSummary {
  // Phase 1 — every existing check, unchanged and in its original order:
  // limits validity and the 100 000 entry ceiling, array and record shape,
  // per-path validation, exact duplicates, entry count, declared bytes and
  // cumulative validated UTF-8 path bytes. Any failure throws its original
  // typed error here, before the conflict index exists at all. On success
  // `records` is known to be an array of validated records.
  const summary = checkImportEntryMetadata(records, limits);
  const validatedRecords = records as readonly ImportEntryMetadataRecord[];

  // Phase 2 — the conflict index. Bounded by phase 1: at most
  // IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP records, and at most
  // `maxTotalPathBytes` validated UTF-8 path bytes already accounted for.
  const root = createNode();

  for (const record of validatedRecords) {
    // Re-validate immediately before comparing: a path reaches the index
    // only after the repository's import path validation succeeded in this
    // very pass. The call cannot fail for input phase 1 accepted (the same
    // validation already ran), and if it somehow did, its typed error would
    // propagate rather than letting an unvalidated path be indexed.
    const parts = validateImportEntryPath(record.path);

    let node = root;
    for (const part of parts) {
      // An existing FILE at an intermediate node is a strict ancestor of the
      // path being inserted. Checked before descending, so it fires whether
      // the file was inserted first or the longer path was.
      if (node.isFile) throw new ImportEntryAncestorConflictError('ancestor_conflict');
      let child = node.children.get(part);
      if (child === undefined) {
        child = createNode();
        node.children.set(part, child);
      }
      node = child;
    }

    if (node.isFile) {
      // Unreachable after phase 1, which rejects exact duplicates first —
      // kept so that even a second pass over a non-deterministic caller
      // reports duplicates with the ORIGINAL checker policy, never as an
      // ancestor conflict.
      throw new ImportEntryMetadataCheckError('duplicate_path');
    }
    if (node.children.size > 0) {
      // This file would end where longer paths already pass through, so it
      // is a strict ancestor of paths already indexed.
      throw new ImportEntryAncestorConflictError('ancestor_conflict');
    }
    node.isFile = true;
  }

  return summary;
}
