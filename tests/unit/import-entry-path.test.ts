import { describe, expect, it } from 'vitest';
import { PathEscape, validateRelativePath } from '../../src/server/utils/contain-path.js';
import {
  ImportEntryPathError,
  validateImportEntryPath,
} from '../../src/server/utils/import-entry-path.js';

/**
 * M2.4 prompt 5 — the disconnected import **entry-path** policy
 * (docs/PORTABILITY.md §7.1), as a pure string check.
 *
 * Nothing in this file opens, stats or writes anything, and no assertion here
 * is about the filesystem: passing these tests does not demonstrate path
 * containment, symlink safety, archive security, a safe restoration, or
 * Railway compatibility. Those need `resolveInProject` against a real root,
 * the archive reader, and the tests docs/PORTABILITY.md §12 still lists as
 * unwritten.
 *
 * Three properties are asserted everywhere rather than once at the end:
 *
 * - **Which error.** Shared-validator rules must surface as `PathEscape` with
 *   code `invalid_path` — that is the observable proof, without any mocking,
 *   that this helper calls `validateRelativePath` instead of reimplementing
 *   it. The import-specific rules surface as `ImportEntryPathError` with their
 *   own fixed code. "It threw" asserts neither.
 * - **Hygiene.** Every rejection checks that the message is one of the fixed
 *   strings and contains neither the input nor a marker planted in it. The
 *   marker is never printed or logged.
 * - **Nothing was rewritten.** Every acceptance asserts `parts.join('/')` is
 *   byte-for-byte the input, and a decomposed non-NFC spelling is refused
 *   rather than silently normalised into the accepted one.
 *
 * The only inputs are synthetic literals and generated fixtures: no path from
 * this machine, no `.env` content, no credentials, no real archive.
 */

/** The one marker hygiene is measured against. Never printed, never logged. */
const MARKER = 'M24P5-hygiene-marker-8f3a';

/** Fixed messages this module may produce — nothing else is ever legal. */
const FIXED_MESSAGES = new Set([
  'invalid path',
  'entry path must be a string',
  'entry path is empty',
  'entry path has a drive prefix',
  'entry path has an unpaired surrogate',
]);

/** Runs `fn` and returns what it threw, or `undefined` when it did not throw. */
function caught(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** Asserts the error is typed, its message is one of the fixed strings, and it is clean. */
function assertHygiene(err: unknown, expectedMessage: string, input: string): void {
  expect(err).toBeInstanceOf(Error);
  const error = err as Error;
  expect(FIXED_MESSAGES.has(error.message)).toBe(true);
  expect(error.message).toBe(expectedMessage);
  if (input.length > 0) expect(error.message.includes(input)).toBe(false);
  expect(error.message.includes(MARKER)).toBe(false);
  expect(String(error).includes(MARKER)).toBe(false);
}

/** A rejection that must come from the shared `validateRelativePath`. */
function expectSharedRejection(input: string): void {
  const err = caught(() => validateImportEntryPath(input));
  expect(err).toBeInstanceOf(PathEscape);
  expect((err as PathEscape).code).toBe('invalid_path');
  assertHygiene(err, 'invalid path', input);
}

/** A rejection that must come from this helper's own import-entry rules. */
function expectOwnRejection(
  input: string,
  code: 'empty_path' | 'drive_path' | 'unpaired_surrogate',
  message: string,
): void {
  const err = caught(() => validateImportEntryPath(input));
  expect(err).toBeInstanceOf(ImportEntryPathError);
  expect((err as ImportEntryPathError).code).toBe(code);
  assertHygiene(err, message, input);
}

/**
 * A path of exactly `target` UTF-8 bytes whose components each satisfy every
 * *other* documented rule: no leading or trailing space or dot, no separator
 * inside a component, NFC by construction, depth well under 64. Only the byte
 * count differs between the accepted and rejected fixtures built from it.
 */
function exactPath(target: number, unit = 'a'): string {
  const unitBytes = Buffer.byteLength(unit, 'utf8');
  // Enough components that each fits under 255 bytes, few enough to stay
  // under the 64-component depth rule.
  const count = Math.max(1, Math.ceil((target + 1) / 256));
  const budget = target - (count - 1); // the separators are paid for first
  const base = Math.floor(budget / count);
  let remainder = budget - base * count;
  const parts: string[] = [];
  for (let i = 0; i < count; i += 1) {
    let bytes = base + (i < remainder ? 1 : 0);
    const units = Math.floor(bytes / unitBytes);
    let part = unit.repeat(units);
    bytes -= units * unitBytes;
    if (bytes > 0) part += 'a'.repeat(bytes);
    parts.push(part);
  }
  return parts.join('/');
}

describe('accepted paths', () => {
  const accepted = [
    'file.txt',
    'src/server/utils/contain-path.ts',
    'nested/dir/with/many/components/file.bin',
    '.env',
    '.env.example',
    '.claude/settings.json',
    '.git/config',
    '.gitignore',
    'dir/.hidden',
    'پوشه/فایل.txt', // NFC Persian
    'دایرکتوری/تنها.txt',
    'café/naïve.txt',
    'space in name/file.txt', // interior spaces are legal
    'a..b', // dots inside a component are not the `..` rule
    'v1.2.3/notes', // a dot in the middle is not a trailing dot
  ];

  it.each(accepted)('accepts %s without rewriting it', (input) => {
    const parts = validateImportEntryPath(input);
    expect(Array.isArray(parts)).toBe(true);
    // The portable root-relative representation: '/' separators, byte-identical.
    expect(parts.join('/')).toBe(input);
    expect(parts.every((part) => part.length > 0)).toBe(true);
  });

  it('accepts the documented dotfile examples exactly as path strings', () => {
    for (const input of ['.env', '.env.example', '.claude/settings.json', '.git/config']) {
      expect(validateImportEntryPath(input).join('/')).toBe(input);
    }
  });

  it('accepts a valid surrogate pair: it is a lone surrogate that is refused', () => {
    const input = '😀/file.txt';
    expect(validateImportEntryPath(input).join('/')).toBe(input);
  });

  it('needs no component to exist: validation takes no root and no filesystem call', () => {
    // Weaker than an I/O trace, and stated as such: a path whose components
    // certainly do not exist validates identically to one that does.
    const input = 'definitely-not-a-real/dir/secret.txt';
    expect(validateImportEntryPath(input).join('/')).toBe(input);
  });
});

describe('rejected: rules shared with containment (PathEscape from validateRelativePath)', () => {
  const shared = [
    '/etc/cron.d/x', // absolute, Unix
    'C:\\Windows\\win.ini', // absolute, Windows — via the backslash rule
    'a\\b', // backslash anywhere
    'dir\\..\\..\\panel.db',
    '.', // exact `.` component
    '..',
    'a/./b',
    'a/../b',
    '../../data/panel.db',
    'a//b', // empty component, repeated separators
    'a/', // trailing separator = empty final component
    '/a//b',
    'a\u0000b', // NUL
    'a\u0001b', // C0
    'a\u001bb[2Jb', // C0 escape sequence
    'a\u007fb', // DEL
    'a\u0080b', // C1
    'a\u009fb', // C1
    ' leading.txt', // leading space
    'dir/ leading.txt',
    'trailing.txt ', // trailing space
    'dir/ ',
    'trailing.', // trailing dot
    'dir/trailing.',
    'cafe\u0301.txt', // decomposed, non-NFC
    'e\u0301/nfc.txt', // e + combining acute, which NFC would compose
    'a'.repeat(256), // component over 255 bytes
    exactPath(4097), // path over 4096 bytes
    Array.from({ length: 65 }, () => 'seg').join('/'), // depth over 64
  ];

  it.each(shared)('rejects %s with PathEscape invalid_path', (input) => {
    expectSharedRejection(input);
  });

  it('rejects a non-NFC input instead of normalising it', () => {
    const decomposed = 'cafe\u0301.txt';
    expect(decomposed).not.toBe(decomposed.normalize('NFC'));
    expect(caught(() => validateImportEntryPath(decomposed))).toBeInstanceOf(PathEscape);
    // The normalised spelling is a *different* input; nothing converted the first.
    const nfc = decomposed.normalize('NFC');
    expect(validateImportEntryPath(nfc).join('/')).toBe(nfc);
    expect(nfc).not.toBe(decomposed);
  });

  it('rejects a marker-bearing invalid input without echoing it', () => {
    const input = `${MARKER}/\u0000${MARKER}`;
    const err = caught(() => validateImportEntryPath(input));
    expect(err).toBeInstanceOf(PathEscape);
    assertHygiene(err, 'invalid path', input);
    expect((err as Error).message.includes(MARKER)).toBe(false);
  });
});

describe('rejected: import-entry-specific rules (ImportEntryPathError)', () => {
  it('rejects the empty path, which names no entry', () => {
    expectOwnRejection('', 'empty_path', 'entry path is empty');
  });

  it.each(['C:/Windows/System32', 'c:/data', 'D:/sub/dir'])(
    'rejects the drive-absolute path %s',
    (input) => {
      expectOwnRejection(input, 'drive_path', 'entry path has a drive prefix');
    },
  );

  it.each([
    'C:folder',
    'c:folder/file',
    'C:',
    'D:folder',
  ])(
    'rejects the drive-relative path %s',
    (input) => {
      expectOwnRejection(input, 'drive_path', 'entry path has a drive prefix');
    },
  );

  it('rejects the backslash spelling of a drive-absolute path via the shared backslash rule', () => {
    // Order matters and is asserted on purpose: the shared validator runs
    // first, so `C:\Windows` is its PathEscape, not this module's own error.
    expectSharedRejection('C:\\Windows');
    expect(caught(() => validateRelativePath('C:\\Windows'))).toBeInstanceOf(PathEscape);
  });

  it.each([
    ['a high surrogate alone', '\ud800'],
    ['a low surrogate alone', '\udc00'],
    ['an unpaired high surrogate inside a path', 'dir/\ud800/file.txt'],
    ['an unpaired low surrogate at the end', 'file-\udc00'],
  ])('rejects %s before any UTF-8 encoding', (_label, input) => {
    expectOwnRejection(input, 'unpaired_surrogate', 'entry path has an unpaired surrogate');
    // Not repaired to U+FFFD, not truncated: refused exactly as spelled.
    expect(input.includes('\ufffd')).toBe(false);
  });

  it('rejects invalid runtime types without echoing them', () => {
    const bad: unknown[] = [42, null, undefined, true, {}, [], 1.5];
    for (const value of bad) {
      const err = caught(() => validateImportEntryPath(value as unknown as string));
      expect(err).toBeInstanceOf(ImportEntryPathError);
      expect((err as ImportEntryPathError).code).toBe('invalid_type');
      const message = (err as Error).message;
      expect(FIXED_MESSAGES.has(message)).toBe(true);
      expect(message).toBe('entry path must be a string');
      const text = String(value);
      if (text.length > 0) expect(message.includes(text)).toBe(false);
      expect(message.includes(MARKER)).toBe(false);
    }
  });

  it('rejects a wrong-typed object carrying a marker without echoing it', () => {
    const value = { path: `${MARKER}/../../panel.db` };
    const err = caught(() => validateImportEntryPath(value as unknown as string));
    expect(err).toBeInstanceOf(ImportEntryPathError);
    expect((err as ImportEntryPathError).code).toBe('invalid_type');
    expect((err as Error).message).toBe('entry path must be a string');
    expect((err as Error).message.includes(MARKER)).toBe(false);
  });
});

describe('byte-length boundaries', () => {
  const component255 = 'a'.repeat(255);
  const component256 = 'a'.repeat(256);
  const path4096 = exactPath(4096);
  const path4097 = exactPath(4097);
  const multibyteComponent255 = `${'é'.repeat(127)}a`; // 127×2 + 1 = 255 bytes
  const multibyteComponent256 = 'é'.repeat(128); // 256 bytes
  const multibytePath4096 = exactPath(4096, 'é');
  const multibytePath4097 = exactPath(4097, 'é');

  const fixtures = [
    component255,
    component256,
    path4096,
    path4097,
    multibyteComponent255,
    multibyteComponent256,
    multibytePath4096,
    multibytePath4097,
  ];

  it('every length fixture satisfies every other documented component rule', () => {
    for (const fixture of fixtures) {
      expect(Buffer.byteLength(fixture, 'utf8')).toBeGreaterThan(0);
      expect(fixture).toBe(fixture.normalize('NFC'));
      expect(fixture.split('/').length).toBeLessThanOrEqual(64);
      for (const part of fixture.split('/')) {
        expect(part.length).toBeGreaterThan(0);
        expect(part.startsWith(' ')).toBe(false);
        expect(part.endsWith(' ')).toBe(false);
        expect(part.endsWith('.')).toBe(false);
        expect(part === '.' || part === '..').toBe(false);
        expect(/[\u0000-\u001f\u007f-\u009f]/.test(part)).toBe(false);
        expect(part.includes('\\')).toBe(false);
      }
    }
    expect(Buffer.byteLength(component255, 'utf8')).toBe(255);
    expect(Buffer.byteLength(component256, 'utf8')).toBe(256);
    expect(Buffer.byteLength(path4096, 'utf8')).toBe(4096);
    expect(Buffer.byteLength(path4097, 'utf8')).toBe(4097);
    expect(Buffer.byteLength(multibyteComponent255, 'utf8')).toBe(255);
    expect(Buffer.byteLength(multibyteComponent256, 'utf8')).toBe(256);
    expect(Buffer.byteLength(multibytePath4096, 'utf8')).toBe(4096);
    expect(Buffer.byteLength(multibytePath4097, 'utf8')).toBe(4097);
  });

  it.each([
    ['component of exactly 255 bytes', component255],
    ['path of exactly 4096 bytes', path4096],
    ['multibyte component of exactly 255 bytes', multibyteComponent255],
    ['multibyte path of exactly 4096 bytes', multibytePath4096],
  ])('accepts a %s at the boundary', (_label, input) => {
    const parts = validateImportEntryPath(input);
    expect(parts.join('/')).toBe(input);
  });

  it.each([
    ['component of 256 bytes', component256],
    ['path of 4097 bytes', path4097],
    ['multibyte component of 256 bytes', multibyteComponent256],
    ['multibyte path of 4097 bytes', multibytePath4097],
  ])('rejects a %s one byte over', (_label, input) => {
    expectSharedRejection(input);
  });
});

describe('reuse of the shared validator', () => {
  it('surfaces the shared validator’s own error type and code for shared rules', () => {
    // Not mocked, not stubbed: the actual PathEscape thrown by
    // validateRelativePath is what reaches the caller.
    expect(caught(() => validateImportEntryPath('a/../b'))).toBeInstanceOf(PathEscape);
    expect(caught(() => validateImportEntryPath('/etc/passwd'))).toBeInstanceOf(PathEscape);
    expect(caught(() => validateImportEntryPath('a\u0000b'))).toBeInstanceOf(PathEscape);
    expect(caught(() => validateImportEntryPath('cafe\u0301'))).toBeInstanceOf(PathEscape);
    expect(caught(() => validateImportEntryPath('trailing. '))).toBeInstanceOf(PathEscape);
  });

  it('agrees with validateRelativePath wherever their rules overlap', () => {
    const cases: Array<{ input: string; helperAccepts: boolean }> = [
      { input: 'a/b', helperAccepts: true },
      { input: '.env', helperAccepts: true },
      { input: '.git/config', helperAccepts: true },
      { input: '.env.example', helperAccepts: true },
      { input: 'café/naïve.txt', helperAccepts: true },
      { input: '/abs', helperAccepts: false },
      { input: 'a\\b', helperAccepts: false },
      { input: '..', helperAccepts: false },
      { input: '.', helperAccepts: false },
      { input: 'a/./b', helperAccepts: false },
      { input: 'a//b', helperAccepts: false },
      { input: 'a\u0000b', helperAccepts: false },
      { input: ' leading', helperAccepts: false },
      { input: 'trailing ', helperAccepts: false },
      { input: 'trailing.', helperAccepts: false },
      { input: 'cafe\u0301', helperAccepts: false },
      { input: 'a'.repeat(256), helperAccepts: false },
      { input: exactPath(4097), helperAccepts: false },
      // The rules the helper adds on top of the shared ones:
      { input: 'C:/data', helperAccepts: false },
      { input: 'C:folder', helperAccepts: false },
      { input: 'C:', helperAccepts: false },
      { input: 'c:folder/file', helperAccepts: false },
      { input: '', helperAccepts: false },
      { input: '\ud800', helperAccepts: false },
    ];

    for (const { input, helperAccepts } of cases) {
      const shared = caught(() => validateRelativePath(input));
      const helper = caught(() => validateImportEntryPath(input));
      expect(helper === undefined).toBe(helperAccepts);
      if (shared !== undefined) {
        // The shared validator refused it, and its own error came through untouched.
        expect(shared).toBeInstanceOf(PathEscape);
        expect(helper).toBeInstanceOf(PathEscape);
        expect((helper as PathEscape).code).toBe((shared as PathEscape).code);
      } else if (helper !== undefined) {
        // The shared validator accepted it; only a helper-specific rule may refuse it.
        expect(helper).toBeInstanceOf(ImportEntryPathError);
      }
    }
  });

  it('takes exactly one argument — a path string, never entry contents', () => {
    // Declared parameters: a single string. There is no second parameter for
    // contents, no options bag, and no root to hand it.
    expect(validateImportEntryPath.length).toBe(1);
    expect(validateImportEntryPath('only/a/path.txt')).toEqual(['only', 'a', 'path.txt']);
    // The result carries the components and nothing else — no bytes, no metadata.
    const parts = validateImportEntryPath('.env');
    expect(parts).toEqual(['.env']);
    expect(parts.every((part) => typeof part === 'string')).toBe(true);
    expect(MARKER).not.toBe(parts[0]);
  });
});

describe('the pre-existing validator is unchanged', () => {
  it('still accepts dotfiles, exactly as docs/FILES.md §2 documents', () => {
    expect(validateRelativePath('.env')).toEqual(['.env']);
    expect(validateRelativePath('.env.example')).toEqual(['.env.example']);
    expect(validateRelativePath('.claude/settings.json')).toEqual([
      '.claude',
      'settings.json',
    ]);
    expect(validateRelativePath('.git/config')).toEqual(['.git', 'config']);
    expect(validateRelativePath('')).toEqual([]);
  });

  it('still rejects what docs/FILES.md §2 lists, with the same code', () => {
    for (const input of ['../x', 'a/../b', '/abs', 'a\\b', 'a\u0000b', 'trailing.', ' leading']) {
      const err = caught(() => validateRelativePath(input));
      expect(err).toBeInstanceOf(PathEscape);
      expect((err as PathEscape).code).toBe('invalid_path');
      expect((err as Error).message).toBe('invalid path');
    }
  });

  it('is the function the helper delegates to: same rejection, same code', () => {
    const sharedOnly = ['../x', 'a/./b', 'dir\\..\\panel.db', 'trailing ', 'a'.repeat(256)];
    for (const input of sharedOnly) {
      expect(caught(() => validateRelativePath(input))).toBeInstanceOf(PathEscape);
      expect(caught(() => validateImportEntryPath(input))).toBeInstanceOf(PathEscape);
    }
  });
});