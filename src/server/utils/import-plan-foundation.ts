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
 * **Trusted limits only.** All four limits are explicit arguments. There is
 * no default, no environment variable, no config lookup. Only a trusted
 * caller selects limits. The documented proposal's entry-count cap of
 * 100 000 is enforced as a hard ceiling on `maxTotalEntries` regardless of
 * what the caller requests, and cannot be bypassed by splitting entries
 * across multiple projects.
 *
 * **What this deliberately does not do:**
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
 * Those remain design work for later milestones. Section 5.7 of
 * docs/PORTABILITY.md remains DRAFT BLOCKER; no encrypted envelope
 * implementation exists.
 */

import { CANONICAL_UUID } from '../../shared/project-identity.js';
import {
  checkImportEntryMetadata,
  IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
} from './import-entry-metadata.js';
import type { ImportEntryMetadataRecord } from './import-entry-metadata.js';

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
 */
export type ImportPlanCheckCode =
  | 'invalid_limits'
  | 'invalid_project'
  | 'duplicate_source_uuid'
  | 'duplicate_target_uuid'
  | 'target_uuids_exceeded'
  | 'metadata_check_failed';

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
 * Builds an in-memory, non-destructive import plan foundation from synthetic
 * source projects and a list of existing target UUIDs. Synchronous, pure,
 * in-memory only.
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

    // Call the ACTUAL committed checkImportEntryMetadata with remaining budgets.
    // This enforces per-project path uniqueness and validates each entry record.
    let summary;
    try {
      summary = checkImportEntryMetadata(project.entries, {
        maxEntries: remainingEntries,
        maxDeclaredBytes: remainingDeclaredBytes,
        maxTotalPathBytes: remainingPathBytes,
      });
    } catch {
      throw new ImportPlanCheckError('metadata_check_failed');
    }

    // Accumulate global totals. Safe because checkImportEntryMetadata already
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