import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { startPanel, type Panel } from './helpers.js';

/**
 * The first browser test: one Chromium, one panel booted from `dist/`, the screens M2.3
 * added and the ones it walks through — and **zero** Content-Security-Policy violations,
 * collected two ways (the `securitypolicyviolation` event, and the console text Chrome
 * writes) and asserted after every single step, with `pageerror` asserted beside them.
 *
 * Console errors that are *not* CSP — Chrome logging the intentional `412`, a `409` refusal —
 * are collected and printed in the summary, never asserted: they are expected behaviour.
 * Nothing generated here (base path, master key, password, TOTP secret, recovery codes, temp
 * paths) is printed: every console line and page error is redacted on capture, and the panel's
 * own output is printed only if a step failed.
 */

declare global {
  interface Window {
    /** Written by the init script below, before any of the page's own scripts run. */
    __cspViolations?: CspViolation[];
  }
}

/** Exactly what the collector may keep: a directive and two origins, never a URL. */
interface CspViolation {
  directive: string;
  blockedURI: string;
  sourceFile: string;
}

interface Step {
  name: string;
  from: Totals;
  counts: Delta | null;
  noise: string[];
  done: boolean;
}

/** Four running totals, in the order `snapshot()` reads them. */
type Totals = [cspEvents: number, cspConsole: number, pageErrors: number, noise: number];
/** A step's own three counts, and how much of the fourth list it produced. */
type Delta = [cspEvents: number, cspConsole: number, pageErrors: number];

const SHOTS = join(homedir(), 'm22-prompts', 'm23-e2e-shots');
const CSP_CONSOLE = /Content Security Policy|Refused to (load|execute|apply|connect|frame)/i;
const SLUG = 'walk-project';
const SAVED = 'text saved by the walk';
const EDITED = 'text typed again before the conflict';
const ON_DISK = 'text written to disk behind the editor';
const PERSIAN = 'گزارش-آزمایشی.txt'.normalize('NFC');
/** The uploaded fixture's bytes: written by step 5, read back by the download in step 6. */
const UPLOAD_BODY = 'uploaded by the walk\n';
const NON_EMPTY = 'keep';

let panel: Panel;
let context: BrowserContext;
let page: Page;
/** The listing's region name, in the locale the walk is currently in. */
let caption = 'Files with their kind, size and modification time';
let current: Step | null = null;
let failed = false;
const steps: Step[] = [];
const cspEvents: CspViolation[] = [];
const cspConsole: string[] = [];
const pageErrors: string[] = [];
const noise: string[] = [];
/** Where step 5 wrote the fixture it uploaded — outside the repo, as `payload()` promises. */
let fixturePath: string | null = null;

function redact(text: string): string {
  return panel.secrets().reduce((soFar, one) => soFar.split(one).join('[redacted]'), text);
}

const snapshot = (): Totals => [cspEvents.length, cspConsole.length, pageErrors.length, noise.length];

function startStep(name: string): void {
  const step: Step = { name, from: snapshot(), counts: null, noise: [], done: false };
  current = step;
  steps.push(step);
}

/** Pulls whatever the page has recorded since the last pull. A new document starts over. */
async function drainCsp(): Promise<void> {
  const all = await page.evaluate(() => window.__cspViolations ?? []);
  if (all.length < cspEvents.length) cspEvents.length = 0;
  for (const one of all.slice(cspEvents.length)) cspEvents.push(one);
}

/** The step's own results: three lists that must all be empty, plus what is only reported. */
async function endStep(): Promise<void> {
  await drainCsp();
  const step = current;
  if (step === null) throw new Error('a step ended without starting');
  const now = snapshot();
  step.counts = [now[0] - step.from[0], now[1] - step.from[1], now[2] - step.from[2]];
  step.noise = noise.slice(step.from[3]);
  step.done = true;
  expect(cspEvents, `${step.name}: securitypolicyviolation events`).toEqual([]);
  expect(cspConsole, `${step.name}: CSP console messages`).toEqual([]);
  expect(pageErrors, `${step.name}: page errors`).toEqual([]);
}

/** Screenshot of the page alone, but only once nothing secret is on it. */
async function shot(name: string): Promise<void> {
  const shown = await page.evaluate((values) => {
    const held = [...document.querySelectorAll('input, textarea')].filter((one) => {
      const value = (one as HTMLInputElement | HTMLTextAreaElement).value;
      return value !== '' && values.includes(value);
    }).length;
    return held + values.filter((one) => document.body.innerText.includes(one)).length;
  }, [...panel.secrets()]);
  expect(shown, 'password, code or secret material must not be on screen for a screenshot').toBe(0);
  await page.screenshot({ path: join(SHOTS, name) });
}

const files = (): Locator => page.getByRole('region', { name: caption });
/**
 * A dialog, found by its heading rather than by name.
 *
 * `Dialog` only sets `aria-label` when its title is a plain string, and every file
 * browser dialog interpolates the entry's name — so those carry no accessible name at
 * all and only the `<h2>` inside can identify them.
 */
const dialog = (title: string): Locator =>
  page.getByRole('dialog').filter({ has: page.getByRole('heading', { name: title, exact: true }) });
const row = (name: string): Locator => files().getByRole('row').filter({ hasText: name });
const flash = async (text: string): Promise<void> => {
  await expect(page.getByText(text, { exact: true })).toBeVisible();
};
const expand = async (name: string): Promise<void> => {
  await row(name).getByRole('button', { name: 'Show detail' }).click();
};
/**
 * That one entry's detail row, which is where its Download/Rename/Delete controls live.
 *
 * Scoping matters: `expanded` is a list, not a single slot, so two rows can be open at once
 * and their controls are otherwise indistinguishable. `Table.tsx` names the row
 * `<table name>-detail-<entry name>`, which is a stable contract, not a guess.
 */
const detail = (name: string): Locator => files().locator(`[id="files-detail-${name}"]`);
/** The project the address is on: `/projects/<uuid>`, never a uuid written into this file. */
function projectUuid(): string {
  const parts = new URL(page.url()).pathname.split('/').filter((one) => one !== '');
  const uuid = parts[parts.length - 1];
  if (uuid === undefined) throw new Error('the address carries no project identifier');
  return uuid.toLowerCase();
}

test.beforeAll(async ({ browser }) => {
  panel = await startPanel();
  await mkdir(SHOTS, { recursive: true });
  context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  // Before the first navigation: the event listener, installed in every document.
  await context.addInitScript(() => {
    const pushed: CspViolation[] = [];
    window.__cspViolations = pushed;
    const seen = new WeakSet<Event>();
    const originOnly = (value: string): string => {
      if (!value.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(value)) return value;
      try {
        return new URL(value, location.href).origin;
      } catch {
        return 'unparseable';
      }
    };
    const record = (event: Event): void => {
      if (seen.has(event)) return;
      seen.add(event);
      const violation = event as SecurityPolicyViolationEvent;
      pushed.push({
        // `effectiveDirective`, not `violatedDirective`: the latter falls back to naming
        // `default-src` whenever that is what produced the failure, which hides which
        // resource class was actually refused.
        directive: violation.effectiveDirective,
        blockedURI: originOnly(violation.blockedURI ?? ''),
        sourceFile: originOnly(violation.sourceFile ?? ''),
      });
    };
    // Both: an event dispatched at the document bubbles to the window, and a violation can
    // name either. The WeakSet is what keeps one event from being counted twice.
    document.addEventListener('securitypolicyviolation', record);
    window.addEventListener('securitypolicyviolation', record);
  });
  page = await context.newPage();
  page.on('console', (message) => {
    const raw = message.text();
    const text = redact(raw);
    if (CSP_CONSOLE.test(raw)) cspConsole.push(text);
    else if (message.type() === 'error') noise.push(`[error] ${text}`);
    else if (message.type() === 'warning') noise.push(`[warning] ${text}`);
  });
  page.on('pageerror', (error) => pageErrors.push(redact(error.message)));
});

test.afterEach(async ({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) failed = true;
});

test.afterAll(async () => {
  const summary = steps
    .map(
      (step) =>
        `  ${step.name}: ${step.counts === null ? 'did not finish' : step.counts.join('/')}` +
        ` (csp event / csp console / pageerror); non-csp console = ${step.noise.length}`,
    )
    .join('\n');
  console.log(`per-step counts\n${summary || '  (no step ran)'}`);
  const unique = [...new Set(noise)];
  console.log(
    `non-CSP console messages (${unique.length} unique)\n` +
      (unique.map((one) => `  ${one}`).join('\n') || '  none'),
  );
  if (failed) console.log(`panel output, redacted\n${panel.logs().join('\n')}`);
  await context?.close();
  await panel?.stop();
});

test('step 1 — sign in with the password and the current TOTP code', async () => {
  startStep('1');
  await page.goto(panel.baseUrl);
  await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  // `#…`, not `getByLabel`: the step-up dialog carries its own `Password`/`Code` fields
  // in the DOM even while hidden, and a label match would be ambiguous.
  await page.locator('#username').fill(panel.username);
  await page.locator('#password').fill(panel.password);
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByRole('heading', { name: 'Second factor' })).toBeVisible();
  await page.locator('#code').fill(panel.code());
  await page.getByRole('button', { name: 'Verify' }).click();
  await expect(page.getByRole('navigation', { name: 'Control Panel' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Sign out' })).toBeVisible();
  await endStep();
});

test('step 2 — overview, the project list, create a project, open it', async () => {
  startStep('2');
  await page.getByRole('link', { name: 'Overview' }).click();
  await expect(page.getByRole('heading', { name: 'Overview' })).toBeVisible();
  await page.getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  await expect(
    page.getByText('No projects yet. Create the first one.', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('Name').fill(SLUG);
  await page.getByRole('button', { name: 'Create a project', exact: true }).click();
  await flash(`Created ${SLUG}.`);
  await page.getByRole('link', { name: SLUG, exact: true }).click();
  await expect(page.getByRole('heading', { name: SLUG, exact: true })).toBeVisible();
  await expect(page.getByRole('tablist', { name: 'Project sections' })).toBeVisible();
  await endStep();
});

test('step 3 — Files: empty listing, a folder, a file, the editor, Ctrl+S', async () => {
  startStep('3');
  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await expect(files().getByText('This folder is empty.')).toBeVisible();
  await page.getByRole('button', { name: 'New folder', exact: true }).click();
  await dialog('New folder').getByLabel('Name').fill('docs');
  await dialog('New folder').getByRole('button', { name: 'Create', exact: true }).click();
  await flash('Created docs.');
  await expect(row('docs')).toBeVisible();
  await row('docs').getByRole('button', { name: 'docs', exact: true }).click();
  await expect(files().getByText('This folder is empty.')).toBeVisible();
  const crumbs = page.getByRole('navigation', { name: 'The folder being browsed' });
  await expect(crumbs.getByRole('button', { name: 'docs', exact: true })).toBeVisible();
  await crumbs.getByRole('button', { name: 'Workspace', exact: true }).click();
  await expect(row('docs')).toBeVisible();
  await page.getByRole('button', { name: 'New file', exact: true }).click();
  await dialog('New file').getByLabel('Name').fill('notes.txt');
  await dialog('New file').getByRole('button', { name: 'Create', exact: true }).click();
  await flash('Created notes.txt.');
  await row('notes.txt').getByRole('button', { name: 'notes.txt', exact: true }).click();
  const editor = page.getByRole('region', { name: 'The file open in the editor' });
  await expect(editor).toBeVisible();
  const area = editor.getByRole('textbox');
  await area.fill(SAVED);
  await area.press('Control+s');
  await flash('Saved notes.txt.');
  await shot('03-files-tab-editor-saved.png');
  await endStep();
});

test('step 4 — a stale ETag: both panes, then take the version on disk', async () => {
  startStep('4');
  const editor = page.getByRole('region', { name: 'The file open in the editor' });
  const area = editor.getByRole('textbox');
  await area.fill(EDITED);
  await writeFile(panel.workspacePath(projectUuid(), 'notes.txt'), ON_DISK, 'utf8');
  await area.press('Control+s');
  await expect(editor.getByText('Your version (not saved)', { exact: true })).toBeVisible();
  await expect(editor.getByText('Version on disk now', { exact: true })).toBeVisible();
  await expect(editor.getByLabel('Your version (not saved)')).toHaveValue(EDITED);
  await expect(editor.getByLabel('Version on disk now')).toHaveValue(ON_DISK);
  await expect(
    editor.getByRole('button', { name: 'Use the disk version', exact: true }),
  ).toBeVisible();
  await expect(
    editor.getByRole('button', { name: 'Save mine over the disk version', exact: true }),
  ).toBeVisible();
  await shot('04-conflict-two-panes.png');
  await editor.getByRole('button', { name: 'Use the disk version', exact: true }).click();
  await expect(editor.getByRole('textbox')).toHaveValue(ON_DISK);
  await endStep();
});

test('step 5 — upload a file whose name is Persian', async () => {
  startStep('5');
  fixturePath = await panel.payload(PERSIAN, UPLOAD_BODY);
  await page.locator('input[type="file"]').setInputFiles(fixturePath);
  await flash('1 uploaded');
  await expect(page.getByRole('list', { name: 'Uploads in this batch' })).toContainText('Done');
  await expect(row(PERSIAN)).toBeVisible();
  await shot('05-upload-persian-name.png');
  await endStep();
});

test('step 6 — that file downloads: href, download attribute, and the bytes Chrome saves', async () => {
  startStep('6');
  await expand(PERSIAN);
  const link = detail(PERSIAN).getByRole('link', { name: 'Download', exact: true });
  const href = await link.getAttribute('href');
  expect(href, 'the row offers a download link').not.toBeNull();
  const target = new URL(href ?? '', page.url());
  expect(target.origin, 'its href is same-origin').toBe(new URL(page.url()).origin);
  expect(target.pathname, 'its href addresses the download route').toContain('/download');
  // The intent is stated on the anchor; the server's `Content-Disposition` still names the file.
  expect(await link.getAttribute('download'), 'the download attribute names the file').toBe(PERSIAN);

  const source = fixturePath;
  if (source === null) throw new Error('the fixture step 5 uploaded is no longer there');
  const before = page.url();
  const dir = await mkdtemp(join(tmpdir(), 'panel-e2e-download-'));
  try {
    // Registered **before** the click: a navigation instead of a download fails here rather
    // than passing quietly, and `waitForEvent` is what turns "it looks like a link" into evidence.
    const waiting = page.waitForEvent('download', { timeout: 15_000 });
    await link.click();
    const download = await waiting;
    expect(await download.failure(), 'the download finished without a failure').toBeNull();
    expect(download.suggestedFilename(), 'the browser keeps the uploaded file name').toBe(PERSIAN);
    const saved = join(dir, 'saved-by-chrome');
    await download.saveAs(saved);
    const [chromeSaved, uploaded] = await Promise.all([readFile(saved), readFile(source)]);
    expect(chromeSaved.length, 'the saved file is as long as the fixture that was uploaded').toBe(
      uploaded.length,
    );
    expect(chromeSaved.equals(uploaded), 'every saved byte is a byte the walk uploaded').toBe(true);
    // Internally compared, so no secret-bearing URL can reach a failure message.
    expect(page.url() === before, 'the walk never navigated away from the panel').toBe(true);
    await expect(files()).toBeVisible();
    await page.getByRole('button', { name: 'Refresh', exact: true }).click();
    await expect(row(PERSIAN)).toBeVisible();
    await expect(row('notes.txt')).toBeVisible();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  await endStep();
});

test('step 7 — rename dialog cancelled, delete empty, refuse non-empty', async () => {
  startStep('7');
  await expand('docs');
  await detail('docs').getByRole('button', { name: 'Rename', exact: true }).click();
  const rename = dialog('Rename docs');
  await expect(rename.getByLabel('Name')).toHaveValue('docs');
  await rename.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(rename).toBeHidden();
  await expect(row('docs')).toBeVisible();
  await detail('docs').getByRole('button', { name: 'Delete', exact: true }).click();
  const confirm = dialog('Delete docs?');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await flash('Deleted docs.');
  await expect(row('docs')).toHaveCount(0);
  // The refusal needs a folder with contents, written straight into the workspace and
  // picked up by the toolbar's Refresh — the browser is not asked to create it.
  const folder = panel.workspacePath(projectUuid(), NON_EMPTY);
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'inner.txt'), 'inside\n', 'utf8');
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(row(NON_EMPTY)).toBeVisible();
  await expand(NON_EMPTY);
  await detail(NON_EMPTY).getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog(`Delete ${NON_EMPTY}?`)
    .getByRole('button', { name: 'Delete', exact: true })
    .click();
  const refusal = page
    .getByRole('alert')
    .filter({ hasText: 'That folder is not empty. Nothing here removes a folder that still has contents.' });
  await expect(refusal).toBeVisible();
  await expect(row(NON_EMPTY)).toBeVisible();
  await shot('07-rename-delete-not-empty.png');
  await endStep();
});

test('step 8 — Ctrl+K opens the command palette, Escape closes it', async () => {
  startStep('8');
  // Focus is put on a control first: the palette deliberately ignores the chord while a
  // text field owns the keyboard, so a test that leaves focus in the editor tests nothing.
  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog', { name: 'Command palette' });
  await expect(palette).toBeVisible();
  await expect(palette.getByRole('combobox')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  await endStep();
});

test('step 9 — Persian locale: dir=rtl on <html> and the listing still renders', async () => {
  startStep('9');
  await page.getByRole('radio', { name: 'فارسی' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  caption = 'پرونده‌ها با نوع، اندازه و زمان تغییر';
  await page.getByRole('tab', { name: 'خلاصه', exact: true }).click();
  await page.getByRole('tab', { name: 'پرونده‌ها', exact: true }).click();
  await expect(files()).toBeVisible();
  await expect(row('notes.txt')).toBeVisible();
  await expect(row(PERSIAN)).toBeVisible();
  await shot('09-persian-rtl-listing.png');
  await endStep();
});
