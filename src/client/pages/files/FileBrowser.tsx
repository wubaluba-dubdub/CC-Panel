import { Fragment, useEffect, useRef, useState } from 'react';
import { Badge, Button, Dialog, Field, Notice } from '../../components/ui.js';
import { DataTable, type DataRow } from '../../components/Table.js';
import { Time } from '../../components/Time.js';
import { useLocale } from '../../i18n/index.js';
import {
  abortUpload,
  deleteFile,
  fileDownloadUrl,
  listFiles,
  makeDir,
  renameFile,
  uploadFile,
  uploadFileInChunks,
} from '../../lib/api.js';
import {
  actionsFor,
  baseName,
  canOpen,
  checkName,
  errorKeyOf,
  joinPath,
  mergeEntries,
  parentPath,
} from '../../lib/files.js';
import { formatBytes, formatPercent } from '../../lib/format.js';
import {
  UploadPauseGate,
  abortableDelay,
  isAbortError,
  newChunkUploadJob,
  progressFraction,
  uploadErrorKeyOf,
  type ChunkUploadJob,
  type UploadProgress,
} from '../../lib/upload-state.js';
import { FILES_TABLE, type FileColumnKey } from '../../lib/table.js';
import { FileEditor } from './FileEditor.js';
import type { TranslationKey } from '../../i18n/en.js';
import type { FileEntry, FileKind } from '../../../shared/types.js';

/**
 * The Files tab: one directory, its entries, and every mutation the file routes offer —
 * created, uploaded, downloaded, renamed, removed — with the editor under it.
 *
 * The listing is a table and the actions a detail row (`components/Table.tsx`); the name
 * cell is a real `<button>` because it navigates. A symlink and an `'other'` entry print as
 * text with no controls at all — `canOpen` and `actionsFor` are the containment gate, and
 * both live in `lib/files.ts` where they are unit-tested. Anything that would discard the
 * editor's text goes through `route()`, which asks the leave question only when the text is
 * at stake; `checkName` refuses a bad name in the dialog, while the server is still asked
 * every time. Uploads are chunked: two files at a time, each one job the server opens,
 * appends and commits, with that file's own byte count and phase on its own row.
 */
export function FileBrowser({
  uuid,
  onDirtyChange,
}: {
  uuid: string;
  /** Forwards the editor's dirty flag so the tab strip can guard its own switch. */
  onDirtyChange: (dirty: boolean) => void;
}): React.JSX.Element {
  const { t, ts, locale } = useLocale();
  const [dir, setDir] = useState('');
  const [entries, setEntries] = useState<readonly FileEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<TranslationKey | null>(null);
  /** A completed action's own sentence — "Created X." — announced, never a redirect. */
  const [flash, setFlash] = useState<React.ReactNode | null>(null);
  const [busy, setBusy] = useState(false);
  const [pass, setPass] = useState(0);
  const [batch, setBatch] = useState<readonly UploadRow[]>([]);
  /** A batch is running. The picker is off for its whole duration — see `onPick`. */
  const [uploading, setUploading] = useState(false);
  const [nameDialog, setNameDialog] = useState<{ mode: NameMode; entry: FileEntry | null } | null>(null);
  const [dialogName, setDialogName] = useState('');
  const [dialogError, setDialogError] = useState<TranslationKey | null>(null);
  const [deleteEntry, setDeleteEntry] = useState<FileEntry | null>(null);
  /** The action waiting behind the "leave without saving" question, or null with none. */
  const [leaveNext, setLeaveNext] = useState<PendingAction | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const uploadInput = useRef<HTMLInputElement>(null);
  const nextUploadId = useRef(0);
  /**
   * The jobs behind the rows — a `File`, a server id and a durable prefix — kept **in memory
   * and for this page only**. Nothing here is persisted, so there is no claim of resuming
   * across a reload: a reload loses the batch and the server's own TTL reaps what no client
   * came back for. That is the honest trade, and it is why a row's retry reuses *this* job
   * object rather than matching a later pick by name or size.
   *
   * Each job also carries the one thing cleanup is allowed to ask it: `retirable`, whether
   * a courtesy abort would still be the truth about this job. It is written by the
   * transport alone — from a reply it could not attribute, or from a view it parsed and
   * judged — and never by this screen: not a retry click, not a new run, not an exception,
   * not a failed or cancelled probe, not a label the dictionary happens to print. A job
   * whose outcome is in doubt therefore stays out of the cleanup loop for exactly as long
   * as it is in doubt.
   */
  const jobs = useRef(new Map<number, ChunkUploadJob>());
  /**
   * Page/project/batch **ownership**: one counter, bumped synchronously the moment this page
   * or its project goes away. Every async continuation — a worker, a retry, a batch epilogue —
   * captures the value it started under and checks it before touching any UI state, so a
   * continuation from a disposed page can never patch a row, flash a message, refresh a
   * listing, reset a busy flag, clear a controller or re-enable a picker that belong to the
   * page that replaced it.
   */
  const owned = useRef(0);
  /** The running batch's own cancel: leaving the page or the project stops every worker. */
  const batchAbort = useRef<AbortController | null>(null);
  /** The one backoff clock both workers read, so a rate limit is not met with two retries. */
  const batchGate = useRef<UploadPauseGate | null>(null);
  /** When the server's own `Retry-After` runs out. A retry before it would be refused again. */
  const cooldownUntil = useRef(0);

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  useEffect(() => {
    // Captured at setup — the map is mutated in place, never re-assigned, so this *is* the
    // map the cleanup below will walk.
    const jobsInFlight = jobs.current;
    // Changing project or closing the tab stops the batch at once — an in-flight chunk is
    // aborted rather than left to finish against a screen that is no longer showing it. What
    // is *not* sent on the way out matters just as much: an abort is a courtesy to the
    // server's journal, so it goes out only while the job itself still says a courtesy would
    // be the truth — `job.retirable`, the transport's own verdict, moved by a reply that
    // could not be attributed or by a view that was parsed and judged. Never after a finalize
    // was attempted (the commit may already have happened), never for a committed job, and
    // never for a job whose outcome is in doubt however it got there — aborting that would
    // replace "not confirmed" with a claim.
    return () => {
      // Synchronously first: from this instant no continuation of this page may touch the
      // UI, whatever it was mid-await on.
      owned.current += 1;
      const abort = batchAbort.current;
      batchAbort.current = null;
      abort?.abort();
      const retiring: Promise<void>[] = [];
      for (const job of jobsInFlight.values()) {
        if (job.uploadId !== null && job.retirable && !job.finalizeAttempted && !job.committed) {
          retiring.push(abortUpload(uuid, job.uploadId).catch(() => undefined));
        }
      }
      jobsInFlight.clear();
      // Bounded fan-out: one request per eligible job, each silent and each limited by its
      // own clock inside `abortUpload` — never by the already-aborted batch signal, and
      // never awaited by a page that is already gone.
      void Promise.all(retiring);
    };
  }, [uuid]);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setFailure(null);
    listFiles(uuid, dir)
      .then((page) => {
        if (!live) return;
        setEntries(page.entries);
        setCursor(page.nextCursor);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!live) return;
        setFailure(errorKeyOf(err));
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [uuid, dir, pass]);

  /** One fresh page of this folder. Every mutation ends here rather than patching rows. */
  const refresh = (): void => setPass((value) => value + 1);

  /** The listing's own addressing: entries belong to the folder currently on screen. */
  const entryPath = (entry: FileEntry): string => joinPath(dir, entry.name);

  const loadMore = (): void => {
    if (cursor === null) return;
    listFiles(uuid, dir, cursor)
      .then((page) => {
        setEntries((current) => mergeEntries(current, page.entries));
        setCursor(page.nextCursor);
      })
      .catch((err: unknown) => setFailure(errorKeyOf(err)));
  };

  /**
   * Would this action cost the editor its text? Only the open file's own story can: another
   * file replaces it, "close" drops it, a rename or delete moves the path the save targets.
   */
  const touchesOpen = (action: PendingAction): boolean => {
    if (open === null) return false;
    if (action.kind === 'open') return action.path !== open;
    if (action.kind === 'close') return true;
    return entryPath(action.entry) === open;
  };

  /** One action, after any confirmation it needed. Failures land in the listing's notice. */
  const perform = async (action: PendingAction): Promise<void> => {
    setFailure(null);
    try {
      switch (action.kind) {
        case 'open':
          setOpen(action.path);
          return;
        case 'close':
          setOpen(null);
          return;
        case 'rename': {
          const from = entryPath(action.entry);
          await renameFile(uuid, from, action.to);
          // The open file moved; a dirty close already happened behind the leave question.
          if (open === from) setOpen(null);
          setFlash(t('files.renamed', { name: baseName(action.to) }));
          refresh();
          return;
        }
        case 'delete': {
          const path = entryPath(action.entry);
          await deleteFile(uuid, path);
          if (open === path) setOpen(null);
          setFlash(t('files.deleted', { name: action.entry.name }));
          refresh();
          return;
        }
      }
    } catch (err) {
      setFailure(errorKeyOf(err));
    }
  };

  const route = (action: PendingAction): void => {
    if (dirty && touchesOpen(action)) {
      setLeaveNext(action);
      return;
    }
    void perform(action);
  };

  const confirmLeave = (): void => {
    const next = leaveNext;
    setLeaveNext(null);
    if (next === null) return;
    // Discard first, act second: the text is gone before the action runs, so a failure
    // leaves a closed editor rather than one holding text that names no file.
    setOpen(null);
    void perform(next);
  };

  const openName = (mode: NameMode, entry: FileEntry | null): void => {
    setDialogError(null);
    setDialogName(mode === 'rename' && entry !== null ? entry.name : '');
    setNameDialog({ mode, entry });
  };

  /** New folder and new file. The file is a zero-byte `PUT`: `201` creates, `409` is a name
   * already taken — which is the same question `checkName` answered in the dialog. */
  const createEntry = async (mode: NameMode, name: string): Promise<void> => {
    setBusy(true);
    setDialogError(null);
    try {
      const path = joinPath(dir, name);
      if (mode === 'newFolder') await makeDir(uuid, path);
      else await uploadFile(uuid, path, new Blob([]));
      setNameDialog(null);
      setFlash(t('files.created', { name }));
      refresh();
    } catch (err) {
      setDialogError(errorKeyOf(err));
    } finally {
      setBusy(false);
    }
  };

  const submitName = (event: React.FormEvent): void => {
    event.preventDefault();
    if (nameDialog === null || busy) return;
    const check = checkName(dialogName, false);
    if (!check.ok) {
      setDialogError('error.invalidPath');
      return;
    }
    if (nameDialog.mode === 'rename') {
      const entry = nameDialog.entry;
      if (entry === null) return;
      const from = entryPath(entry);
      const to = joinPath(parentPath(from), check.name);
      setNameDialog(null);
      if (from !== to) route({ kind: 'rename', entry, to });
      return;
    }
    void createEntry(nameDialog.mode, check.name);
  };

  /**
   * One row's figures or message, patched by id. Every upload update goes through here —
   * and through the ownership check, so a continuation captured by a page that has since
   * been replaced patches nothing on the batch that replaced it.
   *
   * `mine` defaults to the caller's own generation: a patch made while this page is the
   * one on screen always passes, and only a continuation that carries an older token can
   * be refused.
   */
  const patchRow = (
    id: number,
    patch: (row: UploadRow) => Partial<UploadRow>,
    mine: number = owned.current,
  ): void => {
    if (mine !== owned.current) return;
    setBatch((current) => current.map((row) => (row.id === id ? { ...row, ...patch(row) } : row)));
  };

  /** A row's own message: the upload's closed set first, then every other screen's mapping. */
  const errorKeyFor = (failure: unknown): TranslationKey =>
    uploadErrorKeyOf(failure) ?? errorKeyOf(failure);

  /**
   * The wait the server itself asked for, read **structurally** so a plain `ApiError` 429
   * that carries a `Retry-After` header reports its seconds as well as the typed
   * `UploadRateLimited` does. `null` is not "no wait" — it is a wait whose length nobody
   * knows, and the row's wording has to be the one that fits that.
   */
  const retryAfterOf = (failure: unknown): number | null => {
    const seconds = (failure as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
    return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
  };

  const onPick = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = event.target.files;
    // Read the `File` objects *before* clearing the input: emptying `value` empties the
    // live `FileList` the getter handed over.
    const picked = files === null ? [] : Array.from(files);
    // Cleared so the same file can be picked twice in a row — a browser treats an unchanged
    // value as no selection at all and fires no `change`.
    event.target.value = '';
    // One batch at a time, and this is the second half of that rule: a selection that
    // arrives while a batch runs is refused rather than queued behind it. Two rows with the
    // same name writing the same folder is a race the operator was never asked to run.
    if (picked.length === 0 || uploading) return;

    // The rows below replace the batch on screen, so that batch's jobs go with them: a
    // failed row's job is retained *only* while its "try again" button exists, and a new
    // selection deletes every one of them. An open pre-finalize job whose outcome is still
    // known is retired on the way out — that is what abandoning a row means to the journal —
    // while committed, finalize-attempted and outcome-in-doubt jobs are left to themselves,
    // because an abort at that point would be a guess about a commit.
    const retiring: Promise<void>[] = [];
    for (const job of jobs.current.values()) {
      if (job.uploadId !== null && job.retirable && !job.finalizeAttempted && !job.committed) {
        retiring.push(abortUpload(uuid, job.uploadId).catch(() => undefined));
      }
    }
    jobs.current.clear();
    void Promise.all(retiring);

    const target = dir;
    const planned: UploadRow[] = picked.map((file) => {
      const id = nextUploadId.current++;
      const check = checkName(file.name, true);
      if (!check.ok) {
        // Refused here, before a request is opened: the name is the one thing the dialog
        // already knows the answer for, and a job opened under a name the server will refuse
        // would fail after spending a create on it.
        return {
          id,
          name: baseName(file.name),
          progress: { totalBytes: file.size, acknowledgedBytes: 0, sentBytes: 0, phase: 'failed' },
          error: 'error.invalidPath',
          errorSeconds: null,
        };
      }
      jobs.current.set(id, newChunkUploadJob({ uuid, path: joinPath(target, check.name), file }));
      return {
        id,
        name: check.name,
        progress: { totalBytes: file.size, acknowledgedBytes: 0, sentBytes: 0, phase: 'queued' },
        error: null,
        errorSeconds: null,
      };
    });
    setBatch(planned);
    void startBatch(planned);
  };

  /** Two workers over one batch: two files in flight, never one per selected file. */
  const runBatch = async (
    rows: readonly UploadRow[],
    controller: AbortController,
    gate: UploadPauseGate,
    count: { succeeded: number },
    mine: number,
  ): Promise<void> => {
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        // Ownership and cancellation, checked before the *next* dispatch — not after it. A
        // page that has been replaced, or a batch whose cancel has been fired, picks up no
        // further row and sends nothing more; at most these two workers ever run.
        if (mine !== owned.current || controller.signal.aborted) return;
        const index = next;
        next += 1;
        const row = rows[index];
        if (row === undefined) return;
        const job = jobs.current.get(row.id);
        if (job === undefined || row.error !== null) continue;
        patchRow(
          row.id,
          (current) => ({ progress: { ...current.progress, phase: 'preparing' } }),
          mine,
        );
        // The server's own wait is honoured *before* anything is sent: a retry that ignored
        // `Retry-After` would be refused for the reason the last one was, and would spend the
        // attempt it was trying to save.
        const warm = cooldownUntil.current - Date.now();
        if (warm > 0) {
          patchRow(
            row.id,
            (current) => ({ progress: { ...current.progress, phase: 'retrying' } }),
            mine,
          );
          try {
            await abortableDelay(warm, controller.signal);
          } catch {
            continue;
          }
        }
        try {
          await uploadFileInChunks(job, {
            signal: controller.signal,
            gate,
            onProgress: (progress) => patchRow(row.id, () => ({ progress }), mine),
          });
          // Ownership and cancellation, re-checked **after** the awaited work: a run that
          // finished once the page or its batch was gone owns none of what follows — not
          // the count the epilogue reads, not the job map, and not the row a patch would
          // have looked for. `patchRow` checks the same token, but it is the last line of
          // this block, not the first.
          if (mine !== owned.current || controller.signal.aborted) continue;
          count.succeeded += 1;
          // The only moment a row says Done, and the moment its `File` is no longer needed:
          // a done row is never offered a retry, so the job is released here rather than
          // held until the next pick replaces the rows.
          jobs.current.delete(row.id);
          patchRow(
            row.id,
            (current) => ({ progress: { ...current.progress, phase: 'done' } }),
            mine,
          );
        } catch (failure) {
          // The page is going away: the row it would have been written on is going with it.
          if (isAbortError(failure)) continue;
          // And the same ownership test before the catch's **imperative** half: the
          // cooldown is the batch's shared clock and the job map is the page's, so a
          // continuation that has been displaced may move neither — whatever it failed
          // with, and whoever is on screen now.
          if (mine !== owned.current || controller.signal.aborted) continue;
          const wait = retryAfterOf(failure);
          if (wait !== null) cooldownUntil.current = Date.now() + wait * 1000;
          const key = errorKeyFor(failure);
          patchRow(
            row.id,
            (current) => ({
              progress: { ...current.progress, phase: 'failed' },
              // A 429 whose wait is unknown says so in words instead of printing the
              // `{seconds}` placeholder back at the operator.
              error: key === 'error.rateLimited' && wait === null ? 'error.rateLimitedNoWait' : key,
              errorSeconds: wait,
            }),
            mine,
          );
        }
      }
    };
    await Promise.all([worker(), worker()]);
  };

  /** Starts one batch — a pick, or one row's retry — and closes it the same way either time. */
  const startBatch = async (rows: readonly UploadRow[]): Promise<void> => {
    const mine = owned.current;
    const controller = new AbortController();
    const gate = batchGate.current ?? new UploadPauseGate();
    batchAbort.current = controller;
    batchGate.current = gate;
    setUploading(true);
    try {
      const count = { succeeded: 0 };
      await runBatch(rows, controller, gate, count, mine);
      if (mine !== owned.current) return;
      // Only a committed success is worth a fresh listing. A row that failed has written
      // nothing, and a refresh would hide the very row the operator is about to retry.
      if (count.succeeded > 0) refresh();
      setFlash(t('files.uploaded', { count: count.succeeded }));
    } finally {
      // Only the run that is still *this* page's own run may end it: the same ownership
      // test, applied to the busy flag as well as to the controller, so a stale epilogue
      // can neither re-enable a picker a newer run has taken over nor null a controller it
      // no longer owns. A page that has been replaced retired its own rows the moment it
      // went.
      if (mine === owned.current && batchAbort.current === controller) {
        batchAbort.current = null;
        batchGate.current = null;
        setUploading(false);
      }
    }
  };

  /** One failed file, on the operator's click: the same job, its identity kept, one more go. */
  const retryRow = (row: UploadRow): void => {
    const job = jobs.current.get(row.id);
    // A name the server would refuse is refused here too: a second attempt at it would fail
    // the way the first did, for the same reason, and cost a create to learn it.
    if (job === undefined || row.error === 'error.invalidPath' || uploading) return;
    // The click asks again; it decides nothing. The hold a doubtful outcome earned is the
    // job's own and stays exactly where it is — the run this starts *is* the bounded
    // read-only check that re-decides it, and only a validated answer the transport has
    // judged moves the hold, never this click and never the absence of one. A retry whose
    // read is delayed, refused, rate-limited, cancelled or still unknown therefore leaves
    // the job as protected as it was, so a page left mid-probe still sends no abort for it.
    patchRow(row.id, (current) => ({
      progress: { ...current.progress, phase: 'queued' },
      error: null,
      errorSeconds: null,
    }));
    void startBatch([{ ...row, error: null }]);
  };

  const segments = dir === '' ? [] : dir.split('/');

  const rows: DataRow<FileColumnKey>[] = entries.map((entry) => {
    const path = entryPath(entry);
    const kindKey = KIND_KEYS[entry.kind];
    const sized = entry.kind === 'file' || entry.kind === 'symlink';
    const row: DataRow<FileColumnKey> = {
      id: entry.name,
      cells: {
        'files.colName': canOpen(entry) ? (
          <button
            type="button"
            className="files-name"
            onClick={() => {
              if (entry.kind === 'dir') setDir(path);
              else route({ kind: 'open', path });
            }}
          >
            <bdi dir="auto">{entry.name}</bdi>
          </button>
        ) : (
          <bdi dir="auto">{entry.name}</bdi>
        ),
        'files.colKind': <Badge>{t(kindKey)}</Badge>,
        'files.colSize': <span className="mono">{sized ? (formatBytes(entry.bytes, locale) ?? '—') : '—'}</span>,
        'files.colModified': <Time iso={entry.mtime} />,
      },
    };
    // The detail row exists only where there is something in it: the controls `actionsFor`
    // grants this kind, plus — for a symlink — the note that says why it has none. A symlink
    // row and an `'other'` row (a device, a socket) are listed and nothing else, because an
    // action the server refuses (`403 symlink_refused`) is not an action to offer.
    const act = actionsFor(entry.kind);
    const controls = act.download || act.rename || act.delete;
    if (controls || entry.kind === 'symlink') {
      row.detail = (
        <div className="stack">
          {controls ? (
            <div className="files-actions">
              {act.download ? (
                <a className="btn btn-cell" href={fileDownloadUrl(uuid, path)} download={entry.name}>
                  {t('files.download')}
                </a>
              ) : null}
              {act.rename ? (
                <Button cell disabled={busy} onClick={() => openName('rename', entry)}>{t('files.rename')}</Button>
              ) : null}
              {act.delete ? (
                <Button cell kind="danger" disabled={busy} onClick={() => setDeleteEntry(entry)}>
                  {t('files.delete')}
                </Button>
              ) : null}
            </div>
          ) : null}
          {entry.kind === 'symlink' ? <p className="hint">{t('files.symlinkNote')}</p> : null}
        </div>
      );
    }
    return row;
  });

  const nameTitle: TranslationKey =
    nameDialog === null || nameDialog.mode === 'newFolder'
      ? 'files.newFolderTitle'
      : nameDialog.mode === 'newFile'
        ? 'files.newFileTitle'
        : 'files.renameTitle';

  return (
    <>
      <div className="files-bar">
        <Button disabled={busy} onClick={() => openName('newFolder', null)}>{t('files.newFolder')}</Button>
        <Button disabled={busy} onClick={() => openName('newFile', null)}>{t('files.newFile')}</Button>
        <Button disabled={busy || uploading} onClick={() => uploadInput.current?.click()}>
          {t('files.upload')}
        </Button>
        <input ref={uploadInput} type="file" multiple hidden onChange={onPick} />
        {dir === '' ? null : (
          <Button disabled={busy} onClick={() => setDir(parentPath(dir))}>{t('files.up')}</Button>
        )}
        <Button onClick={refresh}>{t('files.refresh')}</Button>
      </div>
      <p className="hint">{t('files.uploadHint')}</p>

      <nav className="files-crumbs" aria-label={ts('files.listLabel')}>
        <button type="button" className="files-name" onClick={() => setDir('')}>
          {t('files.root')}
        </button>
        {segments.map((segment, index) => {
          const path = segments.slice(0, index + 1).join('/');
          return (
            <Fragment key={path}>
              {/* A separator, not a control: it says "deeper" and has nowhere to go. */}
              <span aria-hidden="true">/</span>
              <button type="button" className="files-name" onClick={() => setDir(path)}>
                <bdi dir="auto">{segment}</bdi>
              </button>
            </Fragment>
          );
        })}
      </nav>

      {failure !== null ? <Notice kind="danger">{t(failure)}</Notice> : null}
      {flash === null ? null : <Notice kind="ok" live>{flash}</Notice>}

      <DataTable spec={FILES_TABLE} rows={rows} loading={loading} empty={t('files.empty')} />

      {cursor === null ? null : (
        <div className="row">
          <Button onClick={loadMore}>{t('files.loadMore')}</Button>
        </div>
      )}

      {batch.length === 0 ? null : (
        <ul className="files-uploads" aria-label={ts('files.uploadList')}>
          {batch.map((row) => {
            const { sentBytes, totalBytes, phase } = row.progress;
            // One fraction, built from the two figures that cannot double count: the durable
            // prefix the server acknowledged, and what this chunk has handed the network. A
            // committed row is full by definition, including a zero-byte file, whose own
            // fraction is legitimately nothing.
            const shown = phase === 'done' ? 1 : progressFraction(sentBytes, totalBytes);
            const counts = ts('files.uploadBytes', {
              sent: formatBytes(sentBytes, locale) ?? '',
              total: formatBytes(totalBytes, locale) ?? '',
            });
            return (
              <li key={row.id} className="files-upload-row">
                <bdi dir="auto">{row.name}</bdi>
                <span>{t(PHASE_KEYS[phase])}</span>
                <progress
                  className="files-upload-progress"
                  max={1}
                  value={shown}
                  aria-label={ts('files.uploadProgress')}
                  aria-valuetext={counts}
                />
                <span className="mono">{counts}</span>
                <span className="mono">{formatPercent(shown, locale) ?? ''}</span>
                {row.error === null ? null : (
                  <span className="hint">
                    {t(row.error, row.errorSeconds === null ? undefined : { seconds: row.errorSeconds })}
                  </span>
                )}
                {row.error === null || uploading ? null : (
                  <Button cell onClick={() => retryRow(row)}>
                    {t('files.uploadRetry')}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <FileEditor
        uuid={uuid}
        open={open}
        onClose={() => route({ kind: 'close' })}
        onDirtyChange={setDirty}
        onSaved={refresh}
      />

      <Dialog
        open={nameDialog !== null}
        onClose={() => setNameDialog(null)}
        title={t(nameTitle, { name: nameDialog?.entry?.name ?? '' })}
      >
        <form onSubmit={submitName} className="stack">
          <Field
            id="files-name"
            label={t('files.nameField')}
            value={dialogName}
            autoFocus
            onChange={(value) => {
              setDialogName(value);
              setDialogError(null);
            }}
          />
          {dialogError === null ? null : <Notice kind="danger">{t(dialogError)}</Notice>}
          <div className="row">
            <Button type="submit" kind="primary" busy={busy} disabled={busy}>
              {t(nameDialog?.mode === 'rename' ? 'files.rename' : 'files.create')}
            </Button>
            <Button disabled={busy} onClick={() => setNameDialog(null)}>
              {t('common.cancel')}
            </Button>
          </div>
        </form>
      </Dialog>

      <Dialog
        open={deleteEntry !== null}
        onClose={() => setDeleteEntry(null)}
        title={t('files.deleteTitle', { name: deleteEntry?.name ?? '' })}
      >
        <Notice kind="danger">{t('files.deleteWarn')}</Notice>
        <div className="row">
          <Button
            kind="danger"
            onClick={() => {
              const entry = deleteEntry;
              setDeleteEntry(null);
              if (entry !== null) route({ kind: 'delete', entry });
            }}
          >
            {t('files.delete')}
          </Button>
          <Button onClick={() => setDeleteEntry(null)}>{t('common.cancel')}</Button>
        </div>
      </Dialog>

      <Dialog
        open={leaveNext !== null}
        onClose={() => setLeaveNext(null)}
        title={t('files.leaveTitle')}
      >
        <Notice kind="warn">{t('files.leaveWarn')}</Notice>
        <div className="row">
          <Button kind="danger" onClick={confirmLeave}>
            {t('files.leaveConfirm')}
          </Button>
          <Button onClick={() => setLeaveNext(null)}>{t('common.cancel')}</Button>
        </div>
      </Dialog>
    </>
  );
}

/**
 * One file in the batch, as the row the operator watches.
 *
 * The figures are the driver's own — `totalBytes`, the acknowledged prefix and what has been
 * sent — so a row can never show more than the server has confirmed plus the chunk currently
 * on the wire, and a retry that retransmits bytes cannot make a bar climb twice.
 */
interface UploadRow {
  /** Stable across re-renders and across the batch's own status changes: it keys the row. */
  id: number;
  name: string;
  progress: UploadProgress;
  error: TranslationKey | null;
  /** The server's own `Retry-After`, when that is why the row stopped. */
  errorSeconds: number | null;
}

/** Every phase, in the words the row prints. A new phase is a compile error here. */
const PHASE_KEYS: Record<UploadProgress['phase'], TranslationKey> = {
  queued: 'files.statusWaiting',
  preparing: 'files.phasePreparing',
  uploading: 'files.statusUploading',
  waiting: 'files.phaseWaiting',
  retrying: 'files.phaseRetrying',
  stalled: 'files.phaseStalled',
  finalizing: 'files.phaseFinalizing',
  done: 'files.statusDone',
  failed: 'files.statusFailed',
};

/**
 * Where a doubtful outcome is *decided* is not here.
 *
 * It used to be a set of dictionary keys the screen matched its own error copy against —
 * which made a label the deciding voice on whether a job could be aborted. The decision
 * now lives with the only code that saw the replies: `lib/api.ts` holds `job.retirable`
 * down when a journal says it cannot prove itself, or a failure arrives whose outcome
 * cannot be attributed, and lifts it only when a validated view resolves it. The keys
 * below still exist for what they were always for — naming a failure in words on the row.
 */

type NameMode = 'newFolder' | 'newFile' | 'rename';

/** Everything that can be waiting behind the leave-without-saving question. */
type PendingAction =
  | { kind: 'open'; path: string }
  | { kind: 'close' }
  | { kind: 'rename'; entry: FileEntry; to: string }
  | { kind: 'delete'; entry: FileEntry };

/** Every kind's label, so a new `FileKind` is a compile error here rather than a blank cell. */
const KIND_KEYS: Record<FileKind, TranslationKey> = {
  dir: 'files.kindDir',
  file: 'files.kindFile',
  symlink: 'files.kindLink',
  other: 'files.kindOther',
};
