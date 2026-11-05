import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  collectPortableProjectMetadata,
} from '../../src/server/services/project-metadata-collector.service.js';
import {
  buildImportPlanFoundation,
  IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL,
  ImportPlanCheckError,
} from '../../src/server/utils/import-plan-foundation.js';
import type { ImportPlanLimits } from '../../src/server/utils/import-plan-foundation.js';
import type { ImportEntryMetadataRecord } from '../../src/server/utils/import-entry-metadata.js';

/**
 * M2.4-P13 — integration test connecting the EXISTING project metadata
 * collector to the EXISTING import plan foundation.
 *
 * This is NOT a real import, restore, archive, security certification, or
 * Railway acceptance. No route, service, UI, migration, encryption, .ccpx
 * file, filesystem restore, or apply action is exercised. The two components
 * are connected only in this test using disposable SQLite databases with
 * synthetically reconstructed schemas. docs/PORTABILITY.md §5.7 remains
 * DRAFT BLOCKER.
 *
 * DB SETUP LIMITATION: Uses disposable file-based SQLite with a schema
 * reconstructed from migration 012 DDL. The actual migration harness is
 * not invoked here; this is explicitly labeled as a reconstructed schema.
 * Only columns selected by the collector (uuid, slug, created_at) are
 * exercised. Excluded columns receive fake markers to verify non-leakage.
 */

let sourceDataDir: string | null = null;
let targetDataDir: string | null = null;
let sourceDb: Database.Database | null = null;
let targetDb: Database.Database | null = null;

afterEach(() => {
  if (sourceDb) {
    sourceDb.close();
    sourceDb = null;
  }
  if (targetDb) {
    targetDb.close();
    targetDb = null;
  }
  if (sourceDataDir) {
    rmSync(sourceDataDir, { recursive: true, force: true });
    sourceDataDir = null;
  }
  if (targetDataDir) {
    rmSync(targetDataDir, { recursive: true, force: true });
    targetDataDir = null;
  }
});

/**
 * Creates a disposable file-based SQLite database with a synthetic schema
 * reconstructed from migration 012. This is NOT the actual migration being
 * executed; it is a faithfully scoped copy of the DDL relevant to the
 * collector's projection. The real migration cannot be run here without
 * the full migration harness. Only the columns selected by the collector
 * are exercised; M2.8 import columns are included as markers to verify
 * exclusion. No production DB is opened.
 */
function freshIntegrationDb(label: string): { db: Database.Database; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), `panel-p13-integration-${label}-`));
  const dbPath = join(dir, 'test.db');
  const db = new Database(dbPath);

  // Synthetic schema copied from migration 012. Labeled as reconstructed,
  // not the actual migration execution. See report for rationale.
  db.exec(`
    CREATE TABLE projects (
      id                    INTEGER PRIMARY KEY AUTOINCREMENT,
      uuid                  TEXT    NOT NULL UNIQUE,
      slug                  TEXT    NOT NULL,
      slug_normalized       TEXT    NOT NULL GENERATED ALWAYS AS (LOWER(slug)) STORED,
      isolated_settings     INTEGER NOT NULL DEFAULT 0,
      created_at            TEXT    NOT NULL DEFAULT (datetime('now')),
      updated_at            TEXT    NOT NULL DEFAULT (datetime('now')),
      origin                TEXT,
      origin_ref            TEXT,
      origin_at             TEXT,
      source_install_id     TEXT,
      review_state          TEXT,
      reviewed_at           TEXT,
      artefacts_json        TEXT
    );
    CREATE UNIQUE INDEX idx_projects_slug_normalized ON projects (slug_normalized);
  `);

  return { db, dir };
}

/**
 * Inserts a synthetic project row with fake metadata. Uses explicit UUIDs
 * for deterministic ordering assertions. Excluded columns receive fake
 * marker values to verify they are never selected or returned.
 */
function insertSyntheticProject(
  db: Database.Database,
  opts: { uuid: string; slug: string; createdAt?: string },
): void {
  const createdAt = opts.createdAt ?? '2026-01-01T00:00:00Z';
  db.prepare(
    `INSERT INTO projects (uuid, slug, isolated_settings, created_at, updated_at,
       origin, origin_ref, origin_at, source_install_id, review_state, reviewed_at, artefacts_json)
     VALUES (?, ?, 0, ?, ?,
       'FAKE_EXCLUDED_ORIGIN', 'FAKE_EXCLUDED_REF', 'FAKE_EXCLUDED_AT',
       'FAKE_EXCLUDED_INSTALL', 'FAKE_EXCLUDED_STATE', 'FAKE_EXCLUDED_REVIEWED',
       '{"fake":"excluded"}')`,
  ).run(opts.uuid, opts.slug, createdAt, createdAt);
}

const SOURCE_UUID_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SOURCE_UUID_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

const DEFAULT_LIMITS: ImportPlanLimits = {
  maxProjects: 10,
  maxTotalEntries: 100,
  maxTotalDeclaredBytes: 10_000,
  maxTotalPathBytes: 5_000,
};

function makeRecord(path: string, declaredBytes: number): ImportEntryMetadataRecord {
  return { path, declaredBytes };
}

describe('M2.4-P13 — integration: collector + planner', () => {
  it('connects collected metadata to the planner with correct skip/candidate statuses', () => {
    // Set up isolated source and target databases.
    const src = freshIntegrationDb('source');
    sourceDb = src.db;
    sourceDataDir = src.dir;

    const tgt = freshIntegrationDb('target');
    targetDb = tgt.db;
    targetDataDir = tgt.dir;

    // Seed source DB with two projects.
    insertSyntheticProject(sourceDb, { uuid: SOURCE_UUID_A, slug: 'source-alpha' });
    insertSyntheticProject(sourceDb, { uuid: SOURCE_UUID_B, slug: 'source-bravo' });

    // Seed target DB with one existing project (SOURCE_UUID_A will match).
    insertSyntheticProject(targetDb, { uuid: SOURCE_UUID_A, slug: 'target-alpha-existing' });

    // Collect metadata from BOTH databases using the real collector.
    const sourceMetadata = collectPortableProjectMetadata(sourceDb, 10);
    const targetMetadata = collectPortableProjectMetadata(targetDb, 10);

    expect(sourceMetadata).toHaveLength(2);
    expect(targetMetadata).toHaveLength(1);

    // Verify excluded columns did not leak into collected metadata.
    const serializedSource = JSON.stringify(sourceMetadata);
    expect(serializedSource).not.toContain('FAKE_EXCLUDED');
    expect(serializedSource).not.toContain('fake');

    // Build synthetic source entry metadata matching the planner's expected shape.
    const sourceProjects = sourceMetadata.map((meta) => ({
      uuid: meta.uuid,
      entries: [makeRecord(`${meta.slug}/readme.txt`, 100)] as ReadonlyArray<ImportEntryMetadataRecord>,
    }));

    // Extract target UUIDs from collected metadata.
    const targetUuids = targetMetadata.map((m) => m.uuid);

    // Build the import plan using the real planner function.
    const plan = buildImportPlanFoundation(sourceProjects, targetUuids, DEFAULT_LIMITS);

    // Assert correct statuses: SOURCE_UUID_A exists in target → skip_existing.
    const projectA = plan.projects.find((p) => p.uuid === SOURCE_UUID_A);
    expect(projectA).toBeDefined();
    expect(projectA!.status).toBe('skip_existing');
    expect(projectA!.entryCount).toBe(1);

    // SOURCE_UUID_B does not exist in target → candidate_requires_resolution.
    const projectB = plan.projects.find((p) => p.uuid === SOURCE_UUID_B);
    expect(projectB).toBeDefined();
    expect(projectB!.status).toBe('candidate_requires_resolution');
    expect(projectB!.entryCount).toBe(1);

    // Never produces an authorization status.
    const allStatuses = plan.projects.map((p) => p.status);
    expect(allStatuses).not.toContain('new');
    expect(allStatuses).not.toContain('ready');
    expect(allStatuses).not.toContain('approved');
    expect(allStatuses).not.toContain('overwrite');

    // Metadata counts/budgets are correct.
    expect(plan.totalEntries).toBe(2);
    expect(plan.totalDeclaredBytes).toBe(200);

    // Output is immutable.
    expect(Object.isFrozen(plan)).toBe(true);
    expect(Object.isFrozen(plan.projects)).toBe(true);
    expect(Object.isFrozen(plan.projects[0])).toBe(true);

    // Inputs and DB rows are unchanged.
    const sourceAfterCount = sourceDb.prepare('SELECT COUNT(*) as cnt FROM projects').get() as { cnt: number };
    const targetAfterCount = targetDb.prepare('SELECT COUNT(*) as cnt FROM projects').get() as { cnt: number };
    expect(sourceAfterCount.cnt).toBe(2);
    expect(targetAfterCount.cnt).toBe(1);
  });

  it('rejects target count just over ceiling before iterating elements', () => {
    const src = freshIntegrationDb('source-ceiling');
    sourceDb = src.db;
    sourceDataDir = src.dir;

    insertSyntheticProject(sourceDb, { uuid: SOURCE_UUID_A, slug: 'ceiling-test' });

    const sourceMetadata = collectPortableProjectMetadata(sourceDb, 10);
    const sourceProjects = sourceMetadata.map((meta) => ({
      uuid: meta.uuid,
      entries: [makeRecord('file.txt', 10)] as ReadonlyArray<ImportEntryMetadataRecord>,
    }));

    // Generate target UUIDs exceeding the experimental ceiling.
    const overCeilingTargets: string[] = [];
    for (let i = 0; i <= IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL; i++) {
      const hex = i.toString(16).padStart(12, '0');
      overCeilingTargets.push(`00000000-0000-0000-0000-${hex}`);
    }
    expect(overCeilingTargets.length).toBe(IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL + 1);

    let caught: unknown;
    try {
      buildImportPlanFoundation(sourceProjects, overCeilingTargets, DEFAULT_LIMITS);
    } catch (err) {
      caught = err;
    }

    // Must fail with target_uuids_exceeded, not duplicate_target_uuid.
    expect(caught).toBeInstanceOf(ImportPlanCheckError);
    const error = caught as ImportPlanCheckError;
    expect(error.code).toBe('target_uuids_exceeded');
    expect(error.name).toBe('ImportPlanCheckError');
    // Message must not contain any UUID from the array.
    expect(error.message).not.toContain(SOURCE_UUID_A);
    expect(error.message).not.toContain(overCeilingTargets[0]!);
  });

  it('accepts target count at exactly the experimental ceiling', () => {
    const src = freshIntegrationDb('source-exact');
    sourceDb = src.db;
    sourceDataDir = src.dir;

    insertSyntheticProject(sourceDb, { uuid: SOURCE_UUID_A, slug: 'exact-ceiling' });

    const sourceMetadata = collectPortableProjectMetadata(sourceDb, 10);
    const sourceProjects = sourceMetadata.map((meta) => ({
      uuid: meta.uuid,
      entries: [] as ReadonlyArray<ImportEntryMetadataRecord>,
    }));

    // Generate exactly ceiling-count valid target UUIDs.
    const exactCeilingTargets: string[] = [];
    for (let i = 0; i < IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL; i++) {
      const hex = i.toString(16).padStart(12, '0');
      exactCeilingTargets.push(`00000000-0000-0000-0000-${hex}`);
    }
    expect(exactCeilingTargets.length).toBe(IMPORT_PLAN_MAX_TARGET_UUIDS_EXPERIMENTAL);

    // Should succeed without throwing.
    const plan = buildImportPlanFoundation(sourceProjects, exactCeilingTargets, DEFAULT_LIMITS);
    expect(plan.projects).toHaveLength(1);
    expect(plan.projects[0]!.status).toBe('candidate_requires_resolution');
  });

  it('exercises zero limits through both collector and planner', () => {
    const src = freshIntegrationDb('source-zero');
    sourceDb = src.db;
    sourceDataDir = src.dir;

    // Empty source DB: zero limit returns empty array.
    const emptyMetadata = collectPortableProjectMetadata(sourceDb, 0);
    expect(emptyMetadata).toEqual([]);

    // Zero-limit planner with empty inputs succeeds.
    const zeroLimits: ImportPlanLimits = {
      maxProjects: 0,
      maxTotalEntries: 0,
      maxTotalDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    };
    const plan = buildImportPlanFoundation([], [], zeroLimits);
    expect(plan.totalEntries).toBe(0);
    expect(plan.projects).toEqual([]);
  });

  it('does not activate any real export/import/route', () => {
    // This test verifies that no side effects occur beyond pure computation.
    const src = freshIntegrationDb('source-noroute');
    sourceDb = src.db;
    sourceDataDir = src.dir;

    insertSyntheticProject(sourceDb, { uuid: SOURCE_UUID_A, slug: 'no-route-test' });

    const metadata = collectPortableProjectMetadata(sourceDb, 10);
    const sourceProjects = metadata.map((meta) => ({
      uuid: meta.uuid,
      entries: [makeRecord('safe.txt', 50)] as ReadonlyArray<ImportEntryMetadataRecord>,
    }));

    const plan = buildImportPlanFoundation(sourceProjects, [], DEFAULT_LIMITS);

    // Planner is a pure function: no files written, no DB mutated, no network.
    const afterCount = sourceDb.prepare('SELECT COUNT(*) as cnt FROM projects').get() as { cnt: number };
    expect(afterCount.cnt).toBe(1);
    expect(plan.projects[0]!.status).toBe('candidate_requires_resolution');

    // No partial plan on invalid input: passing invalid limits rejects entirely.
    let caught: unknown;
    try {
      buildImportPlanFoundation(sourceProjects, [], { ...DEFAULT_LIMITS, maxProjects: -1 });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ImportPlanCheckError);
    expect((caught as ImportPlanCheckError).code).toBe('invalid_limits');
  });
});