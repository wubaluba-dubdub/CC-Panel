-- Migration 014: the `exports` table — M2.4's list of portable panel exports.
--
-- This is a *list only*: the table captures the metadata the endpoint answers
-- with — an opaque id, when it was created, its size, its state and its
-- fingerprint. No passphrase, no master key, no session or auth data, no file
-- path, no credential, no workspace content. Creating, verifying or downloading
-- an export is a later increment; this migration declares the one table the
-- list route reads and nothing else writes.
--
-- ── The id is opaque, not sequential ────────────────────────────────────────
--
-- `id` is a 16-byte CSPRNG value in base64url (22 characters), the same shape
-- the upload journal uses for its ids and the export filename token from
-- PORTABILITY §10 uses for its names. It is never a counter a client can probe
-- by counting, and `TEXT PRIMARY KEY` keeps it an identity rather than a
-- guessable ordinal. No DEFAULT, exactly as `uploads.id` has none: the
-- application supplies every column it writes, and a default here would be a
-- second, unused spelling of an opaque id nothing verifies.
--
-- ── State is a closed set ────────────────────────────────────────────────────
--
-- The lifecycle an export moves through, one value at a time. The state is a
-- *record*, not a guarantee: it does not say the file exists, is verified, or
-- is safe to download. A future `verified` value is added only when the
-- verification increment lands; nothing this commit does may claim a file.
CREATE TABLE exports (
  -- Opaque 22-char base64url identity, supplied by the application. Not a
  -- sequential id.
  id            TEXT    PRIMARY KEY,
  -- When the export job was recorded. ISO-8601 with an explicit `Z`, written
  -- from the injected clock like every other table this panel writes.
  created_at    TEXT    NOT NULL,
  -- The byte size of the written export, known once it is. NULL before the
  -- job has produced a size; never a claim about a live file.
  bytes         INTEGER,
  -- The one state value an export is ever in. A future increment widens the
  -- CHECK when it adds the other values; until then a row is `recorded`.
  state         TEXT    NOT NULL DEFAULT 'recorded',
  -- The SHA-256 fingerprint of the export header's final on-wire bytes, the
  -- value PORTABILITY §5.7 names. NULL until a fingerprint exists to commit.
  -- This is a digest, not a file check.
  fingerprint   TEXT,
  CHECK (state IN ('recorded')),
  CHECK (bytes IS NULL OR bytes >= 0)
);

-- The list is newest first; `created_at` is ISO-8601 with a `Z` and sorts
-- lexicographically, so the tiebreaker is the opaque id. No index on id is
-- needed — it is the primary key.
CREATE INDEX idx_exports_created ON exports (created_at, id);
