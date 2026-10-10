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

  /** The escape hatches the panel does not have, each one a decision made at write time. */
  const FORBIDDEN: [string, RegExp][] = [
    ['XMLHttpRequest', /\bXMLHttpRequest\b/],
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
