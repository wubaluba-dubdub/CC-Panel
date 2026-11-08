import Database from 'better-sqlite3';
import { randomBytes } from 'node:crypto';

/**
 * Insert synthetic, fictional export records into a panel database.
 *
 * This is a test-only seeding helper used by tests/e2e/portability.spec.ts to give the
 * read-only `GET /api/exports` route rows to display in a real browser. Nothing here
 * writes, downloads, imports, restores, or creates a backup: it is a disposable list of
 * metadata records only, identical in shape to what `tests/integration/exports.test.ts`
 * seeds through the panel's own DB handle. No secrets, paths or credentials touch this
 * helper.
 *
 * It is called in-process by the E2E runner and handed the path of the disposable database
 * the running panel opened, so it writes only into that temp directory.
 */

const STAMPS = [
  '2026-01-04T12:00:00.000Z',
  '2026-01-03T09:30:00.000Z',
  '2026-01-02T18:15:00.000Z',
  '2026-01-01T06:00:00.000Z',
] as const;

const SIZES = [null, 2048, 4096, null];

/** 16 bytes in base64url (22 chars), like the production schema expects. */
function opaqueId(): string {
  return randomBytes(16).toString('base64url').slice(0, 22);
}

/** A fictional SHA-256 fingerprint value, never derived from any real file. */
function fakeFingerprint(): string {
  return Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
}

export function seedExportRecords(dbPath: string): void {
  const db = new Database(dbPath, { readonly: false });
  try {
    for (let i = 0; i < STAMPS.length; i += 1) {
      db.prepare(
        `INSERT INTO exports (id, created_at, bytes, state, fingerprint)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(opaqueId(), STAMPS[i], SIZES[i], 'recorded', i % 2 === 1 ? fakeFingerprint() : null);
    }
  } finally {
    db.close();
  }
}
