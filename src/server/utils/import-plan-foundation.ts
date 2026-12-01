/**
 * M2.4-P9 — an in-memory, NON-DESTRUCTIVE import plan FOUNDATION.
 *
 * Combines the existing {@link checkImportEntryMetadata} checker across
 * multiple synthetic source projects to produce a read-only planning result.
 * This is NOT a complete dry run: it does not check slug collisions, case
 * folding, filesystem safety, encryption, integrity, permissions, audit
 * events, crash recovery or concurrent writers. Neither successful metadata
 * checks nor `candidate_requires_resolution` authorize importing anything.
 *
 * **Disconnected.** No route, service or runtime path imports this module.
 * Being disconnected is the point of this increment. There is no I/O, no
 * database access, no filesystem access, no network call, no archive reader,
 * no `.ccpx`, no re-encryption, no real restore and no production data.
 * The input consists exclusively of already-decoded, in-memory, data-only
 * synthetic objects; the caller owns those arrays before this function runs.
 *
 * **Skip by default.** A source UUID already present in the target list
 * receives status `skip_existing` and its entries are still counted against
 * global budgets. A source UUID absent from the target list receives status
 * `candidate_requires_resolution` — never `new`, `ready` or `approved`.
 * Every candidate explicitly requires later slug conflict resolution and
 * full integrity/security validation before any write could be considered.
 *
 * **Two entry points over one runner (M2.4-P34).** This module exports two
 * planners that share a single private runner and differ only in the
 * per-project entry check they compose:
 *
 * - {@link buildImportPlanFoundation} — the original, UNCHANGED metadata-only
 *   planner. Its entry records are **untyped**: `{ path, declaredBytes }`
 *   carries no file/directory discriminator, so this planner deliberately
 *   does not reject `a` together with `a/b`, a pair that is legitimate when
 *   one of the two records denotes a directory. Nothing about its inputs,
 *   behaviour, result shape or thrown error codes changes in P34.
 * - {@link buildFileOnlyImportPlanFoundation} — a separate, clearly named
 *   **opt-in** planner for collections in which EVERY entry path is
 *   understood to represent a regular file. It additionally rejects a file
 *   path that is a strict component-wise ancestor of another file path
 *   **within a single project**, in either input order. It is chosen
 *   explicitly by its caller; no existing caller acquires the new rule by
 *   accident, and the shared error vocabulary gains exactly one code,
 *   `ancestor_conflict_failed`, that only this planner can throw.
 *
 * Neither planner is reachable from a route, a service or any runtime entry
 * point, and neither performs I/O. Being disconnected is the point of this
 * increment; see {@link buildFileOnlyImportPlanFoundation} for the file-only
 * contract and its limits.
 *
 * **Trusted limits only.** All four limits are explicit arguments. There is
 * no default, no environment variable, no config lookup. Only a trusted
 * caller selects limits. The documented proposal's entry-count cap of
 * 100 000 is enforced as a hard ceiling on `maxTotalEntries` regardless of
 * what the caller requests, and cannot be bypassed by splitting entries
 * across multiple projects.
 *
 * **What `buildImportPlanFoundation` deliberately does not do:**
 * - generate UUIDs, choose slugs, resolve conflicts, copy data, or provide
 *   any apply action, token, URL, route or field interpretable as authorizing
 *   a write;
 * - check slug collisions, case folding, accepted future schema versions,
 *   cross-entry ancestor conflicts, Windows reserved names, symlinks,
 *   filesystem containment/races, compression, actual bytes, hashes,
 *   encryption, authenticated manifests, permissions, audit events, crash
 *   recovery or concurrent writers;
 * - implement restore skip-by-default policy changes or per-project
 *   overwrite policy (both remain unchanged and unimplemented here).
 *
 * The one exception added by P34 is scoped to the opt-in planner only:
 * `buildFileOnlyImportPlanFoundation` DOES check cross-entry ancestor
 * conflicts, per project, for regular-file records — and nothing else.
 *
 * Those remain design work for later milestones. Section 5.7 of
 * docs/PORTABILITY.md remains DRAFT BLOCKER; no encrypted envelope
 * implementation exists.
 */

import { CANONICAL_UUID } from '../../shared/project-identity.js';
import {
  checkImportEntryMetadata,
  IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
} from './import-entry-metadata.js';
import type {
  ImportEntryMetadataRecord,
  ImportEntryMetadataSummary,
} from './import-entry-metadata.js';
import {
  checkImportEntryAncestorConflicts,
  ImportEntryAncestorConflictError,
} from './import-entry-ancestor-conflict.js';

// Re-export for test convenience so tests can import the record type from
// this module without reaching into the metadata checker directly.
export type { ImportEntryMetadataRecord };

/**
 * Hard ceiling on total entries across ALL source projects, matching the
 * documented proposal's entry-count cap (docs/PORTABILITY.md §7.2). This
 * cannot be bypassed by splitting entries across multiple projects.
 */
export const IMPORT_PLAN_MAX_TOTAL_ENTRIES = IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP;

/**
 * Experimental caller limit on the number of source projects in a single
 * plan invocation. Not a declared product policy or guarantee; exists to
 * bound O(projects) work and memory for this foundation increment. Callers
 * may choose smaller values; none may choose a larger one.
 */
export const IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL = 1_000;

/**
 * EXPERIMENTAL ceiling on the number of target UUIDs accepted in a single
 * plan invocation. Aligned with but NOT implicitly conflated with the P10
 * collector ceiling or the source-project cap. This is not a final product
 * policy; it exists to bound O(targets) iteration and Set construction
 * before any per-element work occurs. Rejects arrays exceeding this count
 * BEFORE iterating elements or constructing the target Set.
 */
export const IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL = 1_000;

/**
 * One synthetic source project as supplied by the caller. The caller already
 * owns the array; this planner reads it but never mutates it.
 */
export interface ImportPlanSourceProject {
  /** Project identity UUID, validated against CANONICAL_UUID. */
  readonly uuid: string;
  /** Entry metadata records for this project, in the shape accepted by checkImportEntryMetadata. */
  readonly entries: ReadonlyArray<ImportEntryMetadataRecord>;
}

/**
 * Caller-supplied global limits for the plan. All four are required; each
 * must be a finite non-negative safe integer. `maxTotalEntries` is further
 * capped at {@link IMPORT_PLAN_MAX_TOTAL_ENTRIES}.
 */
export interface ImportPlanLimits {
  readonly maxProjects: number;
  readonly maxTotalEntries: number;
  readonly maxTotalDeclaredBytes: number;
  readonly maxTotalPathBytes: number;
}

/** Status of a source project in the plan result. */
export type ImportPlanProjectStatus = 'skip_existing' | 'candidate_requires_resolution';

/**
 * Per-project summary in the plan result. Frozen and immutable. Contains
 * only synthetic UUIDs, simple statuses and safe aggregate counts.
 */
export interface ImportPlanProjectSummary {
  readonly uuid: string;
  readonly status: ImportPlanProjectStatus;
  readonly entryCount: number;
  readonly declaredBytes: number;
  readonly totalPathBytes: number;
}

/**
 * Immutable plan result. Frozen so neither the caller nor any downstream
 * code can mutate it into a stale or misleading state.
 */
export interface ImportPlanResult {
  readonly projects: ReadonlyArray<ImportPlanProjectSummary>;
  readonly totalEntries: number;
  readonly totalDeclaredBytes: number;
  readonly totalPathBytes: number;
}

/**
 * Fixed error codes for plan rejections. The vocabulary is closed and every
 * message is a fixed string: no caller-supplied value is ever interpolated,
 * so an error can never echo a UUID, path, payload or secret.
 *
 * `ancestor_conflict_failed` is thrown ONLY by the opt-in file-only planner
 * ({@link buildFileOnlyImportPlanFoundation}); the metadata-only planner can
 * never produce it, because it does not run that check.
 */
export type ImportPlanCheckCode =
  | 'invalid_limits'
  | 'invalid_project'
  | 'duplicate_source_uuid'
  | 'duplicate_target_uuid'
  | 'target_uuids_exceeded'
  | 'metadata_check_failed'
  | 'ancestor_conflict_failed';

const IMPORT_PLAN_CHECK_MESSAGES: Readonly<Record<ImportPlanCheckCode, string>> = {
  invalid_limits:
    'import plan limits must be finite non-negative safe integers with maxTotalEntries <= 100000 and maxProjects <= 1000',
  invalid_project:
    'import plan source project must have a valid canonical UUID and an array of entry records',
  duplicate_source_uuid:
    'import plan source projects contain a duplicate UUID',
  duplicate_target_uuid:
    'import plan target UUIDs contain a duplicate',
  target_uuids_exceeded:
    'import plan target UUID count exceeds experimental ceiling of 1000',
  metadata_check_failed:
    'import plan metadata check failed for a source project',
  ancestor_conflict_failed:
    'import plan file-only ancestor check failed for a source project',
};

/**
 * Typed error thrown by {@link buildImportPlanFoundation}. Carries a fixed
 * code and a fixed message; never interpolates caller-supplied values.
 */
export class ImportPlanCheckError extends Error {
  readonly code: ImportPlanCheckCode;

  constructor(code: ImportPlanCheckCode) {
    super(IMPORT_PLAN_CHECK_MESSAGES[code]);
    this.name = 'ImportPlanCheckError';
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
 * {@link ImportPlanCheckError} `invalid_limits` for any violation.
 */
function requireLimits(limits: unknown): ImportPlanLimits {
  if (limits === null || typeof limits !== 'object') {
    throw new ImportPlanCheckError('invalid_limits');
  }
  const candidate = limits as ImportPlanLimits;
  if (
    !isSafeNonNegativeInteger(candidate.maxProjects) ||
    !isSafeNonNegativeInteger(candidate.maxTotalEntries) ||
    !isSafeNonNegativeInteger(candidate.maxTotalDeclaredBytes) ||
    !isSafeNonNegativeInteger(candidate.maxTotalPathBytes)
  ) {
    throw new ImportPlanCheckError('invalid_limits');
  }
  if (candidate.maxTotalEntries > IMPORT_PLAN_MAX_TOTAL_ENTRIES) {
    throw new ImportPlanCheckError('invalid_limits');
  }
  if (candidate.maxProjects > IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL) {
    throw new ImportPlanCheckError('invalid_limits');
  }
  return candidate;
}

/**
 * Validates one source project shape. Throws {@link ImportPlanCheckError}
 * `invalid_project` for wrong types, missing fields, or invalid UUID format.
 */
function requireProject(project: unknown): ImportPlanSourceProject {
  if (project === null || typeof project !== 'object') {
    throw new ImportPlanCheckError('invalid_project');
  }
  const candidate = project as ImportPlanSourceProject;
  if (typeof candidate.uuid !== 'string' || !CANONICAL_UUID.test(candidate.uuid)) {
    throw new ImportPlanCheckError('invalid_project');
  }
  if (!Array.isArray(candidate.entries)) {
    throw new ImportPlanCheckError('invalid_project');
  }
  return candidate;
}

/**
 * The per-project entry check a planner composes. Both committed checkers
 * have exactly this shape — caller-owned records plus caller-chosen budgets
 * in, a frozen metadata summary out, or a typed rejection — so both planners
 * share one runner and differ only in which check they hand it.
 */
type ImportPlanEntryCheck = (entries: unknown, limits: unknown) => ImportEntryMetadataSummary;

/**
 * Bounded, stable snapshot of one project's entry records, used ONLY by the
 * file-only planner ({@link buildFileOnlyImportPlanFoundation}).
 *
 * **Why it exists.** P33's helper reads the caller's records twice: phase 1
 * validates, deduplicates and charges them, phase 2 re-reads `path` to build
 * the conflict index. For plain decoded data (the documented contract of both
 * planners) the two passes are trivially identical, so this function copies
 * `{ path, declaredBytes }` out of each record once and hands plain copies to
 * the helper — both passes then compare the same pinned values, and the
 * conflict verdict cannot be computed over a spelling different from the one
 * that was validated and charged. Each field is read exactly once per record.
 *
 * **The bound.** At most `maxEntries + 1` records are copied, where
 * `maxEntries` is the remaining entry budget the runner passed in — a
 * trusted non-negative safe integer no larger than
 * {@link IMPORT_PLAN_MAX_TOTAL_ENTRIES}. The `+ 1` is not slack: phase 1
 * charges per record, so an over-long array is refused by the record at index
 * `maxEntries` (as `budget_exceeded`, or as that record's own defect), and
 * copying exactly the records phase 1 can reach keeps the observable
 * rejection identical while never copying more than 100 001 elements. Path
 * strings are copied by reference, so a long path costs no extra bytes here.
 * An array longer than the budget never has its later records read — neither
 * by this snapshot nor by phase 1, which throws first.
 *
 * **What it does not cover.** Only the two entry-record fields are pinned.
 * The project `uuid`, the `entries` array itself and the limits object are
 * read multiple times by pre-existing planner logic and keep the
 * pre-existing "plain, stable, decoded data" assumption unchanged. No
 * security claim is made against adversarial JavaScript objects beyond the
 * fields pinned here.
 *
 * **Defensive branch.** If `maxEntries` is not a valid safe non-negative
 * integer the records pass through untouched and the helper rejects
 * `invalid_limits` first, because phase 1 validates limits before it looks
 * at a single record. The runner has already validated limits, so that branch
 * is unreachable in practice; it exists so a malformed limit can never turn
 * into a silent empty snapshot.
 */
function snapshotFileOnlyEntries(entries: unknown, limits: unknown): unknown {
  if (!Array.isArray(entries)) return entries;
  const maxEntries = (limits as { maxEntries?: unknown }).maxEntries;
  if (
    typeof maxEntries !== 'number' ||
    !Number.isSafeInteger(maxEntries) ||
    maxEntries < 0
  ) {
    return entries;
  }
  const bound = Math.min(entries.length, maxEntries + 1);
  const snapshot: unknown[] = [];
  for (let index = 0; index < bound; index += 1) {
    const raw: unknown = entries[index];
    if (raw === null || typeof raw !== 'object') {
      // Not a record: pass it through so the existing checker reports
      // `invalid_record` exactly as it does for the metadata-only planner.
      snapshot.push(raw);
      continue;
    }
    const record = raw as { path?: unknown; declaredBytes?: unknown };
    snapshot.push({ path: record.path, declaredBytes: record.declaredBytes });
  }
  return snapshot;
}

/**
 * The file-only planner's per-project check: pin the records once, then
 * compose P33's {@link checkImportEntryAncestorConflicts} unchanged, with the
 * runner's remaining budgets passed straight through. Every metadata check
 * still runs first, inside the helper's phase 1, in its original order.
 */
function checkFileOnlyEntries(entries: unknown, limits: unknown): ImportEntryMetadataSummary {
  return checkImportEntryAncestorConflicts(snapshotFileOnlyEntries(entries, limits), limits);
}

/**
 * Shared implementation of both planners. Identical to the original
 * `buildImportPlanFoundation` body except that the per-project check is
 * injected and the catch maps the file-only helper's own rejection onto its
 * own plan-level code.
 *
 * Order of checks is unchanged and therefore so is error precedence:
 * limits → source-project array → target UUIDs → duplicate source UUIDs →
 * per-project entry checks in input order. Every project is checked,
 * `skip_existing` ones included, against the remaining global budgets.
 *
 * @throws {ImportPlanCheckError} `ancestor_conflict_failed` only when the
 * injected check is the file-only one and it reports a conflict; every other
 * per-project rejection keeps mapping to `metadata_check_failed`. Messages
 * are fixed strings and never carry a UUID, path or caller-supplied value.
 */
function runImportPlanFoundation(
  sourceProjects: unknown,
  existingTargetUuids: unknown,
  limits: unknown,
  checkEntries: ImportPlanEntryCheck,
): ImportPlanResult {
  const safeLimits = requireLimits(limits);

  // Validate source projects array.
  if (!Array.isArray(sourceProjects)) {
    throw new ImportPlanCheckError('invalid_project');
  }
  if (sourceProjects.length > safeLimits.maxProjects) {
    throw new ImportPlanCheckError('invalid_limits');
  }

  // Validate target UUIDs array length BEFORE iterating or constructing the
  // Set. This bounds O(targets) work independently of source limits and is
  // not conflated with the P10 collector ceiling.
  if (!Array.isArray(existingTargetUuids)) {
    throw new ImportPlanCheckError('duplicate_target_uuid');
  }
  if (existingTargetUuids.length > IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL) {
    throw new ImportPlanCheckError('target_uuids_exceeded');
  }
  const targetSet = new Set<string>();
  for (const raw of existingTargetUuids) {
    if (typeof raw !== 'string' || !CANONICAL_UUID.test(raw)) {
      throw new ImportPlanCheckError('duplicate_target_uuid');
    }
    if (targetSet.has(raw)) {
      throw new ImportPlanCheckError('duplicate_target_uuid');
    }
    targetSet.add(raw);
  }

  // Validate all source projects and check for duplicate source UUIDs.
  const validatedProjects: ImportPlanSourceProject[] = [];
  const seenSourceUuids = new Set<string>();
  for (const raw of sourceProjects) {
    const project = requireProject(raw);
    if (seenSourceUuids.has(project.uuid)) {
      throw new ImportPlanCheckError('duplicate_source_uuid');
    }
    seenSourceUuids.add(project.uuid);
    validatedProjects.push(project);
  }

  // Process each project, enforcing global budgets across ALL projects
  // including skipped ones. Use subtraction-before-addition safe arithmetic.
  let globalEntriesUsed = 0;
  let globalDeclaredBytesUsed = 0;
  let globalPathBytesUsed = 0;
  const projectSummaries: ImportPlanProjectSummary[] = [];

  for (const project of validatedProjects) {
    const isExisting = targetSet.has(project.uuid);
    const status: ImportPlanProjectStatus = isExisting
      ? 'skip_existing'
      : 'candidate_requires_resolution';

    // Compute remaining budgets using safe subtraction-before-addition.
    // All operands are safe integers, so differences are safe integers too.
    const remainingEntries = safeLimits.maxTotalEntries - globalEntriesUsed;
    const remainingDeclaredBytes = safeLimits.maxTotalDeclaredBytes - globalDeclaredBytesUsed;
    const remainingPathBytes = safeLimits.maxTotalPathBytes - globalPathBytesUsed;

    // Call the ACTUAL committed per-project check with the remaining
    // budgets. For the metadata-only planner that is
    // checkImportEntryMetadata (per-project path uniqueness plus record
    // validation); for the file-only planner it is P33's helper over a
    // pinned snapshot, which runs the same checks first and then the
    // ancestor rule. Either way a rejection here fails the WHOLE plan.
    let summary;
    try {
      summary = checkEntries(project.entries, {
        maxEntries: remainingEntries,
        maxDeclaredBytes: remainingDeclaredBytes,
        maxTotalPathBytes: remainingPathBytes,
      });
    } catch (err) {
      if (err instanceof ImportEntryAncestorConflictError) {
        throw new ImportPlanCheckError('ancestor_conflict_failed');
      }
      throw new ImportPlanCheckError('metadata_check_failed');
    }

    // Accumulate global totals. Safe because the per-project check already
    // verified these fit within the remaining budgets we passed in.
    globalEntriesUsed += summary.entryCount;
    globalDeclaredBytesUsed += summary.declaredBytes;
    globalPathBytesUsed += summary.totalPathBytes;

    projectSummaries.push(
      Object.freeze({
        uuid: project.uuid,
        status,
        entryCount: summary.entryCount,
        declaredBytes: summary.declaredBytes,
        totalPathBytes: summary.totalPathBytes,
      }),
    );
  }

  return Object.freeze({
    projects: Object.freeze(projectSummaries),
    totalEntries: globalEntriesUsed,
    totalDeclaredBytes: globalDeclaredBytesUsed,
    totalPathBytes: globalPathBytesUsed,
  });
}

/**
 * Builds an in-memory, non-destructive import plan foundation from synthetic
 * source projects and a list of existing target UUIDs. Synchronous, pure,
 * in-memory only.
 *
 * **Metadata only.** Entry records are untyped — `{ path, declaredBytes }`
 * says nothing about whether a path denotes a regular file or a directory —
 * so this planner checks record shape, path validity, exact per-project
 * duplicates and budgets, and deliberately does NOT reject `a` with `a/b`.
 * Callers whose entries are known to be regular files should opt into
 * {@link buildFileOnlyImportPlanFoundation} instead of assuming this
 * function enforces a rule it does not.
 *
 * @param sourceProjects - The source projects to plan. Not mutated.
 * @param existingTargetUuids - UUIDs already present in the target. Not mutated.
 * @param limits - Caller-supplied safe-integer global limits.
 * @returns A frozen read-only plan result on success.
 * @throws {ImportPlanCheckError} For any validation failure. No partial plan
 * is returned on any failed check.
 */
export function buildImportPlanFoundation(
  sourceProjects: unknown,
  existingTargetUuids: unknown,
  limits: unknown,
): ImportPlanResult {
  return runImportPlanFoundation(
    sourceProjects,
    existingTargetUuids,
    limits,
    checkImportEntryMetadata,
  );
}

/**
 * M2.4-P34 — OPT-IN file-only variant of {@link buildImportPlanFoundation}.
 * Same budgets, same validation order, same frozen result shape, same
 * non-mutation guarantees, still a disconnected in-memory synthetic plan with
 * no I/O. The one difference is explicit and only this way:
 *
 * **File-only contract.** Every entry path in a project is understood to
 * represent a regular file. Under that contract a path that is a strict
 * component-wise ancestor of another path in the SAME project (`a` with
 * `a/b`, in either input order, at any valid depth) is a conflict and fails
 * the whole plan with `ancestor_conflict_failed`. A caller that holds
 * directory records must use the metadata-only planner, which is unchanged;
 * this planner is not a directory-entry collision policy and must never be
 * described as one.
 *
 * **Scope is per project.** The conflict index is rebuilt for each project,
 * so identical logical paths — even an ancestor pair — under DIFFERENT
 * project roots never conflict merely because the strings match. Entries of
 * `skip_existing` projects are validated exactly like every other project,
 * and global counts, size/path budgets, UUID uniqueness, skip-by-default
 * behaviour, frozen summaries, input non-mutation and the existing
 * error-precedence order are all unchanged.
 *
 * **Nothing here authorizes an import.** A returned plan means only that
 * these narrow checks passed; `candidate_requires_resolution` and
 * `skip_existing` are never `new`, `ready` or `approved`, and no path is
 * accepted as an application-ready import because a plan succeeded.
 *
 * **Input contract.** Plain, stable, already-decoded records, as the module
 * docstring states. Each record's `path` and `declaredBytes` is read exactly
 * once (see `snapshotFileOnlyEntries`) so the helper's two passes compare the
 * same pinned values; project UUIDs and limits keep the pre-existing
 * stability assumption. No claim of security against adversarial JavaScript
 * objects is made beyond that, and none should be read into this docstring.
 *
 * **Still not solved, and deliberately not claimed:** case-fold collisions,
 * Unicode case folding, special file/directory semantics beyond the exact
 * component-wise rule above, symlink races, actual byte counts, content
 * integrity, encryption, crash safety and Railway readiness. Exact
 * duplicates are still refused by the existing checker as
 * `metadata_check_failed`, not as a conflict, and path validation, budgets
 * and every other rejection keep their original codes and precedence.
 *
 * @param sourceProjects - The source projects to plan. Not mutated.
 * @param existingTargetUuids - UUIDs already present in the target. Not mutated.
 * @param limits - Caller-supplied safe-integer global limits, unchanged.
 * @returns A frozen read-only plan result on success, identical in shape to
 * the metadata-only planner's.
 * @throws {ImportPlanCheckError} `ancestor_conflict_failed` when a project's
 * file paths contain an ancestor pair; `metadata_check_failed`,
 * `invalid_limits`, `invalid_project`, `duplicate_source_uuid`,
 * `duplicate_target_uuid` or `target_uuids_exceeded` exactly as the
 * metadata-only planner reports them. No partial plan is returned on any
 * failed check.
 */
export function buildFileOnlyImportPlanFoundation(
  sourceProjects: unknown,
  existingTargetUuids: unknown,
  limits: unknown,
): ImportPlanResult {
  return runImportPlanFoundation(
    sourceProjects,
    existingTargetUuids,
    limits,
    checkFileOnlyEntries,
  );
}