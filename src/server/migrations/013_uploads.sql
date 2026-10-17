-- Migration 013: the application-level chunked upload journal — M2.3 P6b2.
--
-- Two tables and nothing else. `uploads` is the journal: one row per upload
-- *job*, carrying the immutable declaration, the acknowledged offset, the state
-- machine, and — from the moment a finalize intent is recorded — the identity
-- (device + inode) of the staging file this process owns. `upload_chunks` is the
-- accepted-chunk ledger: the boundary, length and digest of every chunk that was
-- acknowledged, which is what makes a replay verifiable instead of merely
-- plausible.
--
-- ── Why the chunk ledger exists ─────────────────────────────────────────────
--
-- A client that lost the response to offset N will resend it. `offset + length <=
-- received` is NOT evidence that this is that chunk: a hostile or buggy client
-- can send different bytes that fit inside the acknowledged prefix. The ledger
-- lets the server compare the resent boundary/length/digest against what was
-- actually accepted at that offset, and only then answer 200. Without it the
-- only safe answer to every resend would be 409, which makes an ordinary lost
-- response unrecoverable.
--
-- ── No foreign key to `sessions` ────────────────────────────────────────────
--
-- `session_id` is a plain INTEGER with no REFERENCES clause, deliberately. A
-- cascading session delete would take upload rows — and with them the record of
-- which staging files exist — with it, which is exactly the "cascading session
-- deletion that drops file-cleanup evidence" this design forbids. A revoked or
-- deleted session simply cannot authenticate: `attachSession` yields null, every
-- route answers 401/404, and the TTL sweep later frees the staged bytes.
--
-- ── No foreign key to `projects` either ─────────────────────────────────────
--
-- For the mirror-image reason: a project delete removes the project directory,
-- staging files and all, and the journal rows must survive long enough for the
-- sweep to report them rather than being silently cascaded away. Every route
-- resolves the project row first, so a row whose project is gone is
-- unreachable (404) and expires on its own schedule.
--
-- `upload_chunks.upload_id` DOES cascade, because those rows describe bytes that
-- only exist as part of their upload: once the journal row is gone (terminal
-- retention), the ledger has nothing to verify against and must not linger.
--
-- ── Timestamps ──────────────────────────────────────────────────────────────
--
-- TEXT ISO-8601 with an explicit `Z`, written from the injected clock, exactly
-- like every other table this panel writes. The `datetime('now')` defaults are a
-- safety net for a row inserted by hand, never the authoritative source: expiry
-- arithmetic compares these strings, and only an injected clock makes that
-- testable.
CREATE TABLE uploads (
  id            TEXT    PRIMARY KEY,
  project_uuid  TEXT    NOT NULL,
  session_id    INTEGER NOT NULL,
  -- The browser's per-File-job idempotency key, scoped to (project, session).
  -- The UNIQUE index below is what turns a retried create into a 200 replay
  -- instead of a second upload — and what lets a *different* request id for the
  -- same path+size create a genuinely separate upload, which path+size
  -- deduplication would have merged.
  request_id    TEXT    NOT NULL,
  path          TEXT    NOT NULL,
  bytes         INTEGER NOT NULL,
  received      INTEGER NOT NULL DEFAULT 0,
  chunk_bytes   INTEGER NOT NULL,
  state         TEXT    NOT NULL DEFAULT 'open',
  -- NULL while the outcome is known; 'unknown' once reconciliation could not
  -- prove ownership of a destination or found the stage missing/corrupt. Fail
  -- closed: the row keeps its evidence and no route may claim success from it.
  recovery      TEXT,
  created_at    TEXT    NOT NULL,
  updated_at    TEXT    NOT NULL,
  expires_at    TEXT    NOT NULL,
  -- When the upload became terminal (committed | aborted | expired). Terminal
  -- idempotency results are retained for 24h from this instant, then swept.
  terminal_at   TEXT,
  -- Committed result, written exactly once in the same transaction as the
  -- `file.uploaded` audit row.
  etag          TEXT,
  -- Identity of the staging file this journal owns: device and inode, captured
  -- from the fd at creation and again at finalize intent. Every stage unlink and
  -- every "is this destination mine?" answer is decided on these two numbers,
  -- never on a hash alone.
  stage_dev     INTEGER,
  stage_ino     INTEGER,
  -- The finalize intent: what the staged bytes must hash to before they may be
  -- linked into the workspace, recorded durably BEFORE the link.
  expect_bytes  INTEGER,
  expect_sha256 TEXT,

  CHECK (state IN ('open', 'finalizing', 'committed', 'aborted', 'expired')),
  CHECK (recovery IS NULL OR recovery = 'unknown'),
  CHECK (received >= 0),
  CHECK (bytes >= 0),
  CHECK (received <= bytes)
);

-- The idempotency key: one open job per (project, session, request id). A retry
-- of the same create is a 200 replay; a different request id is a different job
-- even when path and bytes are identical.
CREATE UNIQUE INDEX idx_uploads_request
  ON uploads (project_uuid, session_id, request_id);

-- Ownership lookup: every route resolves by (id, project, session) in one index
-- hit, so an id from another project or another session is an ordinary miss.
CREATE INDEX idx_uploads_owner ON uploads (project_uuid, session_id, id);

-- The TTL sweep and the boot reconciliation walk these.
CREATE INDEX idx_uploads_state ON uploads (state, expires_at);
CREATE INDEX idx_uploads_terminal ON uploads (state, terminal_at);

CREATE TABLE upload_chunks (
  upload_id     TEXT    NOT NULL REFERENCES uploads(id) ON DELETE CASCADE,
  -- The absolute byte offset this chunk was written at: its boundary.
  offset_bytes  INTEGER NOT NULL,
  length        INTEGER NOT NULL,
  sha256        TEXT    NOT NULL,
  accepted_at   TEXT    NOT NULL,

  PRIMARY KEY (upload_id, offset_bytes),
  CHECK (offset_bytes >= 0),
  CHECK (length > 0)
);
