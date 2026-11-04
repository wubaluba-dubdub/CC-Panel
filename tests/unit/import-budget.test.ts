import { describe, it, expect } from 'vitest';
import {
  IMPORT_BUDGET_CATEGORIES,
  ImportBudget,
  ImportBudgetExceededError,
  ImportBudgetInvalidInputError,
} from '../../src/server/utils/import-budget.js';
import type { ImportBudgetCategory, ImportBudgetLimits } from '../../src/server/utils/import-budget.js';

/**
 * M2.4 prompt 4 — the disconnected import budget counter.
 *
 * Only synthetic integers are used. Nothing in this file opens a file, builds
 * an archive, or asserts that any configured policy is active: the caps below
 * are test inputs chosen to mirror the numbers docs/PORTABILITY.md §7.2
 * discusses, and passing them is not a claim that the panel enforces them.
 *
 * Three properties are asserted everywhere rather than once at the end:
 *
 * - **Which error.** Every rejection checks the error class, its `code`, and
 *   the specific `field` or `category`, because "it threw" does not
 *   distinguish a bad increment from a bad limit or an unknown category.
 * - **Nothing moved.** Every rejection is followed by a snapshot comparison,
 *   so an implementation that accounted first and threw second fails here.
 * - **Message hygiene.** Rejections carry fixed strings; the marker test
 *   below feeds a path-shaped secret through a wrong-typed argument and
 *   asserts it never reaches the message.
 */

const CAPS: ImportBudgetLimits = { incomingBytes: 100, uncompressedBytes: 200, entries: 10 };

const ZERO = { incomingBytes: 0, uncompressedBytes: 0, entries: 0 } as const;

type Field = 'limit' | 'increment' | 'category';

function usedOf(budget: ImportBudget): Record<ImportBudgetCategory, number> {
  const s = budget.snapshot();
  return { incomingBytes: s.incomingBytes.used, uncompressedBytes: s.uncompressedBytes.used, entries: s.entries.used };
}

function expectRejected(
  fn: () => void,
  expected: ImportBudgetInvalidInputError | ImportBudgetExceededError,
  label?: string,
): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught, label).toBeInstanceOf(expected.constructor);
  const error = caught as Error & { code?: string };
  expect(error.code, label).toBe(expected.code);
  expect(error.name, label).toBe(expected.name);
  expect(error.message, label).toBe(expected.message);
}

function expectInvalid(fn: () => void, field: Field, label?: string): void {
  expectRejected(fn, new ImportBudgetInvalidInputError(field), label);
}

function expectExceeded(fn: () => void, category: ImportBudgetCategory, label?: string): void {
  expectRejected(fn, new ImportBudgetExceededError(category), label);
}

describe('M2.4-P4 — bounded import budget counter', () => {
  it('tracks incoming bytes, uncompressed bytes and entries independently', () => {
    const budget = new ImportBudget(CAPS);

    budget.charge('incomingBytes', 40);
    budget.charge('incomingBytes', 10);
    budget.charge('uncompressedBytes', 150);
    budget.charge('entries', 3);

    const s = budget.snapshot();
    expect(s.incomingBytes).toEqual({ used: 50, limit: 100, remaining: 50 });
    expect(s.uncompressedBytes).toEqual({ used: 150, limit: 200, remaining: 50 });
    expect(s.entries).toEqual({ used: 3, limit: 10, remaining: 7 });
  });

  it('starts every counter at zero, and a zero increment is a valid charge', () => {
    const budget = new ImportBudget(CAPS);
    expect(budget.snapshot()).toEqual({
      incomingBytes: { used: 0, limit: 100, remaining: 100 },
      uncompressedBytes: { used: 0, limit: 200, remaining: 200 },
      entries: { used: 0, limit: 10, remaining: 10 },
    });

    for (const category of IMPORT_BUDGET_CATEGORIES) {
      budget.charge(category, 0);
      expect(budget.snapshot()[category].used).toBe(0);
      expect(budget.canCharge(category, 0)).toBeUndefined();
    }
    expect(budget.snapshot()).toEqual({
      incomingBytes: { used: 0, limit: 100, remaining: 100 },
      uncompressedBytes: { used: 0, limit: 200, remaining: 200 },
      entries: { used: 0, limit: 10, remaining: 10 },
    });
  });

  it('a snapshot reports used, limit and remaining without exposing internals', () => {
    const budget = new ImportBudget(CAPS);
    budget.charge('entries', 4);

    const s = budget.snapshot();
    expect(Object.keys(s).sort()).toEqual(['entries', 'incomingBytes', 'uncompressedBytes']);
    expect(Object.keys(s.entries).sort()).toEqual(['limit', 'remaining', 'used']);
    expect(Object.isFrozen(s)).toBe(true);
    expect(Object.isFrozen(s.entries)).toBe(true);
    expect(Object.isFrozen(s.incomingBytes)).toBe(true);
    expect(Object.isFrozen(s.uncompressedBytes)).toBe(true);
  });

  describe('limits: exact accepted, one above refused, zero limit', () => {
    it('accepts a charge landing exactly on the limit, refuses one unit more', () => {
      const budget = new ImportBudget(CAPS);

      budget.charge('incomingBytes', 100);
      expect(budget.snapshot().incomingBytes).toEqual({ used: 100, limit: 100, remaining: 0 });
      expectExceeded(() => budget.charge('incomingBytes', 1), 'incomingBytes');

      budget.charge('uncompressedBytes', 200);
      expect(budget.snapshot().uncompressedBytes).toEqual({ used: 200, limit: 200, remaining: 0 });
      expectExceeded(() => budget.charge('uncompressedBytes', 1), 'uncompressedBytes');

      budget.charge('entries', 10);
      expect(budget.snapshot().entries).toEqual({ used: 10, limit: 10, remaining: 0 });
      expectExceeded(() => budget.charge('entries', 1), 'entries');

      // The refused charges accounted for nothing.
      expect(usedOf(budget)).toEqual({ incomingBytes: 100, uncompressedBytes: 200, entries: 10 });
    });

    it('refuses an increment larger than the remaining room, not just one unit', () => {
      const budget = new ImportBudget(CAPS);
      budget.charge('entries', 9);
      expectExceeded(() => budget.charge('entries', 2), 'entries');
      expect(budget.snapshot().entries.used).toBe(9);
    });

    it('a zero limit accepts zero and refuses one', () => {
      const budget = new ImportBudget({ incomingBytes: 0, uncompressedBytes: 0, entries: 0 });

      expect(budget.canCharge('incomingBytes', 0)).toBeUndefined();
      budget.charge('incomingBytes', 0);
      expectExceeded(() => budget.charge('incomingBytes', 1), 'incomingBytes');

      budget.charge('uncompressedBytes', 0);
      expectExceeded(() => budget.charge('uncompressedBytes', 1), 'uncompressedBytes');

      budget.charge('entries', 0);
      expectExceeded(() => budget.charge('entries', 1), 'entries');

      expect(usedOf(budget)).toEqual(ZERO);
    });

    it('canCharge refuses without accounting, exactly as charge does', () => {
      const budget = new ImportBudget(CAPS);
      expectInvalid(() => budget.canCharge('entries', 1.5), 'increment');
      expectExceeded(() => budget.canCharge('entries', 11), 'entries');
      expect(usedOf(budget)).toEqual(ZERO);

      budget.charge('entries', 5);
      budget.canCharge('entries', 5);
      expect(budget.snapshot().entries.used).toBe(5);
      expectExceeded(() => budget.canCharge('entries', 6), 'entries');
      expect(budget.snapshot().entries.used).toBe(5);
    });
  });

  describe('rejected operations change nothing', () => {
    it('a refused increment leaves every counter exactly where it was', () => {
      const budget = new ImportBudget(CAPS);
      budget.charge('incomingBytes', 7);
      budget.charge('uncompressedBytes', 8);
      budget.charge('entries', 9);
      const before = budget.snapshot();

      expectExceeded(() => budget.charge('incomingBytes', 94), 'incomingBytes');
      expectExceeded(() => budget.charge('uncompressedBytes', 193), 'uncompressedBytes');
      expectExceeded(() => budget.charge('entries', 2), 'entries');
      expectInvalid(() => budget.charge('entries', -1), 'increment');
      expectInvalid(() => budget.charge('entries', 1.5), 'increment');
      expectInvalid(() => budget.charge('nonsense' as ImportBudgetCategory, 1), 'category');

      expect(budget.snapshot()).toEqual(before);
    });

    it('charging one category never moves another', () => {
      const budget = new ImportBudget(CAPS);
      const before = usedOf(budget);

      budget.charge('incomingBytes', 30);
      expect(usedOf(budget)).toEqual({ ...before, incomingBytes: 30 });

      budget.charge('uncompressedBytes', 60);
      expect(usedOf(budget)).toEqual({ ...before, incomingBytes: 30, uncompressedBytes: 60 });

      budget.charge('entries', 4);
      expect(usedOf(budget)).toEqual({ incomingBytes: 30, uncompressedBytes: 60, entries: 4 });

      expectExceeded(() => budget.charge('entries', 7), 'entries');
      expect(usedOf(budget)).toEqual({ incomingBytes: 30, uncompressedBytes: 60, entries: 4 });
    });
  });

  describe('invalid limits and increments', () => {
    const BAD: Array<[string, unknown]> = [
      ['negative', -1],
      ['fractional', 1.5],
      ['NaN', Number.NaN],
      ['Infinity', Number.POSITIVE_INFINITY],
      ['-Infinity', Number.NEGATIVE_INFINITY],
      ['above MAX_SAFE_INTEGER', Number.MAX_SAFE_INTEGER + 1],
      ['2^53 exactly', 2 ** 53],
      ['MAX_VALUE (finite, not an integer)', Number.MAX_VALUE],
      ['numeric string', '64'],
      ['undefined', undefined],
      ['null', null],
      ['boolean', true],
      ['array', [64]],
      ['object', { length: 64 }],
      ['bigint', BigInt(64)],
    ];

    it('rejects every bad increment, without accounting for it', () => {
      const budget = new ImportBudget(CAPS);
      budget.charge('entries', 1);
      const before = budget.snapshot();

      for (const [label, bad] of BAD) {
        expectInvalid(() => budget.charge('entries', bad as number), 'increment', label);
        expectInvalid(() => budget.charge(bad as ImportBudgetCategory, 1), 'category', label);
        expect(budget.snapshot(), label).toEqual(before);
      }
      expect(budget.snapshot()).toEqual(before);
    });

    it('rejects every bad limit, in all three positions', () => {
      for (const [label, bad] of BAD) {
        expectInvalid(() => new ImportBudget({ ...CAPS, incomingBytes: bad as number }), 'limit', label);
        expectInvalid(() => new ImportBudget({ ...CAPS, uncompressedBytes: bad as number }), 'limit', label);
        expectInvalid(() => new ImportBudget({ ...CAPS, entries: bad as number }), 'limit', label);
      }

      // Missing, wrongly-typed or absent containers are invalid input too.
      expectInvalid(() => new ImportBudget({ incomingBytes: 1, uncompressedBytes: 1 } as ImportBudgetLimits), 'limit');
      expectInvalid(() => new ImportBudget(undefined as unknown as ImportBudgetLimits), 'limit');
      expectInvalid(() => new ImportBudget(null as unknown as ImportBudgetLimits), 'limit');
      expectInvalid(() => new ImportBudget('100' as unknown as ImportBudgetLimits), 'limit');
      expectInvalid(() => new ImportBudget(64 as unknown as ImportBudgetLimits), 'limit');
    });

    it('a construction failure leaves nothing behind to inspect', () => {
      expect(() => new ImportBudget({ ...CAPS, entries: -1 })).toThrow(ImportBudgetInvalidInputError);
      expect(() => new ImportBudget({ ...CAPS, entries: 1.5 })).toThrow('finite non-negative safe integer');
    });

    it('never echoes a caller-supplied value into the message', () => {
      const marker = '/srv/panel/data/secret.env';
      let caught: unknown;
      try {
        new ImportBudget({ incomingBytes: 1, uncompressedBytes: 1, entries: marker } as unknown as ImportBudgetLimits);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ImportBudgetInvalidInputError);
      expect((caught as Error).message).not.toContain('secret');
      expect((caught as Error).message).not.toContain('/srv/');

      let second: unknown;
      try {
        new ImportBudget(CAPS).charge(marker as unknown as ImportBudgetCategory, 1);
      } catch (error) {
        second = error;
      }
      expect(second).toBeInstanceOf(ImportBudgetInvalidInputError);
      expect((second as Error).message).not.toContain('secret');
      expect((second as Error).message).not.toContain('/srv/');
    });

    it('names only the fixed vocabulary on the error objects', () => {
      expectInvalid(() => new ImportBudget({ ...CAPS, entries: 'ten' } as unknown as ImportBudgetLimits), 'limit');
      expect(new ImportBudgetInvalidInputError('increment').code).toBe('import_budget_invalid_input');
      expect(new ImportBudgetExceededError('entries').code).toBe('import_budget_exceeded');
      expect(new ImportBudgetExceededError('entries').category).toBe('entries');
      expect(new ImportBudgetExceededError('entries').message).toBe('import budget exceeded for entries');
    });
  });

  describe('overflow safety near Number.MAX_SAFE_INTEGER', () => {
    const MAX = Number.MAX_SAFE_INTEGER;
    const NEAR_MAX: ImportBudgetLimits = { incomingBytes: MAX, uncompressedBytes: MAX, entries: MAX };

    it('charges up to the exact maximum and refuses one unit past it', () => {
      const budget = new ImportBudget(NEAR_MAX);

      budget.charge('incomingBytes', MAX - 1);
      expect(budget.snapshot().incomingBytes.used).toBe(MAX - 1);
      expect(Number.isSafeInteger(budget.snapshot().incomingBytes.used)).toBe(true);

      budget.charge('incomingBytes', 1);
      expect(budget.snapshot().incomingBytes.used).toBe(MAX);
      expect(Number.isSafeInteger(budget.snapshot().incomingBytes.used)).toBe(true);

      expectExceeded(() => budget.charge('incomingBytes', 1), 'incomingBytes');
      expect(budget.snapshot().incomingBytes.used).toBe(MAX);

      // An increment at or past 2^53 is an invalid input, never an overflow
      // that JavaScript would silently round into a smaller number.
      expectInvalid(() => budget.charge('incomingBytes', MAX + 1), 'increment');
      expectInvalid(() => budget.charge('incomingBytes', 2 ** 53), 'increment');
      expect(budget.snapshot().incomingBytes.used).toBe(MAX);
    });

    it('the comparison subtracts before it adds, so no sum is ever computed unsafely', () => {
      const budget = new ImportBudget({ incomingBytes: MAX, uncompressedBytes: 0, entries: 0 });

      // Both operands of `limit - used` stay safe integers; `used + amount`
      // is only ever evaluated when the result is provably within the limit.
      budget.charge('incomingBytes', MAX - 2);
      budget.charge('incomingBytes', 2);
      expect(budget.snapshot().incomingBytes).toEqual({ used: MAX, limit: MAX, remaining: 0 });

      expectExceeded(() => budget.charge('incomingBytes', MAX), 'incomingBytes');
      expect(usedOf(budget)).toEqual({ incomingBytes: MAX, uncompressedBytes: 0, entries: 0 });
      for (const category of IMPORT_BUDGET_CATEGORIES) {
        expect(Number.isSafeInteger(budget.snapshot()[category].used)).toBe(true);
        expect(Number.isSafeInteger(budget.snapshot()[category].remaining)).toBe(true);
      }
    });

    it('refuses a limit above MAX_SAFE_INTEGER rather than accepting an unsafe one', () => {
      expectInvalid(() => new ImportBudget({ ...NEAR_MAX, entries: MAX + 1 }), 'limit');
      expectInvalid(() => new ImportBudget({ ...NEAR_MAX, entries: 2 ** 53 }), 'limit');
    });
  });

  describe('documented example caps (test inputs, not policy)', () => {
    // docs/PORTABILITY.md §7.2 discusses 2 GiB of incoming file, 4 GiB of
    // uncompressed data and 100 000 entries. These values are used here as
    // caller-supplied example caps only: nothing in this test file installs,
    // reads or asserts a configured default anywhere in the panel.
    const TWO_GIB = 2 * 1024 ** 3;
    const FOUR_GIB = 4 * 1024 ** 3;
    const ENTRY_CAP = 100_000;

    const example = () => new ImportBudget({ incomingBytes: TWO_GIB, uncompressedBytes: FOUR_GIB, entries: ENTRY_CAP });

    it('accepts exactly the example caps and refuses one unit above', () => {
      const budget = example();

      budget.charge('incomingBytes', TWO_GIB);
      expect(budget.snapshot().incomingBytes).toEqual({ used: TWO_GIB, limit: TWO_GIB, remaining: 0 });
      expectExceeded(() => budget.charge('incomingBytes', 1), 'incomingBytes');

      budget.charge('uncompressedBytes', FOUR_GIB);
      expect(budget.snapshot().uncompressedBytes).toEqual({ used: FOUR_GIB, limit: FOUR_GIB, remaining: 0 });
      expectExceeded(() => budget.charge('uncompressedBytes', 1), 'uncompressedBytes');

      budget.charge('entries', ENTRY_CAP - 1);
      budget.charge('entries', 1);
      expect(budget.snapshot().entries).toEqual({ used: ENTRY_CAP, limit: ENTRY_CAP, remaining: 0 });
      expectExceeded(() => budget.charge('entries', 1), 'entries');
    });

    it('counts the increments actually supplied, over many of them', () => {
      const budget = example();
      let counted = 0;
      for (let i = 0; i < 1_000; i += 1) {
        budget.charge('entries', 100);
        counted += 100;
      }
      expect(budget.snapshot().entries.used).toBe(counted);
      expect(counted).toBe(ENTRY_CAP);
      expectExceeded(() => budget.charge('entries', 1), 'entries');
      expect(budget.snapshot().entries.used).toBe(counted);
    });
  });

  describe('the limits are the caller\'s and cannot be re-pointed', () => {
    it('exposes exactly this API and no setter for a declared total', () => {
      expect(Object.getOwnPropertyNames(ImportBudget.prototype).sort()).toEqual([
        'canCharge',
        'charge',
        'constructor',
        'limits',
        'snapshot',
      ]);
      expect(IMPORT_BUDGET_CATEGORIES).toEqual(['incomingBytes', 'uncompressedBytes', 'entries']);
    });

    it('the limits object is frozen and unchanged by charging', () => {
      const budget = new ImportBudget(CAPS);
      expect(Object.isFrozen(budget.limits)).toBe(true);
      expect(budget.limits).toEqual(CAPS);

      try {
        (budget.limits as unknown as { entries: number }).entries = 1_000_000;
      } catch {
        // Expected: a frozen object refuses the write.
      }
      expect(budget.limits.entries).toBe(CAPS.entries);
      expect(budget.snapshot().entries.limit).toBe(CAPS.entries);
      expectExceeded(() => budget.charge('entries', 11), 'entries');
    });

    it('a later declared total cannot move a limit that is already fixed', () => {
      const budget = new ImportBudget(CAPS);
      budget.charge('entries', 10);
      // The shape of an untrusted claim arriving later: it has nowhere to go.
      // There is no method that accepts it; only real increments change `used`.
      const declared = { entries: 5_000_000 };
      expect(Object.keys(declared)).not.toContain('limit');
      expect(budget.snapshot().entries.limit).toBe(10);
      expect(budget.snapshot().entries.used).toBe(10);
      expectExceeded(() => budget.charge('entries', declared.entries), 'entries');
      expect(budget.snapshot().entries.used).toBe(10);
    });

    it('mutating a snapshot cannot reach the counters', () => {
      const budget = new ImportBudget(CAPS);
      budget.charge('incomingBytes', 10);
      const before = budget.snapshot();

      try {
        (before.incomingBytes as unknown as { used: number }).used = 999;
        (before as unknown as Record<string, unknown>).entries = { used: 999, limit: 999, remaining: 0 };
        delete (before as unknown as Record<string, unknown>).uncompressedBytes;
      } catch {
        // Expected: every snapshot is frozen.
      }

      expect(Object.isFrozen(before)).toBe(true);
      expect(budget.snapshot()).toEqual(before);
      expect(budget.snapshot().incomingBytes.used).toBe(10);
      expect(budget.snapshot().entries.used).toBe(0);
      expectExceeded(() => budget.charge('incomingBytes', 91), 'incomingBytes');
    });

    it('each snapshot is a fresh object, so an old one cannot alias the next', () => {
      const budget = new ImportBudget(CAPS);
      const first = budget.snapshot();
      budget.charge('entries', 3);
      const second = budget.snapshot();

      expect(first).not.toBe(second);
      expect(first.entries).not.toBe(second.entries);
      expect(first.entries.used).toBe(0);
      expect(second.entries.used).toBe(3);
    });
  });
});
