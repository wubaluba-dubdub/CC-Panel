import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { clientFiles } from '../helpers/css.js';
import { en } from '../../src/client/i18n/en.js';
import fa from '../../src/client/i18n/fa.js';
import { ALL_TABLES } from '../../src/client/lib/table.js';

/**
 * M2.4's export-records increment, as the scans a Node test can actually run.
 *
 * Vitest runs with `environment: 'node'` and the test tsconfig has no `jsx`, so nothing here
 * imports a `.tsx` file — a test that did would fail to compile, not to pass. What is left is
 * source text, which is the right level for these rules: they are about *which* words the
 * dictionary carries, *which* function the screen calls and *which* controls it renders. The
 * behaviour those decisions produce — paging, cursors, races, stale answers, unmounts — is
 * driven against the real controller and the real `listExports` in
 * `tests/unit/exports-client.test.ts`, with only `fetch` stubbed. The server side of the
 * endpoint is `tests/integration/exports.test.ts`'s, against a real Fastify instance.
 *
 * Each assertion says what it does not see. What none of them can see is a browser: no
 * rendering, no layout, no screen reader and no manual check happened here.
 *
 * ── What this increment is not ─────────────────────────────────────────────
 *
 * A metadata list, and only that. `docs/PORTABILITY.md` §5.7 is still a DRAFT BLOCKER: no
 * backup is created, downloaded, imported or restored by anything wired here, and the scans
 * below hold the line by looking at code, not at copy.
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

const SCREEN = client('pages/portability/ExportRecords.tsx');
const CONTROLLER = client('lib/export-records.ts');
const API = client('lib/api.ts');
const PROJECT = client('pages/Project.tsx');

describe('M2.4 — the Portability tab shows the list, and the tab is real', () => {
  it('mounts the listing behind its own tab and panel on the project screen', () => {
    // What this sees: the tab strip and the panel in `Project.tsx`, by id and by name. What
    // it does not see: the panel being on screen — that is a browser, and none was used.
    expect(PROJECT).toContain('id="tab-portability"');
    expect(PROJECT).toContain('aria-controls="panel-portability"');
    expect(PROJECT).toContain('id="panel-portability"');
    expect(PROJECT).toContain('aria-labelledby="tab-portability"');
    expect(PROJECT).toContain('<ExportRecords />');
    // The panel mounts only while active, so the listing keeps no request hanging for a tab
    // nobody is looking at — and its controller's cleanup runs for real.
    expect(PROJECT).toContain("tab === 'portability' ? <ExportRecords /> : null");
    // The tab left the unbuilt list: an increment is a capability that exists now.
    expect(PROJECT).not.toContain("['project.tabPortability'");
  });

  it('owns one table in the shared primitive, registered where the budgets are checked', () => {
    expect(ALL_TABLES.map((spec) => spec.name)).toContain('exports');
    expect(SCREEN).toContain('EXPORTS_TABLE');
    // The one file allowed to render a `<table>` renders this one; the screen does not.
    expect(SCREEN).not.toContain('<table');
    expect(SCREEN).not.toContain('dangerouslySetInnerHTML');
  });

  it('wires exactly the three controls a read-only list may have', () => {
    // Refresh, load more, retry. No create, no download, no import, no delete — not
    // disabled, not hidden: absent. A control that does nothing yet is a control that
    // lies about what the panel can do.
    const buttons = [...SCREEN.matchAll(/<Button\b[\s\S]*?<\/Button>/g)].map((match) => match[0]);
    expect(buttons).toHaveLength(5);
    for (const tag of buttons) {
      expect(tag).toMatch(/onClick=\{\(\) => list\.current\?\.(refresh|loadMore|retry)\(\)\}/);
      expect(tag).toMatch(/busy=\{view\.busy\}/);
    }
    expect(SCREEN).toContain("t('exports.refresh')");
    expect(SCREEN).toContain("t('exports.loadMore')");
    expect(SCREEN).toContain("t('exports.retry')");
  });
});

describe('M2.4 — the screen says what it is, in both languages', () => {
  it('labels the area as records and metadata, for a screen reader too', () => {
    expect(en['exports.title']).toContain('Export records');
    expect(en['exports.title']).toContain('metadata');
    expect(fa['exports.title'].trim()).not.toBe('');
    expect(fa['exports.title']).not.toBe(en['exports.title']);
    // The table's hidden caption names it as a live view of metadata and denies the
    // backup reading explicitly.
    expect(en['exports.a11yRecords']).toContain('records');
    expect(en['exports.a11yRecords']).toContain('metadata');
    expect(en['exports.a11yRecords']).toContain('live');
    expect(en['exports.a11yRecords']).toContain('not a backup');
    expect(fa['exports.a11yRecords']).not.toBe(en['exports.a11yRecords']);
    expect(SCREEN).toContain("title={t('exports.title')}");
  });

  it('keeps the unavailable notice on screen in English and Persian', () => {
    // The whole point of the increment is what it refuses to imply. The notice is a fixed
    // sentence in both dictionaries, and the screen renders it unconditionally.
    expect(en['exports.unavailable']).toContain(
      'Portable backup creation, download and import are not available yet',
    );
    expect(fa['exports.unavailable'].trim()).not.toBe('');
    expect(fa['exports.unavailable']).not.toBe(en['exports.unavailable']);
    // Rendered in the first card, before the conditional region that could replace the
    // table: an error state may not talk the notice off the screen.
    const notice = SCREEN.indexOf("<Notice kind=\"warn\">{t('exports.unavailable')}</Notice>");
    expect(notice).toBeGreaterThan(-1);
    expect(notice).toBeLessThan(SCREEN.indexOf('{firstPageFailed ? ('));
  });

  it('says live view and install scope, never snapshot or this project', () => {
    expect(en['exports.liveView']).toMatch(/live/i);
    expect(en['exports.scope']).toContain('installation');
    expect(fa['exports.liveView']).not.toBe(en['exports.liveView']);
    expect(fa['exports.scope']).not.toBe(en['exports.scope']);
    expect(SCREEN).toContain("t('exports.liveView')");
    expect(SCREEN).toContain("t('exports.scope')");
    expect(SCREEN).toContain("t('exports.explain')");
  });

  it('states the record nature of the list correctly, in both languages, and the fingerprint comment stays neutral', () => {
    // The corrected contract: a record is bookkeeping and proves nothing about a
    // backup file or verification; creation, download, import and restore are
    // explicitly still unavailable in both languages.
    const enExplain = en['exports.explain'];
    expect(enExplain).toContain('records');
    expect(enExplain).not.toContain('backup write attempts');
    expect(enExplain).not.toContain('finished');
    expect(enExplain).toContain('does not mean a backup file exists');
    expect(enExplain).toContain('not available yet');
    expect(enExplain).toContain('Portable backup creation, download, import and restore are not available yet');
    expect(en['exports.unavailable']).toContain('Portable backup creation, download and import are not available yet');
    expect(enExplain).not.toContain('hash of the export');
    expect(fa['exports.explain'].trim()).not.toBe('');
    expect(fa['exports.explain']).not.toBe(enExplain);
    expect(fa['exports.explain']).not.toContain('تلاش‌های پایان‌یافته');

    // The fingerprint note now names stored metadata and refuses to call it a hash
    // of an export header: the schema does not establish how any value was created.
    const enFp = en['exports.fingerprintSummary'];
    expect(enFp).toContain('fingerprint');
    expect(enFp).not.toContain('hash');
    expect(enFp).not.toContain('header bytes');
    expect(enFp).toContain('does not prove');
    expect(enFp).not.toBe(en['exports.fingerprintFull']);
    const faFp = fa['exports.fingerprintSummary'];
    expect(faFp.trim()).not.toBe('');
    expect(faFp).not.toBe(enFp);
    expect(faFp).not.toContain('هشِ');
    expect(faFp).not.toContain('سرصفحه');

    expect(SCREEN).toContain("t('exports.fingerprintSummary')");
  });
});

describe('M2.4 — the five states are distinct, and an error is not an empty list', () => {
  const condAt = SCREEN.indexOf('{firstPageFailed ? (');
  const elseAt = SCREEN.indexOf(') : (', condAt);
  const failBranch = SCREEN.slice(condAt, elseAt);
  const listBranch = SCREEN.slice(elseAt);

  it('loads through a skeleton and shows the empty sentence only for a loaded empty list', () => {
    expect(SCREEN).toContain("view.phase === 'idle' || view.phase === 'loading'");
    expect(SCREEN).toContain('loading={loading}');
    expect(SCREEN).toContain("empty={t('exports.empty')}");
    // The empty sentence appears once, as the table's empty state, and never in the
    // failure branch — a failure that rendered "no records" would be a lie twice over.
    expect(SCREEN.split("t('exports.empty')")).toHaveLength(2);
    expect(failBranch).not.toContain("t('exports.empty')");
    expect(failBranch).not.toContain('DataTable');
  });

  it('names each failure for what happened and offers a retry that keeps the rows', () => {
    // Three sentences: the request failed, the next page failed, the page arrived
    // untrustworthy (hasMore with no cursor). The third is an error, never a quiet end.
    expect(SCREEN).toContain("t('exports.errorLoad')");
    expect(SCREEN).toContain("t('exports.errorMore')");
    expect(SCREEN).toContain("t('exports.errorContract')");
    for (const key of ['exports.errorLoad', 'exports.errorMore', 'exports.errorContract'] as const) {
      expect(en[key].trim(), key).not.toBe('');
      expect(fa[key].trim(), key).not.toBe('');
      expect(fa[key], key).not.toBe(en[key]);
    }
    expect(failBranch).toContain('{errorText}');
    expect(failBranch).toContain("t('exports.retry')");
    expect(listBranch).toContain('{moreErrorText}');
    expect(listBranch).toContain("t('exports.retry')");
  });

  it('states the end of the list only as the end of a list', () => {
    expect(en['exports.end']).toContain('listed');
    expect(fa['exports.end']).not.toBe(en['exports.end']);
    expect(listBranch).toContain("t('exports.end')");
    // End of list and load-more are the same decision, so they cannot both claim the row.
    expect(listBranch).toContain('view.hasMore ? (');
  });

  it('renders recorded as a metadata record, never as verified or downloadable', () => {
    // The server's word is `recorded`. On screen it is "recorded (metadata)", in a neutral
    // pill — never `kind="ok"`, which is how a table says "good, done, safe".
    expect(en['exports.stateRecorded']).toContain('recorded');
    expect(en['exports.stateRecorded']).toContain('metadata');
    expect(fa['exports.stateRecorded']).not.toBe(en['exports.stateRecorded']);
    expect(SCREEN).toContain("t('exports.stateRecorded')");
    expect(SCREEN).not.toContain('entry.state');
    expect(SCREEN).not.toContain('kind="ok"');
    // A missing size and a missing fingerprint say "not recorded" rather than "zero" or "".
    expect(en['exports.sizeNotRecorded']).toContain('not recorded');
    expect(en['exports.fingerprintNone']).toContain('none recorded');
  });
});

describe('M2.4 — the list is the real endpoint, and only the list', () => {
  it('reads GET /api/exports through the one API client, base path included', () => {
    // What this sees: the call in the screen and the request builder in `lib/api.ts`.
    // What it does not see: the bytes on the wire — `exports-client.test.ts` does.
    const listFn = /export function listExports\([\s\S]*?\n\}/.exec(API)?.[0] ?? '';
    expect(listFn).toContain('api.get');
    expect(listFn).toContain('/api/exports');
    expect(listFn).toContain('encodeURIComponent(cursor)');
    // The base path is prefixed once, in `perform`, for every call this screen can make.
    expect(API).toContain('${basePath()}${wire.path}');
    // The screen itself builds no URL and calls no other API function.
    expect(SCREEN).toContain('listExports');
    expect(SCREEN).not.toContain('/api/');
    expect(SCREEN).not.toContain('__BASE__');
    const apiImport = /import\s*\{([^}]*)\}\s*from\s*'\.\.\/\.\.\/lib\/api\.js'/.exec(SCREEN)?.[1] ?? '';
    expect(apiImport.trim().split(/,\s*/)).toEqual(['listExports']);
  });

  it('treats the cursor as opaque: passed through, never decoded, edited or synthesised', () => {
    // What this sees: the tokens `decodeURIComponent`, `atob`, `btoa` and friends absent
    // from the controller and the request builder. What it does not see: the cursor value
    // itself round-tripping byte for byte — `exports-client.test.ts` does.
    for (const forbidden of [
      'decodeURIComponent',
      'atob(',
      'btoa(',
      'Buffer',
      'JSON.parse',
      'JSON.stringify',
    ]) {
      expect(CONTROLLER, `controller mentions ${forbidden}`).not.toContain(forbidden);
      const listFn = /export function listExports\([\s\S]*?\n\}/.exec(API)?.[0] ?? '';
      expect(listFn, `listExports mentions ${forbidden}`).not.toContain(forbidden);
    }
    // The controller hands the token to the fetcher exactly as the page carried it.
    expect(CONTROLLER).toContain('start');
    expect(CONTROLLER).toContain('fetchPage(cursor)');
  });

  it('does no create, download, import or delete — in code, not just in copy', () => {
    // What this sees: every mutation name in the API layer, absent from the two files this
    // increment added. What it does not see: a mutation smuggled in through a computed
    // name — the compile-time import list above is the backstop for that.
    const combined = `${SCREEN}\n${CONTROLLER}`;
    for (const forbidden of [
      'fileDownloadUrl',
      'uploadFile',
      'deleteFile',
      'makeDir',
      'renameFile',
      'saveFile',
      'readFile',
      'createProject',
      'updateProject',
      'deleteProject',
      'requestStepUp',
      'api.post',
      'api.put',
      'api.patch',
      'api.del',
      'fetch(',
    ]) {
      expect(combined, `the listing does ${forbidden}`).not.toContain(forbidden);
    }
    // The API layer's only export capability is the list — one safe method, one route.
    const exportNames = [...API.matchAll(/export (?:async )?function (\w+)/g)]
      .map((match) => match[1]!)
      .filter((name) => /export/i.test(name));
    expect(exportNames).toEqual(['listExports']);
    // The controller is framework-free logic, not a second HTTP client.
    expect(CONTROLLER).not.toContain('fetch(');
    expect(CONTROLLER).not.toContain('/api/');
  });

  it('leaks no secret, path or raw error into the render', () => {
    const combined = `${SCREEN}\n${CONTROLLER}`;
    for (const forbidden of [
      'window.__BASE__',
      '__CSRF',
      '.env',
      'passphrase',
      'password',
      'secret',
      'credential',
      '.message',
      '.stack',
      'String(err',
      'console.',
    ]) {
      expect(combined, `the listing renders ${forbidden}`).not.toContain(forbidden);
    }
    // Every sentence the screen shows is a dictionary key; nothing interpolates a failure.
    expect(SCREEN).not.toContain('{err.');
    expect(SCREEN).not.toContain('String(');
    expect(SCREEN).not.toContain('error instanceof');
  });

  it('leaves the portability blocker standing', () => {
    // This increment lists records; the capability the milestone is named for is still
    // blocked, and the document that says so is untouched by anything asserted here.
    const doc = readFileSync(new URL('../../docs/PORTABILITY.md', import.meta.url), 'utf-8');
    expect(doc).toContain('§5.7');
    expect(doc).toContain('DRAFT BLOCKER');
  });
});
