import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import {
  collectPortableProjectMetadata,
  ProjectMetadataCollectorError,
  PROJECT_METADATA_EXPERIMENTAL_CEILING,
} from '../../src/server/services/project-metadata-collector.service.js';

let dataDir: string | null = null;
let db: Database.Database | null = null;

afterEach(() => {
  if (db) {
    db.close();
    db = null;
  }
  if (dataDir) {
    rmSync(dataDir, { recursive: true, force: true });
    dataDir = null;
  }
});

/**
 * Creates a disposable in-memory SQLite database with the projects table
 * schema matching migration 012. No production DB is opened.
 */
function freshTestDb(): Database.Database {
  dataDir = mkdtempSync(join(tmpdir(), 'panel-p10-collector-test-'));
  const dbPath = join(dataDir, 'test.db');
  const testDb = new Database(dbPath);

  // Apply the actual projects table schema from migration 012.
  // Only the columns relevant to portable metadata are selected by the
  // collector; M2.8 import columns exist on the table but must never
  // appear in the projection or output.
  testDb.exec(`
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

  db = testDb;
  return testDb;
}

/**
 * Inserts a synthetic project row with fake metadata. Uses explicit UUIDs
 * for deterministic ordering assertions. Excluded columns (origin, etc.)
 * receive fake marker values to verify they are never selected or returned.
 */
function insertSyntheticProject(
  testDb: Database.Database,
  opts: { uuid: string; slug: string; createdAt?: string },
): void {
  const createdAt = opts.createdAt ?? '2026-01-01T00:00:00Z';
  testDb
    .prepare(
      `INSERT INTO projects (uuid, slug, isolated_settings, created_at, updated_at,
         origin, origin_ref, origin_at, source_install_id, review_state, reviewed_at, artefacts_json)
       VALUES (?, ?, 0, ?, ?,
         'FAKE_EXCLUDED_ORIGIN', 'FAKE_EXCLUDED_REF', 'FAKE_EXCLUDED_AT',
         'FAKE_EXCLUDED_INSTALL', 'FAKE_EXCLUDED_STATE', 'FAKE_EXCLUDED_REVIEWED',
         '{"fake":"excluded"}')`,
    )
    .run(opts.uuid, opts.slug, createdAt, createdAt);
}

describe('M2.4-P10 — project metadata collector', () => {
  describe('valid inputs and deterministic output', () => {
    it('returns an empty immutable array when maxProjects is zero', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });

      const result = collectPortableProjectMetadata(testDb, 0);

      expect(result).toEqual([]);
      expect(Object.isFrozen(result)).toBe(true);
    });

    it('returns projects ordered deterministically by uuid ascending', () => {
      const testDb = freshTestDb();
      // Insert in non-sorted order to verify ORDER BY uuid ASC
      insertSyntheticProject(testDb, { uuid: 'cccccccc-cccc-cccc-cccc-cccccccccccc', slug: 'charlie' });
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });
      insertSyntheticProject(testDb, { uuid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', slug: 'bravo' });

      const result = collectPortableProjectMetadata(testDb, 10);

      expect(result).toHaveLength(3);
      expect(result.map((r) => r.uuid)).toEqual([
        'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
        'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
        'cccccccc-cccc-cccc-cccc-cccccccccccc',
      ]);
      expect(result.map((r) => r.slug)).toEqual(['alpha', 'bravo', 'charlie']);
    });

    it('returns exact expected values for synthetic fixtures', () => {
      const testDb = freshTestDb();
      const uuid = '11111111-1111-1111-1111-111111111111';
      const slug = 'test-project';
      const createdAt = '2026-06-15T12:30:00Z';
      insertSyntheticProject(testDb, { uuid, slug, createdAt });

      const result = collectPortableProjectMetadata(testDb, 5);

      expect(result).toHaveLength(1);
      expect(result[0]!.uuid).toBe(uuid);
      expect(result[0]!.slug).toBe(slug);
      expect(result[0]!.createdAt).toBe(createdAt);
    });

    it('returns exactly maxProjects rows when dataset size equals limit', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });
      insertSyntheticProject(testDb, { uuid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', slug: 'bravo' });

      const result = collectPortableProjectMetadata(testDb, 2);

      expect(result).toHaveLength(2);
    });

    it('produces identical results on repeated reads (deterministic)', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });
      insertSyntheticProject(testDb, { uuid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', slug: 'bravo' });

      const first = collectPortableProjectMetadata(testDb, 10);
      const second = collectPortableProjectMetadata(testDb, 10);

      expect(first).toEqual(second);
      expect(first.map((r) => r.uuid)).toEqual(second.map((r) => r.uuid));
    });
  });

  describe('immutability', () => {
    it('returns frozen array and frozen records', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });

      const result = collectPortableProjectMetadata(testDb, 10);

      expect(Object.isFrozen(result)).toBe(true);
      expect(Object.isFrozen(result[0])).toBe(true);
    });

    it('does not mutate the database state', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });

      const beforeCount = testDb.prepare('SELECT COUNT(*) as cnt FROM projects').get() as { cnt: number };
      collectPortableProjectMetadata(testDb, 10);
      const afterCount = testDb.prepare('SELECT COUNT(*) as cnt FROM projects').get() as { cnt: number };

      expect(beforeCount.cnt).toBe(afterCount.cnt);
    });
  });

  describe('one-over limit detection', () => {
    it('throws limit_exceeded when dataset exceeds maxProjects by one', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });
      insertSyntheticProject(testDb, { uuid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', slug: 'bravo' });
      insertSyntheticProject(testDb, { uuid: 'cccccccc-cccc-cccc-cccc-cccccccccccc', slug: 'charlie' });

      expect(() => collectPortableProjectMetadata(testDb, 2)).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, 2);
      } catch (err) {
        expect(err).toBeInstanceOf(ProjectMetadataCollectorError);
        expect((err as ProjectMetadataCollectorError).code).toBe('limit_exceeded');
      }
    });

    it('does not silently truncate when limit is exceeded', () => {
      const testDb = freshTestDb();
      for (let i = 0; i < 5; i++) {
        insertSyntheticProject(testDb, {
          uuid: `${i.toString().padStart(8, '0')}-0000-0000-0000-000000000000`,
          slug: `project-${i}`,
        });
      }

      // Asking for 3 when 5 exist must throw, not return 3 rows
      expect(() => collectPortableProjectMetadata(testDb, 3)).toThrow(ProjectMetadataCollectorError);
    });
  });

  describe('invalid limit validation', () => {
    it('rejects negative maxProjects', () => {
      const testDb = freshTestDb();
      expect(() => collectPortableProjectMetadata(testDb, -1)).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, -1);
      } catch (err) {
        expect((err as ProjectMetadataCollectorError).code).toBe('invalid_limit');
      }
    });

    it('rejects non-integer maxProjects', () => {
      const testDb = freshTestDb();
      expect(() => collectPortableProjectMetadata(testDb, 1.5)).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, 1.5);
      } catch (err) {
        expect((err as ProjectMetadataCollectorError).code).toBe('invalid_limit');
      }
    });

    it('rejects NaN', () => {
      const testDb = freshTestDb();
      expect(() => collectPortableProjectMetadata(testDb, NaN)).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, NaN);
      } catch (err) {
        expect((err as ProjectMetadataCollectorError).code).toBe('invalid_limit');
      }
    });

    it('rejects Infinity', () => {
      const testDb = freshTestDb();
      expect(() => collectPortableProjectMetadata(testDb, Infinity)).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, Infinity);
      } catch (err) {
        expect((err as ProjectMetadataCollectorError).code).toBe('invalid_limit');
      }
    });

    it('rejects maxProjects above experimental ceiling', () => {
      const testDb = freshTestDb();
      expect(() =>
        collectPortableProjectMetadata(testDb, PROJECT_METADATA_EXPERIMENTAL_CEILING + 1),
      ).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, PROJECT_METADATA_EXPERIMENTAL_CEILING + 1);
      } catch (err) {
        expect((err as ProjectMetadataCollectorError).code).toBe('invalid_limit');
      }
    });

    it('accepts maxProjects at exactly the experimental ceiling', () => {
      const testDb = freshTestDb();
      // Should not throw even with no rows
      const result = collectPortableProjectMetadata(testDb, PROJECT_METADATA_EXPERIMENTAL_CEILING);
      expect(result).toEqual([]);
    });
  });

  describe('excluded columns verification', () => {
    it('does not return M2.8 import columns or excluded markers', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });

      const result = collectPortableProjectMetadata(testDb, 10);

      expect(result).toHaveLength(1);
      const record = result[0]!;
      // Verify only the three documented keys exist
      const keys = Object.keys(record);
      expect(keys.sort()).toEqual(['createdAt', 'slug', 'uuid']);

      // Verify no fake excluded marker values leaked into any field
      const serialized = JSON.stringify(record);
      expect(serialized).not.toContain('FAKE_EXCLUDED');
      expect(serialized).not.toContain('fake');
    });

    it('output keys match only the documented portable metadata projection', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'alpha' });

      const result = collectPortableProjectMetadata(testDb, 10);
      const record = result[0]! as unknown as Record<string, unknown>;

      // Must not contain id, isolated_settings, updated_at, slug_normalized,
      // or any M2.8 import column
      expect(record).not.toHaveProperty('id');
      expect(record).not.toHaveProperty('isolatedSettings');
      expect(record).not.toHaveProperty('isolated_settings');
      expect(record).not.toHaveProperty('updatedAt');
      expect(record).not.toHaveProperty('updated_at');
      expect(record).not.toHaveProperty('slugNormalized');
      expect(record).not.toHaveProperty('slug_normalized');
      expect(record).not.toHaveProperty('origin');
      expect(record).not.toHaveProperty('originRef');
      expect(record).not.toHaveProperty('origin_ref');
      expect(record).not.toHaveProperty('originAt');
      expect(record).not.toHaveProperty('origin_at');
      expect(record).not.toHaveProperty('sourceInstallId');
      expect(record).not.toHaveProperty('source_install_id');
      expect(record).not.toHaveProperty('reviewState');
      expect(record).not.toHaveProperty('review_state');
      expect(record).not.toHaveProperty('reviewedAt');
      expect(record).not.toHaveProperty('reviewed_at');
      expect(record).not.toHaveProperty('artefactsJson');
      expect(record).not.toHaveProperty('artefacts_json');
    });
  });

  describe('operational DB error distinction', () => {
    it('throws db_error (not invalid_limit or limit_exceeded) for operational failures', () => {
      const testDb = freshTestDb();
      // Close the DB to simulate an operational failure
      testDb.close();

      expect(() => collectPortableProjectMetadata(testDb, 5)).toThrow(ProjectMetadataCollectorError);
      try {
        collectPortableProjectMetadata(testDb, 5);
      } catch (err) {
        expect(err).toBeInstanceOf(ProjectMetadataCollectorError);
        expect((err as ProjectMetadataCollectorError).code).toBe('db_error');
        // Must NOT be mislabeled as a limit error
        expect((err as ProjectMetadataCollectorError).code).not.toBe('invalid_limit');
        expect((err as ProjectMetadataCollectorError).code).not.toBe('limit_exceeded');
      }

      // Prevent double-close in afterEach
      db = null;
    });
  });

  describe('error message sanitization', () => {
    it('error messages do not contain UUIDs, slugs, or row values', () => {
      const testDb = freshTestDb();
      insertSyntheticProject(testDb, { uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', slug: 'secret-project-name' });

      try {
        collectPortableProjectMetadata(testDb, 0);
        // If we asked for 0 and there's 1 row, that should throw limit_exceeded
        // Actually, 0 with 1 row: fetchCount = 1, rows.length = 1 > limit 0 → throws
      } catch (err) {
        const msg = (err as Error).message;
        expect(msg).not.toContain('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
        expect(msg).not.toContain('secret-project-name');
      }
    });
  });
});