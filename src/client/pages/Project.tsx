import { useEffect, useState } from 'react';
import { Badge, Button, Card, Dialog, Notice } from '../components/ui.js';
import { KeyValueTable } from '../components/Table.js';
import { Ltr } from '../components/Ltr.js';
import { Time } from '../components/Time.js';
import { useLocale } from '../i18n/index.js';
import { ApiError, getProject } from '../lib/api.js';
import { PROJECT_SUMMARY_TABLE } from '../lib/table.js';
import { FileBrowser } from './files/FileBrowser.js';
import { ExportRecords } from './portability/ExportRecords.js';
import type { TranslationKey } from '../i18n/en.js';
import type { ProjectDto } from '../../shared/types.js';

/** Which of the three built panels is on screen. The four unbuilt tabs select nothing. */
type Tab = 'summary' | 'files' | 'portability';

/**
 * One project, addressed by its uuid.
 *
 * ── The address is the uuid, and only the uuid ──────────────────────────────
 * `/projects/<uuid>`. The slug is rendered as the heading and as a label, and appears in no
 * request path and no link: a rename is a database write, so it must never be able to invalidate
 * a URL somebody has open, a bookmark, or the tab the operator is reading.
 *
 * ── Seven tabs, four of them not built ───────────────────────────────────────
 * An unbuilt capability is a **disabled tab** rather than a missing one, so the shape of the
 * screen tells the operator what is coming and where. The pattern is the ARIA one for a tablist
 * with unavailable tabs: `aria-disabled="true"` and never the `disabled` attribute, because
 * `disabled` takes the control out of the tab order and a screen-reader user would then never
 * learn the tab exists. Each of them carries one shared `aria-describedby` pointing at a single
 * visually hidden sentence, so the reason is announced with the tab rather than published once
 * per tab on the page.
 *
 * ── Three panels, and the one that is off screen is also unmounted ───────────
 * Every panel exists — `aria-controls` must always name an element that is there — and the
 * inactive one carries `hidden`; the Files panel mounts its browser only while active, so
 * "leave without saving" is honest: confirming discards the text for real. The Portability
 * panel mounts its export-records listing the same way, which is also what disposes its
 * controller: a page nobody is looking at keeps no request hanging. `dirty` is
 * the only shared state, and there is no roving tabindex — five controls that do nothing are
 * not a keyboard interaction, so the unbuilt tabs sit in the natural Tab order.
 */
export function Project({
  uuid,
  navigate,
}: {
  uuid: string;
  navigate: (path: string) => void;
}): React.JSX.Element {
  const { t, ts } = useLocale();
  const [project, setProject] = useState<ProjectDto | null>(null);
  /** The closed set of ways this screen fails, so the render never invents a message. */
  const [failure, setFailure] = useState<'not_found' | 'network' | null>(null);
  const [tab, setTab] = useState<Tab>('summary');
  /** The Files editor holds text nothing has written yet. Owned by `FileBrowser`'s mirror. */
  const [dirty, setDirty] = useState(false);
  /** The tab that was asked for and is waiting behind the leave-without-saving question. */
  const [tabLeave, setTabLeave] = useState<Tab | null>(null);

  useEffect(() => {
    let live = true;
    setProject(null);
    setFailure(null);
    getProject(uuid)
      .then((found) => {
        if (live) setProject(found);
      })
      .catch((err: unknown) => {
        if (!live) return;
        setFailure(err instanceof ApiError && err.code === 'not_found' ? 'not_found' : 'network');
      });
    return () => {
      live = false;
    };
  }, [uuid]);

  /**
   * The one way a tab changes, and the one place the dirty question is asked — *before*
   * the panel unmounts rather than after its text is already gone.
   */
  const switchTab = (next: Tab): void => {
    if (next === tab) return;
    if (dirty) {
      setTabLeave(next);
      return;
    }
    setTab(next);
  };

  const confirmTabLeave = (): void => {
    const next = tabLeave;
    setTabLeave(null);
    if (next === null) return;
    // Discard is literal: the flag drops first, so nothing comes back half-saved later.
    setDirty(false);
    setTab(next);
  };

  if (failure === 'not_found') {
    return (
      <>
        <h1>{t('project.notFound')}</h1>
        <p className="lede">{t('projects.explain')}</p>
        <div className="row">
          <button type="button" className="btn" onClick={() => navigate('/')}>
            {t('nav.projects')}
          </button>
        </div>
      </>
    );
  }

  if (failure !== null) {
    return (
      <>
        <h1>{t('projects.title')}</h1>
        <Notice kind="danger">{t('error.network')}</Notice>
      </>
    );
  }

  if (project === null) {
    return (
      <>
        <h1>{t('projects.title')}</h1>
        <p className="lede">{t('common.loading')}</p>
      </>
    );
  }

  return (
    <>
      <h1>
        <Ltr>{project.slug}</Ltr>
      </h1>

      <div className="tablist" role="tablist" aria-label={ts('project.tabs')}>
        <button
          type="button"
          role="tab"
          id="tab-summary"
          className={tab === 'summary' ? 'tab tab-on' : 'tab'}
          aria-selected={tab === 'summary'}
          aria-controls="panel-summary"
          onClick={() => switchTab('summary')}
        >
          {t('project.tabSummary')}
        </button>
        <button
          type="button"
          role="tab"
          id="tab-files"
          className={tab === 'files' ? 'tab tab-on' : 'tab'}
          aria-selected={tab === 'files'}
          aria-controls="panel-files"
          onClick={() => switchTab('files')}
        >
          {t('project.tabFiles')}
        </button>
        <button
          type="button"
          role="tab"
          id="tab-portability"
          className={tab === 'portability' ? 'tab tab-on' : 'tab'}
          aria-selected={tab === 'portability'}
          aria-controls="panel-portability"
          onClick={() => switchTab('portability')}
        >
          {t('project.tabPortability')}
        </button>
        {UNBUILT.map(([key, milestone]) => (
          <button
            key={milestone}
            type="button"
            role="tab"
            className="tab"
            aria-selected="false"
            aria-disabled="true"
            aria-describedby="tab-unbuilt"
          >
            {t(key, { milestone })}
          </button>
        ))}
      </div>
      <p id="tab-unbuilt" className="visually-hidden">
        {t('project.tabSoon')}
      </p>

      <div
        className="tabpanel"
        role="tabpanel"
        id="panel-summary"
        aria-labelledby="tab-summary"
        tabIndex={0}
        hidden={tab !== 'summary'}
      >
        <Card wide>
          <KeyValueTable
            spec={PROJECT_SUMMARY_TABLE}
            rows={[
              { key: 'slug', label: t('projects.colSlug'), value: <Ltr>{project.slug}</Ltr> },
              { key: 'uuid', label: t('projects.colUuid'), value: <Ltr>{project.uuid}</Ltr> },
              {
                key: 'created',
                label: t('projects.colCreated'),
                value: <Time iso={project.createdAt} />,
              },
              {
                key: 'updated',
                label: t('project.fieldUpdated'),
                value: <Time iso={project.updatedAt} />,
              },
              {
                key: 'settings',
                label: t('projects.colSettings'),
                value: (
                  <Badge kind={project.isolatedSettings ? 'ok' : 'default'}>
                    {project.isolatedSettings ? t('projects.isolated') : t('projects.shared')}
                  </Badge>
                ),
              },
            ]}
          />
          <p className="hint">{t('project.slugIsLabel')}</p>
        </Card>
      </div>

      <div
        className="tabpanel"
        role="tabpanel"
        id="panel-files"
        aria-labelledby="tab-files"
        tabIndex={0}
        hidden={tab !== 'files'}
      >
        {tab === 'files' ? (
          <Card wide>
            <FileBrowser uuid={uuid} onDirtyChange={setDirty} />
          </Card>
        ) : null}
      </div>

      <div
        className="tabpanel"
        role="tabpanel"
        id="panel-portability"
        aria-labelledby="tab-portability"
        tabIndex={0}
        hidden={tab !== 'portability'}
      >
        {tab === 'portability' ? <ExportRecords /> : null}
      </div>

      <Dialog
        open={tabLeave !== null}
        onClose={() => setTabLeave(null)}
        title={t('files.leaveTitle')}
      >
        <Notice kind="warn">{t('files.leaveWarn')}</Notice>
        <div className="row">
          <Button kind="danger" onClick={confirmTabLeave}>
            {t('files.leaveConfirm')}
          </Button>
          <Button onClick={() => setTabLeave(null)}>{t('common.cancel')}</Button>
        </div>
      </Dialog>
    </>
  );
}

/** The tabs that are specified but not built: the label key and the milestone that builds it. */
const UNBUILT: readonly (readonly [TranslationKey, string])[] = [
  ['project.tabTelegram', 'M2.5'],
  ['project.tabSettings', 'M2.6'],
  ['project.tabImport', 'M2.8'],
  ['project.tabTerminal', 'M3'],
];
