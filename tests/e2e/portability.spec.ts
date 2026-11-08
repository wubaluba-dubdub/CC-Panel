import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { startPanel, type Panel } from './helpers.js';
import { en, type Dict } from '../../src/client/i18n/en.js';
import fa from '../../src/client/i18n/fa.js';

/**
 * P18 real-browser verification of the Portability tab's corrected export-metadata
 * listing copy. The panel boots from `dist/` in a disposable temp data directory with a
 * synthetic account, exactly like `tests/e2e/helpers.ts`; export rows are seeded into
 * that isolated database only — no real server, real account, real database, real
 * projects, live volume, real export data, real secrets or real browser profile are
 * used. The harness always runs under a random base path, so every request observed here
 * also proves base-path behaviour.
 *
 * What this checks is rendered UI, not source text: it mounts through the real
 * Portability tab on a real project page, exercises English and Persian/RTL (including a
 * narrow viewport), the notice, the corrected text, tab activation, loading and empty
 * states, synthetic rows with safe rendering, no enabled create/download/import/delete
 * action, keyboard navigation, first page plus load-more with a synthetic opaque cursor,
 * and a mock failure producing a retryable visible error rather than a false empty state.
 *
 * Expected dictionary text is imported from the dictionaries themselves, so the assertion
 * is "the browser rendered this exact sentence", not a second hand-copied copy of it.
 *
 * No screenshots, video or traces are emitted (Playwright config has them `off`), so no
 * artifact can carry panel material. Console lines are redacted on capture and only
 * printed on failure; nothing here prints secrets, cookies, tokens or private paths.
 */

/** One fake opaque cursor, never decoded or verified by this test; only passed through. */
const FAKE_CURSOR = 'FAKE-SYNTHETIC-CURSOR-1234567890AB';
/** One synthetic row a mocked page returns on recovery after a failed page. */
const RECOVERY_ROW = {
  id: 'recovery-synthetic-record-0001',
  createdAt: '2026-01-05T10:00:00.000Z',
  bytes: 512,
  state: 'recorded',
  fingerprint: null,
};

let panel: Panel;
let context: BrowserContext;
let page: Page;
/** Every request's origin, for the "no nonlocal requests" assertion. */
const origins: string[] = [];

test.beforeAll(async ({ browser }) => {
  panel = await startPanel();
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  page = await context.newPage();

  page.on('request', (request) => {
    const url = request.url();
    // `data:`/`blob:`/`about:` are the page's own; anything else must be the panel origin.
    if (/^(data|blob|about):/.test(url)) return;
    try {
      origins.push(new URL(url).origin);
    } catch {
      origins.push('unparseable');
    }
  });
  page.on('console', (message) => {
    if (message.type() !== 'error' && message.type() !== 'warning') return;
    const text = panel.secrets().reduce((s, one) => s.split(one).join('[redacted]'), message.text());
    console.log(`[${message.type()}] ${text}`);
  });
  page.on('pageerror', (error) => {
    const text = panel.secrets().reduce((s, one) => s.split(one).join('[redacted]'), error.message);
    console.log(`[pageerror] ${text}`);
  });

  // Four synthetic metadata rows in the isolated database the panel just created.
  await panel.seedExports();
});

test.afterAll(async () => {
  await context?.close();
  await page?.close().catch(() => undefined);
  await panel?.stop();
});

/** The Portability tabpanel, by its accessible name in whichever language is active. */
const tabpanel = (): ReturnType<Page['getByRole']> =>
  page.getByRole('tabpanel', { name: /^(Portability|قابل حمل بودن)$/u });
const portabilityTab = (): ReturnType<Page['getByRole']> =>
  page.getByRole('tab', { name: /^(Portability|قابل حمل بودن)$/u });
const summaryTab = (): ReturnType<Page['getByRole']> =>
  page.getByRole('tab', { name: /^(Summary|خلاصه)$/u });
/** The exports table, by the stable class `Table.tsx` gives every spec. */
const table = (): ReturnType<Page['locator']> => page.locator('.table-exports');
/** Data rows only: an expanded row adds a `.detail-row` that is not a record. */
const dataRows = (): ReturnType<Page['locator']> =>
  table().locator('tbody tr:not(.detail-row)');
/** One column's cells, by 1-based child index (expander + five columns). */
const column = (nth: number): ReturnType<Page['locator']> =>
  dataRows().locator(`td:nth-child(${nth})`);

/** The dictionary that matches the direction the document is currently in. */
async function dict(): Promise<Dict> {
  return (await page.locator('html').getAttribute('dir')) === 'rtl' ? fa : en;
}

/** The shell's accessible name, in whichever language the document is in. */
const SHELL_NAME = new RegExp(`^(${en['app.name']}|${fa['app.name']})$`, 'u');
/** The Projects link/heading, in whichever language the document is in. */
const PROJECTS_NAME = new RegExp(`^(${en['nav.projects']}|${fa['nav.projects']})$`, 'u');

/** Sign in with the synthetic account, once per context. */
async function signIn(): Promise<void> {
  const shell = page.getByRole('navigation', { name: SHELL_NAME });
  if (await shell.isVisible().catch(() => false)) return;
  await page.goto(panel.baseUrl);
  // The pre-auth steps below are English-only by construction: the locale is switched
  // only after the shell exists, so the sign-in screen is always the default English one.
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible({ timeout: 15_000 });
  await page.locator('#username').fill(panel.username);
  await page.locator('#password').fill(panel.password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Second factor' })).toBeVisible();
  await page.locator('#code').fill(panel.code());
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(shell).toBeVisible();
}

/** Open the one project this harness creates, or create it first. */
async function openProject(): Promise<void> {
  if (/\/projects\/[0-9a-f-]+/i.test(page.url())) return;
  await page.getByRole('link', { name: PROJECTS_NAME }).click();
  await expect(page.getByRole('heading', { name: PROJECTS_NAME })).toBeVisible();
  const project = page.getByRole('link', { name: 'walk-project', exact: true });
  const empty = page.getByText(en['projects.empty'], { exact: true });
  const emptyFa = page.getByText(fa['projects.empty'], { exact: true });
  await expect
    .poll(
      async () =>
        (await project.isVisible().catch(() => false)) ||
        (await empty.isVisible().catch(() => false)) ||
        (await emptyFa.isVisible().catch(() => false)),
      { timeout: 15_000, message: 'the project list must show the project or the empty state' },
    )
    .toBe(true);
  if (!(await project.isVisible().catch(() => false))) {
    await page.getByLabel('Name').fill('walk-project');
    await page.getByRole('button', { name: 'Create a project', exact: true }).click();
    await expect(page.getByText('Created walk-project.', { exact: true })).toBeVisible();
  }
  await project.click();
  await expect(page.getByRole('heading', { name: 'walk-project', exact: true })).toBeVisible();
}

/**
 * Sign in if needed, open the project, and enter the Portability tab **fresh**: leave and
 * re-enter it, so `ExportRecords` mounts with a new controller and reads the real server
 * (or whatever route is registered at that moment) rather than carrying whatever state a
 * previous test's mock left in the previous mount.
 */
async function openPortability(): Promise<void> {
  await signIn();
  await openProject();
  await remountTab();
}

/**
 * Leave and re-enter the Portability tab, so `ExportRecords` unmounts and mounts again
 * with a fresh controller and issues a fresh `GET /api/exports`. Routes registered
 * before this call are therefore what the new request meets.
 */
async function remountTab(): Promise<void> {
  await summaryTab().click();
  await expect(portabilityTab()).toBeVisible();
  await portabilityTab().click();
  await expect(tabpanel()).toBeVisible({ timeout: 20_000 });
}

test('English — the notice, the corrected copy and no action controls, rendered through the real tab', async () => {
  await openPortability();
  await expect(page.locator('html')).toHaveAttribute('dir', 'ltr');
  const d = en;

  // The availability notice, and the corrected record description, as whole sentences.
  await expect(tabpanel().getByText(d['exports.unavailable'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(d['exports.title'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(d['exports.explain'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(d['exports.scope'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(d['exports.liveView'], { exact: true })).toBeVisible();

  // The copy says what P18 must not: a record proves no file and no verification.
  const explain = d['exports.explain'];
  expect(explain).toContain('does not mean a backup file exists or has been verified');
  expect(explain).toContain('Portable backup creation, download, import and restore are not available yet');
  expect(explain).not.toMatch(/backup write attempts|finished/i);

  // The table, its headers, and its hidden caption naming it as metadata, not a backup.
  // `exact: true` because name matching is a substring match: "Record" must not also
  // resolve to the "Recorded at" header beside it.
  await expect(page.getByRole('columnheader', { name: d['exports.colWhen'], exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: d['exports.colRecord'], exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: d['exports.colSize'], exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: d['exports.colState'], exact: true })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: d['exports.colFingerprint'], exact: true })).toBeVisible();
  await expect(page.getByRole('table', { name: d['exports.a11yRecords'] })).toBeVisible();

  // No create, download, import or delete control exists anywhere on the screen: the
  // only buttons are navigation, the palette, sign-out, expanders and refresh.
  const texts = await page.getByRole('button').allTextContents();
  for (const t of texts) {
    expect(t, `a control must not imply creation: ${t}`).not.toMatch(/create|new|add/i);
    expect(t, `a control must not imply download: ${t}`).not.toMatch(/download|save/i);
    expect(t, `a control must not imply import/restore: ${t}`).not.toMatch(/import|restore|apply/i);
    expect(t, `a control must not imply delete: ${t}`).not.toMatch(/delete|remove|erase/i);
  }
  await expect(tabpanel().getByRole('button', { name: d['exports.refresh'] })).toBeEnabled();
});

test('English — seeded synthetic rows render safely, and navigation/refresh keep them', async () => {
  await openPortability();
  const d = en;

  // Four seeded records: header plus four rows, newest first, all neutral pills.
  await expect(dataRows()).toHaveCount(4, { timeout: 15_000 });
  await expect(tabpanel().getByText(d['exports.end'], { exact: true })).toBeVisible();

  // State column (5th cell: expander, when, record, size, state, fingerprint): every
  // row says "recorded (metadata)" — never a green "ok", never a file claim.
  expect(await column(5).allTextContents()).toEqual([
    d['exports.stateRecorded'],
    d['exports.stateRecorded'],
    d['exports.stateRecorded'],
    d['exports.stateRecorded'],
  ]);

  // Two rows carry a fingerprint summary (a twelve-character prefix + the Unicode
  // ellipsis `summariseFingerprint` writes), two say "none recorded".
  const fpCells = await column(6).allTextContents();
  expect(fpCells.filter((t) => t === d['exports.fingerprintNone'])).toHaveLength(2);
  expect(fpCells.filter((t) => t.endsWith('…'))).toHaveLength(2);
  // No size says zero; missing sizes say "not recorded".
  const sizeCells = await column(4).allTextContents();
  expect(sizeCells.filter((t) => t === d['exports.sizeNotRecorded'])).toHaveLength(2);

  // Row detail carries the corrected fingerprint note and the full stored value.
  await dataRows().nth(1).getByRole('button').click();
  await expect(tabpanel().getByText(d['exports.fingerprintSummary'], { exact: true })).toBeVisible();
  expect(d['exports.fingerprintSummary']).toContain('does not prove a verified backup');
  expect(d['exports.fingerprintSummary']).not.toMatch(/hash|header bytes/i);

  // Refresh re-reads the list from the server: the rows come back, unchanged count.
  await tabpanel().getByRole('button', { name: d['exports.refresh'] }).click();
  await expect(dataRows()).toHaveCount(4, { timeout: 15_000 });

  // A full page reload, then back through the tab: the listing survives navigation.
  await page.reload({ waitUntil: 'domcontentloaded' });
  await openPortability();
  await expect(dataRows()).toHaveCount(4, { timeout: 15_000 });
});

test('English — a failed first page is a retryable visible error, never a false empty state', async () => {
  await openPortability();
  await page.route('**/api/exports*', (route) => route.abort('failed'));
  try {
    await remountTab();
    const notice = page.getByRole('alert');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText(en['exports.errorLoad']);
    // No table and no empty sentence: a failure is not an empty list.
    await expect(tabpanel().getByText(en['exports.empty'], { exact: true })).toHaveCount(0);
    await expect(tabpanel().getByRole('button', { name: en['exports.retry'] })).toBeEnabled();
    await expect(tabpanel().getByRole('button', { name: en['exports.refresh'] })).toBeEnabled();
  } finally {
    await page.unroute('**/api/exports*');
  }
  // The failure is recoverable: with the route lifted, Retry re-reads the real server.
  await tabpanel().getByRole('button', { name: en['exports.retry'] }).click();
  await expect(dataRows()).toHaveCount(4, { timeout: 15_000 });
  await expect(page.getByRole('alert')).toHaveCount(0);
});

test('English — load-more carries the synthetic cursor verbatim; a failed page is retryable and recovers', async () => {
  await openPortability();
  const cursorsSeen: (string | null)[] = [];
  let first = true;
  await page.route('**/api/exports*', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (first) {
      first = false;
      // First page: empty, with a next page — the controller must show the empty
      // sentence and offer Load more, trusting the cursor it is handed.
      return route.fulfill({
        status: 200,
        json: { entries: [], hasMore: true, nextCursor: FAKE_CURSOR },
        headers: { 'cache-control': 'no-store' },
      });
    }
    cursorsSeen.push(cursor);
    // Every following request fails, so the load-more error path is what is observed.
    return route.abort('failed');
  });
  try {
    await remountTab();
    await expect(tabpanel().getByText(en['exports.empty'], { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    const loadMore = tabpanel().getByRole('button', { name: en['exports.loadMore'] });
    await expect(loadMore).toBeEnabled();
    await loadMore.click();

    // The cursor went out byte for byte — opaque, never rewritten.
    expect(cursorsSeen).toEqual([FAKE_CURSOR]);
    // A retryable error for the failed page, with Retry offered; rows may stay.
    const notice = page.getByRole('alert');
    await expect(notice).toBeVisible({ timeout: 15_000 });
    await expect(notice).toContainText(en['exports.errorMore']);
    await expect(tabpanel().getByRole('button', { name: en['exports.retry'] })).toBeEnabled();
  } finally {
    await page.unroute('**/api/exports*');
  }

  // Recovery: the same cursor, answered this time — the page it refused lands.
  await page.route('**/api/exports*', (route) => {
    const cursor = new URL(route.request().url()).searchParams.get('cursor');
    if (cursor === FAKE_CURSOR) {
      return route.fulfill({
        status: 200,
        json: { entries: [RECOVERY_ROW], hasMore: false, nextCursor: null },
        headers: { 'cache-control': 'no-store' },
      });
    }
    return route.continue();
  });
  try {
    await tabpanel().getByRole('button', { name: en['exports.retry'] }).click();
    await expect(dataRows()).toContainText(RECOVERY_ROW.id, { timeout: 15_000 });
    await expect(tabpanel().getByText(en['exports.end'], { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByRole('alert')).toHaveCount(0);
  } finally {
    await page.unroute('**/api/exports*');
  }
});

test('Persian/RTL — corrected copy on a narrow viewport, and keyboard tab activation', async () => {
  await openPortability();

  await page.getByRole('radio', { name: 'فارسی' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  const d = await dict();
  expect(d).toBe(fa);

  // The whole corrected copy, as the Persian dictionary spells it, inside the panel.
  await expect(tabpanel().getByText(fa['exports.unavailable'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(fa['exports.explain'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(fa['exports.scope'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(fa['exports.liveView'], { exact: true })).toBeVisible();
  expect(fa['exports.explain']).toContain('هنوز در دسترس نیست');
  expect(fa['exports.explain']).not.toContain('تلاشهای پایانیافته');

  // Narrow viewport: the RTL panel and its table stay on screen and readable.
  await page.setViewportSize({ width: 375, height: 667 });
  await expect(tabpanel()).toBeVisible();
  await expect(table()).toBeVisible();
  await expect(dataRows()).toHaveCount(4, { timeout: 15_000 });
  await expect(tabpanel().getByText(fa['exports.end'], { exact: true })).toBeVisible();
  await expect(tabpanel().getByText(fa['exports.stateRecorded'])).toHaveCount(4);

  // No create/download/import/delete control in Persian either.
  const texts = await page.getByRole('button').allTextContents();
  for (const t of texts) {
    expect(t, `a Persian control must not imply download: ${t}`).not.toMatch(/دانلود|دریافت/u);
    expect(t, `a Persian control must not imply import/restore: ${t}`).not.toMatch(/وارد کردن|بازیابی/u);
    expect(t, `a Persian control must not imply delete: ${t}`).not.toMatch(/حذف|پاک کردن/u);
    expect(t, `a Persian control must not imply creation: ${t}`).not.toMatch(/ایجاد|ساختن|افزودن/u);
  }

  // Keyboard: activate Summary, then Portability, with Enter only — no clicks.
  const summary = page.getByRole('tab', { name: 'خلاصه' });
  await summary.focus();
  await page.keyboard.press('Enter');
  await expect(summary).toHaveAttribute('aria-selected', 'true');
  const port = page.getByRole('tab', { name: 'قابل حمل بودن' });
  await port.focus();
  await page.keyboard.press('Enter');
  await expect(tabpanel()).toBeVisible();
  await expect(tabpanel().getByText(fa['exports.explain'], { exact: true })).toBeVisible();
});

test('loading — a skeleton and busy controls while a page is in flight, rows when it lands', async () => {
  await openPortability();
  await page.setViewportSize({ width: 1280, height: 800 });
  // Back to English so the labels below are the ones asserted on.
  await page.getByRole('radio', { name: 'English' }).click();
  await expect(page.locator('html')).not.toHaveAttribute('dir', 'rtl');

  let release: () => void = () => undefined;
  const held = new Promise<void>((done) => {
    release = done;
  });
  await page.route('**/api/exports*', async (route) => {
    await held;
    try {
      await route.continue();
    } catch {
      // The test unregistered the route while this request was still held; the request
      // belongs to a teardown the assertions no longer wait for, so nothing to do.
    }
  });
  try {
    // Re-enter the tab: the request goes out and stays in flight behind the hold.
    await remountTab();
    // Three skeleton rows stand in for a table that has not loaded (strict mode needs
    // one element, so the first of them).
    await expect(table().locator('.skeleton').first()).toBeVisible({ timeout: 15_000 });
    // In flight: the controls that would re-trigger it are busy, not silently idle.
    await expect(tabpanel().getByRole('button', { name: en['exports.refresh'] })).toBeDisabled();

    release();
    await expect(table().locator('.skeleton')).toHaveCount(0, { timeout: 15_000 });
    await expect(tabpanel().getByRole('button', { name: en['exports.refresh'] })).toBeEnabled();
    await expect(dataRows()).toHaveCount(4, { timeout: 15_000 });
    // The empty sentence never appeared: this list was never empty.
    await expect(tabpanel().getByText(en['exports.empty'], { exact: true })).toHaveCount(0);
  } finally {
    release();
    await page.unroute('**/api/exports*');
  }
});

test('perimeter — every request in this walk stayed on the panel origin', async () => {
  // The listener above was attached before any navigation, so this reads every request
  // of the whole walk: the sign-in, the project list, the project, and every exports
  // page — through the mock routes and back to the real server.
  expect(origins.length).toBeGreaterThan(0);
  expect([...new Set(origins)]).toEqual([new URL(panel.origin).origin]);
});