/**
 * M2.4 — an in-memory import budget counter.
 *
 * Three independent budgets, counted separately: the bytes of the incoming
 * file, the actual uncompressed bytes produced while reading it, and the
 * number of entries. The future caller supplies all three limits explicitly,
 * before any untrusted input is touched. Nothing here reads an environment
 * variable, nothing here derives a limit from an archive, a manifest, a
 * header or a wire field, and nothing here claims to know what the panel's
 * configured defaults are. A declared total from an untrusted source is data
 * to be counted against a limit this class was constructed with — never a
 * limit this class will accept.
 *
 * The one operation that matters is {@link ImportBudget.charge}: validate the
 * increment, compare it against the limit, and only then account for it. The
 * caller is expected to charge *before* it writes, allocates or processes, so
 * that a rejected increment never becomes work that already happened. A
 * non-accounting preflight exists as {@link ImportBudget.canCharge} for
 * decisions that must be made before a reservation is taken; it is advisory,
 * because it cannot promise the later `charge` will still fit.
 *
 * What this deliberately is not — so it cannot be mistaken for a defence:
 *
 * - it is synchronous and in-memory only: no I/O, no disk reservation, no
 *   free-space check, no `statfs`;
 * - it counts integers the caller hands it. It does not read a stream, so it
 *   cannot tell the caller whether the number it charged is the number of
 *   bytes actually received;
 * - it does not validate paths, check archive entry types, or look at
 *   compression at all: no per-entry ratio, no aggregate ratio, no
 *   declared-vs-actual decompressed-length comparison. Those live in the
 *   reader that must do them, and this primitive has no reader;
 * - it does not bound memory on its own, does not rate-limit, does not
 *   survive a crash, does not coordinate between processes, and is not
 *   transactional — a later failure does not roll the counters back, because
 *   rolling them back would be wrong once bytes have been written;
 * - it keeps counters and nothing else. No buffers, no payloads, no paths.
 *
 * It is an accounting building block for a future portable/ZIP import to
 * share, and it is currently called by nothing: no route, service or runtime
 * path imports it. Being disconnected is the point of this increment.
 */

/** The three budgets, as a literal tuple, so a caller cannot invent a fourth. */
export const IMPORT_BUDGET_CATEGORIES = [
  'incomingBytes',
  'uncompressedBytes',
  'entries',
] as const;

export type ImportBudgetCategory = (typeof IMPORT_BUDGET_CATEGORIES)[number];

/** Caller-supplied limits. All three are required; each must be a safe integer ≥ 0. */
export interface ImportBudgetLimits {
  readonly incomingBytes: number;
  readonly uncompressedBytes: number;
  readonly entries: number;
}

/** Per-category state as returned by a snapshot. Read-only by type and by freeze. */
export interface ImportBudgetCategoryState {
  readonly used: number;
  readonly limit: number;
  readonly remaining: number;
}

export interface ImportBudgetSnapshot {
  readonly incomingBytes: ImportBudgetCategoryState;
  readonly uncompressedBytes: ImportBudgetCategoryState;
  readonly entries: ImportBudgetCategoryState;
}

/**
 * A limit or increment that is not a finite non-negative safe integer, or an
 * argument that is not one of the three known categories.
 *
 * The message is a fixed string chosen from a table: no caller-supplied value
 * is interpolated into it, so an error can never echo a path, a payload, a
 * header or anything else the caller passed in.
 */
export class ImportBudgetInvalidInputError extends Error {
  readonly code = 'import_budget_invalid_input' as const;

  /** Which argument was rejected. A fixed vocabulary, not a caller string. */
  readonly field: 'limit' | 'increment' | 'category';

  constructor(field: 'limit' | 'increment' | 'category') {
    super(IMPORT_BUDGET_INVALID_MESSAGES[field]);
    this.name = 'ImportBudgetInvalidInputError';
    this.field = field;
  }
}

/**
 * The increment would take a category past its limit.
 *
 * Reported rather than clamped: a truncated charge is a lie about how much
 * was consumed, and a silently accepted overflow is worse than either.
 */
export class ImportBudgetExceededError extends Error {
  readonly code = 'import_budget_exceeded' as const;

  /** Which budget refused. A fixed vocabulary, never a path or a payload. */
  readonly category: ImportBudgetCategory;

  constructor(category: ImportBudgetCategory) {
    super(`import budget exceeded for ${category}`);
    this.name = 'ImportBudgetExceededError';
    this.category = category;
  }
}

const IMPORT_BUDGET_INVALID_MESSAGES = {
  limit: 'import budget limit must be a finite non-negative safe integer',
  increment: 'import budget increment must be a finite non-negative safe integer',
  category: 'import budget category must be incomingBytes, uncompressedBytes or entries',
} as const;

/**
 * Throws unless `value` is a finite non-negative safe integer.
 *
 * `Number.isSafeInteger` is the whole check: it rejects NaN, ±Infinity, every
 * fraction, and anything at or beyond 2^53, so an increment can never push a
 * counter into a value JavaScript would silently round.
 */
function requireCount(value: unknown, field: 'limit' | 'increment'): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new ImportBudgetInvalidInputError(field);
  }
  return value;
}

function requireCategory(value: unknown): ImportBudgetCategory {
  if (value !== 'incomingBytes' && value !== 'uncompressedBytes' && value !== 'entries') {
    throw new ImportBudgetInvalidInputError('category');
  }
  return value;
}

export class ImportBudget {
  /** Frozen: a caller cannot widen a limit after the fact. */
  readonly #limits: Readonly<ImportBudgetLimits>;

  /**
   * One counter per category, mutated only by `charge`, and only after the
   * increment has passed both the type check and the limit comparison. Private
   * fields rather than public ones so there is no assignment that can skip a
   * check; snapshots return fresh frozen objects rather than this record.
   */
  readonly #used: Record<ImportBudgetCategory, number> = {
    incomingBytes: 0,
    uncompressedBytes: 0,
    entries: 0,
  };

  constructor(limits: ImportBudgetLimits) {
    if (limits === null || typeof limits !== 'object') {
      throw new ImportBudgetInvalidInputError('limit');
    }
    this.#limits = Object.freeze({
      incomingBytes: requireCount(limits.incomingBytes, 'limit'),
      uncompressedBytes: requireCount(limits.uncompressedBytes, 'limit'),
      entries: requireCount(limits.entries, 'limit'),
    });
  }

  /** The limits this instance was constructed with, frozen and never mutated. */
  get limits(): Readonly<ImportBudgetLimits> {
    return this.#limits;
  }

  /** Used, limit and remaining for all three categories, freshly frozen. */
  snapshot(): ImportBudgetSnapshot {
    const state = (category: ImportBudgetCategory): ImportBudgetCategoryState =>
      Object.freeze({
        used: this.#used[category],
        limit: this.#limits[category],
        remaining: this.#limits[category] - this.#used[category],
      });
    return Object.freeze({
      incomingBytes: state('incomingBytes'),
      uncompressedBytes: state('uncompressedBytes'),
      entries: state('entries'),
    });
  }

  /**
   * Would this increment fit? Throws the same errors `charge` would, and
   * accounts for nothing. Advisory: the answer is only true until something
   * else charges.
   */
  canCharge(category: ImportBudgetCategory, increment: number): void {
    this.#admit(category, increment, false);
  }

  /**
   * Check and account for `increment` in one synchronous step, so the caller
   * can charge before it writes/allocates/processes. Zero is a valid charge.
   *
   * @throws {ImportBudgetInvalidInputError} for a non-safe-integer increment
   * or an unknown category.
   * @throws {ImportBudgetExceededError} when the increment would exceed the
   * limit. Nothing is accounted for in either case: a rejected charge leaves
   * every counter exactly as it was, and charging one category never moves
   * another.
   */
  charge(category: ImportBudgetCategory, increment: number): void {
    this.#admit(category, increment, true);
  }

  #admit(category: ImportBudgetCategory, increment: number, apply: boolean): void {
    const key = requireCategory(category);
    const amount = requireCount(increment, 'increment');
    const used = this.#used[key];
    const limit = this.#limits[key];

    // Subtract before adding. `used + amount` could overflow a safe integer
    // for values this large; `amount > limit - used` cannot, because both
    // operands are safe integers and their difference is one too. The
    // comparison is strict, so landing exactly on the limit is accepted and
    // one unit past it is refused — no clamping, no rounding, no saturation.
    if (amount > limit - used) throw new ImportBudgetExceededError(key);

    // Unreachable above means `used + amount <= limit <= 2^53 - 1`, so the
    // sum is an exact safe integer and the counter can never lose precision.
    if (apply) this.#used[key] = used + amount;
  }
}
