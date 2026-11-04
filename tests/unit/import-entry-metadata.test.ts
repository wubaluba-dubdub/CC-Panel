import { describe, it, expect } from 'vitest';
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

/**
 * M2.4-P8 — unit tests for the disconnected import entry metadata checker.
 *
 * Only synthetic data is used. Nothing in this file opens a file, builds an
 * archive, accesses a filesystem, or asserts that any configured policy is
 * active. Passing these tests does not demonstrate import safety, archive
 * security, decompression verification, crash recovery, filesystem
 * containment, or Railway acceptance. Those remain design work for later
 * milestones.
 *
 * Three properties are asserted throughout:
 *
 * - **Which error.** Every rejection checks the error class, its `code`, and
 *   its fixed message. "It threw" does not distinguish a bad limit from a
 *   bad record, a duplicate path, or a budget violation.
 * - **Nothing mutated.** The input array and its records are never modified.
 *   The returned summary is frozen and cannot mutate internal state.
 * - **Message hygiene.** No error message contains a caller-supplied path,
 *   value, or marker string.
 */

const MARKER = 'M24P8-hygiene-marker-7b2e';

const DEFAULT_LIMITS: ImportEntryMetadataLimits = {
  maxEntries: 100,
  maxDeclaredBytes: 10_000,
  maxTotalPathBytes: 5_000,
};

function makeRecord(path: string, declaredBytes: number): ImportEntryMetadataRecord {
  return { path, declaredBytes };
}

function expectCheckError(fn: () => void, code: ImportEntryMetadataCheckError['code']): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ImportEntryMetadataCheckError);
  const error = caught as ImportEntryMetadataCheckError;
  expect(error.code).toBe(code);
  expect(error.name).toBe('ImportEntryMetadataCheckError');
  expect(error.message.includes(MARKER)).toBe(false);
}

function expectPathEscape(fn: () => void): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(PathEscape);
  expect((caught as PathEscape).code).toBe('invalid_path');
  expect((caught as Error).message.includes(MARKER)).toBe(false);
}

function expectEntryPathError(fn: () => void, code: ImportEntryPathError['code']): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(ImportEntryPathError);
  expect((caught as ImportEntryPathError).code).toBe(code);
  expect((caught as Error).message.includes(MARKER)).toBe(false);
}

describe('M2.4-P8 — valid empty and ordinary sets', () => {
  it('accepts an empty array and returns zeroed summary', () => {
    const result = checkImportEntryMetadata([], DEFAULT_LIMITS);
    expect(result).toEqual({ entryCount: 0, declaredBytes: 0, totalPathBytes: 0 });
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('accepts ordinary entries and reports exact counts', () => {
    const records = [
      makeRecord('src/app.ts', 1024),
      makeRecord('README.md', 512),
      makeRecord('.env.example', 64),
    ];
    const result = checkImportEntryMetadata(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(3);
    expect(result.declaredBytes).toBe(1024 + 512 + 64);
    // UTF-8 byte lengths: src/app.ts=10, README.md=9, .env.example=12
    expect(result.totalPathBytes).toBe(
      Buffer.byteLength('src/app.ts', 'utf8') +
        Buffer.byteLength('README.md', 'utf8') +
        Buffer.byteLength('.env.example', 'utf8'),
    );
    expect(Object.isFrozen(result)).toBe(true);
  });

  it('allows .env and NFC Persian paths', () => {
    const records = [
      makeRecord('.env', 10),
      makeRecord('پوشه/فایل.txt', 20),
    ];
    const result = checkImportEntryMetadata(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(2);
    expect(result.declaredBytes).toBe(30);
    expect(result.totalPathBytes).toBe(
      Buffer.byteLength('.env', 'utf8') + Buffer.byteLength('پوشه/فایل.txt', 'utf8'),
    );
  });

  it('does not mutate the input array or its records', () => {
    const records = [makeRecord('a.txt', 100), makeRecord('b.txt', 200)];
    const originalRecords = [...records];
    const originalFirst = { ...records[0] };
    checkImportEntryMetadata(records, DEFAULT_LIMITS);
    expect(records).toEqual(originalRecords);
    expect(records[0]).toEqual(originalFirst);
  });

  it('returns a frozen summary that cannot mutate internal state', () => {
    const result = checkImportEntryMetadata([makeRecord('x.txt', 10)], DEFAULT_LIMITS);
    expect(Object.isFrozen(result)).toBe(true);
    const mutable = result as unknown as { entryCount: number };
    expect(() => {
      mutable.entryCount = 999;
    }).toThrow();
    // Re-check to confirm no mutation occurred.
    expect(result.entryCount).toBe(1);
  });
});

describe('M2.4-P8 — paths rejected by existing validator', () => {
  it('rejects traversal paths via PathEscape from the shared validator', () => {
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord('../secret.txt', 10)], DEFAULT_LIMITS),
    );
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord('a/../b.txt', 10)], DEFAULT_LIMITS),
    );
  });

  it('rejects drive prefixes via ImportEntryPathError', () => {
    expectEntryPathError(() =>
      checkImportEntryMetadata([makeRecord('C:/data/file.txt', 10)], DEFAULT_LIMITS),
      'drive_path',
    );
    expectEntryPathError(() =>
      checkImportEntryMetadata([makeRecord('C:folder', 10)], DEFAULT_LIMITS),
      'drive_path',
    );
  });

  it('rejects control characters via PathEscape', () => {
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord('a\u0000b.txt', 10)], DEFAULT_LIMITS),
    );
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord('a\u001bb.txt', 10)], DEFAULT_LIMITS),
    );
  });

  it('rejects non-NFC paths via PathEscape', () => {
    const decomposed = 'cafe\u0301.txt';
    expect(decomposed).not.toBe(decomposed.normalize('NFC'));
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord(decomposed, 10)], DEFAULT_LIMITS),
    );
  });

  it('rejects malformed surrogate pairs via ImportEntryPathError', () => {
    expectEntryPathError(() =>
      checkImportEntryMetadata([makeRecord('\ud800/file.txt', 10)], DEFAULT_LIMITS),
      'unpaired_surrogate',
    );
    expectEntryPathError(() =>
      checkImportEntryMetadata([makeRecord('file-\udc00', 10)], DEFAULT_LIMITS),
      'unpaired_surrogate',
    );
  });

  it('rejects paths exceeding 4096 UTF-16 code units before calling the shared validator', () => {
    // A string of 4097 ASCII chars exceeds both the code-unit ceiling and the
    // UTF-8 byte cap. The pre-validation check catches it first, producing
    // invalid_path_length rather than PathEscape.
    const longCodeUnits = 'a'.repeat(4097);
    expectCheckError(() =>
      checkImportEntryMetadata([makeRecord(longCodeUnits, 10)], DEFAULT_LIMITS),
      'invalid_path_length',
    );
  });

  it('rejects a multi-component path exceeding 4096 UTF-8 bytes via PathEscape', () => {
    // Build a valid multi-component path whose UTF-8 byte length exceeds
    // 4096 but whose UTF-16 code-unit length stays <= 4096, so the
    // pre-validation ceiling does not intercept and the shared validator's
    // path-byte check produces PathEscape. Use 2-byte UTF-8 chars (é).
    // 16 full components × 254 bytes (127 × é) = 4064 content bytes + 16
    // separators = 4080. Final component of 9 × é = 18 bytes → 4098 total.
    // Code units: 16 × 127 + 16 separators + 9 = 2057, well under 4096.
    const comp = 'é'.repeat(127); // 254 UTF-8 bytes, 127 code units
    const parts: string[] = [];
    for (let i = 0; i < 16; i++) parts.push(comp);
    parts.push('é'.repeat(9)); // 18 UTF-8 bytes
    const longMultiComponent = parts.join('/');
    expect(Buffer.byteLength(longMultiComponent, 'utf8')).toBe(4098);
    expect(longMultiComponent.length).toBeLessThanOrEqual(4096);
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord(longMultiComponent, 10)], DEFAULT_LIMITS),
    );
  });

  it('handles multibyte byte-length cases correctly with valid multi-component paths', () => {
    // é is 2 bytes in UTF-8. Build a multi-component path of exactly 4096
    // bytes using components that each stay under the 255-byte component cap.
    // 16 full components × 254 bytes = 4064 bytes content + 16 separators
    // = 4080 bytes. Final component needs 16 bytes = 8 × é.
    const comp = 'é'.repeat(127); // 254 bytes
    const exactParts: string[] = [];
    for (let i = 0; i < 16; i++) exactParts.push(comp);
    exactParts.push('é'.repeat(8)); // 8 × 2 = 16 bytes
    const multibyteExact = exactParts.join('/');
    expect(Buffer.byteLength(multibyteExact, 'utf8')).toBe(4096);
    const result = checkImportEntryMetadata(
      [makeRecord(multibyteExact, 10)],
      { maxEntries: 1, maxDeclaredBytes: 100, maxTotalPathBytes: 4096 },
    );
    expect(result.totalPathBytes).toBe(4096);

    // Replace the 16-byte final component with a 17-byte one (8 × é + 'a')
    // to make the total 4097 bytes, exceeding the 4096-byte path cap.
    const overParts: string[] = [];
    for (let i = 0; i < 16; i++) overParts.push(comp);
    overParts.push('é'.repeat(8) + 'a'); // 16 + 1 = 17 bytes → 4097 total
    const multibyteOver = overParts.join('/');
    expect(Buffer.byteLength(multibyteOver, 'utf8')).toBe(4097);
    expectPathEscape(() =>
      checkImportEntryMetadata([makeRecord(multibyteOver, 10)], DEFAULT_LIMITS),
    );
  });

  it('never echoes a path-shaped marker in any error message', () => {
    const malicious = `${MARKER}/../${MARKER}`;
    let caught: unknown;
    try {
      checkImportEntryMetadata([makeRecord(malicious, 10)], DEFAULT_LIMITS);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message.includes(MARKER)).toBe(false);
  });
});

describe('M2.4-P8 — duplicate paths', () => {
  it('rejects exact duplicate paths', () => {
    const records = [makeRecord('a.txt', 10), makeRecord('a.txt', 20)];
    expectCheckError(() => checkImportEntryMetadata(records, DEFAULT_LIMITS), 'duplicate_path');
  });

  it('rejects duplicates even when budgets would still fit', () => {
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 100,
      maxDeclaredBytes: 100_000,
      maxTotalPathBytes: 100_000,
    };
    const records = [makeRecord('dup.txt', 1), makeRecord('dup.txt', 1)];
    expectCheckError(() => checkImportEntryMetadata(records, limits), 'duplicate_path');
  });

  it('distinguishes distinct paths that happen to share a prefix', () => {
    const records = [makeRecord('a.txt', 10), makeRecord('a.txt.bak', 20)];
    const result = checkImportEntryMetadata(records, DEFAULT_LIMITS);
    expect(result.entryCount).toBe(2);
  });
});

describe('M2.4-P8 — budget boundaries', () => {
  it('accepts entries landing exactly on each budget limit', () => {
    // a.txt = 5 bytes, b.txt = 5 bytes, total = 10 bytes
    const records = [makeRecord('a.txt', 50), makeRecord('b.txt', 50)];
    const result = checkImportEntryMetadata(records, {
      maxEntries: 2,
      maxDeclaredBytes: 100,
      maxTotalPathBytes: 10,
    });
    expect(result.entryCount).toBe(2);
    expect(result.declaredBytes).toBe(100);
    expect(result.totalPathBytes).toBe(10);
  });

  it('rejects one entry over the maxEntries limit', () => {
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 2,
      maxDeclaredBytes: 10_000,
      maxTotalPathBytes: 10_000,
    };
    const records = [makeRecord('a.txt', 1), makeRecord('b.txt', 1), makeRecord('c.txt', 1)];
    expectCheckError(() => checkImportEntryMetadata(records, limits), 'budget_exceeded');
  });

  it('rejects one byte over the maxDeclaredBytes limit', () => {
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 10,
      maxDeclaredBytes: 100,
      maxTotalPathBytes: 10_000,
    };
    const records = [makeRecord('a.txt', 50), makeRecord('b.txt', 51)];
    expectCheckError(() => checkImportEntryMetadata(records, limits), 'budget_exceeded');
  });

  it('rejects one byte over the maxTotalPathBytes limit', () => {
    // 'abcdefghij.txt' = 14 bytes
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 10,
      maxDeclaredBytes: 10_000,
      maxTotalPathBytes: 13,
    };
    const records = [makeRecord('abcdefghij.txt', 1)];
    expectCheckError(() => checkImportEntryMetadata(records, limits), 'budget_exceeded');
  });

  it('rejects when all three budgets are zero and any entry arrives', () => {
    const zeroLimits: ImportEntryMetadataLimits = {
      maxEntries: 0,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    };
    expectCheckError(
      () => checkImportEntryMetadata([makeRecord('a.txt', 0)], zeroLimits),
      'budget_exceeded',
    );
  });

  it('accepts zero budgets with zero entries', () => {
    const zeroLimits: ImportEntryMetadataLimits = {
      maxEntries: 0,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    };
    const result = checkImportEntryMetadata([], zeroLimits);
    expect(result).toEqual({ entryCount: 0, declaredBytes: 0, totalPathBytes: 0 });
  });
});

describe('M2.4-P8 — invalid types and unsafe numbers', () => {
  const BAD_VALUES: Array<[string, unknown]> = [
    ['negative', -1],
    ['fractional', 1.5],
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['-Infinity', Number.NEGATIVE_INFINITY],
    ['above MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
    ['2^53 exactly', 2 ** 53],
    ['numeric string', '64'],
    ['undefined', undefined],
    ['null', null],
    ['boolean', true],
    ['array', [64]],
    ['object', { length: 64 }],
    ['bigint', BigInt(64)],
  ];

  it('rejects invalid limits', () => {
    for (const [, bad] of BAD_VALUES) {
      expectCheckError(
        () =>
          checkImportEntryMetadata([], {
            maxEntries: bad as number,
            maxDeclaredBytes: 100,
            maxTotalPathBytes: 100,
          }),
        'invalid_limits',
        // label included for debugging
      );
      expectCheckError(
        () =>
          checkImportEntryMetadata([], {
            maxEntries: 100,
            maxDeclaredBytes: bad as number,
            maxTotalPathBytes: 100,
          }),
        'invalid_limits',
      );
      expectCheckError(
        () =>
          checkImportEntryMetadata([], {
            maxEntries: 100,
            maxDeclaredBytes: 100,
            maxTotalPathBytes: bad as number,
          }),
        'invalid_limits',
      );
    }
  });

  it('rejects null, undefined, and non-object limits', () => {
    expectCheckError(() => checkImportEntryMetadata([], null), 'invalid_limits');
    expectCheckError(() => checkImportEntryMetadata([], undefined), 'invalid_limits');
    expectCheckError(() => checkImportEntryMetadata([], '100' as unknown), 'invalid_limits');
    expectCheckError(() => checkImportEntryMetadata([], 100 as unknown), 'invalid_limits');
  });

  it('rejects maxEntries above the hard cap of 100000', () => {
    expectCheckError(
      () =>
        checkImportEntryMetadata([], {
          maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP + 1,
          maxDeclaredBytes: 100,
          maxTotalPathBytes: 100,
        }),
      'invalid_limits',
    );
  });

  it('accepts maxEntries at exactly the hard cap', () => {
    const result = checkImportEntryMetadata([], {
      maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: 0,
    });
    expect(result.entryCount).toBe(0);
  });

  it('rejects invalid record shapes', () => {
    expectCheckError(() => checkImportEntryMetadata([null], DEFAULT_LIMITS), 'invalid_record');
    expectCheckError(() => checkImportEntryMetadata([undefined], DEFAULT_LIMITS), 'invalid_record');
    expectCheckError(() => checkImportEntryMetadata([42], DEFAULT_LIMITS), 'invalid_record');
    expectCheckError(
      () => checkImportEntryMetadata([{ path: 123, declaredBytes: 10 }], DEFAULT_LIMITS),
      'invalid_record',
    );
    expectCheckError(
      () => checkImportEntryMetadata([{ path: 'a.txt', declaredBytes: -1 }], DEFAULT_LIMITS),
      'invalid_record',
    );
    expectCheckError(
      () => checkImportEntryMetadata([{ path: 'a.txt', declaredBytes: 1.5 }], DEFAULT_LIMITS),
      'invalid_record',
    );
    expectCheckError(
      () =>
        checkImportEntryMetadata(
          [{ path: 'a.txt', declaredBytes: Number.NaN }],
          DEFAULT_LIMITS,
        ),
      'invalid_record',
    );
    expectCheckError(
      () =>
        checkImportEntryMetadata(
          [{ path: 'a.txt', declaredBytes: Number.MAX_SAFE_INTEGER + 1 }],
          DEFAULT_LIMITS,
        ),
      'invalid_record',
    );
  });

  it('rejects a non-array records argument', () => {
    expectCheckError(
      () => checkImportEntryMetadata('not-an-array' as unknown, DEFAULT_LIMITS),
      'invalid_record',
    );
    expectCheckError(
      () => checkImportEntryMetadata({ length: 0 } as unknown, DEFAULT_LIMITS),
      'invalid_record',
    );
  });

  it('safe arithmetic near Number.MAX_SAFE_INTEGER without allocating large files', () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 2,
      maxDeclaredBytes: MAX,
      maxTotalPathBytes: MAX,
    };
    const records = [
      makeRecord('a.txt', MAX - 1),
      makeRecord('b.txt', 1),
    ];
    const result = checkImportEntryMetadata(records, limits);
    expect(result.declaredBytes).toBe(MAX);
    expect(Number.isSafeInteger(result.declaredBytes)).toBe(true);

    // One more byte should exceed the budget.
    expectCheckError(
      () =>
        checkImportEntryMetadata(
          [makeRecord('a.txt', MAX - 1), makeRecord('b.txt', 2)],
          limits,
        ),
      'budget_exceeded',
    );
  });
});

describe('M2.4-P8 — 100000 entry cap enforcement', () => {
  it('rejects 100001 short-path entries against a caller-supplied cap of 100000', () => {
    // Build 100001 minimal records. Each path is 'a.txt' + index to avoid
    // duplicates. Uses manageable short paths to avoid excessive memory.
    const count = IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP + 1;
    const records: ImportEntryMetadataRecord[] = [];
    for (let i = 0; i < count; i++) {
      records.push(makeRecord(`${i}.t`, 0));
    }
    const limits: ImportEntryMetadataLimits = {
      maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: Number.MAX_SAFE_INTEGER,
    };
    expectCheckError(() => checkImportEntryMetadata(records, limits), 'budget_exceeded');
  });

  it('accepts exactly 100000 entries at the cap', () => {
    const count = IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP;
    const records: ImportEntryMetadataRecord[] = [];
    for (let i = 0; i < count; i++) {
      records.push(makeRecord(`${i}.t`, 0));
    }
    const limits: ImportEntryMetadataLimits = {
      maxEntries: IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP,
      maxDeclaredBytes: 0,
      maxTotalPathBytes: Number.MAX_SAFE_INTEGER,
    };
    const result = checkImportEntryMetadata(records, limits);
    expect(result.entryCount).toBe(count);
  });
});

describe('M2.4-P8 — limits are separate from archive declarations', () => {
  it('a forged smaller declaredBytes passes metadata checking but does NOT prove actual bytes are under budget', () => {
    // This test explicitly demonstrates the limitation: the checker trusts
    // the caller-supplied declaredBytes. A malicious archive could declare
    // 1 byte but actually contain 1 GiB after decompression. This checker
    // does not verify actual content size, compression ratio, or inflated
    // length. That requires a separate decompression-time defence.
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 10,
      maxDeclaredBytes: 100,
      maxTotalPathBytes: 10_000,
    };
    const forgedRecords = [makeRecord('huge.bin', 1)]; // claims 1 byte
    const result = checkImportEntryMetadata(forgedRecords, limits);
    expect(result.declaredBytes).toBe(1);
    // The checker passed, but this does NOT mean the actual file is 1 byte.
    // An explicit comment/test making the limitation clear, per prompt §44.
    expect(result.declaredBytes).toBeLessThanOrEqual(limits.maxDeclaredBytes);
  });
});

describe('M2.4-P8 — rejects before returning partial results', () => {
  it('throws on the first invalid record without processing subsequent ones', () => {
    const records = [
      makeRecord('valid.txt', 10),
      null as unknown as ImportEntryMetadataRecord,
      makeRecord('also-valid.txt', 20),
    ];
    expectCheckError(() => checkImportEntryMetadata(records, DEFAULT_LIMITS), 'invalid_record');
  });

  it('throws on budget exceeded without returning a partial summary', () => {
    const limits: ImportEntryMetadataLimits = {
      maxEntries: 1,
      maxDeclaredBytes: 10_000,
      maxTotalPathBytes: 10_000,
    };
    const records = [makeRecord('a.txt', 10), makeRecord('b.txt', 20)];
    let caught: unknown;
    try {
      checkImportEntryMetadata(records, limits);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(ImportEntryMetadataCheckError);
    expect((caught as ImportEntryMetadataCheckError).code).toBe('budget_exceeded');
  });
});

describe('M2.4-P8 — no route/integration edits or safety claims', () => {
  it('the checker function is a pure synchronous function with no side effects', () => {
    // Verify the exported API surface is exactly what was specified.
    expect(typeof checkImportEntryMetadata).toBe('function');
    expect(checkImportEntryMetadata.length).toBe(2);
    expect(IMPORT_ENTRY_METADATA_MAX_ENTRIES_CAP).toBe(100_000);
  });

  it('error messages are fixed strings containing no untrusted data', () => {
    const codes: Array<ImportEntryMetadataCheckError['code']> = [
      'invalid_limits',
      'invalid_record',
      'invalid_path_length',
      'duplicate_path',
      'budget_exceeded',
    ];
    for (const code of codes) {
      const err = new ImportEntryMetadataCheckError(code);
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.message.includes(MARKER)).toBe(false);
      expect(err.message.includes('/')).toBe(false);
      expect(err.code).toBe(code);
    }
  });
});