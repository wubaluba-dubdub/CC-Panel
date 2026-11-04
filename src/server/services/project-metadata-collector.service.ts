import type { Database } from 'better-sqlite3';

/**
 * EXPERIMENTAL ceiling for maxProjects. Matches the disconnected P9 foundation
 * cap and is not a product policy. The collector is read-only and disconnected
 * from any route or workflow; this bound exists to keep synthetic-fixture tests
 * and future integration work within a safe, documented range.
 */
export const PROJECT_METADATA_EXPERIMENTAL_CEILING = 1000;

/**
 * Portable project metadata record. Contains only columns documented in
 * docs/PORTABILITY.md §2 as transferring: uuid (identity), slug (mutable
 * label), created_at (creation timestamp). Display name and description are
 * not present on the projects table as of migration 012 and are therefore
 * omitted — see LIMITATIONS in the P10 report.
 *
 * This type is immutable by convention: callers must not mutate returned
 * records. The array returned by {@link collectPortableProjectMetadata} is
 * also immutable (Object.freeze'd).
 */
export interface PortableProjectMetadata {
  readonly uuid: string;
  readonly slug: string;
  readonly createdAt: string;
}

/**
 * Typed error codes for the collector. No row values, UUIDs, slugs, or
 * user-supplied data appear in error messages — only sanitized category tags.
 */
export type ProjectMetadataCollectorErrorCode =
  | 'invalid_limit'
  | 'limit_exceeded'
  | 'db_error';

export class ProjectMetadataCollectorError extends Error {
  readonly code: ProjectMetadataCollectorErrorCode;

  constructor(code: ProjectMetadataCollectorErrorCode, message: string) {
    super(message);
    this.name = 'ProjectMetadataCollectorError';
    this.code = code;
  }
}

/**
 * Validates that maxProjects is a finite non-negative safe integer within the
 * experimental ceiling. Returns a sanitized typed error on failure.
 */
function validateLimit(maxProjects: unknown): number {
  if (
    typeof maxProjects !== 'number' ||
    !Number.isFinite(maxProjects) ||
    !Number.isSafeInteger(maxProjects) ||
    maxProjects < 0
  ) {
    throw new ProjectMetadataCollectorError(
      'invalid_limit',
      'maxProjects must be a finite non-negative safe integer',
    );
  }
  if (maxProjects > PROJECT_METADATA_EXPERIMENTAL_CEILING) {
    throw new ProjectMetadataCollectorError(
      'invalid_limit',
      `maxProjects exceeds experimental ceiling of ${PROJECT_METADATA_EXPERIMENTAL_CEILING}`,
    );
  }
  return maxProjects;
}

/**
 * Collects portable project metadata from the provided database handle.
 *
 * READ-ONLY: this function never mutates the database, caller configuration,
 * or any external state. It performs a single parameterized query ordered
 * deterministically by uuid.
 *
 * @param db - An explicitly provided database handle. The collector does not
 *   open, configure, or own the database.
 * @param maxProjects - Trusted caller-supplied maximum count. Must be a finite
 *   non-negative safe integer ≤ {@link PROJECT_METADATA_EXPERIMENTAL_CEILING}.
 *   Zero is valid and returns an empty array.
 * @returns An immutable array of immutable {@link PortableProjectMetadata}
 *   records, ordered by uuid ascending.
 * @throws {ProjectMetadataCollectorError} with code 'invalid_limit' when
 *   maxProjects fails validation, 'limit_exceeded' when the database contains
 *   more rows than maxProjects (detected via one-over fetch, not silent
 *   truncation), or 'db_error' for operational database failures.
 *
 * SECURITY: No credentials, tokens, hooks, paths, TOTP, sessions, account
 * rows, audit records, provenance blobs, workspace contents, or M2.8 import
 * columns are selected or returned. The output is in-memory only and is NOT
 * safe to write unencrypted or send to a client.
 */
export function collectPortableProjectMetadata(
  db: Database,
  maxProjects: number,
): readonly PortableProjectMetadata[] {
  const limit = validateLimit(maxProjects);

  // Zero is a valid limit: the caller explicitly asked for no records.
  // Return an empty frozen array without querying the database. This also
  // avoids a false limit_exceeded when rows exist but the caller opted out.
  if (limit === 0) {
    return Object.freeze([]);
  }

  // Request limit + 1 rows to detect one-over without silent truncation.
  // The arithmetic is safe because limit ≤ 1000 and 1000 + 1 = 1001 is
  // well within SQLite's parameter range.
  const fetchCount = limit + 1;

  let rows: Array<{ uuid: string; slug: string; created_at: string }>;
  try {
    rows = db
      .prepare(
        'SELECT uuid, slug, created_at FROM projects ORDER BY uuid ASC LIMIT ?',
      )
      .all(fetchCount) as Array<{ uuid: string; slug: string; created_at: string }>;
  } catch {
    // Operational DB errors must not be mislabeled as limit errors.
    throw new ProjectMetadataCollectorError(
      'db_error',
      'database query failed during project metadata collection',
    );
  }

  // One-over detection: if we got more rows than the requested limit, the
  // dataset exceeds the caller's cap. Return a sanitized typed error rather
  // than truncating silently.
  if (rows.length > limit) {
    throw new ProjectMetadataCollectorError(
      'limit_exceeded',
      `project count exceeds requested limit of ${limit}`,
    );
  }

  // Map to immutable records. Object.freeze each record and the array itself
  // to enforce immutability at runtime.
  const records: PortableProjectMetadata[] = rows.map((row) =>
    Object.freeze({
      uuid: row.uuid,
      slug: row.slug,
      createdAt: row.created_at,
    }),
  );

  return Object.freeze(records);
}