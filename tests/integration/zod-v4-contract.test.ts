/**
 * The migrated validation contracts over real HTTP (M2.3 P6c2k).
 *
 * `tests/unit/zod-v4-contract.test.ts` characterizes the schemas themselves. This file
 * answers the question that one cannot: whether the *application* still behaves the same
 * way after the root dependency moved from Zod 3.25.76 to 4.6.7 — which status, which
 * closed-set error code, whether the sanitized body stayed sanitized, whether a refused
 * request wrote anything, and whether the auth/CSRF guards that run *before* validation
 * still run before it.
 *
 * Every fixture here is bounded (the largest collection is 200 elements at the wire and
 * 4096 in the parse-layer assertion next door) and uses the harness's own generated
 * account — no live credentials, no external services.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Response as InjectResponse } from 'light-my-request';
import {
  ERROR_CODES,
  type AuditPageResponse,
  type LocaleResponse,
  type MeResponse,
  type ProjectDto,
} from '../../src/shared/types.js';
import {
  SESSION_COOKIE,
  createAuthTestServer,
  enrollAccount,
  postLogin,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';

let ctx: AuthTestContext;
let account: EnrolledAccount;
let project: ProjectDto;

async function boot(): Promise<void> {
  // The session budget is generous because a page of audit reads is an assertion
  // primitive here, not the behaviour under test.
  ctx = await createAuthTestServer({}, { rateLimit: { session: { capacity: 100000, refillPerSecond: 1000 } } });
  account = await enrollAccount(ctx);
  const created = await ctx.inject({
    method: 'POST',
    url: ctx.url('/api/projects'),
    cookies: { [SESSION_COOKIE]: account.cookie },
    payload: { slug: 'zod-v4' },
  });
  expect(created.statusCode, created.body).toBe(201);
  project = created.json() as ProjectDto;
}

beforeEach(boot);
afterEach(async () => {
  if (ctx) await ctx.cleanup();
});

const cookieOf = (value: string): Record<string, string> => ({ [SESSION_COOKIE]: value });

/** A browser-shaped request: session cookie plus the CSRF pair. */
function run(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH',
  url: string,
  extra: {
    payload?: string | Buffer | Record<string, unknown>;
    headers?: Record<string, string>;
    cookies?: Record<string, string>;
  } = {},
): Promise<InjectResponse> {
  return ctx.inject({
    method,
    url,
    ...(extra.payload !== undefined ? { payload: extra.payload } : {}),
    headers: extra.headers ?? {},
    cookies: extra.cookies ?? cookieOf(account.cookie),
  });
}

/**
 * The one error contract every schema refusal has to satisfy: 400, the status's reason
 * phrase, a code from the closed set, and *nothing* from the library — no field name, no
 * constraint, no issue code, no input echo.
 */
function expectSanitized400(res: InjectResponse): void {
  expect(res.statusCode, res.body).toBe(400);
  expect(res.json()).toEqual({ error: 'Bad Request', code: 'bad_request' });
  expect(ERROR_CODES).toContain('bad_request');
  for (const leak of [
    'invalid_type',
    'too_small',
    'too_big',
    'unrecognized_keys',
    'invalid_union',
    'invalid_format',
    'invalid_value',
    'Invalid input',
    'zod',
    'PANEL_',
  ]) {
    expect(res.body, `body leaked ${leak}`).not.toContain(leak);
  }
}

async function projectList(): Promise<ProjectDto[]> {
  const res = await run('GET', ctx.url('/api/projects'));
  expect(res.statusCode, res.body).toBe(200);
  return (res.json() as { projects: ProjectDto[] }).projects;
}

async function projectByUuid(uuid: string): Promise<ProjectDto> {
  const res = await run('GET', ctx.url(`/api/projects/${uuid}`));
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as ProjectDto;
}

async function auditPage(query: string): Promise<AuditPageResponse> {
  const res = await run('GET', ctx.url(`/api/audit?${query}`));
  expect(res.statusCode, res.body).toBe(200);
  const page = res.json() as AuditPageResponse;
  expect(Object.keys(page).sort()).toEqual(['entries', 'nextCursor']);
  return page;
}

/** The order the audit log actually pages in: `ORDER BY id DESC`, newest first. */
function expectOrdered(page: AuditPageResponse): void {
  const ids = page.entries.map((e) => e.id);
  expect(ids).toEqual([...ids].sort((a, b) => b - a));
}

const eventQuery = (n: number): string =>
  Array.from({ length: n }, () => 'event=x').join('&');

describe('project endpoints', () => {
  it('creates a project from a valid body and strips an undeclared key', async () => {
    const before = await projectList();
    const res = await run('POST', ctx.url('/api/projects'), {
      payload: { slug: 'strip-check', owner: 'nobody' },
    });
    expect(res.statusCode, res.body).toBe(201);
    const dto = res.json() as ProjectDto;
    expect(dto.slug).toBe('strip-check');
    expect(dto).not.toHaveProperty('owner');

    const after = await projectList();
    expect(after).toHaveLength(before.length + 1);
    expect(after.filter((p) => p.slug === 'owner')).toHaveLength(0);
  });

  it('answers every refused project body with one sanitized 400 and writes nothing', async () => {
    const before = await projectList();
    const beforeAudit = await auditPage('limit=200');
    const bodies: Record<string, unknown>[] = [
      { slug: '' },
      { slug: 'a'.repeat(129) },
      { slug: 123 },
      { slug: 'x', isolatedSettings: 'yes' },
      {},
    ];
    for (const payload of bodies) {
      const res = await run('POST', ctx.url('/api/projects'), { payload });
      expectSanitized400(res);
    }
    expect(await projectList()).toHaveLength(before.length);
    const afterAudit = await auditPage('limit=200');
    expect(afterAudit.entries).toHaveLength(beforeAudit.entries.length);
    expect(afterAudit.entries.map((e) => e.id)).toEqual(beforeAudit.entries.map((e) => e.id));
  });

  it('keeps PATCH: no fields refused, a real field applied, a refusal changing nothing', async () => {
    expect((await projectByUuid(project.uuid)).slug).toBe('zod-v4');

    for (const payload of [{}, { owner: 'x' }, { slug: '', isolatedSettings: true }]) {
      expectSanitized400(await run('PATCH', ctx.url(`/api/projects/${project.uuid}`), { payload }));
    }
    expect((await projectByUuid(project.uuid)).slug).toBe('zod-v4');

    const ok = await run('PATCH', ctx.url(`/api/projects/${project.uuid}`), {
      payload: { slug: 'zod-v4-renamed' },
    });
    expect(ok.statusCode, ok.body).toBe(200);
    expect((await projectByUuid(project.uuid)).slug).toBe('zod-v4-renamed');
  });

  it('keeps the .strict() shape declaration on mkdir: an extra key is a 400, not a half-applied create', async () => {
    expectSanitized400(
      await run('POST', ctx.url(`/api/projects/${project.uuid}/files/mkdir`), {
        payload: { path: 'new-dir', mode: '0777' },
      }),
    );
    // The refusal happened before the directory existed: the same call without the key
    // succeeds, which is what "nothing was applied" means for a create.
    const ok = await run('POST', ctx.url(`/api/projects/${project.uuid}/files/mkdir`), {
      payload: { path: 'new-dir' },
    });
    expect(ok.statusCode, ok.body).toBe(201);
  });
});

describe('the locale endpoint', () => {
  it('accepts en and fa and reports the stored choice through /api/auth/me', async () => {
    const res = await run('PATCH', ctx.url('/api/settings/locale'), { payload: { locale: 'fa' } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json() as LocaleResponse).toEqual({ locale: 'fa' });

    const me = await run('GET', ctx.url('/api/auth/me'));
    expect((me.json() as MeResponse).locale).toBe('fa');
  });

  it('refuses every locale the panel has no dictionary for, with no field detail', async () => {
    for (const locale of ['de', '', 'FA', 'en-GB']) {
      const res = await run('PATCH', ctx.url('/api/settings/locale'), { payload: { locale } });
      expectSanitized400(res);
    }
    // …and the refused writes left the stored value alone.
    const me = await run('GET', ctx.url('/api/auth/me'));
    expect((me.json() as MeResponse).locale).toBeNull();
  });

  it('still runs the session and CSRF guards before validation', async () => {
    // No session at all: the 401 must win over the invalid body, so an anonymous caller
    // cannot use status codes to probe which bodies the schema would accept.
    const anonymous = await ctx.app.inject({
      method: 'PATCH',
      url: ctx.url('/api/settings/locale'),
      payload: { locale: 'de' },
    });
    expect(anonymous.statusCode, anonymous.body).toBe(401);
    expect(anonymous.json()).toEqual({ error: 'Unauthorized', code: 'unauthenticated' });

    // Session, but no CSRF pair — same invalid body, and the guard still answers first.
    const noCsrf = await ctx.app.inject({
      method: 'PATCH',
      url: ctx.url('/api/settings/locale'),
      cookies: cookieOf(account.cookie),
      payload: { locale: 'de' },
    });
    expect(noCsrf.statusCode, noCsrf.body).toBe(403);
    expect(noCsrf.json()).toEqual({ error: 'Forbidden', code: 'csrf_invalid' });

    // A `pre` session (one factor) is still not a full session.
    const login = await postLogin(ctx);
    const pre = ctx.cookieFrom(login);
    expect(pre).not.toBeNull();
    const preSession = await run('PATCH', ctx.url('/api/settings/locale'), {
      cookies: cookieOf(pre as string),
      payload: { locale: 'de' },
    });
    expect(preSession.statusCode, preSession.body).toBe(401);
  });
});

describe('the audit query endpoint', () => {
  it('pages a valid query and keeps the rows in id order', async () => {
    const page = await auditPage('limit=10');
    expect(Array.isArray(page.entries)).toBe(true);
    expect(page.entries.length).toBeLessThanOrEqual(10);
    expectOrdered(page);
    // The exact response shape the client keys off — no extra envelope from a migration.
    expect(Object.keys(page).sort()).toEqual(['entries', 'nextCursor']);
  });

  it('refuses malformed limit, cursor and datetime parameters with one sanitized 400', async () => {
    const queries = [
      'limit=0',
      'limit=201',
      'limit=-1',
      'limit=1.5',
      'limit=abc',
      'limit=',
      'cursor=0',
      'cursor=-5',
      'from=2024-13-01T00:00:00Z',
      'from=2024-01-01',
      'from=2024-01-01T00:00:00%2B03:30',
      'to=2024-06-30%2023:59:59Z',
      'from=2024-02-30T00:00:00Z',
    ];
    for (const query of queries) {
      expectSanitized400(await run('GET', ctx.url(`/api/audit?${query}`)));
    }
  });

  it('accepts the datetime and limit spellings that are meant to work', async () => {
    for (const query of [
      'limit=1',
      'limit=200',
      'cursor=1',
      'from=2024-01-01T00:00:00Z',
      'to=2024-06-30T23:59:59Z',
      'from=2024-01-01T00:00:00.123456Z',
      `event=${encodeURIComponent('notification.test_enqueued')}`,
    ]) {
      const res = await run('GET', ctx.url(`/api/audit?${query}`));
      expect(res.statusCode, `${query} -> ${res.body}`).toBe(200);
    }
  });

  it('accepts one event or a 32-element event array and refuses 33', async () => {
    const one = await run('GET', ctx.url(`/api/audit?${eventQuery(1)}&limit=5`));
    expect(one.statusCode, one.body).toBe(200);
    const thirtyTwo = await run('GET', ctx.url(`/api/audit?${eventQuery(32)}&limit=5`));
    expect(thirtyTwo.statusCode, thirtyTwo.body).toBe(200);
    expectSanitized400(await run('GET', ctx.url(`/api/audit?${eventQuery(33)}&limit=5`)));
  });

  it('refuses a bounded 200-element oversized array at the schema boundary', async () => {
    // Deliberately at the wire rather than 4096: the URL itself would be the first
    // thing to refuse that, which would prove nothing about the validator. The 4096-row
    // case is asserted against the same `auditQuery` in the unit file, where the parse
    // layer is the thing under test.
    const res = await run('GET', ctx.url(`/api/audit?${eventQuery(200)}&limit=5`));
    expectSanitized400(res);
  });

  it('writes nothing when the query is refused', async () => {
    const before = await auditPage('limit=200');
    for (const query of ['limit=0', 'limit=201', 'from=not-a-date', eventQuery(33)]) {
      expectSanitized400(await run('GET', ctx.url(`/api/audit?${query}`)));
    }
    const after = await auditPage('limit=200');
    expect(after.entries.map((e) => e.id)).toEqual(before.entries.map((e) => e.id));
    expectOrdered(after);
  });
});

describe('upload metadata endpoints', () => {
  let seq = 0;
  /** Fits the `^[A-Za-z0-9_-]{16,64}$` pattern and is unique per call. */
  const reqId = (): string => `z4contract-${String(++seq).padStart(8, '0')}`;

  it('opens a job from a valid preflight body', async () => {
    const res = await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), {
      payload: { path: 'contract.bin', bytes: 1024, requestId: reqId() },
    });
    expect(res.statusCode, res.body).toBe(201);
  });

  it('refuses malformed metadata with one sanitized 400', async () => {
    const base = { path: 'contract.bin', bytes: 1024, requestId: reqId() };
    const bodies: Record<string, unknown>[] = [
      { ...base, bytes: -1 },
      { ...base, bytes: 1.5 },
      { ...base, bytes: '1024' },
      { ...base, bytes: Number.MAX_SAFE_INTEGER + 1 },
      { ...base, requestId: 'a'.repeat(15) },
      { ...base, requestId: 'a'.repeat(65) },
      { ...base, requestId: `${'a'.repeat(14)}.x` },
      { ...base, path: 42 },
      { ...base, overwrite: true },
      {},
    ];
    for (const payload of bodies) {
      expectSanitized400(
        await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), { payload }),
      );
    }
  });

  it('leaves no job behind after a refusal: the same requestId still creates 201', async () => {
    const id = reqId();
    expectSanitized400(
      await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), {
        payload: { path: 'x.bin', bytes: -1, requestId: id },
      }),
    );
    expectSanitized400(
      await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), {
        payload: { path: 'x.bin', bytes: 10, requestId: id, overwrite: true },
      }),
    );
    // Had either refusal created a row, this identical request would be an idempotent
    // retry and answer 200. 201 means the idempotency key was never consumed.
    const create = await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), {
      payload: { path: 'x.bin', bytes: 10, requestId: id },
    });
    expect(create.statusCode, create.body).toBe(201);
  });

  it('keeps the route-level 413 above the schema: a legal byte count can still be too large', async () => {
    // 200 MiB is a *valid* `bytes` (≤ MAX_SAFE_INTEGER) and is refused by the panel's
    // own cap — the schema answers "is it a number", the route answers "is it allowed".
    const res = await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), {
      payload: { path: 'big.bin', bytes: 209715200, requestId: reqId() },
    });
    expect(res.statusCode, res.body).toBe(413);
    expect(res.json()).toEqual({ error: 'Payload Too Large', code: 'too_large' });
  });

  it('judges ?offset= as digits on the chunk frame, before a byte is read', async () => {
    const opened = await run('POST', ctx.url(`/api/projects/${project.uuid}/uploads`), {
      payload: { path: 'y.bin', bytes: 4, requestId: reqId() },
    });
    expect(opened.statusCode, opened.body).toBe(201);
    const { uploadId } = opened.json() as { uploadId: string };
    // Exactly the job's size: a short frame is its own refusal (`bad_request`), which is
    // about bytes and not about the query this test is judging.
    const frame = Buffer.alloc(4, 0x41);
    const headers = {
      'content-type': 'application/octet-stream',
      'x-upload-sha256': createHash('sha256').update(frame).digest('hex'),
    };
    const chunkAt = (offset: string): Promise<InjectResponse> =>
      run(
        'PUT',
        `${ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}/chunk`)}?offset=${encodeURIComponent(offset)}`,
        { payload: frame, headers },
      );

    // A signed, fractional or empty offset is refused as a *query*: `offsetOf` runs before
    // the body is read, so the refusals consumed no frame at all.
    for (const offset of ['-1', '1.5', '']) {
      const res = await chunkAt(offset);
      expect(res.statusCode, `${offset} -> ${res.body}`).toBe(400);
      expect(res.json()).toEqual({ error: 'Bad Request', code: 'bad_request' });
    }

    const open = await run('GET', ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}`));
    expect((open.json() as { received: number }).received).toBe(0);

    // The digits-only spelling still lands — and only now: once this 4-byte job is
    // complete the remaining-bytes admission answers 413 for any further frame, so the
    // valid frame has to come after the refusals for both halves to be observable.
    const landed = await chunkAt('0');
    expect(landed.statusCode, landed.body).toBe(200);
    const after = await run('GET', ctx.url(`/api/projects/${project.uuid}/uploads/${uploadId}`));
    expect((after.json() as { received: number }).received).toBe(frame.length);
  });
});

describe('the auth endpoints keep their own contract', () => {
  it('refuses an empty login password at the schema, with no field detail', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: ctx.url('/api/auth/login'),
      payload: { username: 'admin', password: '' },
    });
    expectSanitized400(res);
  });

  it('answers an unauthenticated request with an invalid body 401, not 400', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: ctx.url('/api/projects'),
      payload: { slug: '' },
    });
    expect(res.statusCode, res.body).toBe(401);
    expect(res.json()).toEqual({ error: 'Unauthorized', code: 'unauthenticated' });
  });

  it('still rejects a mutation with no X-CSRF-Token header', async () => {
    const res = await ctx.app.inject({
      method: 'POST',
      url: ctx.url('/api/projects'),
      cookies: cookieOf(account.cookie),
      payload: { slug: 'csrf-probe' },
    });
    expect(res.statusCode, res.body).toBe(403);
    expect(res.json()).toEqual({ error: 'Forbidden', code: csrfCode() });
    expect(ERROR_CODES).toContain(csrfCode());
    // …and the refused mutation created nothing.
    expect((await projectList()).some((p) => p.slug === 'csrf-probe')).toBe(false);
  });
});

/** The closed-set code the CSRF guard throws; asserted through the enum, not a literal. */
function csrfCode(): string {
  return 'csrf_invalid';
}