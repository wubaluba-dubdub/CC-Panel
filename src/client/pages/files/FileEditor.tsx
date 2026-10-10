import { useEffect, useState } from 'react';
import { Button, Notice } from '../../components/ui.js';
import { useLocale } from '../../i18n/index.js';
import { ApiError, fileDownloadUrl, readFile, writeFile } from '../../lib/api.js';
import { baseName, errorKeyOf } from '../../lib/files.js';
import type { TranslationKey } from '../../i18n/en.js';

/**
 * The text editor: one file, its bytes as they are on disk, and an optimistic-concurrency
 * save that cannot lose an edit somebody else made in between. `GET /file` answers with an
 * `ETag` and every `PUT` carries it back in `If-Match`; a mismatch is a `412` and *no write*,
 * so the component has one reaction — the conflict state, with both versions a button apart.
 * There is no `overwrite=1` in the client; "save anyway" re-reads for a fresh `ETag` and then
 * writes. Dirty means the text differs from the bytes that were loaded, not a keystroke
 * count, so an undo back to the original reads as clean; that one boolean is what the tab
 * strip's leave question is read from.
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

  useEffect(() => {
    if (open === null) {
      setText('');
      setBaseline('');
      setLoaded(null);
      setEtag(null);
      setPhase('loading');
      setFailure(null);
      setReadFailed(false);
      return;
    }
    let live = true;
    setText('');
    setBaseline('');
    setLoaded(null);
    setEtag(null);
    setPhase('loading');
    setFailure(null);
    setReadFailed(false);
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
        setPhase('conflict');
        return;
      }
      setPhase('idle');
      setFailure(errorKeyOf(err));
    }
  };

  /**
   * "Save anyway": re-read for the fresh validator, then write against *that* — an informed
   * overwrite, and the only second attempt; a second `412` returns to the conflict state.
   */
  const saveAnyway = async (): Promise<void> => {
    if (open === null) return;
    setFailure(null);
    setPhase('saving');
    try {
      const fresh = await readFile(uuid, open);
      const saved = await writeFile(uuid, open, text, fresh.etag);
      setEtag(saved.etag);
      setBaseline(text);
      setPhase('saved');
      onSaved();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setPhase('conflict');
        return;
      }
      setPhase('idle');
      setFailure(errorKeyOf(err));
    }
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== 's' || (!event.ctrlKey && !event.metaKey)) return;
    // A dialog owns the keyboard while it is open; the guard is said out loud, not assumed.
    if (document.querySelector('dialog[open]') !== null) return;
    event.preventDefault();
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

  return (
    <section className="files-editor" aria-label={ts('files.editorLabel')}>
      <label htmlFor="files-editor-text">{fileName}</label>

      {loading ? (
        <p className="hint" role="status">
          {t('common.loading')}
        </p>
      ) : null}
      {failure !== null && phase !== 'conflict' ? <Notice kind="danger">{t(failure)}</Notice> : null}
      {phase === 'conflict' ? <Notice kind="warn">{t('files.conflict')}</Notice> : null}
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
        {phase === 'conflict' ? (
          <Button kind="danger" busy={busy} disabled={busy} onClick={() => void saveAnyway()}>
            {t('files.saveAnyway')}
          </Button>
        ) : null}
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
