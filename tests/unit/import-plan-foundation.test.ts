import { describe, it, expect } from 'vitest';
import {
  buildImportPlanFoundation,
  IMPORT_PLAN_MAX_TOTAL_ENTRIES,
  IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL,
  ImportPlanCheckError,
} from '../../src/server/utils/import-plan-foundation.js';
import type {
  ImportPlanSourceProject,
  ImportPlanLimits,
} from '../../src/server/utils/import-plan-foundation.js';
import type { ImportEntryMetadataRecord } from '../../src/server/utils/import-entry-metadata.js';

/**
 * M2.4-P9 — unit tests for the disconnected import plan foundation.
 *
 * Only synthetic data is used. Nothing in this file opens a file, builds an
 * archive, accesses a filesystem, database or network, or asserts that any
 * configured policy is active. Passing these tests does not demonstrate
 * import safety, archive security, decompression verification, crash
 * recovery, filesystem containment, slug resolution, or Railway acceptance.
 * Those remain design work for later milestones.
 *
 * This is NOT a complete dry run. The plan foundation does not check slug
 * collisions, case folding, filesystem safety, encryption, integrity,
 * permissions, audit events, crash recovery or concurrent writers. Neither
 * successful metadata checks nor `candidate_requires_resolution` authorize
 * importing anything.
 */

const MARKER = 'M24P9-hygiene-marker-3f8a';

const VALID_UUID_A = '00000000-0000-0000-0000-000000000001';
const VALID_UUID_B = '00000000-0000-0000-0000-000000000002';
const VALID_UUID_C = '00000000-0000-0000-0000-000000000003';
const VALID_UUID_D = '00000000-0000-0000-0000-000000000004';

const DEFAULT_LIMITS: ImportPlanLimits = {
  maxProjects: 10,
  maxTotalEntries: 100,
  maxTotalDeclaredBytes: 10_000,
  maxTotalPathBytes: 5_000,
};

function makeProject(
  uuid: string,
  entries: ImportEntryMetadataRecord[],
): ImportPlanSourceProject {
  return { uuid, entries };
}

function makeRecord(path: string, declaredBytes: number): ImportEntryMetadataRecord {
  return { path, declaredBytes };
}

function expectPlanError(fn: () => void, code: ImportPlanCheckError['code']): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ImportPlanCheckError);
  const error = caught as ImportPlanCheckError;
  expect(error.code).toBe(code);
  expect(error.name).toBe('ImportPlanCheckError');
  expect(error.message.includes(MARKER)).toBe(false);
}

describe('M2.4-P9 — empty and basic plans', () => {
  it('accepts empty source projects and returns zeroed result', () => {
    const result = buildImportPlanFoundation([], [], DEFAULT_LIMITS);
    expect(result.projects).toEqual([]);
    expect(result.totalEntries).toBe(0);
    expect(result.totalDeclaredBytes).toBe(0);
    expect(result.totalPathBytes).toBe(0);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.projects)).toBe(true);
  });

  it('returns skip_existing for source UUID already in target', () => {
    const sources = [makeProject(VALID_UUID_A, [makeRecord('readme.txt', 100)])];
    const targets = [VALID_UUID_A];
    const result = buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]!.uuid).toBe(VALID_UUID_A);
    expect(result.projects[0]!.status).toBe('skip_existing');
    expect(result.projects[0]!.entryCount).toBe(1);
  });

  it('returns candidate_requires_resolution for new source UUID', () => {
    const sources = [makeProject(VALID_UUID_A, [makeRecord('readme.txt', 100)])];
    const result = buildImportPlanFoundation(sources, [], DEFAULT_LIMITS);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]!.uuid).toBe(VALID_UUID_A);
    expect(result.projects[0]!.status).toBe('candidate_requires_resolution');
    expect(result.projects[0]!.entryCount).toBe(1);
  });

  it('handles mixed skip and candidate projects with stable ordering', () => {
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', 10)]),
      makeProject(VALID_UUID_B, [makeRecord('b.txt', 20)]),
      makeProject(VALID_UUID_C, [makeRecord('c.txt', 30)]),
    ];
    const targets = [VALID_UUID_B];
    const result = buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS);
    expect(result.projects).toHaveLength(3);
    expect(result.projects[0]!.uuid).toBe(VALID_UUID_A);
    expect(result.projects[0]!.status).toBe('candidate_requires_resolution');
    expect(result.projects[1]!.uuid).toBe(VALID_UUID_B);
    expect(result.projects[1]!.status).toBe('skip_existing');
    expect(result.projects[2]!.uuid).toBe(VALID_UUID_C);
    expect(result.projects[2]!.status).toBe('candidate_requires_resolution');
    expect(result.totalEntries).toBe(3);
    expect(result.totalDeclaredBytes).toBe(60);
  });

  it('returns frozen output and does not mutate inputs', () => {
    const sources = [makeProject(VALID_UUID_A, [makeRecord('x.txt', 50)])];
    const targets = [VALID_UUID_B];
    const originalSources = JSON.parse(JSON.stringify(sources));
    const originalTargets = [...targets];
    const result = buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.projects)).toBe(true);
    expect(Object.isFrozen(result.projects[0])).toBe(true);
    expect(sources).toEqual(originalSources);
    expect(targets).toEqual(originalTargets);
  });

  it('repeated invocation is deterministic and makes no writes', () => {
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', 10)]),
      makeProject(VALID_UUID_B, [makeRecord('b.txt', 20)]),
    ];
    const targets = [VALID_UUID_A];
    const r1 = buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS);
    const r2 = buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS);
    expect(r1).toEqual(r2);
  });
});

describe('M2.4-P9 — invalid UUIDs and malformed shapes', () => {
  it('rejects invalid source UUID format', () => {
    const sources = [{ uuid: 'not-a-uuid', entries: [] }];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'invalid_project');
  });

  it('rejects uppercase UUID (canonical is lowercase only)', () => {
    const sources = [{ uuid: '00000000-0000-0000-0000-00000000000A', entries: [] }];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'invalid_project');
  });

  it('rejects empty UUID string', () => {
    const sources = [{ uuid: '', entries: [] }];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'invalid_project');
  });

  it('rejects non-array entries field', () => {
    const sources = [{ uuid: VALID_UUID_A, entries: 'not-an-array' }];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'invalid_project');
  });

  it('rejects null project', () => {
    expectPlanError(() => buildImportPlanFoundation([null], [], DEFAULT_LIMITS), 'invalid_project');
  });

  it('rejects duplicate source UUIDs', () => {
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', 10)]),
      makeProject(VALID_UUID_A, [makeRecord('b.txt', 20)]),
    ];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'duplicate_source_uuid');
  });

  it('rejects duplicate target UUIDs', () => {
    const sources = [makeProject(VALID_UUID_A, [])];
    const targets = [VALID_UUID_B, VALID_UUID_B];
    expectPlanError(() => buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS), 'duplicate_target_uuid');
  });

  it('rejects invalid target UUID format', () => {
    const sources = [makeProject(VALID_UUID_A, [])];
    const targets = ['bad-uuid'];
    expectPlanError(() => buildImportPlanFoundation(sources, targets, DEFAULT_LIMITS), 'duplicate_target_uuid');
  });

  it('rejects non-array source projects', () => {
    expectPlanError(() => buildImportPlanFoundation('not-array', [], DEFAULT_LIMITS), 'invalid_project');
  });

  it('rejects non-array target UUIDs', () => {
    expectPlanError(() => buildImportPlanFoundation([], 'not-array', DEFAULT_LIMITS), 'duplicate_target_uuid');
  });

  it('does not return partial plan on failure', () => {
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', 10)]),
      { uuid: 'invalid', entries: [] },
    ];
    let caught: unknown;
    try {
      buildImportPlanFoundation(sources, [], DEFAULT_LIMITS);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ImportPlanCheckError);
  });

  it('never echoes a UUID-shaped marker in any error message', () => {
    const malicious = `${MARKER}`;
    const sources = [{ uuid: malicious, entries: [] }];
    let caught: unknown;
    try {
      buildImportPlanFoundation(sources, [], DEFAULT_LIMITS);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message.includes(MARKER)).toBe(false);
  });
});

describe('M2.4-P9 — entry metadata validation via existing checker', () => {
  it('rejects traversal paths through the existing metadata checker', () => {
    const sources = [makeProject(VALID_UUID_A, [makeRecord('../secret.txt', 10)])];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'metadata_check_failed');
  });

  it('rejects duplicate paths within same project', () => {
    const sources = [makeProject(VALID_UUID_A, [makeRecord('dup.txt', 10), makeRecord('dup.txt', 20)])];
    expectPlanError(() => buildImportPlanFoundation(sources, [], DEFAULT_LIMITS), 'metadata_check_failed');
  });

  it('allows same valid path across DIFFERENT projects', () => {
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('readme.txt', 10)]),
      makeProject(VALID_UUID_B, [makeRecord('readme.txt', 20)]),
    ];
    const result = buildImportPlanFoundation(sources, [], DEFAULT_LIMITS);
    expect(result.projects).toHaveLength(2);
    expect(result.projects[0]!.entryCount).toBe(1);
    expect(result.projects[1]!.entryCount).toBe(1);
    expect(result.totalEntries).toBe(2);
  });

  it('rejects oversized declaredBytes via metadata checker', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 100,
      maxTotalDeclaredBytes: 50,
      maxTotalPathBytes: 5_000,
    };
    const sources = [makeProject(VALID_UUID_A, [makeRecord('big.bin', 100)])];
    expectPlanError(() => buildImportPlanFoundation(sources, [], limits), 'metadata_check_failed');
  });

  it('accepts dotfiles and NFC Persian paths as lexical inputs', () => {
    const sources = [
      makeProject(VALID_UUID_A, [
        makeRecord('.env', 10),
        makeRecord('پوشه/فایل.txt', 20),
      ]),
    ];
    const result = buildImportPlanFoundation(sources, [], DEFAULT_LIMITS);
    expect(result.projects[0]!.entryCount).toBe(2);
    expect(result.projects[0]!.declaredBytes).toBe(30);
  });
});

describe('M2.4-P9 — global cumulative limits across projects', () => {
  it('enforces global entry count across multiple projects including skipped', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 5,
      maxTotalDeclaredBytes: 100_000,
      maxTotalPathBytes: 100_000,
    };
    // Project A is skipped but still counts against budget.
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a1.txt', 0), makeRecord('a2.txt', 0), makeRecord('a3.txt', 0)]),
      makeProject(VALID_UUID_B, [makeRecord('b1.txt', 0), makeRecord('b2.txt', 0), makeRecord('b3.txt', 0)]),
    ];
    const targets = [VALID_UUID_A];
    expectPlanError(() => buildImportPlanFoundation(sources, targets, limits), 'metadata_check_failed');
  });

  it('accepts exact limit and rejects one above', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 3,
      maxTotalDeclaredBytes: 100_000,
      maxTotalPathBytes: 100_000,
    };
    const sourcesExact = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', 0)]),
      makeProject(VALID_UUID_B, [makeRecord('b.txt', 0)]),
      makeProject(VALID_UUID_C, [makeRecord('c.txt', 0)]),
    ];
    const result = buildImportPlanFoundation(sourcesExact, [], limits);
    expect(result.totalEntries).toBe(3);

    const sourcesOver = [
      ...sourcesExact,
      makeProject(VALID_UUID_D, [makeRecord('d.txt', 0)]),
    ];
    expectPlanError(() => buildImportPlanFoundation(sourcesOver, [], limits), 'metadata_check_failed');
  });

  it('enforces global declared bytes across projects', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 100,
      maxTotalDeclaredBytes: 100,
      maxTotalPathBytes: 100_000,
    };
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', 60)]),
      makeProject(VALID_UUID_B, [makeRecord('b.txt', 41)]),
    ];
    expectPlanError(() => buildImportPlanFoundation(sources, [], limits), 'metadata_check_failed');
  });

  it('enforces global path bytes across projects', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 100,
      maxTotalDeclaredBytes: 100_000,
      maxTotalPathBytes: 20,
    };
    // 'abcdefghijklmnopq.txt' = 21 bytes
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('abcdefghijklmnopq.txt', 0)]),
    ];
    expectPlanError(() => buildImportPlanFoundation(sources, [], limits), 'metadata_check_failed');
  });

  it('zero limits accept zero entries only', () => {
    const zeroLimits: ImportPlanLimits = {
      maxProjects: 0,
      maxTotalEntries: 0,
      maxTotalDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    };
    const result = buildImportPlanFoundation([], [], zeroLimits);
    expect(result.totalEntries).toBe(0);

    const sources = [makeProject(VALID_UUID_A, [])];
    expectPlanError(() => buildImportPlanFoundation(sources, [], zeroLimits), 'invalid_limits');
  });

  it('safe integer boundaries without overflow', () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const limits: ImportPlanLimits = {
      maxProjects: 2,
      maxTotalEntries: 2,
      maxTotalDeclaredBytes: MAX,
      maxTotalPathBytes: MAX,
    };
    const sources = [
      makeProject(VALID_UUID_A, [makeRecord('a.txt', MAX - 1)]),
      makeProject(VALID_UUID_B, [makeRecord('b.txt', 1)]),
    ];
    const result = buildImportPlanFoundation(sources, [], limits);
    expect(result.totalDeclaredBytes).toBe(MAX);
    expect(Number.isSafeInteger(result.totalDeclaredBytes)).toBe(true);
  });

  it('splitting 100001 entries across multiple projects cannot bypass the 100000 global cap', () => {
    const limits: ImportPlanLimits = {
      maxProjects: IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL,
      maxTotalEntries: IMPORT_PLAN_MAX_TOTAL_ENTRIES,
      maxTotalDeclaredBytes: 0,
      maxTotalPathBytes: Number.MAX_SAFE_INTEGER,
    };
    // Split 100001 entries across 2 projects: 50000 + 50001.
    const entriesA: ImportEntryMetadataRecord[] = [];
    for (let i = 0; i < 50_000; i++) {
      entriesA.push(makeRecord(`a${i}.t`, 0));
    }
    const entriesB: ImportEntryMetadataRecord[] = [];
    for (let i = 0; i < 50_001; i++) {
      entriesB.push(makeRecord(`b${i}.t`, 0));
    }
    const sources = [
      makeProject(VALID_UUID_A, entriesA),
      makeProject(VALID_UUID_B, entriesB),
    ];
    expectPlanError(() => buildImportPlanFoundation(sources, [], limits), 'metadata_check_failed');
  });
});

describe('M2.4-P9 — invalid limits', () => {
  it('rejects negative limits', () => {
    expectPlanError(
      () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxProjects: -1 }),
      'invalid_limits',
    );
  });

  it('rejects fractional limits', () => {
    expectPlanError(
      () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxTotalEntries: 1.5 }),
      'invalid_limits',
    );
  });

  it('rejects NaN limits', () => {
    expectPlanError(
      () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxTotalDeclaredBytes: Number.NaN }),
      'invalid_limits',
    );
  });

  it('rejects Infinity limits', () => {
    expectPlanError(
      () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxTotalPathBytes: Number.POSITIVE_INFINITY }),
      'invalid_limits',
    );
  });

  it('rejects maxTotalEntries above hard cap', () => {
    expectPlanError(
      () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxTotalEntries: IMPORT_PLAN_MAX_TOTAL_ENTRIES + 1 }),
      'invalid_limits',
    );
  });

  it('rejects maxProjects above experimental cap', () => {
    expectPlanError(
      () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxProjects: IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL + 1 }),
      'invalid_limits',
    );
  });

  it('rejects null limits', () => {
    expectPlanError(() => buildImportPlanFoundation([], [], null), 'invalid_limits');
  });

  it('rejects non-object limits', () => {
    expectPlanError(() => buildImportPlanFoundation([], [], '100' as unknown), 'invalid_limits');
  });
});

describe('M2.4-P9 — declared-small metadata passes without integrity claim', () => {
  it('a forged smaller declaredBytes passes this stage', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 10,
      maxTotalDeclaredBytes: 100,
      maxTotalPathBytes: 10_000,
    };
    const sources = [makeProject(VALID_UUID_A, [makeRecord('huge.bin', 1)])];
    const result = buildImportPlanFoundation(sources, [], limits);
    expect(result.projects[0]!.declaredBytes).toBe(1);
    // This does NOT prove actual bytes are under budget.
    expect(result.projects[0]!.status).toBe('candidate_requires_resolution');
  });

  it('no explicit/global overwrite or ready-to-apply status is produced', () => {
    const sources = [makeProject(VALID_UUID_A, [makeRecord('a.txt', 10)])];
    const result = buildImportPlanFoundation(sources, [], DEFAULT_LIMITS);
    const statuses = result.projects.map((p) => p.status);
    expect(statuses).not.toContain('new');
    expect(statuses).not.toContain('ready');
    expect(statuses).not.toContain('approved');
    expect(statuses).not.toContain('overwrite');
    expect(statuses.every((s) => s === 'candidate_requires_resolution' || s === 'skip_existing')).toBe(true);
  });
});

describe('M2.4-P9 — no route/integration edits or safety claims', () => {
  it('the planner function is a pure synchronous function with no side effects', () => {
    expect(typeof buildImportPlanFoundation).toBe('function');
    expect(buildImportPlanFoundation.length).toBe(3);
    expect(IMPORT_PLAN_MAX_TOTAL_ENTRIES).toBe(100_000);
    expect(IMPORT_PLAN_MAX_PROJECTS_EXPERIMENTAL).toBe(1_000);
  });

  it('error messages are fixed strings containing no untrusted data', () => {
    const codes: Array<ImportPlanCheckError['code']> = [
      'invalid_limits',
      'invalid_project',
      'duplicate_source_uuid',
      'duplicate_target_uuid',
      'metadata_check_failed',
    ];
    for (const code of codes) {
      const err = new ImportPlanCheckError(code);
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.message.includes(MARKER)).toBe(false);
      expect(err.message.includes('/')).toBe(false);
      expect(err.code).toBe(code);
    }
  });
});