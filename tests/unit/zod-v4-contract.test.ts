/**
 * Zod v3.25.76 → v4.6.7 contract characterization (M2.3 P6c2k).
 *
 * Two halves, kept apart on purpose:
 *
 *  1. **Preservation fixtures.** Every row in these blocks was captured against the
 *     *installed* zod 3.25.76 before it was replaced, and asserts the application's
 *     contract, not the library's wording: which inputs are accepted, what they parse
 *     to, and which are refused. They passed on v3 and must pass on v4.
 *  2. **Version / security assertions.** Things that could only be true of the patched
 *     root — the runtime really being v4, no legacy entrypoint, and the one place v4 is
 *     deliberately stricter than v3 (safe integers), plus the bounded-collection
 *     refusals at the application's actual boundary.
 *
 * Error *messages* are deliberately not asserted except where the application supplies
 * the string itself (env's custom messages, `parseBody`'s fixed reason). Zod's own
 * wording moved from "Required" to "Invalid input: expected string, received undefined"
 * etc.; that is library-native text, it never reaches a client (see
 * `parseBody` + `app.ts`'s error handler), and pinning it would make a patch release a
 * breaking change.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { HttpError } from '../../src/server/plugins/auth.js';
import { MIN_PASSWORD_LENGTH } from '../../src/server/utils/weak-passwords.js';
import { loadEnv } from '../../src/server/env.js';
import {
  auditQuery,
  authCodeSchema,
  changePasswordBody,
  codeBody,
  fileMkdirBody,
  fileRenameBody,
  localeBody,
  loginBody,
  loginPasswordSchema,
  newPasswordSchema,
  parseBody,
  projectCreateBody,
  projectPatchBody,
  queueIdParams,
  secretRefBody,
  secretSetBody,
  sessionIdParams,
  stepUpBody,
  uploadCreateBody,
  uploadOffsetQuery,
  usernameSchema,
} from '../../src/server/utils/zod-schemas.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const require_ = createRequire(import.meta.url);
const A16 = 'abcdefghijklmnop';

/** Sorted `Object.keys` — used to pin "no field appeared, none disappeared". */
const keysOf = (o: object): string[] => Object.keys(o).sort();

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry)) out.push(full);
  }
  return out;
}

describe('the installed root is genuinely Zod 4', () => {
  it('resolves exactly one zod, at the reviewed 4.6.7 target', () => {
    const pkg = require_('zod/package.json') as { version: string };
    expect(pkg.version).toBe('4.6.7');
  });

  it('loads the v4 build, not a v3 compatibility entrypoint', () => {
    const entry = require_.resolve('zod');
    expect(entry.endsWith('/node_modules/zod/index.cjs')).toBe(true);
    expect(entry).not.toContain('/v3/');
    expect(entry).not.toContain('/lib/');
  });

  it('reports major 4 from the public z.core.version export', () => {
    // Public, documented API (zod.dev/v4/core) rather than a private field: this is the
    // runtime's own opinion of its version, so a 4.x package wrapping a v3 runtime
    // could not answer 4.6.7 here.
    expect(z.core.version).toEqual({ major: 4, minor: 6, patch: 7 });
  });

  it('exposes the v4-only API surface on the root export', () => {
    expect(typeof z.iso.datetime).toBe('function');
    expect(typeof z.file).toBe('function');
    // The v3 string-format method still exists on ZodString — kept because
    // `auditQuery.from/to` use it — so its presence is not evidence either way.
    expect(typeof z.string().datetime).toBe('function');
  });

  it('imports no legacy zod/v3 or zod/lib entrypoint anywhere in src or tests', () => {
    const offenders: string[] = [];
    for (const root of ['src', 'tests']) {
      for (const file of walk(join(ROOT, root))) {
        const text = readFileSync(file, 'utf8');
        if (/['"]zod\/(?:v3|lib)(?:\/|['"])/.test(text)) offenders.push(relative(ROOT, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('has exactly two production importers of zod, both authorized paths', () => {
    const importers = walk(join(ROOT, 'src'))
      .filter((f) => /from\s+['"]zod['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
      .sort();
    expect(importers).toEqual(['src/server/env.ts', 'src/server/utils/zod-schemas.ts']);
  });

  it('re-verifies the ten route consumers of the schema module', () => {
    const consumers = walk(join(ROOT, 'src'))
      .filter((f) => /from\s+['"][^'"]*zod-schemas\.js['"]/.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f))
      .sort();
    expect(consumers).toEqual([
      'src/server/routes/audit.ts',
      'src/server/routes/auth.ts',
      'src/server/routes/exports.ts',
      'src/server/routes/files.ts',
      'src/server/routes/notifications.ts',
      'src/server/routes/projects.ts',
      'src/server/routes/security.ts',
      'src/server/routes/sessions.ts',
      'src/server/routes/settings.ts',
      'src/server/routes/uploads.ts',
    ]);
  });
});

describe('preservation: scalar string bounds (captured on zod 3.25.76)', () => {
  it('accepts username at exactly 1 and 128 characters', () => {
    expect(usernameSchema.parse('a')).toBe('a');
    expect(usernameSchema.parse('a'.repeat(128))).toHaveLength(128);
  });

  it('refuses a blank, missing, null or non-string username', () => {
    for (const bad of ['', undefined, null, 123]) {
      expect(usernameSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('refuses one past the 128-character username ceiling', () => {
    expect(usernameSchema.safeParse('a'.repeat(129)).success).toBe(false);
  });

  it('keeps login passwords unbounded below and capped at 1024', () => {
    expect(loginPasswordSchema.parse('x')).toBe('x');
    expect(loginPasswordSchema.safeParse('').success).toBe(false);
    expect(loginPasswordSchema.safeParse('a'.repeat(1024)).success).toBe(true);
    expect(loginPasswordSchema.safeParse('a'.repeat(1025)).success).toBe(false);
  });

  it('applies MIN_PASSWORD_LENGTH to the *set* password only', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(12);
    expect(newPasswordSchema.safeParse('a'.repeat(11)).success).toBe(false);
    expect(newPasswordSchema.safeParse('a'.repeat(12)).success).toBe(true);
    // …and a 12-char cap check above it, so a megabyte never reaches argon2.
    expect(newPasswordSchema.safeParse('a'.repeat(1025)).success).toBe(false);
  });

  it('bounds the second-factor field at 1..64 without pinning it to six digits', () => {
    expect(authCodeSchema.safeParse('').success).toBe(false);
    expect(authCodeSchema.parse('recovery-code-1')).toBe('recovery-code-1');
    expect(authCodeSchema.safeParse('1'.repeat(64)).success).toBe(true);
    expect(authCodeSchema.safeParse('1'.repeat(65)).success).toBe(false);
  });
});

describe('preservation: object shapes, strip vs strict', () => {
  it('parses a valid login body to exactly the declared keys', () => {
    const parsed = loginBody.safeParse({ username: 'alice', password: 'pw' });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ username: 'alice', password: 'pw' });
  });

  it('strips unknown keys rather than rejecting them (the baseline policy)', () => {
    const parsed = loginBody.safeParse({ username: 'alice', password: 'pw', remember: true });
    expect(parsed.success).toBe(true);
    expect(parsed.data).toEqual({ username: 'alice', password: 'pw' });
    expect(keysOf(parsed.success ? parsed.data : {})).toEqual(['password', 'username']);
  });

  it('refuses missing, null and blank credentials in the body objects', () => {
    expect(loginBody.safeParse({ username: 'alice' }).success).toBe(false);
    expect(loginBody.safeParse({ username: 'alice', password: null }).success).toBe(false);
    expect(loginBody.safeParse({ username: 'alice', password: '' }).success).toBe(false);
    expect(loginBody.safeParse(['alice', 'pw']).success).toBe(false);
    expect(codeBody.safeParse({}).success).toBe(false);
    expect(stepUpBody.safeParse({ password: 'pw' }).success).toBe(false);
    expect(changePasswordBody.safeParse({ newPassword: 'short' }).success).toBe(false);
  });

  it('accepts and bounds the secret reference schemas as exported', () => {
    expect(secretRefBody.safeParse({ scope: 's', name: 'n' }).success).toBe(true);
    expect(secretRefBody.safeParse({ scope: '', name: 'n' }).success).toBe(false);
    // secretRefBody alone stays two-keyed: `value` belongs to secretSetBody.
    expect(secretRefBody.safeParse({ scope: 's', name: 'n', value: 'v' }).data).toEqual({
      scope: 's',
      name: 'n',
    });
    expect(secretSetBody.safeParse({ scope: 's', name: 'n', value: '' }).success).toBe(false);
    expect(secretSetBody.safeParse({ scope: 's', name: 'n', value: 'v'.repeat(8192) }).success).toBe(
      true,
    );
    expect(secretSetBody.safeParse({ scope: 's', name: 'n', value: 'v'.repeat(8193) }).success).toBe(
      false,
    );
  });

  it('keeps the locale closed to exactly en and fa', () => {
    expect(localeBody.parse({ locale: 'en' })).toEqual({ locale: 'en' });
    expect(localeBody.parse({ locale: 'fa' })).toEqual({ locale: 'fa' });
    expect(localeBody.safeParse({ locale: 'de' }).success).toBe(false);
    expect(localeBody.safeParse({ locale: 'EN' }).success).toBe(false);
    expect(localeBody.safeParse({}).success).toBe(false);
  });

  it('keeps project create length-and-type only, with unknown keys stripped', () => {
    expect(projectCreateBody.safeParse({ slug: '' }).success).toBe(false);
    expect(projectCreateBody.safeParse({ slug: 'a'.repeat(128) }).success).toBe(true);
    expect(projectCreateBody.safeParse({ slug: 'a'.repeat(129) }).success).toBe(false);
    expect(projectCreateBody.safeParse({ slug: 'x', isolatedSettings: 'yes' }).success).toBe(false);
    expect(projectCreateBody.safeParse({ slug: 'x', owner: 'y' }).data).toEqual({ slug: 'x' });
  });

  it('keeps the PATCH refine: no fields is a 400, not a no-op 200', () => {
    const none = projectPatchBody.safeParse({});
    expect(none.success).toBe(false);
    expect(projectPatchBody.safeParse({ slug: 'b' }).success).toBe(true);
    expect(projectPatchBody.safeParse({ isolatedSettings: false }).success).toBe(true);
    expect(projectPatchBody.safeParse({ slug: 'b', isolatedSettings: true }).success).toBe(true);
    expect(projectPatchBody.safeParse({ slug: '', isolatedSettings: true }).success).toBe(false);
    // An unknown key satisfies nothing: the refine looks for the two declared fields.
    expect(projectPatchBody.safeParse({ owner: 'x' }).success).toBe(false);
    // Explicit `undefined` is absence, not a field.
    expect(projectPatchBody.safeParse({ slug: undefined, isolatedSettings: undefined }).success).toBe(
      false,
    );
  });

  it('refuses unknown keys on every .strict() shape declaration', () => {
    expect(fileMkdirBody.safeParse({ path: 'a/b' }).success).toBe(true);
    expect(fileMkdirBody.safeParse({ path: 'a/b', mode: 0o755 }).success).toBe(false);
    expect(fileMkdirBody.safeParse({ path: '' }).success).toBe(true);
    expect(fileRenameBody.safeParse({ from: 'a', to: 'b' }).success).toBe(true);
    expect(fileRenameBody.safeParse({ from: 'a', to: 'b', overwrite: true }).success).toBe(false);
    expect(fileRenameBody.safeParse({ from: 'a' }).success).toBe(false);
  });

  it('refuses `overwrite` on upload create — the key the protocol must not admit', () => {
    const base = { path: 'a', bytes: 1, requestId: A16 };
    expect(uploadCreateBody.safeParse(base).success).toBe(true);
    expect(uploadCreateBody.safeParse({ ...base, overwrite: true }).success).toBe(false);
  });
});

describe('preservation: coerced numeric params and query fields', () => {
  it('accepts the numeric spellings a client actually sends', () => {
    for (const good of [1, '1', '+1', '1e3', '9007199254740991']) {
      const r = sessionIdParams.safeParse({ id: good });
      expect(r.success, JSON.stringify(good)).toBe(true);
      if (r.success) expect(typeof r.data.id).toBe('number');
    }
    expect(queueIdParams.parse({ id: '1' }).id).toBe(1);
    // Unknown query keys are stripped, not rejected.
    expect(queueIdParams.parse({ id: '1', page: 2 })).toEqual({ id: 1 });
  });

  it('refuses 0, negatives, fractions, blanks, malformed strings, NaN and Infinity', () => {
    for (const bad of [0, '0', -1, '-1', 1.5, '1.5', '', '  ', 'abc', NaN, Infinity, -Infinity, null, [], undefined]) {
      expect(sessionIdParams.safeParse({ id: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it('keeps the one coercion zod 3 already had: a boolean true becomes id 1', () => {
    // Captured on 3.25.76 and unchanged on 4.6.7: `z.coerce.number()` is `Number()`,
    // and `Number(true)` is 1. Not a migration change, not widened, and still bounded
    // by the same positive-integer ceiling — recorded here so a future reader knows it
    // was observed rather than overlooked. `false` coerces to 0 and is refused above.
    expect(sessionIdParams.safeParse({ id: true }).success).toBe(true);
    expect(sessionIdParams.parse({ id: true })).toEqual({ id: 1 });
    expect(sessionIdParams.safeParse({ id: false }).success).toBe(false);
  });

  it('preserves audit pagination semantics on the coerced limit and cursor', () => {
    expect(auditQuery.parse({ limit: '50' }).limit).toBe(50);
    expect(auditQuery.parse({ limit: 1 }).limit).toBe(1);
    expect(auditQuery.parse({ limit: 200 }).limit).toBe(200);
    expect(auditQuery.parse({ cursor: '1' }).cursor).toBe(1);
    expect(auditQuery.parse({})).toEqual({});
    expect(auditQuery.safeParse({ limit: 0 }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: 201 }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: -1 }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: 1.5 }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: '' }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: '1.5' }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: 'abc' }).success).toBe(false);
    expect(auditQuery.safeParse({ limit: NaN }).success).toBe(false);
    expect(auditQuery.safeParse({ cursor: '0' }).success).toBe(false);
    // Unknown query keys are stripped, not echoed back into the response.
    expect(auditQuery.parse({ limit: '5', sort: 'asc' })).toEqual({ limit: 5 });
  });
});

describe('preservation: audit event collection and datetime bounds', () => {
  it('accepts one event or up to 32, exactly as the query sends them', () => {
    expect(auditQuery.parse({ event: 'login' }).event).toBe('login');
    expect(auditQuery.safeParse({ event: '' }).success).toBe(false);
    expect(auditQuery.safeParse({ event: 'e'.repeat(64) }).success).toBe(true);
    expect(auditQuery.safeParse({ event: 'e'.repeat(65) }).success).toBe(false);
    const ok32 = auditQuery.safeParse({ event: Array.from({ length: 32 }, () => 'x') });
    expect(ok32.success).toBe(true);
    if (ok32.success) expect((ok32.data.event as string[]).length).toBe(32);
  });

  it('refuses 33, a mixed array, an array of arrays and a non-string scalar', () => {
    expect(auditQuery.safeParse({ event: Array.from({ length: 33 }, () => 'x') }).success).toBe(
      false,
    );
    expect(auditQuery.safeParse({ event: ['ok', ''] }).success).toBe(false);
    expect(auditQuery.safeParse({ event: [['a']] }).success).toBe(false);
    expect(auditQuery.safeParse({ event: 7 }).success).toBe(false);
  });

  it('accepts UTC and leap-day bounds and rejects offsets and malformed dates', () => {
    expect(auditQuery.parse({ from: '2024-01-01T00:00:00Z' }).from).toBe('2024-01-01T00:00:00Z');
    expect(auditQuery.parse({ from: '2024-01-01T00:00:00.123456Z' }).from).toBeTruthy();
    expect(auditQuery.parse({ from: '2024-02-29T00:00:00Z' }).from).toBeTruthy();
    expect(auditQuery.parse({ to: '2024-06-30T23:59:59Z' }).to).toBeTruthy();
    for (const bad of [
      '2024-01-01T00:00:00+03:30',
      '2024-01-01T00:00:00-05:00',
      '2024-01-01',
      '2023-02-29T00:00:00Z',
      '2024-13-01T00:00:00Z',
      '2024-01-01T25:00:00Z',
      '2024-01-01t00:00:00z',
      '2024-06-30 23:59:59Z',
    ]) {
      expect(auditQuery.safeParse({ from: bad }).success, bad).toBe(false);
    }
    expect(auditQuery.parse({ from: '2024-01-01T00:00:00Z', to: '2024-06-30T23:59:59Z' })).toEqual(
      { from: '2024-01-01T00:00:00Z', to: '2024-06-30T23:59:59Z' },
    );
  });
});

describe('preservation: upload metadata schema', () => {
  const ok = { path: 'a.txt', bytes: 1024, requestId: A16 };
  it('accepts the valid preflight, including bytes 0 and MAX_SAFE_INTEGER', () => {
    expect(uploadCreateBody.parse(ok)).toEqual(ok);
    expect(uploadCreateBody.safeParse({ ...ok, bytes: 0 }).success).toBe(true);
    expect(uploadCreateBody.safeParse({ ...ok, bytes: Number.MAX_SAFE_INTEGER }).success).toBe(true);
    expect(uploadCreateBody.safeParse({ ...ok, requestId: 'a'.repeat(64) }).success).toBe(true);
  });

  it('refuses negative, fractional, non-numeric and over-large byte counts', () => {
    for (const bytes of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '1024']) {
      expect(uploadCreateBody.safeParse({ ...ok, bytes }).success, String(bytes)).toBe(false);
    }
  });

  it('judges requestId against the 16..64 id pattern, not a length alone', () => {
    expect(uploadCreateBody.safeParse({ ...ok, requestId: 'a'.repeat(15) }).success).toBe(false);
    expect(uploadCreateBody.safeParse({ ...ok, requestId: 'a'.repeat(65) }).success).toBe(false);
    expect(uploadCreateBody.safeParse({ ...ok, requestId: `${'a'.repeat(14)}.x` }).success).toBe(
      false,
    );
    expect(uploadCreateBody.safeParse({ ...ok, requestId: `${'a'.repeat(14)}é` }).success).toBe(
      false,
    );
  });

  it('keeps ?offset= a digit string judged by pattern, never pre-Numbered', () => {
    expect(uploadOffsetQuery.parse({ offset: '0' })).toEqual({ offset: '0' });
    expect(uploadOffsetQuery.parse({ offset: '007' })).toEqual({ offset: '007' });
    for (const bad of ['', '-1', '1.5', 12]) {
      expect(uploadOffsetQuery.safeParse({ offset: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('intentional tightening: unsafe integers are now refused', () => {
  // zod 3's `.int()` was `Number.isInteger`, so a coerced id of 9007199254740992 —
  // and, worse, the *rounded* 9007199254740993 — was accepted as a session or queue
  // id. zod 4's `int` is `Number.isSafeInteger`. This is stricter on inputs that were
  // never valid ids, and no supported id or pagination value moved.
  it('refuses values above Number.MAX_SAFE_INTEGER that v3 accepted', () => {
    for (const bad of [Number.MAX_SAFE_INTEGER + 1, '9007199254740993', 1e21]) {
      expect(sessionIdParams.safeParse({ id: bad }).success, String(bad)).toBe(false);
    }
  });

  it('never admits a rounded id back into the parsed output', () => {
    // Number('9007199254740993') is 9007199254740992: on v3 this round-tripped into a
    // *different* row than the one the client asked for.
    const r = sessionIdParams.safeParse({ id: '9007199254740993' });
    expect(r.success).toBe(false);
    if (!r.success) {
      const first = r.error.issues[0];
      expect(first?.path).toEqual(['id']);
    }
  });

  it('still accepts every supported id and pagination value', () => {
    for (const good of [1, '1', 1000, Number.MAX_SAFE_INTEGER, '9007199254740991']) {
      expect(sessionIdParams.safeParse({ id: good }).success, String(good)).toBe(true);
    }
    expect(auditQuery.safeParse({ limit: 200, cursor: 9007199254740991 }).success).toBe(true);
  });

  it('documents the same boundary on the upload byte count', () => {
    // `bytes` was already capped at MAX_SAFE_INTEGER explicitly, so the tightening is
    // invisible here — the cap now coincides with the type's own ceiling.
    expect(uploadCreateBody.safeParse({ path: 'a', bytes: 9007199254740991, requestId: A16 }).success).toBe(
      true,
    );
    expect(uploadCreateBody.safeParse({ path: 'a', bytes: 9007199254740992, requestId: A16 }).success).toBe(
      false,
    );
  });
});

describe('bounded collections at the schema boundary', () => {
  it('refuses an oversized event array of 4096 elements (bounded fixture)', () => {
    const big = Array.from({ length: 4096 }, () => 'x');
    expect(big).toHaveLength(4096);
    expect(auditQuery.safeParse({ event: big }).success).toBe(false);
  });

  it('answers a refused oversized collection through parseBody as one 400', () => {
    const big = Array.from({ length: 4096 }, () => 'x');
    try {
      parseBody(auditQuery, { event: big });
      throw new Error('expected a refusal');
    } catch (err) {
      expect(err).toBeInstanceOf(HttpError);
      const http = err as HttpError;
      expect(http.statusCode).toBe(400);
      expect(http.message).toBe('invalid request body');
      expect(http.code).toBeUndefined();
    }
  });
});

describe('parseBody: sanitized 400, closed shape, no raw Zod text', () => {
  it('returns the parsed value typed to the schema output', () => {
    const out = parseBody(loginBody, { username: 'alice', password: 'pw' });
    const typed: { username: string; password: string } = out;
    expect(typed).toEqual({ username: 'alice', password: 'pw' });
  });

  it('turns every refusal into the same 400 with no code of its own', () => {
    for (const bad of [{ username: 'a', password: '' }, null, 'nope', {}, { password: 'x' }]) {
      let caught: unknown;
      try {
        parseBody(loginBody, bad);
      } catch (err) {
        caught = err;
      }
      expect(caught, JSON.stringify(bad)).toBeInstanceOf(HttpError);
      const http = caught as HttpError;
      expect(http.statusCode).toBe(400);
      expect(http.message).toBe('invalid request body');
      expect(http.code).toBeUndefined();
      expect(http.name).toBe('HttpError');
    }
  });

  it('never echoes the field name, the constraint or the input value', () => {
    const secret = 'a-password-the-client-sent';
    let http: HttpError | undefined;
    try {
      parseBody(loginBody, { username: 'alice', password: '' });
    } catch (err) {
      http = err as HttpError;
    }
    expect(http?.message).toBe('invalid request body');
    for (const leak of ['password', 'too_small', 'min', 'zod', 'invalid_type', secret]) {
      expect(http?.message ?? '').not.toContain(leak);
    }
  });

  it('keeps the compile-time contract: infer matches the parsed value', () => {
    const parsed = localeBody.safeParse({ locale: 'fa' });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      const locale: 'en' | 'fa' = parsed.data.locale;
      expect(locale).toBe('fa');
    }
    // Declared under `exactOptionalPropertyTypes`: an optional key's *output* type is
    // `boolean | undefined`, not `boolean` — the value may be genuinely absent, and
    // pretending otherwise is how a caller ends up reading a key that was stripped.
    const shape: { slug: string; isolatedSettings?: boolean | undefined } = parseBody(
      projectCreateBody,
      { slug: 'x' },
    );
    expect(shape).toEqual({ slug: 'x' });
    expect('isolatedSettings' in shape).toBe(false);
  });
});

describe('env: fail-fast parsing with the application’s own messages', () => {
  const MASTER = Buffer.from('a'.repeat(32)).toString('base64');
  const COMPLETE: Record<string, string> = {
    PANEL_MASTER_KEY: MASTER,
    PANEL_ADMIN_USERNAME: 'admin',
    PANEL_ADMIN_PASSWORD: 'correct-horse-battery-staple',
    PANEL_BASE_PATH: '/panel',
    PANEL_PUBLIC_URL: 'https://panel.example.test',
    RAILWAY_PUBLIC_DOMAIN: 'up.railway.app',
    PANEL_TRUST_PROXY: 'false',
    PANEL_DATA_DIR: '/data',
    PORT: '8080',
    PANEL_LISTEN_HOST: '127.0.0.1',
    PANEL_IN_CONTAINER: '1',
    PANEL_OUTBOUND_PROXY: 'http://proxy.internal:3128',
    PANEL_NOTIFY_INCLUDE_LINKS: '1',
    PANEL_NOTIFY_LOCALE: 'fa',
    PANEL_WATCHDOG_ENABLED: '0',
    PANEL_WATCHDOG_MEMORY_PERCENT: '90',
    PANEL_WATCHDOG_DISK_PERCENT: '70',
    PANEL_UPLOAD_MAX_BYTES: '2097152',
    NODE_ENV: 'production',
  };
  const COMPLETE_KEYS = [
    'NODE_ENV',
    'PANEL_ADMIN_PASSWORD',
    'PANEL_ADMIN_USERNAME',
    'PANEL_BASE_PATH',
    'PANEL_DATA_DIR',
    'PANEL_IN_CONTAINER',
    'PANEL_LISTEN_HOST',
    'PANEL_MASTER_KEY',
    'PANEL_NOTIFY_INCLUDE_LINKS',
    'PANEL_NOTIFY_LOCALE',
    'PANEL_OUTBOUND_PROXY',
    'PANEL_PUBLIC_URL',
    'PANEL_TRUST_PROXY',
    'PANEL_UPLOAD_MAX_BYTES',
    'PANEL_WATCHDOG_DISK_PERCENT',
    'PANEL_WATCHDOG_ENABLED',
    'PANEL_WATCHDOG_MEMORY_PERCENT',
    'PORT',
    'RAILWAY_PUBLIC_DOMAIN',
  ].sort();
  const MINIMAL_KEYS = [
    'NODE_ENV',
    'PANEL_DATA_DIR',
    'PANEL_MASTER_KEY',
    'PANEL_NOTIFY_INCLUDE_LINKS',
    'PANEL_NOTIFY_LOCALE',
    'PANEL_TRUST_PROXY',
    'PANEL_UPLOAD_MAX_BYTES',
    'PANEL_WATCHDOG_DISK_PERCENT',
    'PANEL_WATCHDOG_ENABLED',
    'PANEL_WATCHDOG_MEMORY_PERCENT',
    'PORT',
  ].sort();

  function throws(fn: () => unknown): Error {
    try {
      fn();
    } catch (err) {
      return err as Error;
    }
    throw new Error('expected a boot failure');
  }

  it('accepts a complete fixture environment and materializes exactly 19 keys', () => {
    const env = loadEnv(COMPLETE as NodeJS.ProcessEnv);
    expect(keysOf(env)).toEqual(COMPLETE_KEYS);
    expect(env.PORT).toBe(8080);
    expect(env.PANEL_TRUST_PROXY).toBe(false);
    expect(env.PANEL_NOTIFY_LOCALE).toBe('fa');
    expect(env.PANEL_NOTIFY_INCLUDE_LINKS).toBe(true);
    expect(env.PANEL_WATCHDOG_ENABLED).toBe(false);
    expect(env.PANEL_WATCHDOG_MEMORY_PERCENT).toBe(90);
    expect(env.PANEL_UPLOAD_MAX_BYTES).toBe(2097152);
    expect(env.NODE_ENV).toBe('production');
    expect(env.PANEL_ADMIN_USERNAME).toBe('admin');
  });

  it('accepts a minimal environment and applies only the documented defaults', () => {
    const env = loadEnv({ PANEL_MASTER_KEY: MASTER } as NodeJS.ProcessEnv);
    expect(keysOf(env)).toEqual(MINIMAL_KEYS);
    expect(env.PORT).toBe(3000);
    expect(env.PANEL_DATA_DIR).toBe('/data');
    expect(env.PANEL_TRUST_PROXY).toBe(true);
    expect(env.PANEL_NOTIFY_LOCALE).toBe('en');
    expect(env.PANEL_NOTIFY_INCLUDE_LINKS).toBe(false);
    expect(env.PANEL_WATCHDOG_ENABLED).toBe(true);
    expect(env.PANEL_WATCHDOG_MEMORY_PERCENT).toBe(85);
    expect(env.PANEL_WATCHDOG_DISK_PERCENT).toBe(80);
    expect(env.PANEL_UPLOAD_MAX_BYTES).toBe(104857600);
    expect(env.NODE_ENV).toBe('development');
    // Absent optionals stay absent: no key is invented by the parser.
    expect(env.PANEL_ADMIN_PASSWORD).toBeUndefined();
    expect('PANEL_ADMIN_PASSWORD' in env).toBe(false);
    expect('PANEL_PUBLIC_URL' in env).toBe(false);
    expect('PANEL_OUTBOUND_PROXY' in env).toBe(false);
  });

  it('refuses a missing required key and names the field in the issue path', () => {
    const err = throws(() => loadEnv({ PANEL_ADMIN_USERNAME: 'admin' } as NodeJS.ProcessEnv));
    const issues = (err as unknown as { issues?: Array<{ path: (string | number)[] }> }).issues;
    expect(Array.isArray(issues)).toBe(true);
    expect(issues?.[0]?.path).toEqual(['PANEL_MASTER_KEY']);
    expect(err.message.length).toBeGreaterThan(0);
  });

  it('keeps the explicit PANEL_MASTER_KEY custom message for an empty value', () => {
    const err = throws(() => loadEnv({ ...COMPLETE, PANEL_MASTER_KEY: '' } as NodeJS.ProcessEnv));
    const issues = (err as unknown as { issues?: Array<{ message: string; path: (string | number)[] }> })
      .issues;
    expect(issues?.[0]?.message).toBe('PANEL_MASTER_KEY is required');
    expect(issues?.[0]?.path).toEqual(['PANEL_MASTER_KEY']);
    expect(err.message).toContain('PANEL_MASTER_KEY is required');
  });

  it('refuses a wrong-typed required key without echoing the value', () => {
    const err = throws(() =>
      loadEnv({ ...COMPLETE, PANEL_MASTER_KEY: 12345 as unknown as string }),
    );
    const issues = (err as unknown as { issues?: Array<{ path: (string | number)[]; message: string }> })
      .issues;
    expect(issues?.[0]?.path).toEqual(['PANEL_MASTER_KEY']);
    expect(err.message).not.toContain('12345');
  });

  it('keeps the PANEL_ADMIN_PASSWORD custom length message verbatim', () => {
    // ZodError.message is the JSON dump of the issues in both majors; the assertion that
    // matters is the per-issue message, which is the string this application supplied.
    for (const short of ['short', 'password12']) {
      const err = throws(() =>
        loadEnv({ ...COMPLETE, PANEL_ADMIN_PASSWORD: short } as NodeJS.ProcessEnv),
      );
      const issues = (
        err as unknown as { issues?: Array<{ message: string; path: (string | number)[] }> }
      ).issues;
      expect(issues?.[0]?.message).toBe(
        `PANEL_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
      );
      expect(issues?.[0]?.path).toEqual(['PANEL_ADMIN_PASSWORD']);
      expect(err.message).toContain(
        `PANEL_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
      );
      expect(err.message).not.toContain(short);
    }
    // The empty-string case, where the custom `.min()` message is the *only* thing
    // standing between a cleared variable and a usable account.
    const empty = throws(() =>
      loadEnv({ ...COMPLETE, PANEL_ADMIN_PASSWORD: '' } as NodeJS.ProcessEnv),
    );
    const emptyIssues = (empty as unknown as { issues?: Array<{ message: string }> }).issues;
    expect(emptyIssues?.[0]?.message).toBe(
      `PANEL_ADMIN_PASSWORD must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  });

  it('refuses an undeclared notification locale, naming the field', () => {
    const err = throws(() =>
      loadEnv({ ...COMPLETE, PANEL_NOTIFY_LOCALE: 'de' } as NodeJS.ProcessEnv),
    );
    const issues = (err as unknown as { issues?: Array<{ path: (string | number)[] }> }).issues;
    expect(issues?.[0]?.path).toEqual(['PANEL_NOTIFY_LOCALE']);
  });

  it('refuses an empty optional username the same way v3 did', () => {
    const err = throws(() => loadEnv({ ...COMPLETE, PANEL_ADMIN_USERNAME: '' } as NodeJS.ProcessEnv));
    const issues = (err as unknown as { issues?: Array<{ path: (string | number)[] }> }).issues;
    expect(issues?.[0]?.path).toEqual(['PANEL_ADMIN_USERNAME']);
  });

  it('does not materialize keys the environment merely happens to carry', () => {
    const env = loadEnv({
      PANEL_MASTER_KEY: MASTER,
      NOT_A_DECLARED_KEY: 'x',
      PANEL_ADMIN_PASSWORD_OVERRIDE: 'x',
    } as NodeJS.ProcessEnv);
    expect(keysOf(env)).toEqual(MINIMAL_KEYS);
    expect(env).not.toHaveProperty('NOT_A_DECLARED_KEY');
  });

  it('keeps the downstream boot validators fail-fast with their own messages', () => {
    expect(throws(() => loadEnv({ ...COMPLETE, PORT: 'not-a-port' })).message).toBe(
      'Invalid PORT: not-a-port',
    );
    expect(throws(() => loadEnv({ ...COMPLETE, PORT: '70000' })).message).toBe('Invalid PORT: 70000');
    expect(
      throws(() => loadEnv({ ...COMPLETE, PANEL_WATCHDOG_MEMORY_PERCENT: 'high' })).message,
    ).toContain('PANEL_WATCHDOG_MEMORY_PERCENT must be a whole percentage');
    expect(
      throws(() => loadEnv({ ...COMPLETE, PANEL_OUTBOUND_PROXY: 'not a url' })).message,
    ).toBe('PANEL_OUTBOUND_PROXY is not a valid URL');
    expect(
      throws(() => loadEnv({ ...COMPLETE, PANEL_OUTBOUND_PROXY: 'ftp://x.test' })).message,
    ).toBe('PANEL_OUTBOUND_PROXY must be an http:// or https:// URL');
    expect(throws(() => loadEnv({ ...COMPLETE, PANEL_MASTER_KEY: 'short' })).message).toContain(
      '32 bytes',
    );
  });

  it('keeps the clamp semantics for the upload cap', () => {
    expect(loadEnv({ ...COMPLETE, PANEL_UPLOAD_MAX_BYTES: '4096' }).PANEL_UPLOAD_MAX_BYTES).toBe(
      1024 * 1024,
    );
    expect(
      loadEnv({ ...COMPLETE, PANEL_UPLOAD_MAX_BYTES: '999999999999' }).PANEL_UPLOAD_MAX_BYTES,
    ).toBe(2 * 1024 * 1024 * 1024);
    expect(
      loadEnv({ ...COMPLETE, PANEL_UPLOAD_MAX_BYTES: '2097152' }).PANEL_UPLOAD_MAX_BYTES,
    ).toBe(2097152);
  });
});