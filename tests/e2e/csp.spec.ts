import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  expect,
  test,
  type BrowserContext,
  type ConsoleMessage,
  type Dialog,
  type Locator,
  type Page,
  type Request,
  type Route,
} from '@playwright/test';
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
/** The four screenshots this stage delivers; zipped into `m23-p6c2-ui-shots.zip` afterwards. */
const UI_SHOTS = join(homedir(), 'm22-prompts', 'm23-p6c2-ui-shots');
const CSP_CONSOLE = /Content Security Policy|Refused to (load|execute|apply|connect|frame)/i;
const SLUG = 'walk-project';
const SAVED = 'text saved by the walk';
const EDITED = 'text typed again before the conflict';
const ON_DISK = 'text written to disk behind the editor';
const PERSIAN = 'گزارش-آزمایشی.txt'.normalize('NFC');
/** The uploaded fixture's bytes: written by step 5, read back by the download in step 6. */
const UPLOAD_BODY = 'uploaded by the walk\n';
const NON_EMPTY = 'keep';

/** The slow proof's file: 320KiB, so the advertised 256KiB chunk size is split in two. */
const SLOW_FILE = 'slow-upload-payload.bin';
const SLOW_BYTES = 320 * 1024;
/** ~6KiB/s: the first chunk (262144 bytes) then needs ~43s of real network time. */
const SLOW_UPLOAD_BPS = 6 * 1024;
/** The quick Persian case's speed: figures that stay readable without a 40-second wait. */
const RTL_FILE = 'پیشرفت-بارگذاری.bin'.normalize('NFC');
const RTL_BYTES = 128 * 1024;
const RTL_UPLOAD_BPS = 6 * 1024;
/** Written into the middle of both fixtures: a console line carrying it would be body logging. */
const BODY_MARKER = 'CHUNK-UPLOAD-BODY-MUST-NOT-BE-LOGGED';
/** The upload list's region name, once per dictionary (`files.uploadList`). */
const UPLOADS_EN = 'Uploads in this batch';
const UPLOADS_FA = 'بارگذاری‌های همین دسته';
const FILES_CAPTION_EN = 'Files with their kind, size and modification time';
const FILES_CAPTION_FA = 'پرونده‌ها با نوع، اندازه و زمان تغییر';
/** The English phase words `PHASE_KEYS` prints, and their Persian twins. */
const PHASE = {
  en: { uploading: 'Uploading', finalizing: 'Finishing', failed: 'Failed', done: 'Done' },
  fa: { uploading: 'در حال بارگذاری', failed: 'ناموفق', done: 'انجام شد' },
} as const;
const RETRY_FA = 'این پرونده دوباره آزموده شود';

let panel: Panel;
let context: BrowserContext;
let page: Page;
/** The listing's region name, in the locale the walk is currently in. */
let caption = FILES_CAPTION_EN;
let current: Step | null = null;
let failed = false;
const steps: Step[] = [];
const cspEvents: CspViolation[] = [];
const cspConsole: string[] = [];
const pageErrors: string[] = [];
const noise: string[] = [];
/** Where step 5 wrote the fixture it uploaded — outside the repo, as `payload()` promises. */
let fixturePath: string | null = null;

/**
 * What the picker's protocol looks like **from the network**, recorded request by request.
 *
 * This is what turns "the UI showed a progress bar" into evidence: `create` opens a job,
 * `chunk` carries the bytes, `finalize` commits them, and `legacy` — the old
 * `PUT /files?path=` body upload — is the one thing the picker must never send again.
 * Classification is by method *and* path shape, so the editor's `PUT /file?path=` (singular,
 * a save) cannot be mistaken for a legacy upload.
 */
type WireKind = 'legacy' | 'create' | 'chunk' | 'status' | 'finalize' | 'abort' | 'other';

interface Wire {
  /** The step in force when the request started; `-` for the gaps between tests. */
  readonly step: string;
  readonly kind: WireKind;
  /** When the request went out, and when its response came back (`null` = none yet). */
  readonly at: number;
  end: number | null;
  /** The request body's size in bytes, read from Playwright — never from a header we set. */
  bytes: number;
  status: number | null;
}

/** Every request the page has sent, in order. Scoped per step by `wireOf`. */
const wire: Wire[] = [];

function kindOf(request: Request): WireKind {
  const url = new URL(request.url());
  const path = url.pathname;
  const method = request.method();
  if (method === 'PUT' && path.endsWith('/files') && url.searchParams.has('path')) return 'legacy';
  if (method === 'PUT' && path.endsWith('/chunk') && path.includes('/uploads/')) return 'chunk';
  if (method === 'POST' && path.endsWith('/uploads')) return 'create';
  if (method === 'POST' && path.endsWith('/finalize')) return 'finalize';
  if (method === 'POST' && path.endsWith('/abort')) return 'abort';
  if (method === 'GET' && /\/uploads\/[^/]+$/.test(path)) return 'status';
  return 'other';
}

/** One step's requests — or one test's, since the new cases call `startStep` too. */
function wireOf(step: string): Wire[] {
  return wire.filter((entry) => entry.step === step);
}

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
  // Closed, so a request that fires *between* tests is recorded under no step at all
  // rather than quietly inheriting this one's label.
  current = null;
}

/**
 * Screenshot of the page alone, but only once nothing secret is on it.
 *
 * `fullPage` is for the four screenshots this stage delivers: the upload list sits below
 * the table, and a viewport shot of a mid-upload row would crop the very thing it is
 * meant to show.
 */
async function shot(name: string, dir: string = SHOTS, fullPage = false): Promise<void> {
  const shown = await page.evaluate((values) => {
    const held = [...document.querySelectorAll('input, textarea')].filter((one) => {
      const value = (one as HTMLInputElement | HTMLTextAreaElement).value;
      return value !== '' && values.includes(value);
    }).length;
    return held + values.filter((one) => document.body.innerText.includes(one)).length;
  }, [...panel.secrets()]);
  expect(shown, 'password, code or secret material must not be on screen for a screenshot').toBe(0);
  await page.screenshot({ path: join(dir, name), fullPage });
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
/** The batch's upload list — a `<ul>` named by `files.uploadList`, in the current dictionary. */
const uploads = (listName: string): Locator => page.getByRole('list', { name: listName });
/** One picked file's row inside it: name, phase word, `<progress>`, bytes, percentage. */
const uploadItem = (listName: string, name: string): Locator =>
  uploads(listName).getByRole('listitem').filter({ hasText: name });
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** What one upload row is showing at a moment in time. */
interface ProgressSample {
  readonly at: number;
  readonly value: number;
  readonly max: number;
  readonly phase: string;
  readonly counts: string;
  readonly percent: string;
}

/**
 * The row's figures as the operator would read them, pulled straight out of the DOM:
 * the native `<progress>` value, the phase word, `{sent} of {total}` and the percentage.
 *
 * `null` when no row is on screen (yet). Nothing here dispatches an event or writes a
 * value — the test observes, it does not manufacture, progress.
 */
async function sampleProgress(): Promise<ProgressSample | null> {
  const read = await page.evaluate(() => {
    const bar = document.querySelector('progress.files-upload-progress');
    if (!(bar instanceof HTMLProgressElement)) return null;
    const item = bar.closest('li');
    if (item === null) return null;
    const words = [...item.querySelectorAll('span')];
    const figures = words.filter((one) => one.classList.contains('mono'));
    return {
      value: bar.value,
      max: bar.max,
      phase: words[0]?.textContent ?? '',
      counts: figures[0]?.textContent ?? '',
      percent: figures[1]?.textContent ?? '',
    };
  });
  return read === null ? null : { at: Date.now(), ...read };
}

/**
 * Chromium's own network emulation, as the two throttled cases use it.
 *
 * `uploadThroughput` slows the request *body* down — real bytes, over the real socket, to
 * the real server this suite boots — while `downloadThroughput: -1` leaves responses alone,
 * so a 320KiB upload crawls at ~6KiB/s and the page's own reads do not. `restore()` turns
 * the throttle off again and is called from each case's `finally`, whatever happened before.
 */
async function openThrottle(): Promise<{
  slow: (bytesPerSecond: number) => Promise<void>;
  restore: () => Promise<void>;
}> {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  const slow = async (bytesPerSecond: number): Promise<void> => {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 0,
      downloadThroughput: -1,
      uploadThroughput: bytesPerSecond,
    });
  };
  return { slow, restore: () => slow(-1) };
}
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

/**
 * The project's Files page — reached again if this case is not running in the worker
 * that walked there.
 *
 * Playwright retires a worker whenever it must, and a fresh worker runs `beforeAll`
 * again: a new panel, a new context, a page still on `about:blank`. The three cases this
 * stage added run *after* the nine-step walk, so they cannot assume its address — and a
 * locator aimed at an empty document waits forever instead of failing. Signing in and
 * opening `SLUG` is exactly what steps 1 and 2 do; on the usual path (the same worker,
 * the address already on a project) this returns after reading the URL.
 */
async function ensureProject(): Promise<void> {
  if (/\/projects\/[0-9a-f-]+/i.test(page.url())) return;
  await page.goto(panel.baseUrl);
  const signIn = page.getByRole('heading', { name: 'Sign in' });
  const shell = page.getByRole('navigation', { name: 'Control Panel' });
  // Either face of the panel, polled rather than raced, so no promise is left to reject.
  await expect
    .poll(
      async () =>
        (await signIn.isVisible().catch(() => false)) ||
        (await shell.isVisible().catch(() => false)),
      { timeout: 15_000, message: 'the panel must show its sign-in form or its shell' },
    )
    .toBe(true);
  if (await signIn.isVisible().catch(() => false)) {
    // A fresh context carries no session, so this is the normal fresh-worker path.
    await page.locator('#username').fill(panel.username);
    await page.locator('#password').fill(panel.password);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByRole('heading', { name: 'Second factor' })).toBeVisible();
    await page.locator('#code').fill(panel.code());
    await page.getByRole('button', { name: 'Verify' }).click();
    await expect(shell).toBeVisible();
  }
  await page.getByRole('link', { name: 'Projects' }).click();
  await expect(page.getByRole('heading', { name: 'Projects' })).toBeVisible();
  const project = page.getByRole('link', { name: SLUG, exact: true });
  const empty = page.getByText('No projects yet. Create the first one.', { exact: true });
  await expect
    .poll(
      async () =>
        (await project.isVisible().catch(() => false)) ||
        (await empty.isVisible().catch(() => false)),
      { timeout: 15_000, message: 'the project list must show the project or the empty state' },
    )
    .toBe(true);
  if (!(await project.isVisible().catch(() => false))) {
    await page.getByLabel('Name').fill(SLUG);
    await page.getByRole('button', { name: 'Create a project', exact: true }).click();
    await flash(`Created ${SLUG}.`);
  }
  await project.click();
  await expect(page.getByRole('heading', { name: SLUG, exact: true })).toBeVisible();
  // Files, by its name in whichever dictionary this panel starts in.
  await page.getByRole('tab', { name: /^(Files|پرونده‌ها)$/u }).click();
}

test.beforeAll(async ({ browser }) => {
  panel = await startPanel();
  await mkdir(SHOTS, { recursive: true });
  await mkdir(UI_SHOTS, { recursive: true });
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
  /**
   * Every request, for the protocol assertions: when it went out, how big its body was
   * and what it answered.
   *
   * `postDataBuffer` is read asynchronously and only to be compared against a number the
   * test already knows — no URL, header or body is printed anywhere, and the entries are
   * labelled with the step in force so each case can ask for its own.
   */
  const inFlight = new Map<Request, Wire>();
  /** `postDataBuffer()` is synchronous: whatever it can give is all it will ever give. */
  const bodyBytes = (request: Request): number => request.postDataBuffer()?.length ?? 0;
  page.on('request', (request) => {
    const entry: Wire = {
      step: current?.name ?? '-',
      kind: kindOf(request),
      at: Date.now(),
      end: null,
      bytes: bodyBytes(request),
      status: null,
    };
    wire.push(entry);
    inFlight.set(request, entry);
  });
  page.on('response', (response) => {
    const request = response.request();
    const entry = inFlight.get(request);
    if (entry === undefined) return;
    // Read again on the way out: a body Playwright could not hand over when the request
    // started is the only other moment it can be asked for.
    if (entry.bytes === 0) entry.bytes = bodyBytes(request);
    entry.end = Date.now();
    entry.status = response.status();
  });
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
  await expect(uploadItem(UPLOADS_EN, PERSIAN)).toContainText(PHASE.en.done);
  await expect(row(PERSIAN)).toBeVisible();
  await shot('05-upload-persian-name.png');

  // What the picker put on the wire, rather than what it displayed: a job opened (metadata),
  // a chunk carrying the bytes, a commit — and never the legacy `PUT /files?path=` body
  // upload this stage replaced. This is the step's whole claim now.
  const entries = wireOf('5');
  const counted = (kind: WireKind): number => entries.filter((entry) => entry.kind === kind).length;
  expect(counted('create'), 'POST /uploads opened the job').toBeGreaterThanOrEqual(1);
  expect(counted('chunk'), 'the bytes went up as a chunk').toBeGreaterThanOrEqual(1);
  expect(counted('finalize'), 'POST /finalize committed it').toBeGreaterThanOrEqual(1);
  expect(counted('legacy'), 'the picker never sent the legacy body upload').toBe(0);
  const chunk = entries.find((entry) => entry.kind === 'chunk');
  if (chunk === undefined) throw new Error('the picker sent no chunk at all');
  // The body size arrives on its own CDP round trip; polled rather than assumed.
  await expect.poll(() => chunk.bytes).toBeGreaterThan(0);
  expect(chunk.status, 'the chunk was accepted').toBe(200);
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
  caption = FILES_CAPTION_FA;
  await page.getByRole('tab', { name: 'خلاصه', exact: true }).click();
  await page.getByRole('tab', { name: 'پرونده‌ها', exact: true }).click();
  await expect(files()).toBeVisible();
  await expect(row('notes.txt')).toBeVisible();
  await expect(row(PERSIAN)).toBeVisible();
  await shot('09-persian-rtl-listing.png');
  await endStep();
});

/**
 * The long proof: a real 320KiB file over a connection that really is slow.
 *
 * Nothing here is fulfilled, mocked or dispatched. Chromium's own network emulation
 * (`Network.emulateNetworkConditions`, sent through CDP) throttles the request *body* to
 * ~6KiB/s, which makes the advertised 256KiB chunk take ~43 seconds of real network time —
 * long enough to watch the row climb while the server has acknowledged none of it.
 *
 * The throttle goes on only after the walk has signed in and created its project, and comes
 * off again the moment the first chunk lands, in `finally` as well as on the happy path.
 * The case carries its own 120s timeout, which is the figure the config already gives every
 * test; nothing else about the suite's timing is touched.
 */
test('slow upload — a throttled 320KiB file, progress before the first chunk is acknowledged', async () => {
  test.setTimeout(120_000);
  startStep('slow');
  /** Raw console text and page errors: held in memory for one assertion, never printed. */
  const raw: string[] = [];
  const onConsole = (message: ConsoleMessage): void => {
    raw.push(message.text());
  };
  const onPageError = (error: Error): void => {
    raw.push(error.message);
  };
  page.on('console', onConsole);
  page.on('pageerror', onPageError);

  let restoreCdp: (() => Promise<void>) | null = null;
  let dir: string | null = null;
  try {
    // The walk left the panel in Persian; this case, and the screenshot it delivers, are English.
    await ensureProject();
    await page.getByRole('radio', { name: 'English' }).click();
    caption = FILES_CAPTION_EN;
    await expect(page.getByRole('tab', { name: 'Files', exact: true })).toBeVisible();
    expect(await page.locator('html').getAttribute('dir'), 'the panel is back in ltr').not.toBe('rtl');

    const throttle = await openThrottle();
    restoreCdp = throttle.restore;

    dir = await mkdtemp(join(tmpdir(), 'panel-e2e-slow-'));
    const source = join(dir, SLOW_FILE);
    const bytes = Buffer.alloc(SLOW_BYTES);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 31 + 7) % 256;
    bytes.write(BODY_MARKER, Math.floor(SLOW_BYTES / 2), 'utf8');
    await writeFile(source, bytes);

    await throttle.slow(SLOW_UPLOAD_BPS);
    const started = Date.now();
    await page.locator('input[type="file"]').setInputFiles(source);
    const item = uploadItem(UPLOADS_EN, SLOW_FILE);

    // Sample until the first chunk is answered: every reading taken before that moment is,
    // by construction, progress shown before anything at all was acknowledged.
    const deadline = Date.now() + 75_000;
    const samples: ProgressSample[] = [];
    let ackAt: number | null = null;
    let screenshotTaken = false;
    while (ackAt === null) {
      if (Date.now() > deadline) {
        throw new Error('the throttled file never had its first chunk acknowledged');
      }
      const sample = await sampleProgress();
      if (sample !== null) samples.push(sample);
      expect(sample?.phase, 'the row did not fail while its first chunk was in flight').not.toBe(
        PHASE.en.failed,
      );
      if (sample !== null && !screenshotTaken && sample.value >= 0.1 && sample.phase === PHASE.en.uploading) {
        await shot('en-progress.png', UI_SHOTS, true);
        screenshotTaken = true;
      }
      const landed = wireOf('slow').find((entry) => entry.kind === 'chunk' && entry.status !== null);
      if (landed !== undefined) ackAt = landed.end ?? landed.at;
      if (ackAt === null) await sleep(500);
    }
    expect(screenshotTaken, 'an English progress screenshot was taken mid-upload').toBe(true);

    // Released on the happy path too, so the wait for `Done` is not itself throttled.
    await restoreCdp();

    await expect(item).toContainText(PHASE.en.done);
    await flash('1 uploaded');
    await expect(row(SLOW_FILE)).toBeVisible();
    await shot('completed.png', UI_SHOTS, true);

    // What the wire says, independently of what the row said.
    const entries = wireOf('slow');
    const chunks = entries.filter((entry) => entry.kind === 'chunk');
    const settled = chunks.filter((entry) => entry.status !== null && entry.end !== null);
    expect(chunks.length, 'the file went up in at least two protocol chunks').toBeGreaterThanOrEqual(2);
    expect(settled.length, 'every chunk was answered').toBe(chunks.length);
    const longestChunkMs = Math.max(...settled.map((entry) => (entry.end ?? entry.at) - entry.at));
    expect(longestChunkMs, 'the slowest chunk really took over 31 seconds').toBeGreaterThanOrEqual(31_000);
    const maxChunkBytes = Math.max(...chunks.map((entry) => entry.bytes));
    expect(maxChunkBytes, 'the chunk bodies were read').toBeGreaterThan(0);
    expect(maxChunkBytes, 'and none exceeded the advertised 256KiB').toBeLessThanOrEqual(262_144);
    const legacyUploadRequests = entries.filter((entry) => entry.kind === 'legacy').length;
    expect(legacyUploadRequests, 'the picker never fell back to PUT /files?path=').toBe(0);
    expect(entries.filter((entry) => entry.kind === 'create').length, 'one job was opened').toBeGreaterThanOrEqual(1);
    const finalized = entries.some((entry) => {
      const status = entry.status;
      return entry.kind === 'finalize' && status !== null && status >= 200 && status < 300;
    });
    expect(finalized, 'and the job was committed').toBe(true);

    // Percentage and bytes moved while nothing had been acknowledged yet.
    const before = samples.filter((sample) => sample.at < (ackAt ?? 0));
    expect(before.length, 'readings taken before the first ack').toBeGreaterThanOrEqual(2);
    const distinct = [...new Set(before.map((sample) => sample.value))];
    expect(distinct.length, 'the percentage changed before the first ack').toBeGreaterThanOrEqual(2);
    expect(before[before.length - 1]?.value ?? 0, 'and it moved up, never back').toBeGreaterThan(
      before[0]?.value ?? 0,
    );
    expect(before.some((sample) => sample.value > 0), 'non-zero progress was on screen').toBe(true);
    expect(
      before.every((sample) => sample.value >= 0 && sample.value <= 1),
      'the figure stayed a fraction of the file',
    ).toBe(true);
    expect(
      before.some((sample) => sample.phase === PHASE.en.uploading),
      'while the row said Uploading',
    ).toBe(true);
    expect(before.some((sample) => /\bof\b/.test(sample.counts)), 'the EN bytes line was shown').toBe(true);
    expect(before.some((sample) => /%$/.test(sample.percent)), 'and a percentage with it').toBe(true);

    // The download: the same bytes, by length and by hash.
    await expand(SLOW_FILE);
    const link = detail(SLOW_FILE).getByRole('link', { name: 'Download', exact: true });
    const saved = join(dir, 'saved-by-chrome');
    const waiting = page.waitForEvent('download', { timeout: 15_000 });
    await link.click();
    const download = await waiting;
    expect(await download.failure(), 'the download finished without a failure').toBeNull();
    await download.saveAs(saved);
    const chromeSaved = await readFile(saved);
    const digest = (data: Buffer): string => createHash('sha256').update(data).digest('hex');
    const integrity = chromeSaved.equals(bytes) && digest(chromeSaved) === digest(bytes);
    expect(integrity, 'the downloaded bytes are the bytes this case wrote').toBe(true);
    expect(chromeSaved.length, 'and there are exactly SLOW_BYTES of them').toBe(SLOW_BYTES);

    // No credential and none of the body in any console line or page error, raw as printed.
    const leaking = raw.filter(
      (line) => [...panel.secrets()].some((secret) => line.includes(secret)) || line.includes(BODY_MARKER),
    );
    expect(leaking.length, 'nothing logged a secret or the uploaded body').toBe(0);

    await drainCsp();
    const cspViolations = cspEvents.length;
    await endStep();
    expect(cspViolations, 'no securitypolicyviolation during the throttled upload').toBe(0);

    const elapsedMs = Date.now() - started;
    expect(elapsedMs, 'the case lasted at least as long as its slowest chunk').toBeGreaterThanOrEqual(
      longestChunkMs,
    );
    // The one line this case prints: measured values only, no id, URL, name or cookie.
    console.log(
      `BROWSER_CHUNK_UPLOAD_TRACE ${JSON.stringify({
        longestChunkMs,
        elapsedMs,
        chunkRequests: chunks.length,
        maxChunkBytes,
        legacyUploadRequests,
        progressBeforeFirstAck: true,
        finalized,
        integrity,
        cspViolations,
      })}`,
    );
  } finally {
    if (restoreCdp !== null) await restoreCdp().catch(() => undefined);
    page.off('console', onConsole);
    page.off('pageerror', onPageError);
    if (dir !== null) await rm(dir, { recursive: true, force: true });
  }
});

/**
 * The `finalizing` label: one quick fixture with a **test-only response hold**.
 *
 * The finalize reply is passed straight through — `route.continue()`, never a `fulfill`,
 * never a fabricated server answer — just four seconds later than the network would deliver
 * it, which is long enough for the row's own phase to be on screen and shot. It lives here
 * rather than in the long proof precisely so that proof stays real end to end.
 */
test('finalizing — the commit label, held by a test-only response delay', async () => {
  startStep('finalizing');
  await ensureProject();
  if ((await page.locator('html').getAttribute('dir')) === 'rtl') {
    await page.getByRole('radio', { name: 'English' }).click();
  }
  caption = FILES_CAPTION_EN;
  await expect(page.getByRole('tab', { name: 'Files', exact: true })).toBeVisible();
  await expect(files()).toBeVisible();

  const dir = await mkdtemp(join(tmpdir(), 'panel-e2e-finalizing-'));
  const name = 'held-while-the-commit-label-shows.txt';
  await writeFile(join(dir, name), 'body held while the label is shot\n', 'utf8');
  let held = 0;
  const hold = async (route: Route): Promise<void> => {
    held += 1;
    await sleep(4_000);
    await route.continue();
  };
  await page.route('**/uploads/*/finalize', hold);
  try {
    await page.locator('input[type="file"]').setInputFiles(join(dir, name));
    const item = uploadItem(UPLOADS_EN, name);
    await expect(item).toContainText(PHASE.en.finalizing, { timeout: 10_000 });
    await shot('finalizing.png', UI_SHOTS, true);
    expect(held, 'the label was shown while a real finalize was still in flight').toBeGreaterThan(0);
    await expect(item).toContainText(PHASE.en.done, { timeout: 15_000 });
    await flash('1 uploaded');
    await endStep();
  } finally {
    await page.unroute('**/uploads/*/finalize');
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * Persian figures on screen, and the retry a failed row offers — both quick.
 *
 * The create is refused at the *network* (the request never reaches the server), so the row
 * fails the way a real outage makes it fail, after the bounded number of attempts rather
 * than instantly: that count is asserted. Its retry button is then clicked with the refusal
 * lifted, and the second attempt runs against the real server, throttled to ~6KiB/s so the
 * Persian bytes line is readable rather than a flash.
 */
test('rtl progress — Persian figures on screen, and the retry a failed row offers', async () => {
  startStep('rtl');
  // A fresh worker's panel starts in English and has no project: rebuild before Persian.
  await ensureProject();
  caption = FILES_CAPTION_FA;
  await page.getByRole('radio', { name: 'فارسی' }).click();
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await page.getByRole('tab', { name: 'پرونده‌ها', exact: true }).click();
  await expect(files()).toBeVisible();

  let restoreCdp: (() => Promise<void>) | null = null;
  let dir: string | null = null;
  try {
    const throttle = await openThrottle();
    restoreCdp = throttle.restore;

    dir = await mkdtemp(join(tmpdir(), 'panel-e2e-rtl-'));
    const source = join(dir, RTL_FILE);
    const bytes = Buffer.alloc(RTL_BYTES);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = (index * 17 + 3) % 256;
    bytes.write(BODY_MARKER, Math.floor(RTL_BYTES / 2), 'utf8');
    await writeFile(source, bytes);

    let refused = 0;
    const refuse = async (route: Route): Promise<void> => {
      refused += 1;
      await route.abort('failed');
    };
    await page.route('**/uploads', refuse);
    await page.locator('input[type="file"]').setInputFiles(source);
    const item = uploadItem(UPLOADS_FA, RTL_FILE);
    await expect(item).toContainText(PHASE.fa.failed, { timeout: 20_000 });
    expect(refused, 'the create was attempted the bounded number of times, then gave up').toBe(3);

    const retry = item.getByRole('button', { name: RETRY_FA });
    await expect(retry, 'a failed row offers its retry').toBeVisible();
    expect(
      await item.evaluate((element) => getComputedStyle(element).direction),
      'the upload row lays out right to left',
    ).toBe('rtl');
    expect((await sampleProgress())?.value ?? -1, 'and a failed row claims no progress').toBe(0);

    // Lift the refusal and slow the second attempt down, so its figures are readable.
    await page.unroute('**/uploads', refuse);
    await throttle.slow(RTL_UPLOAD_BPS);
    await retry.click();

    const deadline = Date.now() + 20_000;
    let mid: ProgressSample | null = null;
    while (Date.now() < deadline && mid === null) {
      const sample = await sampleProgress();
      if (sample !== null && sample.value > 0 && sample.value < 0.95 && sample.phase === PHASE.fa.uploading) {
        mid = sample;
      }
      if (mid === null) await sleep(200);
    }
    expect(mid, 'a Persian row part-way through its file').not.toBeNull();
    expect(mid?.counts ?? '', 'the bytes are written in Persian').toContain('از');
    expect(mid?.percent ?? '', 'and a percentage goes with them').not.toBe('');
    await shot('fa-progress.png', UI_SHOTS, true);

    await restoreCdp();
    await expect(item).toContainText(PHASE.fa.done, { timeout: 15_000 });

    const entries = wireOf('rtl');
    expect(entries.filter((entry) => entry.kind === 'legacy').length, 'never the legacy upload').toBe(0);
    expect(entries.filter((entry) => entry.kind === 'chunk').length, 'the retry went up in chunks').toBeGreaterThanOrEqual(1);
  } finally {
    if (restoreCdp !== null) await restoreCdp().catch(() => undefined);
    await page.unroute('**/uploads').catch(() => undefined);
    if (dir !== null) await rm(dir, { recursive: true, force: true });
  }
  await endStep();
});

/**
 * The batch belongs to the page that started it — asserted on the wire, where a future
 * unmount bug has to show up.
 *
 * Two facts a source scan cannot prove: a *replaced* batch retires the job it abandoned —
 * one silent abort POST for the upload it will never finish — and leaving the page mid-batch
 * stops it: the in-flight chunk is cancelled, nothing further is dispatched, and the same
 * single courtesy goes out with no prompt raised for a screen that is already gone. The
 * committed row of the batch in between is retired by nothing.
 */
test('lifecycle — a replaced batch retires its open job; leaving the page stops the batch', async () => {
  test.setTimeout(120_000);
  startStep('lifecycle');
  // The walk left the panel in Persian; this case speaks English.
  await ensureProject();
  if ((await page.locator('html').getAttribute('dir')) === 'rtl') {
    await page.getByRole('radio', { name: 'English' }).click();
  }
  caption = FILES_CAPTION_EN;
  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await expect(files()).toBeVisible();

  /** Every browser dialog this case would have raised — of which there may be none at all. */
  const dialogs: string[] = [];
  const onDialog = (dialog: Dialog): void => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss().catch(() => undefined);
  };
  /** The upload ids as the wire addressed them, in order: lost, committed, held. */
  const chunkIds: string[] = [];
  /** The ids the courtesy retirement went out for, in order. */
  const retiredIds: string[] = [];
  const onRequest = (request: Request): void => {
    const path = new URL(request.url()).pathname;
    const chunk = /\/uploads\/([^/]+)\/chunk$/.exec(path);
    if (chunk?.[1] !== undefined && !chunkIds.includes(chunk[1])) chunkIds.push(chunk[1]);
    if (request.method() === 'POST' && /\/uploads\/[^/]+\/abort$/.test(path)) {
      retiredIds.push(path.split('/').at(-2) ?? '');
    }
  };
  page.on('dialog', onDialog);
  page.on('request', onRequest);

  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), 'panel-e2e-lifecycle-'));

    // ── A batch whose chunks never arrive: the row fails, its job stays open ────────
    const lostName = 'lost-chunks.bin';
    await writeFile(join(dir, lostName), Buffer.alloc(4 * 1024, 3));
    let refused = 0;
    const refuseChunks = async (route: Route): Promise<void> => {
      refused += 1;
      await route.abort('failed');
    };
    // A chunk PUT carries `?offset=`, and a glob has to match through to the end of the URL.
    await page.route('**/uploads/*/chunk*', refuseChunks);
    await page.locator('input[type="file"]').setInputFiles(join(dir, lostName));
    await expect(uploadItem(UPLOADS_EN, lostName)).toContainText(PHASE.en.failed, { timeout: 30_000 });
    expect(refused, 'the chunk was attempted the bounded number of times, then gave up').toBe(3);
    await page.unroute('**/uploads/*/chunk*', refuseChunks);
    expect(chunkIds, 'the failed batch opened exactly one job').toHaveLength(1);

    // ── A second batch replaces the rows: the abandoned job is retired on the way out ──
    const secondName = 'second-batch.bin';
    await writeFile(join(dir, secondName), Buffer.alloc(2 * 1024, 5));
    await page.locator('input[type="file"]').setInputFiles(join(dir, secondName));
    await expect(uploadItem(UPLOADS_EN, secondName)).toContainText(PHASE.en.done, { timeout: 30_000 });
    expect(chunkIds, 'the second batch opened its own job').toHaveLength(2);
    // The row that failed is gone, and so is the job it left open — one abort, addressed to
    // that job's id. Nothing else was retired: the committed job is never aborted.
    expect(retiredIds, 'the replaced batch retired its open job, and nothing else').toEqual([
      chunkIds[0]!,
    ]);

    // ── Leaving the page mid-batch: the batch stops, one courtesy goes out, no prompt ──
    const heldName = 'held-mid-flight.bin';
    await writeFile(join(dir, heldName), Buffer.alloc(600 * 1024, 7));
    let held = 0;
    const hold = async (route: Route): Promise<void> => {
      held += 1;
      await sleep(6_000);
      await route.continue().catch(() => undefined);
    };
    await page.route('**/uploads/*/chunk*', hold);
    await page.locator('input[type="file"]').setInputFiles(join(dir, heldName));
    await expect(uploadItem(UPLOADS_EN, heldName)).toContainText(PHASE.en.uploading, { timeout: 15_000 });
    expect(chunkIds, 'the held batch opened its own job').toHaveLength(3);

    await page.getByRole('tab', { name: 'Summary', exact: true }).click();
    const atLeave = wireOf('lifecycle').filter((entry) => entry.kind === 'chunk').length;
    await sleep(6_000);
    const afterLeave = wireOf('lifecycle').filter((entry) => entry.kind === 'chunk').length;
    expect(afterLeave, 'nothing further was dispatched after the page was left').toBe(atLeave);
    expect(held, 'the held chunk was cancelled, not re-sent').toBe(1);
    // The in-flight job — and only it — got the single courtesy retirement on the way out.
    expect(retiredIds).toEqual([chunkIds[0]!, chunkIds[2]!]);
    // The panel is alive on the summary tab: the batch raised no prompt, dropped no session,
    // and asked nothing of an operator on a screen that no longer exists.
    await expect(page.getByRole('tab', { name: 'Summary', exact: true })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    expect(dialogs, 'a departing batch asks no question of anyone').toEqual([]);

    await endStep();
  } finally {
    page.off('dialog', onDialog);
    page.off('request', onRequest);
    await page.unroute('**/uploads/*/chunk*').catch(() => undefined);
    if (dir !== null) await rm(dir, { recursive: true, force: true });
  }
});

/**
 * F3, at the keyboard: an outcome nobody can prove is protected **by the transport**, and
 * a "try again" click lifts nothing.
 *
 * The server only says `recovery: 'unknown'` from its boot-crash pass, so this case
 * **labels a fault injection**: the status route answers a fabricated unknown view for the
 * one job under test. The injection exists to *reach* that state; every assertion about it
 * is about the panel's real behaviour — the address-level requests the browser sent, the
 * row the operator is shown, and the live screen on the other side of the navigation.
 *
 * The scenario: a job fails with no proof of its fate, the operator clicks
 * "Try this file again", the retry's status read is deliberately slow to answer, and the
 * page leaves for the Summary tab **before the reply exists**. The leave must send no
 * abort — and no create, chunk or finalize either — behind the retry, and the panel must
 * still be a working Files page afterwards, able to run a fresh batch to Done.
 *
 * The genuine slow-upload integrity proof is untouched by this case: it stays in the
 * `slow` step, on the real server, with real chunk bodies.
 */
test('recovery — an unproved job survives a retry whose read the page left behind', async () => {
  test.setTimeout(180_000);
  startStep('recovery');
  await ensureProject();
  // The walk may have left the panel in Persian; this case speaks English.
  if ((await page.locator('html').getAttribute('dir')) === 'rtl') {
    await page.getByRole('radio', { name: 'English' }).click();
  }
  caption = FILES_CAPTION_EN;
  await page.getByRole('tab', { name: 'Files', exact: true }).click();
  await expect(files()).toBeVisible();

  /** Every browser dialog this case would have raised — of which there may be none. */
  const dialogs: string[] = [];
  const onDialog = (dialog: Dialog): void => {
    dialogs.push(`${dialog.type()}: ${dialog.message()}`);
    void dialog.dismiss().catch(() => undefined);
  };
  /** The upload ids as the wire addressed them, in order: unproved, then fresh. */
  const chunkIds: string[] = [];
  /** The ids any courtesy retirement went out for — which must stay empty throughout. */
  const retiredIds: string[] = [];
  const onRequest = (request: Request): void => {
    const path = new URL(request.url()).pathname;
    const chunk = /\/uploads\/([^/]+)\/chunk$/.exec(path);
    if (chunk?.[1] !== undefined && !chunkIds.includes(chunk[1])) chunkIds.push(chunk[1]);
    if (request.method() === 'POST' && /\/uploads\/[^/]+\/abort$/.test(path)) {
      retiredIds.push(path.split('/').at(-2) ?? '');
    }
  };
  page.on('dialog', onDialog);
  page.on('request', onRequest);

  // The three switches of the labelled fault injection, flipped from the test itself.
  /** Answer every status read with the fabricated `recovery: 'unknown'` view — on from the
   * first byte: it is what makes the job under test one nobody can prove. */
  let sayUnknown = true;
  /** Hold every status read open for `HOLD_MS` before it is answered at all. */
  let holdReads = false;
  /** Refuse this job's chunk bodies, so the row fails before anything is proven. */
  let refuseChunks = true;
  const HOLD_MS = 12_000;
  const refuse = async (route: Route): Promise<void> => {
    if (!refuseChunks) return route.continue().catch(() => undefined);
    await route.abort('failed');
  };
  const holdStatus = async (route: Route): Promise<void> => {
    if (holdReads) await sleep(HOLD_MS);
    if (sayUnknown) {
      // The injected view, in the shape `parseUploadView` accepts: this file's own byte
      // count and this job's own id, a state the journal could be holding, and the
      // verdict under test. Anything else is a contract error, not an unknown verdict.
      const path = new URL(route.request().url()).pathname;
      const uploadId = path.split('/').at(-1) ?? '';
      await route
        .fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            uploadId,
            bytes: 8 * 1024,
            maxBytes: 10 * 1024 * 1024,
            received: 0,
            chunkBytes: 262_144,
            state: 'open',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            recovery: 'unknown',
          }),
        })
        .catch(() => undefined);
      return;
    }
    await route.continue().catch(() => undefined);
  };
  // Registered once and switched from the test: a route removed mid-hold would cancel the
  // very read whose lifetime this case is about.
  await page.route('**/uploads/*/chunk*', refuse);
  await page.route('**/uploads/*', holdStatus);
  /** create/chunk/finalize/abort — every request that would *change* the journal. */
  const mutations = (): number =>
    wireOf('recovery').filter((entry) => entry.kind !== 'status' && entry.kind !== 'other')
      .length;

  let dir: string | null = null;
  try {
    dir = await mkdtemp(join(tmpdir(), 'panel-e2e-recovery-'));

    // ── A job nobody can prove: refused chunks, then a read that says "unknown" ─────
    const unprovedName = 'unproved.bin';
    await writeFile(join(dir, unprovedName), Buffer.alloc(8 * 1024, 9));
    await page.locator('input[type="file"]').setInputFiles(join(dir, unprovedName));
    const failedRow = uploadItem(UPLOADS_EN, unprovedName);
    await expect(failedRow).toContainText(PHASE.en.failed, { timeout: 45_000 });
    // The words on screen are the transport's verdict, not a generic network complaint:
    // the panel is telling the operator it does not *know*, and saying what to do about it.
    await expect(failedRow).toContainText('could not prove whether this file was saved');
    refuseChunks = false;
    expect(chunkIds, 'the unproved job opened exactly one identity').toHaveLength(1);
    expect(
      wireOf('recovery').filter((entry) => entry.kind === 'status'),
      'the unknown verdict came from three bounded reads, as the contract caps them',
    ).toHaveLength(3);
    expect(mutations(), 'create and one refused chunk — nothing else touched the journal')
      .toBe(2);
    expect(retiredIds, 'a job nobody can prove is retired by nothing').toEqual([]);

    // ── The manual retry: one read goes out, and the page leaves before it answers ───
    const beforeClick = mutations();
    holdReads = true;
    await failedRow.getByRole('button', { name: 'Try this file again' }).click();
    const readsBefore = wireOf('recovery').filter((entry) => entry.kind === 'status').length;
    await expect
      .poll(
        () => wireOf('recovery').filter((entry) => entry.kind === 'status').length,
        { timeout: 15_000, message: 'the retry asks the journal before it sends anything' },
      )
      .toBe(readsBefore + 1);
    const heldRead = wireOf('recovery').filter((entry) => entry.kind === 'status').at(-1);
    expect(heldRead, 'the held read is on the wire').toBeDefined();
    expect(heldRead?.end, 'and no reply has come back for it yet').toBeNull();
    expect(
      mutations(),
      'while the journal is deciding, the retry has sent no create, chunk, finalize or abort',
    ).toBe(beforeClick);

    // ── The leave, before the reply exists ──────────────────────────────────────────
    await page.getByRole('tab', { name: 'Summary', exact: true }).click();
    expect(
      mutations(),
      'leaving the page sent no mutation behind the retry',
    ).toBe(beforeClick);
    expect(heldRead?.end, 'the page was gone while the read was still outstanding').toBeNull();

    // The held read resolves after the page is gone; the client is cancelled with it.
    await sleep(HOLD_MS + 3_000);
    expect(
      mutations(),
      'and nothing arrived behind the delayed reply either',
    ).toBe(beforeClick);
    expect(
      retiredIds,
      'the unproved job was never aborted — the hold survived the click and the leave',
    ).toEqual([]);
    expect(heldRead?.end, 'the reply never reached a page that had already left').toBeNull();

    // ── The screen that was left behind is still a working panel ────────────────────
    const summaryTab = page.getByRole('tab', { name: 'Summary', exact: true });
    await expect(summaryTab, 'alive on the summary tab, not bounced to sign-in').toHaveAttribute(
      'aria-selected',
      'true',
    );
    const atUuid = projectUuid();
    await page.getByRole('tab', { name: 'Files', exact: true }).click();
    await expect(files(), 'the Files listing comes back').toBeVisible();
    expect(projectUuid(), 'still on the same project').toBe(atUuid);
    await expect(
      page.getByRole('heading', { name: 'Sign in' }),
      'no auth dialog and no sign-in screen after the leave',
    ).not.toBeVisible();
    expect(dialogs, 'the retry and the leave raised no prompt for anyone').toEqual([]);

    // ── And the recovered page runs a fresh batch to Done ───────────────────────────
    const freshName = 'fresh-after-recovery.bin';
    await writeFile(join(dir, freshName), Buffer.alloc(8 * 1024, 11));
    await page.locator('input[type="file"]').setInputFiles(join(dir, freshName));
    await expect(uploadItem(UPLOADS_EN, freshName)).toContainText(PHASE.en.done, {
      timeout: 45_000,
    });
    expect(
      chunkIds,
      'the fresh batch opened its own identity: the unproved job was reused by nobody',
    ).toHaveLength(2);
    expect(retiredIds, 'and no job was aborted at any point in this case').toEqual([]);
    expect(dialogs, 'not one prompt across the whole scenario').toEqual([]);

    await endStep();
  } finally {
    page.off('dialog', onDialog);
    page.off('request', onRequest);
    await page.unroute('**/uploads/*/chunk*').catch(() => undefined);
    await page.unroute('**/uploads/*').catch(() => undefined);
    if (dir !== null) await rm(dir, { recursive: true, force: true });
  }
});
