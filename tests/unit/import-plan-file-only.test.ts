import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
  buildImportPlanFoundation,
  buildFileOnlyImportPlanFoundation,
  ImportPlanCheckError,
} from '../../src/server/utils/import-plan-foundation.js';
import type {
  ImportPlanLimits,
  ImportPlanResult,
  ImportPlanSourceProject,
} from '../../src/server/utils/import-plan-foundation.js';
import type { ImportEntryMetadataRecord } from '../../src/server/utils/import-entry-metadata.js';

/**
 * M2.4-P34 — unit tests for the OPT-IN file-only import plan entry point,
 * `buildFileOnlyImportPlanFoundation`, and for the fact that the existing
 * `buildImportPlanFoundation` is unchanged.
 *
 * Only synthetic data is used. Nothing in this file opens a project, builds
 * an archive, reads a database, touches a real filesystem path, or asserts
 * that any configured policy is active. Passing these tests does not
 * demonstrate import safety, archive security, case-fold safety on any
 * target filesystem, decompression verification, content integrity,
 * encryption, crash recovery, filesystem containment, or Railway
 * acceptance. Those remain design work for later milestones, and
 * docs/PORTABILITY.md §5.7 remains DRAFT BLOCKER.
 *
 * **The contract under test.** The existing planner's entry records are
 * untyped — `{ path, declaredBytes }` carries no file/directory discriminator
 * — so it must keep accepting `a` + `a/b`. The file-only planner is chosen
 * explicitly and accepts records under an explicit regular-file contract: a
 * path that is a strict component-wise ancestor of another path in the SAME
 * project fails the whole plan. Scope is per project, so identical strings
 * under different project roots never conflict.
 *
 * **Deliberately NOT solved here, and not claimed anywhere in this file:**
 * case-fold collisions, Unicode case folding (ordinary lowercasing is not
 * case folding), special file/directory semantics beyond the exact
 * component-wise rule, symlink races, actual byte counts, content integrity,
 * encryption, crash safety and Railway readiness. The path-byte and
 * declared-bytes budgets are budgets over VALIDATED PATH BYTES and over
 * CALLER-DECLARED estimates — never over bytes on disk.
 *
 * Four properties are asserted throughout:
 *
 * - **Which error.** Every rejection checks the error class, its `code` and
 *   its fixed message. "It threw" does not distinguish an ancestor conflict
 *   from a bad limit, a bad record, a duplicate or a budget violation.
 * - **Precedence.** Every pre-existing check fails before the new ancestor
 *   rule, in the planner's original order.
 * - **Nothing mutated.** Inputs and the limits object are never modified;
 *   results are frozen.
 * - **Message hygiene.** No error message contains a caller-supplied path,
 *   component, UUID or marker string.
 */

const MARKER = 'M24P34-hygiene-marker-7b1e';

const UUID_A = '00000000-0000-0000-0000-000000000001';
const UUID_B = '00000000-0000-0000-0000-000000000002';
const UUID_C = '00000000-0000-0000-0000-000000000003';

const DEFAULT_LIMITS: ImportPlanLimits = {
  maxProjects: 10,
  maxTotalEntries: 100,
  maxTotalDeclaredBytes: 10_000,
  maxTotalPathBytes: 5_000,
};

function makeProject(uuid: string, entries: ImportEntryMetadataRecord[]): ImportPlanSourceProject {
  return { uuid, entries };
}

function makeRecord(path: string, declaredBytes: number): ImportEntryMetadataRecord {
  return { path, declaredBytes };
}

function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/**
 * Asserts the plan-level rejection: class, code, name, and a fixed message
 * that carries no marker, no separator and no caller-supplied value.
 */
function expectPlanError(
  fn: () => unknown,
  code: ImportPlanCheckError['code'],
): ImportPlanCheckError {
  const error = caught(fn);
  expect(error).toBeInstanceOf(ImportPlanCheckError);
  const planError = error as ImportPlanCheckError;
  expect(planError.code).toBe(code);
  expect(planError.name).toBe('ImportPlanCheckError');
  expect(planError.message.length).toBeGreaterThan(0);
  expect(planError.message.includes(MARKER)).toBe(false);
  expect(planError.message.includes('/')).toBe(false);
  return planError;
}

function expectAncestorConflict(fn: () => unknown): ImportPlanCheckError {
  const error = expectPlanError(fn, 'ancestor_conflict_failed');
  expect(error.message).toBe(
    'import plan file-only ancestor check failed for a source project',
  );
  return error;
}

describe('M2.4-P34 — non-vacuous: the metadata-only planner accepts what the file-only planner rejects', () => {
  // `a` = 1 byte, `a/b` = 3 bytes, so the default budgets fit exactly enough.
  const CONFLICT: ImportEntryMetadataRecord[] = [makeRecord('a', 1), makeRecord('a/b', 1)];

  it('the EXISTING planner still ACCEPTS `a` + `a/b` — its behaviour is unchanged', () => {
    const result = buildImportPlanFoundation(
      [makeProject(UUID_A, CONFLICT)],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(2);
    expect(result.projects).toHaveLength(1);
    expect(result.projects[0]!.status).toBe('candidate_requires_resolution');
    expect(result.projects[0]!.entryCount).toBe(2);
  });

  it('the file-only planner REJECTS the identical pair in the order `a`, `a/b`', () => {
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [...CONFLICT])],
        [],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('the file-only planner REJECTS the identical pair in the reverse order `a/b`, `a`', () => {
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [...CONFLICT].reverse())],
        [],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('rejects a deeper ancestor pair at plan level, in both orders', () => {
    const shorter = makeRecord('x/y', 3);
    const deeper = makeRecord('x/y/z/w/file.txt', 17);
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [shorter, deeper])],
        [],
        DEFAULT_LIMITS,
      ),
    );
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [deeper, shorter])],
        [],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('the metadata-only planner never produces the new ancestor code', () => {
    // The new code exists in the shared vocabulary but only the file-only
    // planner can throw it. The conflicting pair is not a rejection for the
    // old planner at all, and every rejection it CAN produce is one of its
    // own pre-P34 codes.
    expect(() =>
      buildImportPlanFoundation([makeProject(UUID_A, CONFLICT)], [], DEFAULT_LIMITS),
    ).not.toThrow();

    const rejections: Array<[() => unknown, ImportPlanCheckError['code']]> = [
      [
        () =>
          buildImportPlanFoundation(
            [makeProject(UUID_A, [makeRecord('../evil.txt', 1)])],
            [],
            DEFAULT_LIMITS,
          ),
        'metadata_check_failed',
      ],
      [
        () =>
          buildImportPlanFoundation(
            [makeProject(UUID_A, [makeRecord('dup', 1), makeRecord('dup', 1)])],
            [],
            DEFAULT_LIMITS,
          ),
        'metadata_check_failed',
      ],
      [
        () => buildImportPlanFoundation([], [], { ...DEFAULT_LIMITS, maxProjects: -1 }),
        'invalid_limits',
      ],
      [
        () => buildImportPlanFoundation([{ uuid: 'nope', entries: [] }], [], DEFAULT_LIMITS),
        'invalid_project',
      ],
      [
        () =>
          buildImportPlanFoundation(
            [makeProject(UUID_A, [])],
            [UUID_B, UUID_B],
            DEFAULT_LIMITS,
          ),
        'duplicate_target_uuid',
      ],
    ];

    for (const [fn, expected] of rejections) {
      const planError = expectPlanError(fn, expected);
      expect(planError.code).not.toBe('ancestor_conflict_failed');
    }
  });
});

describe('M2.4-P34 — accepted sets under the explicit file-only contract', () => {
  it('accepts siblings under a shared directory', () => {
    const result = buildFileOnlyImportPlanFoundation(
      [
        makeProject(UUID_A, [
          makeRecord('dir/a.txt', 10),
          makeRecord('dir/b.txt', 20),
          makeRecord('dir/sub/c.txt', 30),
        ]),
      ],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(3);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('accepts `a` with `ab`: string prefixes are not component ancestors', () => {
    const result = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord('a', 1), makeRecord('ab', 1)])],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(2);
    expect(result.totalPathBytes).toBe(3);
  });

  it('accepts other non-ancestor string-prefix pairs', () => {
    const result = buildFileOnlyImportPlanFoundation(
      [
        makeProject(UUID_A, [
          makeRecord('a.txt', 1),
          makeRecord('a.txt.bak', 1),
          makeRecord('foo/bar', 1),
          makeRecord('foo/barbaz', 1),
          makeRecord('a/b', 1),
          makeRecord('a/bc', 1),
        ]),
      ],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(6);
  });

  it('accepts Persian and other valid Unicode paths under the existing validator — no blanket non-ASCII rejection', () => {
    const records = [
      makeRecord('پوشه/فایل.txt', 10),
      makeRecord('پوشه/تصویر.png', 20),
      makeRecord('README.md', 5),
      makeRecord('.env.example', 5),
      makeRecord('ünïcödé/name.txt', 5),
    ];
    const result = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, records)],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(5);
    // Path bytes are the real UTF-8 byte counts: no invented normalisation.
    expect(result.totalPathBytes).toBe(
      records.reduce((sum, record) => sum + Buffer.byteLength(record.path, 'utf8'), 0),
    );
  });

  it('invents no normalisation: a non-NFC spelling is still refused by the EXISTING validator', () => {
    // `cafe` + combining acute is not NFC. The file-only planner performs no
    // normalisation of its own; it inherits the shared validator's refusal.
    const decomposed = 'cafe\u0301.txt';
    expect(decomposed).not.toBe(decomposed.normalize('NFC'));
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [makeRecord(decomposed, 1)])],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
    // And the NFC spelling of the same name is accepted.
    const result = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord(decomposed.normalize('NFC'), 1)])],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(1);
  });

  it('rejects an ancestor pair that involves a Persian directory and its file, both orders', () => {
    const short = makeRecord('پوشه', 1);
    const long = makeRecord('پوشه/فایل.txt', 1);
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation([makeProject(UUID_A, [short, long])], [], DEFAULT_LIMITS),
    );
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation([makeProject(UUID_A, [long, short])], [], DEFAULT_LIMITS),
    );
  });
});

describe('M2.4-P34 — conflict scope is per project, and one conflict fails the whole plan', () => {
  it('the SAME ancestor pair under DIFFERENT project roots does not conflict', () => {
    const result = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord('a', 1)]), makeProject(UUID_B, [makeRecord('a/b', 1)])],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.projects).toHaveLength(2);
    expect(result.totalEntries).toBe(2);
  });

  it('the same identical path across different projects passes', () => {
    const result = buildFileOnlyImportPlanFoundation(
      [
        makeProject(UUID_A, [makeRecord('readme.txt', 10)]),
        makeProject(UUID_B, [makeRecord('readme.txt', 20)]),
      ],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(2);
    expect(result.projects[0]!.entryCount).toBe(1);
    expect(result.projects[1]!.entryCount).toBe(1);
  });

  it('a conflict in a LATER project fails the whole plan with no partial result', () => {
    let result: ImportPlanResult | undefined;
    const error = caught(() => {
      result = buildFileOnlyImportPlanFoundation(
        [
          makeProject(UUID_A, [makeRecord('ok.txt', 1)]),
          makeProject(UUID_B, [makeRecord('a', 1), makeRecord('a/b', 1)]),
        ],
        [],
        DEFAULT_LIMITS,
      );
    });
    // No plan is returned at all — not a partial one carrying project A.
    expect(result).toBeUndefined();
    expect(error).toBeInstanceOf(ImportPlanCheckError);
    const planError = error as ImportPlanCheckError;
    expect(planError.code).toBe('ancestor_conflict_failed');
    expect(planError.message).toBe(
      'import plan file-only ancestor check failed for a source project',
    );
    expect(planError.message.includes(MARKER)).toBe(false);
    expect(planError.message.includes(UUID_A)).toBe(false);
    expect(planError.message.includes(UUID_B)).toBe(false);
    expect(planError.message.includes('ok.txt')).toBe(false);
  });

  it('a conflict in an EARLIER project wins over a later valid project', () => {
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [
          makeProject(UUID_A, [makeRecord('a', 1), makeRecord('a/b', 1)]),
          makeProject(UUID_B, [makeRecord('ok.txt', 1)]),
        ],
        [],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('a conflict inside a SKIPPED project is still validated and fails the plan', () => {
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [makeRecord('a', 1), makeRecord('a/b', 1)])],
        [UUID_A],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('a skipped project still reports skip_existing and still counts against the budgets', () => {
    // 3 entries allowed; the skipped project takes 2, so the second project's
    // second record is one over — refused exactly as the old planner does.
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 3,
      maxTotalDeclaredBytes: 100_000,
      maxTotalPathBytes: 100_000,
    };
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [
            makeProject(UUID_A, [makeRecord('s1.txt', 0), makeRecord('s2.txt', 0)]),
            makeProject(UUID_B, [makeRecord('n1.txt', 0), makeRecord('n2.txt', 0)]),
          ],
          [UUID_A],
          limits,
        ),
      'metadata_check_failed',
    );

    const ok = buildFileOnlyImportPlanFoundation(
      [
        makeProject(UUID_A, [makeRecord('s1.txt', 0), makeRecord('s2.txt', 0)]),
        makeProject(UUID_B, [makeRecord('n1.txt', 0)]),
      ],
      [UUID_A],
      limits,
    );
    expect(ok.projects[0]!.status).toBe('skip_existing');
    expect(ok.projects[1]!.status).toBe('candidate_requires_resolution');
    expect(ok.totalEntries).toBe(3);
  });
});

describe('M2.4-P34 — every pre-existing check still fails first, in the original order', () => {
  const CONFLICT: ImportEntryMetadataRecord[] = [makeRecord('a', 1), makeRecord('a/b', 1)];

  it('a malformed path fails ahead of a conflict present in the same array, in both orders', () => {
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [...CONFLICT, makeRecord('../evil.txt', 1)])],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [makeRecord('../evil.txt', 1), ...CONFLICT])],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
  });

  it('an exact duplicate fails ahead of a conflict, and is still reported as metadata, not as a conflict', () => {
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [makeRecord('a', 1), makeRecord('a', 1), makeRecord('a/b', 1)])],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
  });

  it('a bad record fails ahead of a conflict', () => {
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [
            makeProject(UUID_A, [
              makeRecord('a', 1),
              makeRecord('a/b', 1),
              { path: 'bad.txt', declaredBytes: -1 } as ImportEntryMetadataRecord,
            ]),
          ],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
  });

  it('a budget violation fails ahead of a conflict', () => {
    // The conflict costs 4 path bytes; a 3-byte budget refuses first.
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 10,
      maxTotalDeclaredBytes: 100,
      maxTotalPathBytes: 3,
    };
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation([makeProject(UUID_A, [...CONFLICT])], [], limits),
      'metadata_check_failed',
    );
  });

  it('invalid limits fail ahead of a conflict', () => {
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [...CONFLICT])],
          [],
          { ...DEFAULT_LIMITS, maxProjects: -1 },
        ),
      'invalid_limits',
    );
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [...CONFLICT])],
          [],
          null,
        ),
      'invalid_limits',
    );
  });

  it('a conflict in project 1 beats a malformed project 2, and the reverse order reports the malformed project', () => {
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [
          makeProject(UUID_A, [...CONFLICT]),
          makeProject(UUID_B, [makeRecord('../evil.txt', 1)]),
        ],
        [],
        DEFAULT_LIMITS,
      ),
    );
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [
            makeProject(UUID_A, [makeRecord('../evil.txt', 1)]),
            makeProject(UUID_B, [...CONFLICT]),
          ],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
  });

  it('a malformed path in a project whose uuid is invalid fails as invalid_project, not as a conflict', () => {
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [
            { uuid: 'not-a-uuid', entries: [...CONFLICT] } as ImportPlanSourceProject,
          ],
          [],
          DEFAULT_LIMITS,
        ),
      'invalid_project',
    );
  });

  it('duplicate source UUIDs and duplicate target UUIDs keep their own codes', () => {
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [...CONFLICT]), makeProject(UUID_A, [...CONFLICT])],
          [],
          DEFAULT_LIMITS,
        ),
      'duplicate_source_uuid',
    );
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [...CONFLICT])],
          [UUID_B, UUID_B],
          DEFAULT_LIMITS,
        ),
      'duplicate_target_uuid',
    );
  });

  it('the target UUID ceiling still fires before any project is examined', () => {
    const targets: string[] = [];
    for (let i = 0; i <= 1000; i += 1) {
      targets.push(`00000000-0000-0000-0000-${i.toString(16).padStart(12, '0')}`);
    }
    expectPlanError(
      () => buildFileOnlyImportPlanFoundation([makeProject(UUID_A, [...CONFLICT])], targets, DEFAULT_LIMITS),
      'target_uuids_exceeded',
    );
  });
});

describe('M2.4-P34 — budgets, limits and cap boundaries behave exactly as before', () => {
  it('one entry over the global entry budget is refused; the exact fit passes', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 2,
      maxTotalDeclaredBytes: 100_000,
      maxTotalPathBytes: 100_000,
    };
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [
            makeProject(UUID_A, [makeRecord('a.txt', 0)]),
            makeProject(UUID_B, [makeRecord('b.txt', 0), makeRecord('c.txt', 0)]),
          ],
          [],
          limits,
        ),
      'metadata_check_failed',
    );
    const exact = buildFileOnlyImportPlanFoundation(
      [
        makeProject(UUID_A, [makeRecord('a.txt', 0)]),
        makeProject(UUID_B, [makeRecord('b.txt', 0)]),
      ],
      [],
      limits,
    );
    expect(exact.totalEntries).toBe(2);
  });

  it('one declared byte over is refused; the exact fit passes', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 100,
      maxTotalDeclaredBytes: 100,
      maxTotalPathBytes: 100_000,
    };
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [makeRecord('a.txt', 60), makeRecord('b.txt', 41)])],
          [],
          limits,
        ),
      'metadata_check_failed',
    );
    const exact = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord('a.txt', 60), makeRecord('b.txt', 40)])],
      [],
      limits,
    );
    expect(exact.totalDeclaredBytes).toBe(100);
  });

  it('one path byte over the global path-byte budget is refused; the exact fit passes', () => {
    const limits: ImportPlanLimits = {
      maxProjects: 10,
      maxTotalEntries: 100,
      maxTotalDeclaredBytes: 100_000,
      maxTotalPathBytes: 20,
    };
    // 21 UTF-8 bytes: one over.
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [makeRecord('abcdefghijklmnopq.txt', 0)])],
          [],
          limits,
        ),
      'metadata_check_failed',
    );
    const exact = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord('abcdefghijklmnopq.txt'.slice(0, 20), 0)])],
      [],
      limits,
    );
    expect(exact.totalPathBytes).toBe(20);
  });

  it('zero limits accept zero projects and refuse a project with entries', () => {
    const zero: ImportPlanLimits = {
      maxProjects: 0,
      maxTotalEntries: 0,
      maxTotalDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    };
    const empty = buildFileOnlyImportPlanFoundation([], [], zero);
    expect(empty.totalEntries).toBe(0);
    expectPlanError(
      () => buildFileOnlyImportPlanFoundation([makeProject(UUID_A, [])], [], zero),
      'invalid_limits',
    );
  });

  it('rejects malformed limits with invalid_limits: negative, fractional, NaN, Infinity, over cap', () => {
    const badValues: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '100',
      undefined,
      null,
    ];
    for (const bad of badValues) {
      expectPlanError(
        () =>
          buildFileOnlyImportPlanFoundation([], [], {
            ...DEFAULT_LIMITS,
            maxProjects: bad as number,
          }),
        'invalid_limits',
      );
    }
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation([], [], {
          ...DEFAULT_LIMITS,
          maxTotalEntries: 100_001,
        }),
      'invalid_limits',
    );
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation([], [], {
          ...DEFAULT_LIMITS,
          maxProjects: 1_001,
        }),
      'invalid_limits',
    );
  });

  it('never produces an authorization status: success is never an application-ready import', () => {
    const result = buildFileOnlyImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord('a.txt', 10)]), makeProject(UUID_B, [makeRecord('b.txt', 10)])],
      [UUID_B],
      DEFAULT_LIMITS,
    );
    const statuses = result.projects.map((project) => project.status);
    expect(statuses).not.toContain('new');
    expect(statuses).not.toContain('ready');
    expect(statuses).not.toContain('approved');
    expect(statuses).not.toContain('overwrite');
    expect(
      statuses.every((status) => status === 'candidate_requires_resolution' || status === 'skip_existing'),
    ).toBe(true);
  });
});

describe('M2.4-P34 — frozen results, input non-mutation and determinism', () => {
  it('returns a fully frozen result and never mutates the inputs', () => {
    const sources = [
      makeProject(UUID_A, [makeRecord('x.txt', 50)]),
      makeProject(UUID_B, [makeRecord('y.txt', 60)]),
    ];
    const targets = [UUID_C];
    const limits: ImportPlanLimits = { ...DEFAULT_LIMITS };
    const sourcesBefore = JSON.stringify(sources);
    const targetsBefore = JSON.stringify(targets);
    const limitsBefore = JSON.stringify(limits);

    const result = buildFileOnlyImportPlanFoundation(sources, targets, limits);

    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen(result.projects)).toBe(true);
    expect(Object.isFrozen(result.projects[0])).toBe(true);
    expect(JSON.stringify(sources)).toBe(sourcesBefore);
    expect(JSON.stringify(targets)).toBe(targetsBefore);
    expect(JSON.stringify(limits)).toBe(limitsBefore);
  });

  it('a rejected plan leaves every input byte-identical too', () => {
    const sources = [makeProject(UUID_A, [makeRecord('a', 1), makeRecord('a/b', 1)])];
    const sourcesBefore = JSON.stringify(sources);
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(sources, [], DEFAULT_LIMITS),
    );
    expect(JSON.stringify(sources)).toBe(sourcesBefore);
  });

  it('is deterministic: identical input gives an identical outcome, including the error', () => {
    const conflict = () =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [makeRecord('p/q', 1), makeRecord('p', 1)])],
        [],
        DEFAULT_LIMITS,
      );
    const first = caught(conflict) as ImportPlanCheckError;
    const second = caught(conflict) as ImportPlanCheckError;
    expect(first.code).toBe('ancestor_conflict_failed');
    expect(second.code).toBe('ancestor_conflict_failed');
    expect(first.message).toBe(second.message);

    const ok = [makeProject(UUID_A, [makeRecord('m/n', 1), makeRecord('m2', 1)])];
    expect(buildFileOnlyImportPlanFoundation(ok, [], DEFAULT_LIMITS)).toEqual(
      buildFileOnlyImportPlanFoundation(ok, [], DEFAULT_LIMITS),
    );
  });

  it('exposes exactly the documented function shape', () => {
    expect(typeof buildFileOnlyImportPlanFoundation).toBe('function');
    expect(buildFileOnlyImportPlanFoundation.length).toBe(3);
    expect(typeof buildImportPlanFoundation).toBe('function');
    expect(buildImportPlanFoundation.length).toBe(3);
  });
});

describe('M2.4-P34 — the file-only contract: records are pinned once, and the old API is untouched', () => {
  it('reads each record path and declaredBytes exactly once, so both helper passes compare the same values', () => {
    let pathReads = 0;
    let bytesReads = 0;
    const dynamic: ImportEntryMetadataRecord = {
      declaredBytes: 1,
      get path(): string {
        pathReads += 1;
        // First read is the value the caller supplied; any later read would
        // return a DIFFERENT valid path, which is exactly the divergence the
        // snapshot exists to prevent.
        return pathReads === 1 ? 'a' : 'ab';
      },
    };
    const bytesDynamic: ImportEntryMetadataRecord = {
      get path(): string {
        return 'other.txt';
      },
      get declaredBytes(): number {
        bytesReads += 1;
        return 1;
      },
    };

    // The conflict verdict follows the FIRST read (`a` vs `a/b`), and the
    // record was read exactly once — no second pass over caller-owned state.
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [dynamic, makeRecord('a/b', 1), bytesDynamic])],
        [],
        DEFAULT_LIMITS,
      ),
    );
    expect(pathReads).toBe(1);
    expect(bytesReads).toBe(1);
  });

  it('a record whose first read is not a string is still refused as metadata, never accepted', () => {
    const notAString = {
      declaredBytes: 1,
      get path(): unknown {
        return 42;
      },
    } as unknown as ImportEntryMetadataRecord;
    expectPlanError(
      () =>
        buildFileOnlyImportPlanFoundation(
          [makeProject(UUID_A, [notAString])],
          [],
          DEFAULT_LIMITS,
        ),
      'metadata_check_failed',
    );
  });

  it('the metadata-only planner accepts the same dynamic record it accepted before P34', () => {
    // Pre-existing behaviour, outside the documented data-only contract and
    // deliberately NOT changed by this task: the old planner has no conflict
    // rule at all, so it accepts. Recorded as evidence for why the file-only
    // planner pins its reads instead of inheriting the exposure.
    let reads = 0;
    const dynamic: ImportEntryMetadataRecord = {
      declaredBytes: 1,
      get path(): string {
        reads += 1;
        return reads === 1 ? 'a' : 'ab';
      },
    };
    const result = buildImportPlanFoundation(
      [makeProject(UUID_A, [dynamic, makeRecord('a/b', 1)])],
      [],
      DEFAULT_LIMITS,
    );
    expect(result.totalEntries).toBe(2);
  });

  it('the file-only contract is explicit: a directory-shaped record pair is refused by design', () => {
    // Under the file-only contract `a` and `a/b` cannot both be regular
    // files, and this planner says so. A caller holding directory records
    // must use `buildImportPlanFoundation`, which the baseline tests above
    // show still accepts the pair. This is not a directory-entry collision
    // policy and must never be described as one.
    expectAncestorConflict(() =>
      buildFileOnlyImportPlanFoundation(
        [makeProject(UUID_A, [makeRecord('a', 0), makeRecord('a/b', 0)])],
        [],
        DEFAULT_LIMITS,
      ),
    );
    const old = buildImportPlanFoundation(
      [makeProject(UUID_A, [makeRecord('a', 0), makeRecord('a/b', 0)])],
      [],
      DEFAULT_LIMITS,
    );
    expect(old.totalEntries).toBe(2);
  });
});

describe('M2.4-P34 — repository-level disconnection of the plan and the helper', () => {
  const SRC_ROOT = join(import.meta.dirname, '..', '..', 'src');

  function filesUnder(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        out.push(...filesUnder(full));
      } else if (entry.endsWith('.ts')) {
        out.push(full);
      }
    }
    return out;
  }

  it('exactly one disconnected utility imports the helper, and nothing imports the planner', () => {
    const helperImporters: string[] = [];
    const planImporters: string[] = [];
    for (const full of filesUnder(SRC_ROOT)) {
      const source = readFileSync(full, 'utf-8');
      const rel = relative(SRC_ROOT, full);
      if (source.includes('import-entry-ancestor-conflict')) helperImporters.push(rel);
      if (source.includes('import-plan-foundation')) planImporters.push(rel);
    }
    // The one permitted edge: the disconnected, opt-in file-only planner.
    expect(helperImporters).toEqual(['server/utils/import-plan-foundation.ts']);
    // No route, service, CLI command, app/index entry point or client module
    // imports the planner, so none of them can reach the helper through it.
    expect(planImporters).toEqual([]);
  });

  it('no runtime entry point can reach either module', () => {
    const runtimePrefixes = [
      'server/routes/',
      'server/services/',
      'server/cli/',
      'server/app.ts',
      'server/index.ts',
      'client/',
    ];
    const reachable: string[] = [];
    for (const full of filesUnder(SRC_ROOT)) {
      const rel = relative(SRC_ROOT, full);
      if (!runtimePrefixes.some((prefix) => rel.startsWith(prefix))) continue;
      const source = readFileSync(full, 'utf-8');
      if (source.includes('import-entry-ancestor-conflict')) reachable.push(`${rel}:helper`);
      if (source.includes('import-plan-foundation')) reachable.push(`${rel}:plan`);
    }
    expect(reachable).toEqual([]);
  });

  it('the planner module imports only the shared identity module and the two checkers it composes', () => {
    const file = join(SRC_ROOT, 'server', 'utils', 'import-plan-foundation.ts');
    const source = readFileSync(file, 'utf-8');
    // Prose about the policy is the point of the policy; only code counts.
    const code = source
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, ''))
      .join('\n');
    const specifiers = [...code.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    expect(new Set(specifiers)).toEqual(
      new Set([
        '../../shared/project-identity.js',
        './import-entry-metadata.js',
        './import-entry-ancestor-conflict.js',
      ]),
    );
  });

  it('neither planner performs filesystem, database or network I/O', () => {
    const file = join(SRC_ROOT, 'server', 'utils', 'import-plan-foundation.ts');
    const source = readFileSync(file, 'utf-8');
    const code = source
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, ''))
      .join('\n');
    const ioPatterns: Array<[string, RegExp]> = [
      ['node builtins', /['"]node:/],
      ['fetch', /\bfetch\s*\(/],
      ['WebSocket', /\bWebSocket\b/],
      ['require', /\brequire\s*\(/],
      ['sqlite', /better-sqlite3|\bDatabase\b/],
      ['env lookup', /\bprocess\s*\.\s*env\b/],
      ['dynamic import', /\bimport\s*\(/],
    ];
    const offenders: string[] = [];
    for (const [name, pattern] of ioPatterns) {
      if (pattern.test(code)) offenders.push(name);
    }
    expect(offenders).toEqual([]);
  });
});
