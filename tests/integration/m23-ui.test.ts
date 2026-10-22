import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { clientFiles, relativeToClient } from '../helpers/css.js';
import {
  SESSION_COOKIE,
  createAuthTestServer,
  enrollAccount,
  type AuthTestContext,
  type EnrolledAccount,
} from '../helpers/auth-harness.js';
import type { ProjectDto } from '../../src/shared/types.js';

/**
 * M2.3's client, as the scans a Node test can actually run — plus the one HTTP fact the
 * download link depends on and no source scan can prove.
 *
 * Vitest runs with `environment: 'node'` and the test tsconfig has no `jsx`, so nothing here
 * imports a `.tsx` file. What is left is source text, which is the right level for most of
 * these rules anyway: *which* module may build a URL, *which* primitive a screen reaches for,
 * and whether the one string that must never appear — `overwrite=1` — is anywhere in the
 * client at all.
 *
 * The last describe is different in kind: it drives the real server with the exact request a
 * browser makes when an operator clicks a download link — a top-level navigation, no CSRF
 * header, no `Origin`, `Sec-Fetch-Mode: navigate` — and asserts the response can only ever be
 * a download. That is what keeps a workspace `.html` from rendering on the panel's own origin
 * with the session in reach.
 */

/** Source with comments removed, so a rule is not satisfied by the sentence describing it. */
function code(file: string): string {
  return readFileSync(file, 'utf-8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function client(relative: string): string {
  const name = relative.slice(relative.lastIndexOf('/') + 1);
  return code(clientFiles(new RegExp(`^${name.replace('.', '\\.')}$`))[0]!);
}

/** The escape hatch the chunked upload is allowed — and only allowed — in one module. */
const XHR = /\bXMLHttpRequest\b/;

/** The editor's conflict branch, as source: everything a `412` puts on screen, and nothing else. */
function conflictBlock(source: string): string {
  return /if \(phase === 'conflict' && conflict !== null\)[\s\S]*?\n  }/.exec(source)?.[0] ?? '';
}

interface Scanned {
  rel: string;
  body: string;
}

function sources(): Scanned[] {
  return clientFiles(/\.(ts|tsx)$/).map((file) => ({
    rel: relativeToClient(file),
    body: code(file),
  }));
}

describe('M2.3 — the file browser keeps to its own side of the wire', () => {
  it('builds every request in the one module allowed to speak HTTP', () => {
    // The whole rule of `lib/api.ts`: a screen that could call `fetch` could also forget the
    // base path, the CSRF pair, or the 401 that means *sign in again*.
    const offenders = sources()
      .filter((scan) => /\bfetch\s*\(/.test(scan.body))
      .map((scan) => scan.rel);
    expect(offenders).toEqual(['lib/api.ts']);
  });

  it('reads the secret base path in the API layer and the router, and nowhere else', () => {
    // The router is the second reader: it prefixes the one browser navigation the panel makes
    // (the download link), which does not go through `fetch`.
    const readers = sources()
      .filter((scan) => scan.body.includes('window.__BASE__'))
      .map((scan) => scan.rel);
    expect(readers).toEqual(['lib/api.ts', 'lib/router.tsx']);
  });

  /**
   * The escape hatches the panel does not have, each one a decision made at write time.
   *
   * `XMLHttpRequest` is deliberately not in this list: the chunked upload needs a primitive
   * `fetch` does not offer — a request whose binary body reports its own progress — and the
   * rule for it is *where* it may appear, which the next test states as an allowlist rather
   * than a ban. Everything below is banned everywhere, in every module.
   */
  const FORBIDDEN: [string, RegExp][] = [
    ['window.confirm/alert/prompt', /\bwindow\.(?:confirm|alert|prompt)\s*\(/],
    ['eval(', /\beval\s*\(/],
    ['new Function', /\bnew\s+Function\s*\(/],
    ['innerHTML', /\binnerHTML\b/],
    ['dangerouslySetInnerHTML', /\bdangerouslySetInnerHTML\b/],
    ['a style attribute', /\bstyle\s*=/],
    ['an inline <style> block', /<style[\s>]/],
    ['the overwrite parameter', /\boverwrite\s*=/],
    ['a recursive delete', /\brecursive\b/],
  ];

  it('reaches for none of the primitives the panel forbids', () => {
    const offenders: string[] = [];
    for (const scan of sources()) {
      for (const [label, pattern] of FORBIDDEN) {
        if (pattern.test(scan.body)) offenders.push(`${scan.rel}: ${label}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it('opens the one XHR the binary chunk body needs, in the API layer and nowhere else', () => {
    // `fetch` cannot report a request body on its way out, and it cannot refuse a redirect
    // after following one. Both facts are argued once, in `lib/api.ts`; this is the scan that
    // keeps that argument true — the primitive exists in exactly one module.
    const offenders = sources()
      .filter((scan) => XHR.test(scan.body))
      .map((scan) => scan.rel);
    expect(offenders).toEqual(['lib/api.ts']);
    // The module that holds it is the module that builds every request, so the screen that
    // renders progress never reaches for a transport of its own.
    expect(client('pages/files/FileBrowser.tsx')).not.toMatch(XHR);
  });

  it('scans patterns that are not vacuous', () => {
    // The same shapes the real sources would have, so a rule that stopped matching would fail
    // here first rather than pass everywhere forever.
    const sample = [
      'new XMLHttpRequest();',
      'window.confirm(x);',
      'window.alert(x);',
      'window.prompt(x);',
      'eval(s);',
      'new Function(s);',
      'node.innerHTML = s;',
      'dangerouslySetInnerHTML={{ __html: s }}',
      'style={{ width: 1 }}',
      '<style>body{}</style>',
      'PUT /file?path=a.txt&overwrite=1',
      'delete recursive: true',
    ].join('\n');
    for (const [label, pattern] of FORBIDDEN) {
      expect(pattern.test(sample), `${label} — the pattern matches nothing`).toBe(true);
    }
    // The allowlisted primitive has to keep matching too: a rule narrowed to one module is
    // still a rule that has to be able to fail somewhere else.
    expect(XHR.test(sample), 'XMLHttpRequest — the pattern matches nothing').toBe(true);
  });

  it('sends If-Match with the editor’s save, and never an unconditional write', () => {
    const api = client('lib/api.ts');
    const write = /export function writeFile[\s\S]*?\n}/.exec(api)?.[0] ?? '';
    expect(write).toContain("'If-Match'");
    expect(write).toContain('text/plain;charset=utf-8');
    expect(write).not.toContain('overwrite');
    const upload = /export function uploadFile[\s\S]*?\n}/.exec(api)?.[0] ?? '';
    expect(upload).toContain('application/octet-stream');
    expect(upload).not.toContain('overwrite');
  });

  it('offers the download as a link the browser navigates to, never as a buffered fetch', () => {
    // A download that went through `fetch` would have to be buffered into a `Blob` the size of
    // the file, and would lose `Content-Disposition` — the header that is the whole defence
    // against a workspace `.html` rendering on the panel's origin.
    const browser = client('pages/files/FileBrowser.tsx');
    expect(browser).toContain('href={fileDownloadUrl(');
    const api = client('lib/api.ts');
    const urlBuilder = /export function fileDownloadUrl[\s\S]*?\n}/.exec(api)?.[0] ?? '';
    expect(urlBuilder).toContain('encodeURIComponent');
    expect(urlBuilder).not.toContain('fetch');
  });

  it('mounts the browser behind the Files tab and asks before losing an editor’s text', () => {
    const page = client('pages/Project.tsx');
    expect(page).toContain("'files'");
    expect(page).toContain('aria-controls="panel-files"');
    // The tab strip asks the same question the listing asks: an editor holding text is not
    // discarded by a click that was aimed at a tab.
    expect(page).toContain('switchTab');
    const listing = client('pages/files/FileBrowser.tsx');
    expect(listing).toContain('leaveTitle');
    expect(listing).toContain('confirmLeave');
    // Delete is a question with both versions named, never a browser confirm().
    expect(listing).toContain('deleteTitle');
  });

  it('takes a row’s controls from the helper the unit tests drive, not from kind checks', () => {
    const listing = client('pages/files/FileBrowser.tsx');
    // The rule lives once, in lib/files.ts: the JSX renders the flags it returns.
    expect(listing).toContain('actionsFor(entry.kind)');
    expect(listing).toContain('{act.download ?');
    expect(listing).toContain('{act.rename ?');
    expect(listing).toContain('{act.delete ?');
    // The shape this replaced — a kind comparison per button, and a delete handed to every
    // row that reached the block — is gone rather than narrowed.
    expect(listing).not.toContain("entry.kind === 'file' || entry.kind === 'dir'");
    expect(listing).not.toContain('entry.kind !== ');
    // A symlink row carries no controls and the note that says so; that pair is the whole row.
    expect(listing).toContain("t('files.symlinkNote')");
  });
});

describe('M2.3 — an upload batch belongs to the page that started it', () => {
  const browser = (): string => client('pages/files/FileBrowser.tsx');

  it('invalidates the page’s ownership the instant it goes, before anything is aborted', () => {
    const source = browser();
    // The cleanup effect is the one place a leaving page may still act — and the first thing
    // it does is retire its own generation, synchronously, before the batch's cancel fires
    // and before any disposal request leaves the tab. A continuation that awaited something
    // already carries the stale token by the time any of it could run.
    const bumped = source.indexOf('owned.current += 1');
    const cancelled = source.indexOf('abort?.abort()');
    expect(bumped, 'the ownership counter is bumped in the cleanup').toBeGreaterThan(-1);
    expect(cancelled, 'the batch cancel fires in the cleanup').toBeGreaterThan(-1);
    expect(bumped, 'ownership is retired before the cancel, not after it').toBeLessThan(cancelled);
    // Every async continuation of this page is refused by that counter: the row patches, and
    // the worker loop before its next dispatch.
    expect(source).toContain('if (mine !== owned.current) return;');
    expect(source).toContain('if (mine !== owned.current || controller.signal.aborted) return;');
  });

  it('runs exactly two workers, and asks both cancellations before every dispatch', () => {
    const source = browser();
    // Two files in flight, never one per selected file: the batch's concurrency is a
    // constant, and the guard that stops it sits at the *top* of the worker's loop — before
    // the next dispatch — not after a request came back.
    expect(source).toContain('await Promise.all([worker(), worker()]);');
    const guard = 'if (mine !== owned.current || controller.signal.aborted)';
    const guards = source.split(guard).length - 1;
    // Three, and each one is at a place that matters: the top of the loop, and the two
    // halves of the work *after* it was awaited. A run that was displaced while it waited
    // owns neither the row it would patch, nor the count the epilogue reads, nor the
    // shared refs the catch would have moved.
    expect(guards, 'the loop guard, and one guard after each awaited dispatch').toBe(3);
    const afterSuccess = source.indexOf(guard, source.indexOf('count.succeeded += 1') - 400);
    expect(afterSuccess).toBeGreaterThan(-1);
    for (const mutation of ['count.succeeded += 1;', 'jobs.current.delete(row.id);', 'cooldownUntil.current = Date.now()']) {
      const guarded = source.indexOf(guard);
      const at = source.indexOf(mutation);
      expect(at, `${mutation} is in the source`).toBeGreaterThan(-1);
      expect(guarded, `${mutation} sits behind an ownership check`).toBeLessThan(at);
    }
  });

  it('releases a finished row’s job, and retires only what may still be retired', () => {
    const source = browser();
    // A done row is never offered a retry, so its `File` handle and job identity are
    // released the moment the commit is proven — not held until the next pick replaces
    // the rows.
    expect(source).toContain('jobs.current.delete(row.id);');
    // The cleanup's retire loop is a closed set, and every term of it is the job's own: an
    // open job the transport still says a courtesy would be truthful about. After a
    // finalize was attempted, on a committed job, or on a job whose outcome is in doubt,
    // there is nothing left to say honestly — no abort is sent for any of them.
    const retire = /for \(const job of jobsInFlight\.values\(\)\) \{[\s\S]*?\n      \}/.exec(source)?.[0] ?? '';
    expect(retire).not.toBe('');
    expect(retire).toContain('job.uploadId !== null');
    expect(retire).toContain('job.retirable');
    expect(retire).toContain('!job.finalizeAttempted');
    expect(retire).toContain('!job.committed');
    // The second retire loop — a new selection replacing the rows — is the same closed set.
    const replaced = /for \(const job of jobs\.current\.values\(\)\) \{[\s\S]*?\n      \}/.exec(source)?.[0] ?? '';
    expect(replaced).not.toBe('');
    expect(replaced).toContain('job.retirable');
  });

  it('calls the disposal silently — no signal, no third argument, no screen behind it', () => {
    const source = browser();
    // Every retirement is `abortUpload(uuid, job.uploadId)`: the disposal path chooses its
    // own silent, bounded budget inside `lib/api.ts`. The screen never passes the batch's
    // already-aborted signal — which would cancel the courtesy before it left the tab — and
    // never an options object that could re-enable an interactive reply.
    const calls = [...source.matchAll(/abortUpload\(([^)]*)\)/g)].map((match) => match[1] ?? '');
    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) expect(args).toBe('uuid, job.uploadId');
    // And the screen holds no list of its own about which failures are "unconfirmed": the
    // only voice cleanup listens to is the job's transport-written verdict, so a label, a
    // dictionary entry or a row's own copy can never be what an abort decision rests on.
    expect(source).not.toContain('UNCONFIRMED_KEYS');
    expect(source).not.toContain('unresolved.current');
    expect(source).not.toMatch(/\.retirable\s*=/);
  });

  it('never lifts a doubtful outcome on a click — only a read the transport has judged', () => {
    const source = browser();
    // The retry starts the bounded read-only check that re-decides an outcome; the click
    // itself decides nothing. It may not move the job's cleanup verdict, and it may not
    // reach for the disposal path either.
    const retry = /const retryRow = [\s\S]*?\n  \};/.exec(source)?.[0] ?? '';
    expect(retry).not.toBe('');
    expect(retry).toContain('void startBatch([{ ...row, error: null }]);');
    expect(retry).not.toMatch(/retirable/);
    expect(retry).not.toContain('abortUpload(');
    // Both retire loops read the job's own verdict; nothing else on this screen does.
    expect(source.match(/job\.retirable/g) ?? []).toHaveLength(2);
  });

  it('writes a job’s cleanup verdict through two named verbs, and no third way', () => {
    const state = client('lib/upload-state.ts');
    expect(state).toContain('export function holdFromCleanup');
    expect(state).toContain('export function releaseForCleanup');
    // The flag is *assigned* by those two verbs alone — never by a screen, never in place.
    const assignments = state.match(/job\.retirable\s*=/g) ?? [];
    expect(assignments).toHaveLength(2);
    // The transport is the only caller, and it never assigns the field itself: it asks.
    const api = client('lib/api.ts');
    expect(api).not.toMatch(/\.retirable\s*=/);
    expect(api).toContain('holdFromCleanup(job)');
    expect(api).toContain('releaseForCleanup(job, view.state)');
  });
});

describe('M2.3 — a refused save shows both versions before anything is written', () => {
  it('renders the comparison as two read-only textareas, each behind its own label', () => {
    const editor = client('pages/files/FileEditor.tsx');
    const panes = editor.match(/<textarea\s+id="files-conflict-[\s\S]*?\/>/g) ?? [];
    expect(panes).toHaveLength(2);
    for (const pane of panes) {
      // `readOnly`, never `disabled`: a disabled textarea loses its text to selection, to a
      // screen reader and to copying — and it is the comparison an operator reads, not an edit.
      expect(pane).toContain('readOnly');
      expect(pane).toContain('spellCheck={false}');
      expect(pane).toContain('dir="auto"');
      expect(pane).not.toContain('disabled');
    }
    expect(editor).toContain('<label htmlFor="files-conflict-mine">');
    expect(editor).toContain('<label htmlFor="files-conflict-disk">');
    // The conflict phase owns the screen: the panes and the decisions live inside it, and the
    // editor's own textarea and Save button do not.
    const view = conflictBlock(editor);
    expect(view).toContain('id="files-conflict-mine"');
    expect(view).toContain('id="files-conflict-disk"');
    expect(view).not.toContain('files-editor-text');
    expect(view).not.toContain("t('files.save')");
  });

  it('writes only against a validator that was on screen, and the old re-read is gone by name', () => {
    const editor = client('pages/files/FileEditor.tsx');
    // The removed behaviour, by both names it had: the button and the fresh-ETag re-read.
    expect(editor).not.toContain('saveAnyway');
    expect(editor).not.toContain('files.saveAnyway');
    expect(editor).not.toMatch(/\bfresh\b/);
    // Both write sites name their validator: the one loaded into the editor, or the one the
    // comparison is showing. Neither takes an ETag out of a read made at write time.
    const writes = [...editor.matchAll(/writeFile\(([^)]*)\)/g)].map((match) => match[1]!);
    expect(writes).toHaveLength(2);
    for (const args of writes) {
      expect(args.split(',').map((part) => part.trim())[3]).toMatch(/^(etag|diskEtag)$/);
    }
    // The editor reads a file exactly once — the load. Everything the conflict phase knows
    // about the disk arrives through that loader and is rendered before any write.
    expect(editor.match(/readFile\(/g)).toHaveLength(1);
    expect(editor.match(/loadConflict\(/g)).toHaveLength(1);
    const files = client('lib/files.ts');
    const loader = files.split('export async function loadConflict')[1]?.split('\n}')[0] ?? '';
    expect(loader).toContain('readFile(uuid, path)');
    expect(loader).not.toContain('writeFile');
  });

  it('sends the overwrite with the ETag the comparison showed, and re-enters rather than loops', () => {
    const editor = client('pages/files/FileEditor.tsx');
    const overwrite = /const overwriteDisk[\s\S]*?\n  };/.exec(editor)?.[0] ?? '';
    expect(overwrite).toContain('view.disk.etag');
    expect(overwrite).not.toContain('readFile');
    // A second refusal opens a fresh comparison; it never escalates to an unconditional write.
    expect(overwrite).toContain('void enterConflict(mine)');
    expect(editor).not.toContain('overwrite=1');
    // Taking the disk version makes it the text, the baseline and the validator: clean.
    const useDisk = /const useDiskVersion[\s\S]*?\n  };/.exec(editor)?.[0] ?? '';
    expect(useDisk).toContain('setBaseline(view.disk.text)');
    expect(useDisk).toContain('setEtag(view.disk.etag)');
    // Going back moves neither the text nor the old ETag, so the next save conflicts again.
    const back = /const backToEditing[\s\S]*?\n  };/.exec(editor)?.[0] ?? '';
    expect(back).not.toContain('setEtag');
    expect(back).not.toContain('setText');
  });

  it('withholds the overwrite in both states where there is nothing to compare', () => {
    const editor = client('pages/files/FileEditor.tsx');
    const view = conflictBlock(editor);
    expect(view).toContain("t('files.conflictGone')");
    expect(view).toContain("t('files.conflictUnreadable')");
    expect(view).toContain('fileDownloadUrl(uuid, open)');
    expect(view).toContain("t('common.close')");
    // Both decisions that write sit behind the one state that has something to compare; the
    // `gone` and `unreadable` states reach neither of them.
    const changed = view.indexOf("view.status === 'changed'");
    expect(changed).toBeGreaterThan(0);
    expect(view.indexOf('onClick={useDiskVersion}')).toBeGreaterThan(changed);
    expect(view.indexOf('onClick={() => void overwriteDisk()}')).toBeGreaterThan(changed);
    // The three decisions, and only the three, in that state.
    expect(view).toContain("t('files.conflictUseDisk')");
    expect(view).toContain("t('files.conflictOverwrite')");
    expect(view).toContain("t('files.conflictBack')");
  });

  it('guards Ctrl/Cmd+S during the conflict phase, and hands the guard to both panes', () => {
    const editor = client('pages/files/FileEditor.tsx');
    const handler = /const onKeyDown[\s\S]*?\n  };/.exec(editor)?.[0] ?? '';
    expect(handler).toContain('event.preventDefault()');
    expect(handler).toContain("if (phase === 'conflict') return;");
    expect(handler).toContain('void save()');
    // The guard precedes the save, so the branch cannot fall through to it.
    expect(handler.indexOf("if (phase === 'conflict') return;")).toBeLessThan(
      handler.indexOf('void save()'),
    );
    // The same handler, not none, on the editor's textarea and on both comparison panes.
    expect(editor.match(/onKeyDown=\{onKeyDown\}/g)).toHaveLength(3);
  });
});

describe('a download, as a browser navigation rather than as a fetch', () => {
  let ctx: AuthTestContext;
  let account: EnrolledAccount;
  let project: ProjectDto;
  let abs: string;

  beforeEach(async () => {
    ctx = await createAuthTestServer(
      {},
      { rateLimit: { session: { capacity: 100000, refillPerSecond: 1000 } } },
    );
    account = await enrollAccount(ctx);
    const res = await ctx.inject({
      method: 'POST',
      url: ctx.url('/api/projects'),
      cookies: { [SESSION_COOKIE]: account.cookie },
      payload: { slug: 'files-ui' },
    });
    expect(res.statusCode, res.body).toBe(201);
    project = res.json() as ProjectDto;
    abs = join(ctx.dataDir, 'projects', project.uuid, 'workspace', 'گزارش.txt');
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, 'سلام\n');
  });

  afterEach(async () => {
    if (ctx) await ctx.cleanup();
    ctx = undefined as unknown as AuthTestContext;
  });

  it('serves a Persian-named file to a navigation with no CSRF header and no Origin', async () => {
    // Exactly what the link in `FileBrowser` produces: a top-level GET, session cookie only.
    // `ctx.app.inject` rather than `ctx.inject` so nothing is filled in on the request's
    // behalf — if this needed a CSRF token, the link an operator clicks would not work.
    const res = await ctx.app.inject({
      method: 'GET',
      url: ctx.url(`/api/projects/${project.uuid}/download?path=${encodeURIComponent('گزارش.txt')}`),
      cookies: { [SESSION_COOKIE]: account.cookie },
      headers: {
        accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'accept-language': 'en-US,en;q=0.9',
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
        'upgrade-insecure-requests': '1',
      },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.rawPayload.toString('utf-8')).toBe('سلام\n');
    // An attachment on the panel's own origin: no renderable type, nothing to store, nothing
    // to sniff, and a CSP that allows nothing at all if a browser ignores the first three.
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(String(res.headers['content-disposition'])).toContain("filename*=UTF-8''");
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(String(res.headers['content-security-policy'])).toContain("default-src 'none'");
    expect(String(res.headers['content-length'])).toBe(String(Buffer.byteLength('سلام\n')));
  });

  it('answers the same way for a navigation that carries an Origin header', async () => {
    // Some browsers and every proxy add one. It is the same origin, so the download still
    // happens — the origin check is about *cross-site* writes, and this is a read.
    const res = await ctx.app.inject({
      method: 'GET',
      url: ctx.url(`/api/projects/${project.uuid}/download?path=${encodeURIComponent('گزارش.txt')}`),
      cookies: { [SESSION_COOKIE]: account.cookie },
      headers: {
        origin: ctx.url(''),
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'navigate',
        'sec-fetch-dest': 'document',
      },
    });

    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('refuses the same navigation for a session that is gone, with nothing to render', async () => {
    const res = await ctx.app.inject({
      method: 'GET',
      url: ctx.url(`/api/projects/${project.uuid}/download?path=${encodeURIComponent('گزارش.txt')}`),
      headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({ error: 'Unauthorized', code: 'unauthenticated' });
  });
});
