import { Fragment, useEffect, useRef, useState } from 'react';
import { Badge, Button, Dialog, Field, Notice } from '../../components/ui.js';
import { DataTable, type DataRow } from '../../components/Table.js';
import { Time } from '../../components/Time.js';
import { useLocale } from '../../i18n/index.js';
import {
  deleteFile,
  fileDownloadUrl,
  listFiles,
  makeDir,
  renameFile,
  uploadFile,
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
import { formatBytes } from '../../lib/format.js';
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
 * every time. Uploads are one `PUT` per file, two at a time, into the folder on screen when
 * the picker opened, and each file reports its own outcome.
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

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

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

  const onPick = (event: React.ChangeEvent<HTMLInputElement>): void => {
    const files = event.target.files;
    if (files !== null && files.length > 0) {
      // Read the `File` objects *before* clearing the input: emptying `value` empties the
      // live `FileList` the getter handed over.
      const picked = Array.from(files);
      const target = dir;
      const planned: UploadRow[] = picked.map((file) => {
        const check = checkName(file.name, true);
        return {
          id: nextUploadId.current++,
          name: check.ok ? check.name : baseName(file.name),
          status: check.ok ? 'waiting' : 'failed',
          error: check.ok ? null : 'error.invalidPath',
        };
      });
      setBatch(planned);
      void runBatch(planned, picked, target);
    }
    // Cleared so the same file can be picked twice in a row — a browser treats an unchanged
    // value as no selection at all and fires no `change`.
    event.target.value = '';
  };

  /** Two workers over one queue: two requests in flight, never one per selected file. */
  const runBatch = async (
    rows: readonly UploadRow[],
    files: readonly File[],
    target: string,
  ): Promise<void> => {
    let next = 0;
    let succeeded = 0;
    const mark = (id: number, status: UploadStatus, error: TranslationKey | null = null): void => {
      setBatch((current) =>
        current.map((row) => (row.id === id ? { ...row, status, error } : row)),
      );
    };
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        if (index >= rows.length) return;
        const row = rows[index];
        const file = files[index];
        if (row === undefined || file === undefined || row.error !== null) continue;
        mark(row.id, 'uploading');
        try {
          await uploadFile(uuid, joinPath(target, row.name), file);
          succeeded += 1;
          mark(row.id, 'done');
        } catch (err) {
          mark(row.id, 'failed', errorKeyOf(err));
        }
      }
    };
    await Promise.all([worker(), worker()]);
    refresh();
    setFlash(t('files.uploaded', { count: succeeded }));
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
        <Button disabled={busy} onClick={() => uploadInput.current?.click()}>{t('files.upload')}</Button>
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
          {batch.map((row) => (
            <li key={row.id} className="files-upload-row">
              <bdi dir="auto">{row.name}</bdi>
              <span>{t(STATUS_KEYS[row.status])}</span>
              {row.error === null ? null : <span className="hint">{t(row.error)}</span>}
            </li>
          ))}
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

/** Where a file in the upload batch is, in words the row prints at its end. */
type UploadStatus = 'waiting' | 'uploading' | 'done' | 'failed';

interface UploadRow {
  /** Stable across re-renders and across the batch's own status changes: it keys the row. */
  id: number;
  name: string;
  status: UploadStatus;
  error: TranslationKey | null;
}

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

const STATUS_KEYS: Record<UploadStatus, TranslationKey> = {
  waiting: 'files.statusWaiting',
  uploading: 'files.statusUploading',
  done: 'files.statusDone',
  failed: 'files.statusFailed',
};
