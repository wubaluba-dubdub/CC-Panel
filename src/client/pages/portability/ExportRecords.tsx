import { useEffect, useRef, useState } from 'react';
import { Badge, Button, Card, CopyButton, Notice, Status } from '../../components/ui.js';
import { DataTable, type DataRow } from '../../components/Table.js';
import { Mono, MonoBlock } from '../../components/Ltr.js';
import { Time } from '../../components/Time.js';
import { useLocale } from '../../i18n/index.js';
import { listExports } from '../../lib/api.js';
import {
  createExportList,
  summariseFingerprint,
  type ExportList,
  type ExportListSnapshot,
} from '../../lib/export-records.js';
import { formatBytes } from '../../lib/format.js';
import { EXPORTS_TABLE, type ExportColumnKey } from '../../lib/table.js';
import type { ExportEntryView } from '../../../shared/types.js';

/**
 * The project screen's Portability tab: the export **records** — the metadata the server
 * recorded about finished backup write attempts — and nothing else.
 *
 * This screen is a list and only a list. `docs/PORTABILITY.md` §5.7 still holds: portable
 * backup creation, download and import are not built, and no control on this screen pretends
 * otherwise. There is no create button, no download link, no import, no delete — and nothing
 * here calls anything but `GET /api/exports`. A row's `recorded` state is rendered as
 * "recorded (metadata)" so it can never be read as "a verified backup exists": the record is
 * bookkeeping about an attempt, not proof of bytes, and the copy above the table says so in
 * both languages, always, including on the empty and error states.
 *
 * ── Why the list lives in `lib/export-records.ts` ───────────────────────────
 *
 * The awkward parts of a paged live view — a second click while a page is in flight, an
 * answer that arrives after a refresh made it stale, a screen that unmounted mid-request,
 * `hasMore` with a missing cursor — are state transitions, and this repository has no DOM
 * test harness: a test cannot render this file. So the transitions live in a framework-free
 * controller that `tests/unit/exports-client.test.ts` drives directly, and this component
 * is the thin screen over it. The controller is created in an effect and disposed by its
 * cleanup, so a remount (React's strict-mode double mount included) gets a fresh one and
 * the disposed one drops every answer that lands later.
 *
 * ── Live view, not a snapshot ──────────────────────────────────────────────
 *
 * The table is a window onto records that keep being recorded. "Refresh" starts a new
 * listing; it does not reproduce a fixed set. Nothing on this screen claims a stable
 * snapshot during concurrent changes.
 */
export function ExportRecords(): React.JSX.Element {
  const { t, locale } = useLocale();
  const [snapshot, setSnapshot] = useState<ExportListSnapshot | null>(null);
  /**
   * The live controller behind the buttons. It exists only while the effect below is
   * running — between a cleanup and the next effect body it is null, and every handler
   * treats that as "nothing to do" rather than reaching for a disposed list.
   */
  const list = useRef<ExportList | null>(null);

  useEffect(() => {
    const controller = createExportList((cursor) => listExports(cursor));
    list.current = controller;
    const unsubscribe = controller.subscribe(() => setSnapshot(controller.snapshot()));
    setSnapshot(controller.snapshot());
    controller.refresh();
    return () => {
      unsubscribe();
      controller.dispose();
      list.current = null;
    };
  }, []);

  // The first paint, before the effect has run, is the same shape the controller starts
  // from: no rows and no claim about any.
  const view: ExportListSnapshot = snapshot ?? {
    phase: 'idle',
    entries: [],
    hasMore: false,
    nextCursor: null,
    error: null,
    errorAt: null,
    busy: false,
  };

  const rows: DataRow<ExportColumnKey>[] = view.entries.map((entry: ExportEntryView) => ({
    id: entry.id,
    cells: {
      'exports.colWhen': <Time iso={entry.createdAt} precision="second" />,
      'exports.colRecord': <Mono>{entry.id}</Mono>,
      'exports.colSize':
        formatBytes(entry.bytes, locale) ?? <span className="hint">{t('exports.sizeNotRecorded')}</span>,
      // A neutral pill, never `kind="ok"`: "recorded" is a bookkeeping fact, not a
      // verification, and green is how a table says "good, done, safe".
      'exports.colState': <Badge>{t('exports.stateRecorded')}</Badge>,
      'exports.colFingerprint':
        entry.fingerprint === null ? (
          <span className="hint">{t('exports.fingerprintNone')}</span>
        ) : (
          <Mono>{summariseFingerprint(entry.fingerprint)}</Mono>
        ),
    },
    detail: (
      <div className="stack">
        <p className="hint">{t('exports.fingerprintSummary')}</p>
        {entry.fingerprint === null ? (
          <p className="hint">{t('exports.fingerprintNone')}</p>
        ) : (
          <>
            <p className="hint">{t('exports.fingerprintFull')}</p>
            <MonoBlock>{entry.fingerprint}</MonoBlock>
            <div className="row">
              <CopyButton value={entry.fingerprint} />
            </div>
          </>
        )}
      </div>
    ),
  }));

  /** The failure notice's own words: a request that failed, or a page the list cannot trust. */
  const errorText =
    view.error === 'contract' ? t('exports.errorContract') : t('exports.errorLoad');
  const moreErrorText =
    view.error === 'contract' ? t('exports.errorContract') : t('exports.errorMore');

  /** The first page failed: an error, never an empty list. No table — a table of nothing says "none". */
  const firstPageFailed = view.error !== null && view.errorAt === 'first';
  /** The first page has not arrived yet (or is being re-read by a refresh). */
  const loading = view.phase === 'idle' || view.phase === 'loading';

  return (
    <div className="stack">
      <Card title={t('exports.title')}>
        <Notice kind="warn">{t('exports.unavailable')}</Notice>
        <p className="hint">{t('exports.explain')}</p>
        <p className="hint">{t('exports.scope')}</p>
        <Status>{t('exports.liveView')}</Status>
      </Card>
      <Card wide>
        {firstPageFailed ? (
          <>
            <Notice kind="danger">{errorText}</Notice>
            <div className="row">
              <Button onClick={() => list.current?.retry()} busy={view.busy}>
                {t('exports.retry')}
              </Button>
              <Button onClick={() => list.current?.refresh()} busy={view.busy}>
                {t('exports.refresh')}
              </Button>
            </div>
          </>
        ) : (
          <>
            <DataTable
              spec={EXPORTS_TABLE}
              rows={rows}
              loading={loading}
              empty={t('exports.empty')}
            />
            {view.error !== null && view.errorAt === 'more' ? (
              <Notice kind="danger">{moreErrorText}</Notice>
            ) : null}
            <div className="row">
              {view.error !== null && view.errorAt === 'more' ? (
                <Button onClick={() => list.current?.retry()} busy={view.busy}>
                  {t('exports.retry')}
                </Button>
              ) : view.hasMore ? (
                <Button onClick={() => list.current?.loadMore()} busy={view.busy}>
                  {t('exports.loadMore')}
                </Button>
              ) : view.phase === 'ready' && view.entries.length > 0 ? (
                // The end of the list is a fact about the list, stated only when there is
                // one: an empty listing says "none recorded", not "all listed".
                <Status>{t('exports.end')}</Status>
              ) : null}
              <Button onClick={() => list.current?.refresh()} busy={view.busy}>
                {t('exports.refresh')}
              </Button>
            </div>
          </>
        )}
      </Card>
    </div>
  );
}
