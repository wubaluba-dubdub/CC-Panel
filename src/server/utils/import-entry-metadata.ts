/**
 * M2.4-P8 — an in-memory import ENTRY METADATA checker.
 *
 * Combines the existing {@link validateImportEntryPath} and
 * {@link ImportBudget} utilities into a single synchronous primitive that
 * validates an array of caller-supplied entry records against three explicit,
 * caller-supplied safe-integer limits: maximum entry count, maximum aggregate
 * declared bytes, and maximum cumulative validated UTF-8 path bytes.
 *
 * **Disconnected.** No route, service or runtime path imports this module.
 * Being disconnected is the point of this increment. This function has no
 * I/O, no filesystem access, no database or network call, no decompression,
 * no async behaviour, no hidden limits derived from data, no route, no auth,
 * no `.ccpx`, no re-encryption and no real restore. A success only means
 * these three narrow metadata checks passed; it is never evidence that an
 * import or any write is safe.
 *
 * **Metadata only.** The `declaredBytes` field on each record is a numeric
 * estimate the caller supplies. This checker charges that estimate against
 * the caller's budget; it does NOT verify actual inflated content, an
 * incoming file's size, compression ratio or length. A forged smaller
 * `declaredBytes` may pass metadata checking but does not prove actual bytes
 * are under budget. Callers must treat this as one layer of a future
 * multi-layer defence, not as a complete import preflight.
 *
 * **Trusted limits only.** All three limits are explicit constructor-style
 * arguments to the check function. There is no default, no environment
 * variable, no config lookup, no archive-controlled limit. Only a trusted
 * caller can select limits, and the documented proposal's entry-count cap
 * of 100 000 is enforced here as a hard ceiling on `maxEntries` regardless
 * of what the caller requests.
 *
 * **What this deliberately does not check:**
 * - case-fold collisions, ancestor-vs-file conflicts, Windows reserved
 *   names, symlinks, path races or filesystem containment;
 * - actual byte counts after decompression;
 * - archive structure, framing, encryption or crash recovery;
 * - anything about Railway acceptance or production safety.
 *
 * Those remain design work for later milestones.
 */

import { ImportBudget } from './import-budget.js';
import { validateImportEntryPath } from './import-entry-path.js';

/**
 * Hard ceiling on `maxEntries`, matching the documented proposal's
 * entry-count cap (docs/PORTABILITY.md §7.2). Callers may choose smaller
 * values; none may choose a larger one.
 */
export const IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP = 100_000;

/**
 * One entry record as supplied by the caller. The caller already owns the
 * array; this checker reads it but never mutates it.
 */
export interface ImportEntryMetadataRecord {
  /** Root-relative entry path, validated by {@link validateImportEntryPath}. */
  readonly path: string;
  /**
   * Caller-supplied byte estimate for this entry. Charged against
   * `maxDeclaredBytes` as metadata only — see module docstring.
   */
  readonly declaredBytes: number;
}

/**
 * Caller-supplied limits for the metadata check. All three are required;
 * each must be a finite non-negative safe integer. `maxEntries` is further
 * capped at {@link IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP}.
 */
export interface ImportEntryMetadataLimits {
  readonly maxEntries: number;
  readonly maxDeclaredBytes: number;
  readonly maxTotalPathBytes: number;
}

/**
 * Read-only aggregate summary returned on success. Frozen so neither the
 * caller nor any downstream code can mutate it into a stale or misleading
 * state.
 */
export interface ImportEntryMetadataSummary {
  readonly entryCount: number;
  readonly declaredBytes: number;
  readonly totalPathBytes: number;
}

/**
 * Fixed error codes for metadata-check rejections. The vocabulary is closed
 * and every message is a fixed string: no caller-supplied value is ever
 * interpolated, so an error can never echo a path, a payload or a secret.
 */
export type ImportEntryMetadataCheckCode =
  | 'invalid_limits'
  | 'invalid_record'
  | 'invalid_path_length'
  | 'duplicate_path'
  | 'budget_exceeded';

const IMPORT_ENTRY_METADATA_CHECK_MESSAGES: Readonly<
  Record<ImportEntryMetadataCheckCode, string>
> = {
  invalid_limits:
    'import entry metadata limits must be finite non-negative safe integers with maxEntries <= 100000',
  invalid_record:
    'import entry metadata record must have a string path and a finite non-negative safe integer declaredBytes',
  invalid_path_length:
    'import entry metadata path exceeds the pre-validation UTF-16 code-unit length ceiling',
  duplicate_path:
    'import entry metadata contains a duplicate validated path',
  budget_exceeded:
    'import entry metadata exceeded a caller-supplied budget',
};

/**
 * Typed error thrown by {@link checkImportEntryMetadata}. Carries a fixed
 * code and a fixed message; never interpolates caller-supplied values.
 */
export class ImportEntryMetadataCheckError extends Error {
  readonly code: ImportEntryMetadataCheckCode;

  constructor(code: ImportEntryMetadataCheckCode) {
    super(IMPORT_ENTRY_METADATA_CHECK_MESSAGES[code]);
    this.name = 'ImportEntryMetadataCheckError';
    this.code = code;
  }
}

/**
 * True when `value` is a finite non-negative safe integer. Reused for every
 * numeric field so the rejection rule is identical everywhere.
 */
function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Validates the caller-supplied limits object. Throws
 * {@link ImportEntryMetadataCheckError} `invalid_limits` for any violation,
 * including a `maxEntries` above the hard cap.
 */
function requireLimits(limits: unknown): ImportEntryMetadataLimits {
  if (limits === null || typeof limits !== 'object') {
    throw new ImportEntryMetadataCheckError('invalid_limits');
  }
  const candidate = limits as ImportEntryMetadataLimits;
  if (
    !isSafeNonNegativeInteger(candidate.maxEntries) ||
    !isSafeNonNegativeInteger(candidate.maxDeclaredBytes) ||
    !isSafeNonNegativeInteger(candidate.maxTotalPathBytes)
  ) {
    throw new ImportEntryMetadataCheckError('invalid_limits');
  }
  if (candidate.maxEntries > IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP) {
    throw new ImportEntryMetadataCheckError('invalid_limits');
  }
  return candidate;
}

/**
 * Validates one caller-supplied record shape. Throws
 * {@link ImportEntryMetadataCheckError} `invalid_record` for wrong types,
 * missing fields, negatives, fractions, NaN, infinities or unsafe integers.
 */
function requireRecord(record: unknown): ImportEntryMetadataRecord {
  if (record === null || typeof record !== 'object') {
    throw new ImportEntryMetadataCheckError('invalid_record');
  }
  const candidate = record as ImportEntryMetadataRecord;
  if (typeof candidate.path !== 'string') {
    throw new ImportEntryMetadataCheckError('invalid_record');
  }
  if (!isSafeNonNegativeInteger(candidate.declaredBytes)) {
    throw new ImportEntryMetadataCheckError('invalid_record');
  }
  return candidate;
}

/**
 * Cheap pre-validation ceiling on UTF-16 code-unit length. A string whose
 * UTF-16 length exceeds 4096 cannot have a valid UTF-8 representation of
 * 4096 bytes or fewer, because UTF-8 encodes every code unit in at least one
 * byte. Rejecting before calling {@link validateImportEntryPath} avoids
 * feeding an already oversized string into its surrogate scan and byte-length
 * measurement. The existing helper still performs the exact UTF-8 byte check
 * and all semantic validation; this is only an early exit.
 */
const PRE_VALIDATION_CODE_UNIT_CEILING = 4096;

/**
 * Checks an array of caller-supplied entry metadata records against three
 * explicit caller-supplied limits. Synchronous, pure, in-memory only.
 *
 * @param records - The entries to check. Not mutated.
 * @param limits - Caller-supplied safe-integer limits. `maxEntries` is
 * independently capped at {@link IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP}.
 * @returns A frozen read-only summary on success.
 * @throws {ImportEntryMetadataCheckError} `invalid_limits` for bad limits.
 * @throws {ImportEntryMetadataCheckError} `invalid_record` for a bad record.
 * @throws {ImportEntryMetadataCheckError} `invalid_path_length` for a path
 * whose UTF-16 code-unit length exceeds 4096.
 * @throws {ImportEntryMetadataCheckError} `duplicate_path` when two records
 * share an identical validated path string.
 * @throws {ImportEntryMetadataCheckError} `budget_exceeded` when any of the
 * three budgets would be exceeded. Also thrown when the underlying
 * {@link ImportBudget} rejects a charge for its own reasons.
 * @throws {import('./import-entry-path.js').ImportEntryPathError} when
 * {@link validateImportEntryPath} refuses a path.
 * @throws {import('./contain-path.js').PathEscape} when the shared
 * `validateRelativePath` refuses a path.
 */
export function checkImportEntryMetadata(
  records: unknown,
  limits: unknown,
): ImportEntryMetadataSummary {
  const safeLimits = requireLimits(limits);

  if (!Array.isArray(records)) {
    throw new ImportEntryMetadataCheckError('invalid_record');
  }

  // The entry-count budget uses the existing ImportBudget so its safe
  // arithmetic and rejection semantics are reused exactly. `incomingBytes`
  // is set to zero and never charged: this checker does not measure incoming
  // bytes, and repurposing that category to mean path bytes would be a lie.
  const budget = new ImportBudget({
    incomingBytes: 0,
    uncompressedBytes: safeLimits.maxDeclaredBytes,
    entries: safeLimits.maxEntries,
  });

  let totalPathBytes = 0;
  const seenPaths = new Set<string>();

  for (const raw of records) {
    const record = requireRecord(raw);

    // Cheap pre-validation: reject paths whose UTF-16 code-unit length
    // already exceeds 4096, because their valid UTF-8 representation cannot
    // be <= 4096 bytes. The existing helper still performs the exact check.
    if (record.path.length > PRE_VALIDATION_CODE_UNIT_CEILING) {
      throw new ImportEntryMetadataCheckError('invalid_path_length');
    }

    // Delegate all semantic path validation to the existing helper. It
    // throws ImportEntryPathError or PathEscape directly; those are not
    // caught here, so the caller sees the original typed rejection.
    validateImportEntryPath(record.path);

    // Duplicate detection: exact match on the validated path string. The
    // Set insertion happens AFTER the budget charges below, so a duplicate
    // that would also exceed a budget is refused as a budget violation
    // first. But per the prompt, duplicates must reject the whole check,
    // and the check-before-insert ordering ensures we never store a path
    // that later fails a budget. We check duplicates before charging so
    // that a duplicate is refused even if the budgets would still fit.
    if (seenPaths.has(record.path)) {
      throw new ImportEntryMetadataCheckError('duplicate_path');
    }

    // Charge one entry against the entry-count budget. Uses the existing
    // ImportBudget's safe subtraction-before-addition comparison so no sum
    // is ever computed unsafely near Number.MAX_SAFE_INTEGER.
    try {
      budget.charge('entries', 1);
    } catch {
      throw new ImportEntryMetadataCheckError('budget_exceeded');
    }

    // Charge the caller-supplied declaredBytes against the declared-bytes
    // budget (mapped to `uncompressedBytes` in the ImportBudget instance).
    // This is metadata only: the actual byte count after decompression is
    // not measured here and may differ arbitrarily.
    try {
      budget.charge('uncompressedBytes', record.declaredBytes);
    } catch {
      throw new ImportEntryMetadataCheckError('budget_exceeded');
    }

    // Bound cumulative validated UTF-8 path bytes with the independent
    // caller-supplied maxTotalPathBytes. Compare BEFORE addition using
    // safe integer arithmetic: both operands are safe integers, so their
    // difference is one too, and the comparison cannot overflow.
    const pathBytes = Buffer.byteLength(record.path, 'utf8');
    if (pathBytes > safeLimits.maxTotalPathBytes - totalPathBytes) {
      throw new ImportEntryMetadataCheckError('budget_exceeded');
    }
    totalPathBytes += pathBytes;

    // Insert into the duplicate-tracking set only after all checks and
    // charges have succeeded for this record.
    seenPaths.add(record.path);
  }

  const snapshot = budget.snapshot();

  return Object.freeze({
    entryCount: snapshot.entries.used,
    declaredBytes: snapshot.uncompressedBytes.used,
    totalPathBytes,
  });
}