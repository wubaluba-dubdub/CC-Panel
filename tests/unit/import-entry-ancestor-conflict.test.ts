import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PathEscape } from '../../src/server/utils/contain-path.js';
import { ImportEntryPathError } from '../../src/server/utils/import-entry-path.js';
import {
  checkImportEntryMetadata,
  IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
  ImportEntryMetadataCheckError,
} from '../../src/server/utils/import-entry-metadata.js';
import type {
  ImportEntryMetadataLimits,
  ImportEntryMetadataRecord,
} from '../../src/server/utils/import-entry-metadata.js';
import { buildImportPlanFoundation } from '../../src/server/utils/import-plan-foundation.js';
import {
  checkImportEntryAncestorConflicts,
  ImportEntryAncestorConflictError,
} from '../../src/server/utils/import-entry-ancestor-conflict.js';

/**
 * M2.4-P33 — unit tests for the disconnected ancestor-conflict helper.
 *
 * Only synthetic data is used. Nothing in this file opens a project, builds
 * an archive, reads a database, touches a real filesystem path, or asserts
 * that any configured policy is active. Passing these tests does not
 * demonstrate import safety, archive security, case-fold safety on any
 * target filesystem, decompression verification, crash recovery, filesystem
 * containment, or Railway acceptance. Those remain design work for later
 * milestones.
 *
 * The helper is scoped to collections in which EVERY input path represents a
 * regular file. It is NOT a directory-entry collision policy, NOT a
 * case-insensitive or Unicode case-fold check, and NOT a complete import
 * validation. docs/PORTABILITY.md §5.7 remains DRAFT BLOCKER and is not
 * touched by anything here.
 *
 * Four properties are asserted throughout:
 *
 * - **Which error.** Every rejection checks the error class, its `code`, and
 *   its fixed message. "It threw" does not distinguish an ancestor conflict
 *   from a bad limit, a bad record, a duplicate or a budget violation.
 * - **Ordering.** Every pre-existing check must fail BEFORE conflict
 *   detection runs, so tests pair a conflicting set with exactly one other
 *   defect and assert the other defect wins.
 * - **Nothing mutated.** The input array, its records and the limits object
 *   are never modified; results are frozen.
 * - **Message hygiene.** No error message contains a caller-supplied path,
 *   component, or marker string.
 */

const MARKER = 'M24P33-hygiene-marker-9c4d';

const DEFAULT_LIMITS: ImportEntryMetadataLimits = {
  maxEntries: 100,
  maxDeclaredBytes: 10_000,
  maxTotalPathBytes: 5_000,
};

const VALID_UUID = '00000000-0000-0000-0000-000000000001';

function makeRecord(path: string, declaredBytes: number): ImportEntryMetadataRecord {
  return { path, declaredBytes };
}

/** Non-conflicting pair (`a` vs `ab`) used by the ceiling-boundary test. */
const CONFLICTING_OK = [makeRecord('a', 1), makeRecord('ab', 1)];

function caughtBy(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

function expectAncestorConflict(fn: () => unknown): ImportEntryAncestorConflictError {
  const caught = caughtBy(fn);
  expect(caught).toBeInstanceOf(ImportEntryAncestorConflictError);
  const error = caught as ImportEntryAncestorConflictError;
  expect(error.code).toBe('ancestor_conflict');
  expect(error.name).toBe('ImportEntryAncestorConflictError');
  expect(error.message).toBe(
    'import entry paths contain a file path that is an ancestor of another file path',
  );
  expect(error.message.includes(MARKER)).toBe(false);
  expect(error.message.includes('/')).toBe(false);
  return error;
}

function expectCheckError(
  fn: () => unknown,
  code: ImportEntryMetadataCheckError['code'],
): void {
  const caught = caughtBy(fn);
  expect(caught).toBeInstanceOf(ImportEntryMetadataCheckError);
  const error = caught as ImportEntryMetadataCheckError;
  expect(error.code).toBe(code);
  expect(error.name).toBe('ImportEntryMetadataCheckError');
  expect(error.message.includes(MARKER)).toBe(false);
}

function expectPathEscape(fn: () => unknown): void {
  const caught = caughtBy(fn);
  expect(caught).toBeInstanceOf(PathEscape);
  expect((caught as PathEscape).code).toBe('invalid_path');
  expect((caught as Error).message.includes(MARKER)).toBe(false);
}

function expectEntryPathError(
  fn: () => unknown,
  code: ImportEntryPathError['code'],
): void {
  const caught = caughtBy(fn);
  expect(caught).toBeInstanceOf(ImportEntryPathError);
  expect((caught as ImportEntryPathError).code).toBe(code);
  expect((caught as Error).message.includes(MARKER)).toBe(false);
}

describe('M2.4-P33 — accepted sets', () => {
  it('accepts an empty array and returns the existing checker summary', () => {
    const result = checkImportEntryAncestorConflicts([], DEFAULT_LIMITS);
    expect(result).toEqual({ entryCount: 0, declaredBytes: 0, totalPathBytes: 0 });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('accepts a single file', () => {
    const result = checkImportEntryAncestorConflicts([makeRecord('a.txt', 10)], DEFAULT_LIMITS);
    expect(result.entryCount).toBe(1);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('accepts unrelated files', () => {
    const records = [
      makeRecord('README.md', 10),
      makeRecord('src/app.ts', 20),
      makeRecord('docs/UI.md', 30),
    ];
    const result = checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(3);
  });

  it('accepts siblings under a shared directory', () => {
    const records = [
      makeRecord('dir/a.txt', 10),
      makeRecord('dir/b.txt', 20),
      makeRecord('dir/sub/c.txt', 30),
    ];
    const result = checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(3);
  });

  it('accepts `a` with `ab` — string prefixes are not component ancestors', () => {
    const result = checkImportEntryAncestorConflicts(
      [makeRecord('a', 1), makeRecord('ab', 1)],
      DEFAULT_LIMITS,
    );
    expect(result.entryCount).toBe(2);
  });

  it('accepts other string-prefix pairs that are not component ancestors', () => {
    const records = [
      makeRecord('a.txt', 1),
      makeRecord('a.txt.bak', 1),
      makeRecord('foo/bar', 1),
      makeRecord('foo/barbaz', 1),
      makeRecord('x', 1),
      makeRecord('x2/y', 1),
    ];
    const result = checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(6);
  });

  it('accepts valid Persian and other Unicode paths as siblings', () => {
    const records = [
      makeRecord('پوشه/فایل.txt', 10),
      makeRecord('پوشه/تصویر.png', 20),
      makeRecord('README.md', 5),
      makeRecord('.env.example', 5),
    ];
    const result = checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(4);
    expect(result.totalPathBytes).toBe(
      records.reduce((sum, record) => sum + Buffer.byteLength(record.path, 'utf8'), 0),
    );
  });

  it('accepts a deeper tree whose paths only share directories', () => {
    const records = [
      makeRecord('a/b/c/d/e/file1.txt', 1),
      makeRecord('a/b/c/d/e/file2.txt', 1),
      makeRecord('a/b/c/other/file3.txt', 1),
      makeRecord('a/b/second/file4.txt', 1),
      makeRecord('a/first/file5.txt', 1),
    ];
    const result = checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(5);
  });

  it('returns exactly the summary the existing checker returns for the same input', () => {
    const records = [
      makeRecord('dir/a.txt', 11),
      makeRecord('dir/b.txt', 22),
    ];
    const viaExisting = checkImportEntryMetadata(records, DEFAULT_LIMITS);
    const viaNew = checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS);
    expect(viaNew).toEqual(viaExisting);
    expect(Object.isFrozen(viaNew)).toBe(true);
  });
});

describe('M2.4-P33 — ancestor conflicts in both orders and at arbitrary depth', () => {
  it('rejects `a` with `a/b` in that order', () => {
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('a', 1), makeRecord('a/b', 1)],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('rejects `a/b` with `a` in the reverse order', () => {
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('a/b', 1), makeRecord('a', 1)],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('rejects a deeper ancestor conflict in both orders', () => {
    const shorter = makeRecord('x/y', 1);
    const deeper = makeRecord('x/y/z/w/file.txt', 1);
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts([shorter, deeper], DEFAULT_LIMITS),
    );
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts([deeper, shorter], DEFAULT_LIMITS),
    );
  });

  it('rejects an ancestor conflict at the maximum shared depth', () => {
    // Six components against twelve: arbitrary valid depth, well inside the
    // shared validator's depth limit of 64.
    const ancestor = 'd1/d2/d3/d4/d5/d6';
    const descendant = 'd1/d2/d3/d4/d5/d6/d7/d8/d9/d10/d11/file.txt';
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord(ancestor, 1), makeRecord(descendant, 1)],
        DEFAULT_LIMITS,
      ),
    );
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord(descendant, 1), makeRecord(ancestor, 1)],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('rejects when the conflicting pair is not adjacent', () => {
    const records = [
      makeRecord('x.txt', 1),
      makeRecord('y.txt', 1),
      makeRecord('a', 1),
      makeRecord('z.txt', 1),
      makeRecord('dir/other.txt', 1),
      makeRecord('a/b', 1),
    ];
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS),
    );
  });

  it('rejects an ancestor conflict between a Persian directory and its file', () => {
    const records = [makeRecord('پوشه', 1), makeRecord('پوشه/فایل.txt', 1)];
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS),
    );
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts([...records].reverse(), DEFAULT_LIMITS),
    );
  });

  it('rejects a single-component ancestor of a deeper same-name path', () => {
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('ab/c', 1), makeRecord('ab', 1)],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('accepts the same shapes when the longer path stops short of the file', () => {
    // `a/b` and `a/bc` share no component boundary; `a/b` and `a/b/c` do.
    const result = checkImportEntryAncestorConflicts(
      [makeRecord('a/b', 1), makeRecord('a/bc', 1)],
      DEFAULT_LIMITS,
    );
    expect(result.entryCount).toBe(2);
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('a/b', 1), makeRecord('a/b/c', 1)],
        DEFAULT_LIMITS,
      ),
    );
  });
});

describe('M2.4-P33 — non-vacuous: the existing checker accepts what this one rejects', () => {
  const CONFLICTING = [makeRecord('a', 1), makeRecord('a/b', 1)];
  // 1 + 3 = 4 validated path bytes, so the budgets fit comfortably.
  const CONFLICT_LIMITS: ImportEntryMetadataLimits = {
    maxEntries: 10,
    maxDeclaredBytes: 100,
    maxTotalPathBytes: 4,
  };

  it('the existing metadata checker ACCEPTS the `a` + `a/b` regular-file pair', () => {
    const summary = checkImportEntryMetadata(CONFLICTING, CONFLICT_LIMITS);
    expect(summary.entryCount).toBe(2);
    expect(summary.totalPathBytes).toBe(4);
  });

  it('the existing plan-foundation caller (built on it) ACCEPTS the same pair today', () => {
    const result = buildImportPlanFoundation(
      [{ uuid: VALID_UUID, entries: CONFLICTING }],
      [],
      {
        maxProjects: 1,
        maxTotalEntries: 10,
        maxTotalDeclaredBytes: 100,
        maxTotalPathBytes: 4,
      },
    );
    expect(result.totalEntries).toBe(2);
  });

  it('the new helper REJECTS that exact pair, in both orders', () => {
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(CONFLICTING, CONFLICT_LIMITS),
    );
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts([...CONFLICTING].reverse(), CONFLICT_LIMITS),
    );
  });

  it('the new helper rejects while the existing checker still succeeds on the identical input', () => {
    // Same array object, same limits object, run twice: one succeeds, one
    // fails, and neither run mutates either input.
    const records = [...CONFLICTING];
    const limits = { ...CONFLICT_LIMITS };
    const before = JSON.stringify(records);
    expect(checkImportEntryMetadata(records, limits).entryCount).toBe(2);
    expectAncestorConflict(() => checkImportEntryAncestorConflicts(records, limits));
    expect(JSON.stringify(records)).toBe(before);
    expect(limits).toEqual(CONFLICT_LIMITS);
  });
});

describe('M2.4-P33 — exact duplicates keep the original checker policy', () => {
  it('rejects an exact duplicate as duplicate_path, not as an ancestor conflict', () => {
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a.txt', 1), makeRecord('a.txt', 1)],
          DEFAULT_LIMITS,
        ),
      'duplicate_path',
    );
  });

  it('reports a duplicate ahead of an ancestor conflict when both are present', () => {
    // `a` appears twice AND `a/b` is an ancestor of it: the existing checker
    // runs to completion first, so duplicate_path wins.
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a', 1), makeRecord('a', 1), makeRecord('a/b', 1)],
          DEFAULT_LIMITS,
        ),
      'duplicate_path',
    );
  });

  it('keeps rejecting duplicates even when the rest of the set would conflict', () => {
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a/b', 1), makeRecord('a', 1), makeRecord('a', 1)],
          DEFAULT_LIMITS,
        ),
      'duplicate_path',
    );
  });
});

describe('M2.4-P33 — every existing check fails before conflict detection', () => {
  // Each case carries a real ancestor conflict (`a` + `a/b`) AND exactly one
  // other defect, and asserts the other defect is what surfaces.
  const CONFLICT = [makeRecord('a', 1), makeRecord('a/b', 1)];

  it('an invalid path fails first, even with a conflict in the array', () => {
    expectPathEscape(() =>
      checkImportEntryAncestorConflicts(
        [...CONFLICT, makeRecord('../evil.txt', 1)],
        DEFAULT_LIMITS,
      ),
    );
    expectPathEscape(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('../evil.txt', 1), ...CONFLICT],
        DEFAULT_LIMITS,
      ),
    );
  });

  it('a drive-prefixed path fails first', () => {
    expectEntryPathError(
      () =>
        checkImportEntryAncestorConflicts(
          [...CONFLICT, makeRecord('C:/data/file.txt', 1)],
          DEFAULT_LIMITS,
        ),
      'drive_path',
    );
  });

  it('a control character, a non-NFC spelling and an unpaired surrogate all fail first', () => {
    expectPathEscape(() =>
      checkImportEntryAncestorConflicts(
        [...CONFLICT, makeRecord('a\u0000b.txt', 1)],
        DEFAULT_LIMITS,
      ),
    );
    const decomposed = 'cafe\u0301.txt';
    expect(decomposed).not.toBe(decomposed.normalize('NFC'));
    expectPathEscape(() =>
      checkImportEntryAncestorConflicts(
        [...CONFLICT, makeRecord(decomposed, 1)],
        DEFAULT_LIMITS,
      ),
    );
    expectEntryPathError(
      () =>
        checkImportEntryAncestorConflicts(
          [...CONFLICT, makeRecord('bad-\ud800.txt', 1)],
          DEFAULT_LIMITS,
        ),
      'unpaired_surrogate',
    );
  });

  it('a bad record fails first', () => {
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [...CONFLICT, null as unknown as ImportEntryMetadataRecord],
          DEFAULT_LIMITS,
        ),
      'invalid_record',
    );
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a.txt', -1), ...CONFLICT],
          DEFAULT_LIMITS,
        ),
      'invalid_record',
    );
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts('not-an-array' as unknown, DEFAULT_LIMITS),
      'invalid_record',
    );
  });

  it('unsafe or negative limits fail first', () => {
    const badValues: unknown[] = [
      -1,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '64',
      undefined,
      null,
    ];
    for (const bad of badValues) {
      expectCheckError(
        () =>
          checkImportEntryAncestorConflicts(CONFLICT, {
            maxEntries: bad as number,
            maxDeclaredBytes: 100,
            maxTotalPathBytes: 100,
          }),
        'invalid_limits',
      );
      expectCheckError(
        () =>
          checkImportEntryAncestorConflicts(CONFLICT, {
            maxEntries: 100,
            maxDeclaredBytes: bad as number,
            maxTotalPathBytes: 100,
          }),
        'invalid_limits',
      );
      expectCheckError(
        () =>
          checkImportEntryAncestorConflicts(CONFLICT, {
            maxEntries: 100,
            maxDeclaredBytes: 100,
            maxTotalPathBytes: bad as number,
          }),
        'invalid_limits',
      );
    }
    expectCheckError(
      () => checkImportEntryAncestorConflicts(CONFLICT, null),
      'invalid_limits',
    );
  });

  it('the 100000 entry ceiling fails before any conflict check', () => {
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(CONFLICT, {
          maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP + 1,
          maxDeclaredBytes: 100,
          maxTotalPathBytes: 100,
        }),
      'invalid_limits',
    );
  });

  it('the entry ceiling boundary passes through to conflict detection', () => {
    // maxEntries exactly at the hard cap is accepted as a limit, so a
    // conflicting set at that ceiling is then rejected as a conflict.
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(CONFLICT, {
        maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
        maxDeclaredBytes: 100,
        maxTotalPathBytes: 100,
      }),
    );
    // And a non-conflicting set at the ceiling succeeds.
    const ok = checkImportEntryAncestorConflicts(CONFLICTING_OK, {
      maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
      maxDeclaredBytes: 100,
      maxTotalPathBytes: 100,
    });
    expect(ok.entryCount).toBe(2);
  });

  it('the cumulative path-byte budget boundary: exact passes, one byte over fails', () => {
    // `a` = 1 byte, `ab` = 2 bytes, total = 3 bytes.
    const exact = checkImportEntryAncestorConflicts(
      [makeRecord('a', 1), makeRecord('ab', 1)],
      { maxEntries: 10, maxDeclaredBytes: 100, maxTotalPathBytes: 3 },
    );
    expect(exact.totalPathBytes).toBe(3);

    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a', 1), makeRecord('ab', 1)],
          { maxEntries: 10, maxDeclaredBytes: 100, maxTotalPathBytes: 2 },
        ),
      'budget_exceeded',
    );
  });

  it('a path-byte budget violation fails even when the set also conflicts', () => {
    // The conflict exists, but phase 1 charges 1 + 3 = 4 path bytes against
    // a 3-byte budget and refuses first.
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(CONFLICT, {
          maxEntries: 10,
          maxDeclaredBytes: 100,
          maxTotalPathBytes: 3,
        }),
      'budget_exceeded',
    );
  });

  it('entry-count and declared-bytes boundaries behave exactly as the existing checker', () => {
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 2,
      maxDeclaredBytes: 100,
      maxTotalPathBytes: 100,
    };
    // Exact fit succeeds.
    const exact = checkImportEntryAncestorConflicts(
      [makeRecord('a.txt', 50), makeRecord('b.txt', 50)],
      limits,
    );
    expect(exact.entryCount).toBe(2);
    expect(exact.declaredBytes).toBe(100);

    // One entry over fails.
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a.txt', 1), makeRecord('b.txt', 1), makeRecord('c.txt', 1)],
          limits,
        ),
      'budget_exceeded',
    );

    // One declared byte over fails.
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [makeRecord('a.txt', 50), makeRecord('b.txt', 51)],
          limits,
        ),
      'budget_exceeded',
    );

    // Zero budgets accept only an empty set.
    const zeroLimits: ImportEntryMetadataLimits = {
      maxEntries: 0,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    };
    const empty = checkImportEntryAncestorConflicts([], zeroLimits);
    expect(empty.entryCount).toBe(0);
    expectCheckError(
      () => checkImportEntryAncestorConflicts([makeRecord('a.txt', 0)], zeroLimits),
      'budget_exceeded',
    );
  });

  it('a path over the pre-validation code-unit ceiling fails first', () => {
    expectCheckError(
      () =>
        checkImportEntryAncestorConflicts(
          [...CONFLICT, makeRecord('a'.repeat(4097), 1)],
          DEFAULT_LIMITS,
        ),
      'invalid_path_length',
    );
  });
});

describe('M2.4-P33 — case sensitivity, documented as NOT a portability guarantee', () => {
  it('accepts `A` with `a/b`: exact component matching, case-sensitive', () => {
    // This is NOT a portable case-fold guarantee and must never be described
    // as safe on every target filesystem. The helper performs no case
    // folding at all — ordinary JavaScript lowercasing is not Unicode case
    // folding and is not used here.
    const result = checkImportEntryAncestorConflicts(
      [makeRecord('A', 1), makeRecord('a/b', 1)],
      DEFAULT_LIMITS,
    );
    expect(result.entryCount).toBe(2);
  });

  it('accepts two spellings that differ only in case at some component', () => {
    // `A/b` and `a/b` would collide on a case-insensitive filesystem. That
    // class is out of scope for this helper and is explicitly NOT claimed
    // safe here.
    const result = checkImportEntryAncestorConflicts(
      [makeRecord('A/b', 1), makeRecord('a/b', 1), makeRecord('dir/FILE', 1), makeRecord('dir/file/x', 1)],
      DEFAULT_LIMITS,
    );
    expect(result.entryCount).toBe(4);
  });

  it('still rejects when the differing case is on a non-ancestor component', () => {
    // Same case on the shared ancestor: `dir` really is an ancestor of
    // `dir/FILE`.
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('dir', 1), makeRecord('dir/FILE', 1)],
        DEFAULT_LIMITS,
      ),
    );
    // Case differs at the shared component: no conflict.
    const ok = checkImportEntryAncestorConflicts(
      [makeRecord('Dir', 1), makeRecord('dir/FILE', 1)],
      DEFAULT_LIMITS,
    );
    expect(ok.entryCount).toBe(2);
  });
});

describe('M2.4-P33 — sanitized errors, immutability and determinism', () => {
  it('never echoes the conflicting path, a component, or a marker string', () => {
    const hostile = [
      makeRecord(`${MARKER}`, 1),
      makeRecord(`${MARKER}/${MARKER}`, 1),
    ];
    const error = expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(hostile, DEFAULT_LIMITS),
    );
    expect(error.message.includes(MARKER)).toBe(false);
    expect(error.message).not.toContain(MARKER);
    expect((error as Error).stack ?? '').not.toContain(MARKER);
  });

  it('does not mutate the input array, its records or the limits object', () => {
    const records = Object.freeze([
      Object.freeze(makeRecord('a', 1)),
      Object.freeze(makeRecord('a/b', 1)),
    ]);
    const limits = Object.freeze({ ...DEFAULT_LIMITS });
    const before = JSON.stringify(records);

    expectAncestorConflict(() => checkImportEntryAncestorConflicts(records, limits));
    expect(JSON.stringify(records)).toBe(before);
    expect(Object.isFrozen(records)).toBe(true);
    expect(records.every((record) => Object.isFrozen(record))).toBe(true);
    expect(Object.isFrozen(limits)).toBe(true);
    expect(limits).toEqual(DEFAULT_LIMITS);

    const okRecords = Object.freeze([
      Object.freeze(makeRecord('x.txt', 1)),
      Object.freeze(makeRecord('y.txt', 1)),
    ]);
    const okBefore = JSON.stringify(okRecords);
    const summary = checkImportEntryAncestorConflicts(okRecords, limits);
    expect(Object.isFrozen(summary)).toBe(true);
    expect(JSON.stringify(okRecords)).toBe(okBefore);
    expect(okRecords.map((record) => record.path)).toEqual(['x.txt', 'y.txt']);
  });

  it('is deterministic: identical input gives an identical outcome', () => {
    const records = [makeRecord('p/q', 1), makeRecord('p', 1)];
    const first = caughtBy(() => checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS));
    const second = caughtBy(() => checkImportEntryAncestorConflicts(records, DEFAULT_LIMITS));
    expect(first).toBeInstanceOf(ImportEntryAncestorConflictError);
    expect(second).toBeInstanceOf(ImportEntryAncestorConflictError);
    expect((first as Error).message).toBe((second as Error).message);
    expect((first as ImportEntryAncestorConflictError).code).toBe(
      (second as ImportEntryAncestorConflictError).code,
    );

    const ok = [makeRecord('m/n', 1), makeRecord('m2', 1)];
    const runA = checkImportEntryAncestorConflicts([...ok], DEFAULT_LIMITS);
    const runB = checkImportEntryAncestorConflicts([...ok], DEFAULT_LIMITS);
    expect(runA).toEqual(runB);
  });

  it('produces the same rejection for both input orders of one conflicting pair', () => {
    const forward = caughtBy(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('k/k2', 1), makeRecord('k', 1)],
        DEFAULT_LIMITS,
      ),
    );
    const backward = caughtBy(() =>
      checkImportEntryAncestorConflicts(
        [makeRecord('k', 1), makeRecord('k/k2', 1)],
        DEFAULT_LIMITS,
      ),
    );
    expect((forward as Error).message).toBe((backward as Error).message);
    expect((forward as ImportEntryAncestorConflictError).code).toBe(
      (backward as ImportEntryAncestorConflictError).code,
    );
  });
});

describe('M2.4-P33 — a representative larger synthetic set within modest limits', () => {
  const COUNT = 50_000;

  function buildRecords(): ImportEntryMetadataRecord[] {
    const records: ImportEntryMetadataRecord[] = [];
    for (let i = 0; i < COUNT; i += 1) {
      // Three components each, all distinct, all sharing directory prefixes:
      // no path can be an ancestor of another because every path has the
      // same depth and every file name is unique.
      records.push(makeRecord(`d${i % 100}/s${Math.floor(i / 100) % 50}/f${i}.txt`, 0));
    }
    return records;
  }

  it('accepts 50000 conflict-free records, at an exact path-byte boundary', () => {
    const records = buildRecords();
    const totalPathBytes = records.reduce(
      (sum, record) => sum + Buffer.byteLength(record.path, 'utf8'),
      0,
    );
    expect(records.length).toBe(COUNT);

    const result = checkImportEntryAncestorConflicts(records, {
      maxEntries: COUNT,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: totalPathBytes,
    });
    expect(result.entryCount).toBe(COUNT);
    expect(result.totalPathBytes).toBe(totalPathBytes);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('detects a non-adjacent ancestor conflict buried in the same large set', () => {
    const records = buildRecords();
    // `d0/s0` is the directory of `d0/s0/f0.txt`, appended last so the
    // conflicting pair is far apart and the whole set is indexed first.
    records.push(makeRecord('d0/s0', 0));
    expectAncestorConflict(() =>
      checkImportEntryAncestorConflicts(records, {
        maxEntries: COUNT + 1,
        maxDeclaredBytes: 0,
        maxTotalPathBytes: 5_000_000,
      }),
    );
  });

  it('stays within the explicit limits: 50000 <= 100000 entries, ~1.5 MB of path bytes', () => {
    // Deliberately NO wall-clock assertion: timing assertions are flaky on a
    // loaded host. The evidence that the strategy is non-quadratic is the
    // size itself — a pairwise implementation would need on the order of
    // COUNT*(COUNT-1)/2 ≈ 1.25e9 path comparisons before returning, which
    // would not finish inside this test's 30 s timeout, while the trie
    // approach indexes each component exactly once.
    const records = buildRecords();
    const totalPathBytes = records.reduce(
      (sum, record) => sum + Buffer.byteLength(record.path, 'utf8'),
      0,
    );
    expect(COUNT).toBeLessThanOrEqual(IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP);
    expect(totalPathBytes).toBeLessThan(5_000_000);
    const result = checkImportEntryAncestorConflicts(records, {
      maxEntries: COUNT,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: 5_000_000,
    });
    expect(result.entryCount).toBe(COUNT);
  });
});

describe('M2.4-P33 — disconnected: API surface and static source scan', () => {
  it('exposes exactly the documented function shape', () => {
    expect(typeof checkImportEntryAncestorConflicts).toBe('function');
    expect(checkImportEntryAncestorConflicts.length).toBe(2);
    expect(IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP).toBe(100_000);
    expect(new ImportEntryAncestorConflictError('ancestor_conflict').code).toBe(
      'ancestor_conflict',
    );
  });

  it('only the disconnected file-only planner imports the helper: no route, service or runtime entry point reaches either module', () => {
    const serverRoot = join(import.meta.dirname, '..', '..', 'src');
    const helperImporters: string[] = [];
    const planImporters: string[] = [];

    function walk(dir: string): void {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (entry.endsWith('.ts')) {
          const source = readFileSync(full, 'utf-8');
          const rel = relative(serverRoot, full);
          if (source.includes('import-entry-ancestor-conflict')) helperImporters.push(rel);
          if (source.includes('import-plan-foundation')) planImporters.push(rel);
        }
      }
    }

    walk(serverRoot);

    // M2.4-P34 added exactly ONE legitimate edge: the disconnected, opt-in
    // file-only planner composes this helper. That single utility file is the
    // whole allowance — the assertion is an exact list, so a second importer,
    // or an importer anywhere else under src/, fails here.
    expect(helperImporters).toEqual(['server/utils/import-plan-foundation.ts']);

    // Nothing at all imports the planner itself, so no runtime entry point,
    // route, service or CLI command can reach the planner, and through it the
    // helper. Both disconnection properties are asserted rather than inferred
    // from a scan that only looked for one of them.
    expect(planImporters).toEqual([]);
    const runtimeEntrypoints = new Set([
      'server/routes/',
      'server/services/',
      'server/cli/',
      'server/app.ts',
      'server/index.ts',
      'client/',
    ]);
    const reachable = [...helperImporters, ...planImporters].filter((rel) =>
      [...runtimeEntrypoints].some((prefix) => rel.startsWith(prefix)),
    );
    expect(reachable).toEqual([]);
  });

  it('the helper module itself imports only the two existing utils modules', () => {
    const file = join(
      import.meta.dirname,
      '..',
      '..',
      'src',
      'server',
      'utils',
      'import-entry-ancestor-conflict.ts',
    );
    const source = readFileSync(file, 'utf-8');
    // Prose about the policy is the point of the policy; only code counts.
    const code = source
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, ''))
      .join('\n');

    const specifiers = [...code.matchAll(/from\s+'([^']+)'/g)].map((match) => match[1]);
    expect(new Set(specifiers)).toEqual(
      new Set(['./import-entry-metadata.js', './import-entry-path.js']),
    );
  });

  it('the helper module performs no filesystem, database or network I/O', () => {
    const file = join(
      import.meta.dirname,
      '..',
      '..',
      'src',
      'server',
      'utils',
      'import-entry-ancestor-conflict.ts',
    );
    const source = readFileSync(file, 'utf-8');
    const code = source
      .split('\n')
      .map((line) => line.replace(/\/\/.*$/, '').replace(/^\s*\*.*$/, ''))
      .join('\n');

    const ioPatterns: Array<[string, RegExp]> = [
      ['node builtins', /['"]node:/],
      ['fetch', /\bfetch\s*\(/],
      ['WebSocket', /\bWebSocket\b/],
      ['XMLHttpRequest', /\bXMLHttpRequest\b/],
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
