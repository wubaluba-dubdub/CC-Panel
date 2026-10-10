import { useEffect, useRef, useState } from 'react';
import { Button, Notice } from '../../components/ui.js';
import { useLocale } from '../../i18n/index.js';
import { ApiError, fileDownloadUrl, readFile, writeFile } from '../../lib/api.js';
import { baseName, errorKeyOf, loadConflict } from '../../lib/files.js';
import type { TranslationKey } from '../../i18n/en.js';

/**
 * What the conflict screen shows while a `412` has the editor: the one read in flight, the two
 * versions side by side, or one of the two answers that leave nothing to compare — the file
 * gone, or present but impossible to show as text.
 */
type ConflictView =
  | { status: 'loading'; mine: string }
  | { status: 'changed'; mine: string; disk: { text: string; etag: string; bytes: number } }
  | { status: 'gone'; mine: string }
  | { status: 'unreadable'; mine: string; code: string };

/**
 * The text editor: one file, its bytes as they are on disk, and an optimistic-concurrency
 * save that cannot lose an edit somebody else made in between. `GET /file` answers with an
 * `ETag` and every `PUT` carries it back in `If-Match`; a mismatch is a `412` and *no write*,
 * so the component has one reaction — the conflict phase, which reads the disk version once
 * and puts both versions on screen before any decision is offered. The client never sends an
 * unconditional write and has no "write it blind anyway": the overwrite that *is* offered
 * carries the `ETag` the comparison is showing, never one re-read behind the operator's back.
 * Dirty means the text differs from the bytes that were loaded, not a keystroke count, so an
 * undo back to the original reads as clean; that one boolean is what the tab strip's leave
 * question is read from.
 */
export function FileEditor({
  uuid,
  open,
  onClose,
  onDirtyChange,
  onSaved,
}: {
  uuid: string;
  /** The full workspace-relative path of the file, or null with no file open. */
  open: string | null;
  /** Asked to close the editor; the caller decides whether that needs a confirmation first. */
  onClose: () => void;
  /** Reports whether the text on screen differs from the bytes that were loaded. */
  onDirtyChange: (dirty: boolean) => void;
  /** A save landed: the listing's size and mtime are now stale and the caller refreshes. */
  onSaved: () => void;
}): React.JSX.Element | null {
  const { t, ts } = useLocale();
  const [text, setText] = useState('');
  /** What `text` was when it was loaded, or when it was last written. Equal means clean. */
  const [baseline, setBaseline] = useState('');
  /** The path `text` belongs to — null while a read is in flight or after it failed. */
  const [loaded, setLoaded] = useState<string | null>(null);
  const [etag, setEtag] = useState<string | null>(null);
  const [phase, setPhase] = useState<'loading' | 'idle' | 'saving' | 'saved' | 'conflict'>(
    'loading',
  );
  /** The key of the last failure, rendered through the dictionary — never a server sentence. */
  const [failure, setFailure] = useState<TranslationKey | null>(null);
  /** The read itself failed, so there is no text to edit and no validator to save against. */
  const [readFailed, setReadFailed] = useState(false);
  /** Bumped by "reload from disk": the same file, read again, discarding what is on screen. */
  const [pass, setPass] = useState(0);
  /** What the conflict screen shows, or null with no conflict open. Set only with `phase`. */
  const [conflict, setConflict] = useState<ConflictView | null>(null);
  /** An overwrite is in flight. The phase stays `'conflict'` so the comparison stays on screen. */
  const [writing, setWriting] = useState(false);
  /**
   * The conflict read in flight, by number. A token the current one no longer matches belongs
   * to a file that has been closed, reloaded or re-conflicted since, and its answer is dropped
   * rather than painted over the newer state.
   */
  const conflictToken = useRef(0);

  useEffect(() => {
    if (open === null) {
      conflictToken.current += 1;
      setText('');
      setBaseline('');
      setLoaded(null);
      setEtag(null);
      setPhase('loading');
      setFailure(null);
      setReadFailed(false);
      setConflict(null);
      setWriting(false);
      return;
    }
    let live = true;
    conflictToken.current += 1;
    setText('');
    setBaseline('');
    setLoaded(null);
    setEtag(null);
    setPhase('loading');
    setFailure(null);
    setReadFailed(false);
    setConflict(null);
    setWriting(false);
    readFile(uuid, open)
      .then((found) => {
        if (!live) return;
        setText(found.text);
        setBaseline(found.text);
        setLoaded(open);
        setEtag(found.etag);
        setPhase('idle');
      })
      .catch((err: unknown) => {
        if (!live) return;
        setReadFailed(true);
        setFailure(errorKeyOf(err));
        setPhase('idle');
      });
    return () => {
      live = false;
    };
  }, [uuid, open, pass]);

  const dirty = open !== null && loaded === open && text !== baseline;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  if (open === null) return null;

  const name = baseName(open);
  const fileName = <bdi dir="auto">{name}</bdi>;
  const busy = phase === 'saving';
  const loading = phase === 'loading';

  /** The save, as `If-Match: <the version on screen>`. Never a blind write. */
  const save = async (): Promise<void> => {
    if (open === null || etag === null) return;
    setFailure(null);
    setPhase('saving');
    try {
      const saved = await writeFile(uuid, open, text, etag);
      setEtag(saved.etag);
      setBaseline(text);
      setPhase('saved');
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        // Nothing was written. Snapshot what was refused, then read the disk version once.
        void enterConflict(text);
        return;
      }
      setPhase('idle');
      setFailure(errorKeyOf(err));
    }
  };

  /**
   * The conflict phase, entered on every `412`: the text that was refused is frozen here, so
   * what the operator compares is exactly what they tried to save, and `loadConflict` runs
   * *once* to bring the disk version and its `ETag` in. A rejection — a dropped network, a
   * `401` already on its way to the login screen — is not a conflict state at all: the editor
   * takes it back, reported through the same `errorKeyOf` every other request uses.
   */
  const enterConflict = async (mine: string): Promise<void> => {
    if (open === null) return;
    const path = open;
    const token = ++conflictToken.current;
    setFailure(null);
    setConflict({ status: 'loading', mine });
    setPhase('conflict');
    try {
      const loaded = await loadConflict(uuid, path);
      if (conflictToken.current !== token) return;
      setConflict(
        loaded.kind === 'changed'
          ? {
              status: 'changed',
              mine,
              disk: { text: loaded.text, etag: loaded.etag, bytes: loaded.bytes },
            }
          : loaded.kind === 'gone'
            ? { status: 'gone', mine }
            : { status: 'unreadable', mine, code: loaded.code },
      );
    } catch (err) {
      if (conflictToken.current !== token) return;
      setConflict(null);
      setPhase('idle');
      setFailure(errorKeyOf(err));
    }
  };

  /**
   * "Save mine over the disk version": the write carries *the ETag the comparison is showing*
   * — the one `loadConflict` returned and the operator has just read next to their own text.
   * No re-read sits between the decision and the write, so the version on screen is the
   * version that is overwritten. A second `412` means the agent moved again while the two
   * versions were being read: back into a fresh conflict phase, one more comparison, and no
   * automatic retry — the decision is the operator's to make again.
   */
  const overwriteDisk = async (): Promise<void> => {
    const view = conflict;
    if (open === null || view === null || view.status !== 'changed') return;
    const mine = view.mine;
    const diskEtag = view.disk.etag;
    setFailure(null);
    setWriting(true);
    try {
      const saved = await writeFile(uuid, open, mine, diskEtag);
      setWriting(false);
      setText(mine);
      setBaseline(mine);
      setEtag(saved.etag);
      setConflict(null);
      setPhase('saved');
      onSaved();
    } catch (err) {
      setWriting(false);
      if (err instanceof ApiError && err.status === 412) {
        void enterConflict(mine);
        return;
      }
      setConflict(null);
      setPhase('idle');
      setFailure(errorKeyOf(err));
    }
  };

  /** Take the disk version: it becomes the text, the baseline and the ETag, and is clean. */
  const useDiskVersion = (): void => {
    const view = conflict;
    if (view === null || view.status !== 'changed') return;
    setText(view.disk.text);
    setBaseline(view.disk.text);
    setEtag(view.disk.etag);
    setConflict(null);
    setFailure(null);
    setPhase('idle');
  };

  /**
   * Back to editing: the comparison closes and *nothing* moves. The operator's text stays, the
   * old ETag stays, so the next save is refused again and the two versions are one click away
   * again — a conflict that was looked at and postponed is never silently resolved.
   */
  const backToEditing = (): void => {
    conflictToken.current += 1;
    setConflict(null);
    setPhase('idle');
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 's' || (!event.ctrlKey && !event.metaKey)) return;
    // A dialog owns the keyboard while it is open; the guard is said out loud, not assumed.
    if (document.querySelector('dialog[open]') !== null) return;
    event.preventDefault();
    // The comparison owns the screen: while it is open there is nothing to save, and Ctrl+S
    // must not reach the browser's own "save page" either.
    if (phase === 'conflict') return;
    void save();
  };

  if (readFailed) {
    return (
      <section className="files-editor" aria-label={ts('files.editorLabel')}>
        <p className="hint">{fileName}</p>
        <Notice kind="danger">{t(failure ?? 'error.unknown')}</Notice>
        {/* The two refusals that mean *download-only*: the bytes exist and are fine, they are
            simply not text the editor may hold (binary, or over `EDITOR_MAX_BYTES`). */}
        {failure === 'error.binary' || failure === 'error.tooLargeForEditor' ? (
          <div className="files-actions">
            <a className="btn btn-cell" href={fileDownloadUrl(uuid, open)}>
              {t('files.download')}
            </a>
          </div>
        ) : null}
        <div className="files-bar">
          <Button onClick={() => setPass((value) => value + 1)}>{t('files.reload')}</Button>
          <Button onClick={onClose}>{t('common.close')}</Button>
        </div>
      </section>
    );
  }

  /**
   * The conflict phase owns the whole view: no editor textarea, no Save, no Reload — exactly
   * the actions the comparison itself offers. The filename stays, so the operator still knows
   * which file the two versions belong to.
   */
  if (phase === 'conflict' && conflict !== null) {
    const view = conflict;
    return (
      <section className="files-editor" aria-label={ts('files.editorLabel')}>
        <p className="hint">{fileName}</p>
        <div className="files-conflict">
          {view.status === 'loading' ? (
            <p className="hint" role="status">
              {t('common.loading')}
            </p>
          ) : null}
          {view.status === 'changed' ? <Notice kind="warn">{t('files.conflict')}</Notice> : null}
          {view.status === 'gone' ? (
            <Notice kind="warn">{t('files.conflictGone')}</Notice>
          ) : null}
          {view.status === 'unreadable' ? (
            <Notice kind="warn">{t('files.conflictUnreadable')}</Notice>
          ) : null}
          {/* The only way left to see what an overwrite would replace — as a navigation, the
              one form of download the panel has, so the bytes stay an attachment. */}
          {view.status === 'unreadable' ? (
            <div className="files-actions">
              <a className="btn btn-cell" href={fileDownloadUrl(uuid, open)}>
                {t('files.download')}
              </a>
            </div>
          ) : null}
          {/* Read-only rather than disabled: `disabled` would take the text away from selection,
              copying and a screen reader, and this pane is what the operator is reading. */}
          {view.status === 'changed' ? (
            <div className="files-conflict-panes">
              <div className="files-conflict-pane">
                <label htmlFor="files-conflict-mine">{t('files.conflictMine')}</label>
                <textarea
                  id="files-conflict-mine"
                  value={view.mine}
                  dir="auto"
                  spellCheck={false}
                  readOnly
                  onKeyDown={onKeyDown}
                />
              </div>
              <div className="files-conflict-pane">
                <label htmlFor="files-conflict-disk">{t('files.conflictDisk')}</label>
                <textarea
                  id="files-conflict-disk"
                  value={view.disk.text}
                  dir="auto"
                  spellCheck={false}
                  readOnly
                  onKeyDown={onKeyDown}
                />
              </div>
            </div>
          ) : null}
          <div className="files-bar">
            {view.status === 'changed' ? (
              <>
                <Button kind="primary" busy={writing} disabled={writing} onClick={useDiskVersion}>
                  {t('files.conflictUseDisk')}
                </Button>
                <Button
                  kind="danger"
                  busy={writing}
                  disabled={writing}
                  onClick={() => void overwriteDisk()}
                >
                  {t('files.conflictOverwrite')}
                </Button>
              </>
            ) : null}
            {/* Action c, in every state: the operator must always be able to keep editing. */}
            <Button disabled={writing} onClick={backToEditing}>
              {t('files.conflictBack')}
            </Button>
            {view.status === 'gone' ? (
              <Button disabled={writing} onClick={onClose}>
                {t('common.close')}
              </Button>
            ) : null}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section className="files-editor" aria-label={ts('files.editorLabel')}>
      <label htmlFor="files-editor-text">{fileName}</label>

      {loading ? (
        <p className="hint" role="status">
          {t('common.loading')}
        </p>
      ) : null}
      {failure !== null ? <Notice kind="danger">{t(failure)}</Notice> : null}
      {phase === 'saved' ? (
        <Notice kind="ok" live>
          {t('files.saved', { name })}
        </Notice>
      ) : null}

      <textarea
        id="files-editor-text"
        value={text}
        dir="auto"
        spellCheck={false}
        // Read-only rather than disabled while busy: `disabled` takes focus from the caret.
        readOnly={busy || loading}
        aria-describedby="files-editor-state"
        onKeyDown={onKeyDown}
        onChange={(event) => {
          setText(event.target.value);
          if (phase === 'saved') setPhase('idle');
        }}
      />

      <div className="files-bar">
        <Button
          kind="primary"
          busy={busy}
          disabled={busy || loading || etag === null}
          onClick={() => void save()}
        >
          {t('files.save')}
        </Button>
        <Button disabled={busy || loading} onClick={() => setPass((value) => value + 1)}>
          {t('files.reload')}
        </Button>
        <Button onClick={onClose}>{t('common.close')}</Button>
        <span className="hint" id="files-editor-state">
          {dirty ? t('files.unsaved') : ''}
        </span>
      </div>
    </section>
  );
}
