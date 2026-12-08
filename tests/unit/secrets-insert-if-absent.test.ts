import Database from 'better-sqlite3';
import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeDb, getDb, initDb } from '../../src/server/db.js';
import {
  DecryptionError,
  SecretString,
  decrypt,
  initCrypto,
  resetCrypto,
} from '../../src/server/crypto.js';
import { SecretsRepository } from '../../src/server/services/secrets.service.js';

const KEY_A = randomBytes(32).toString('base64');
const KEY_B = randomBytes(32).toString('base64');
const FIXED_NOW = 1_700_000_000_000;

interface SecretRow {
  id: number;
  scope: string;
  name: string;
  payload: string;
  created_at: string;
  updated_at: string;
}

interface HelperMessage {
  type: string;
  inserted?: boolean;
  error?: { name: string; code?: string };
}

interface Inbox {
  next(expectedType: string): Promise<HelperMessage>;
}

interface RaceWriter {
  child: ChildProcess;
  inbox: Inbox;
  ready: Promise<HelperMessage>;
}

let dataDir: string;
let dbPath: string;
let repo: SecretsRepository;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'panel-insert-if-absent-'));
  dbPath = join(dataDir, 'panel.db');
  initDb(dbPath);
  resetCrypto();
  initCrypto(KEY_A);
  repo = new SecretsRepository({ clock: { now: () => FIXED_NOW } });
});

afterEach(() => {
  closeDb();
  resetCrypto();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('SecretsRepository.insertIfAbsent', () => {
  it('uses the actual non-partial UNIQUE (scope, name) constraint', () => {
    const indexes = getDb().prepare('PRAGMA index_list(secrets)').all() as {
      name: string;
      unique: number;
      origin: string;
      partial: number;
    }[];
    const unique = indexes.filter(
      (index) => index.unique === 1 && index.origin === 'u' && index.partial === 0,
    );

    expect(unique).toHaveLength(1);
    const columns = getDb()
      .prepare(`PRAGMA index_info(${JSON.stringify(unique[0]!.name)})`)
      .all() as { seqno: number; name: string }[];
    expect(columns.map((column) => column.name)).toEqual(['scope', 'name']);
  });

  it('inserts an absent row with v2 encryption and keeps plaintext out of all SQLite files', () => {
    const scope = 'project:00000000-0000-4000-8000-000000000001';
    const name = 'api_key';
    const plaintext = 'synthetic-insert-if-absent-alpha';

    expect(repo.insertIfAbsent(scope, name, new SecretString(plaintext))).toBe(true);

    const row = onlyRow(scope, name);
    expect(repo.get(scope, name)?.reveal() === plaintext).toBe(true);
    expect(row.payload.startsWith('v2.')).toBe(true);
    expect(decrypt(row.payload, `secrets:${scope}:${name}`) === plaintext).toBe(true);
    expect(row.created_at).toBe(new Date(FIXED_NOW).toISOString());
    expect(row.updated_at).toBe(new Date(FIXED_NOW).toISOString());
    expect(row.payload.includes(plaintext)).toBe(false);
    expect(databaseFilesContain(plaintext)).toBe(false);
  });

  it('returns false on an existing pair without changing any stored row field', () => {
    const scope = 'global';
    const name = 'token';
    const original = 'synthetic-original-value';
    expect(repo.insertIfAbsent(scope, name, original)).toBe(true);
    const before = onlyRow(scope, name);
    const later = new SecretsRepository({ clock: { now: () => FIXED_NOW + 60_000 } });

    expect(later.insertIfAbsent(scope, name, 'synthetic-replacement-value')).toBe(false);

    const after = onlyRow(scope, name);
    expect(JSON.stringify(after) === JSON.stringify(before)).toBe(true);
    expect(later.get(scope, name)?.reveal() === original).toBe(true);
  });

  it('preserves the existing set() overwrite behavior', () => {
    const scope = 'global';
    const name = 'token';
    expect(repo.insertIfAbsent(scope, name, 'synthetic-before-set')).toBe(true);
    const before = onlyRow(scope, name);
    const later = new SecretsRepository({ clock: { now: () => FIXED_NOW + 60_000 } });

    const metadata = later.set(scope, name, new SecretString('synthetic-after-set'));

    const after = onlyRow(scope, name);
    expect(metadata.id).toBe(before.id);
    expect(after.id).toBe(before.id);
    expect(after.created_at).toBe(before.created_at);
    expect(after.updated_at).toBe(new Date(FIXED_NOW + 60_000).toISOString());
    expect(after.payload === before.payload).toBe(false);
    expect(later.get(scope, name)?.reveal() === 'synthetic-after-set').toBe(true);
    expect(later.list(scope)).toHaveLength(1);
  });

  it('keeps distinct scopes and names independent', () => {
    expect(repo.insertIfAbsent('global', 'alpha', 'synthetic-global-alpha')).toBe(true);
    expect(repo.insertIfAbsent('global', 'beta', 'synthetic-global-beta')).toBe(true);
    expect(repo.insertIfAbsent('project:7', 'alpha', 'synthetic-project-alpha')).toBe(true);
    expect(repo.insertIfAbsent('project:7', 'beta', 'synthetic-project-beta')).toBe(true);
    expect(repo.insertIfAbsent('project:7', 'alpha', 'synthetic-other-alpha')).toBe(false);
    expect(repo.list()).toHaveLength(4);
    expect(repo.get('global', 'alpha')?.reveal() === 'synthetic-global-alpha').toBe(true);
    expect(repo.get('project:7', 'alpha')?.reveal() === 'synthetic-project-alpha').toBe(true);
  });

  it('rejects the wrong AAD and wrong synthetic master key through the real crypto path', () => {
    const scope = 'global';
    const name = 'key-bound';
    const plaintext = 'synthetic-key-bound-value';
    expect(repo.insertIfAbsent(scope, name, plaintext)).toBe(true);
    const payload = onlyRow(scope, name).payload;

    expect(() => decrypt(payload, 'secrets:global:wrong-name')).toThrow(DecryptionError);
    resetCrypto();
    initCrypto(KEY_B);
    expect(() => repo.get(scope, name)).toThrow(DecryptionError);

    resetCrypto();
    initCrypto(KEY_A);
    expect(repo.get(scope, name)?.reveal() === plaintext).toBe(true);
  });

  it('propagates existing validation and encryption initialization failures', () => {
    expect(() => repo.insertIfAbsent('global', 'invalid:name', 'synthetic-value')).toThrow(
      /must not contain/,
    );
    expect(repo.has('global', 'invalid:name')).toBe(false);

    resetCrypto();
    let encryptionError: unknown;
    try {
      repo.insertIfAbsent('global', 'no-key', 'synthetic-value');
    } catch (error) {
      encryptionError = error;
    }
    expect(encryptionError).toMatchObject({ name: 'CryptoNotInitializedError' });
    expect(repo.has('global', 'no-key')).toBe(false);
  });

  it('propagates a closed database error instead of returning false', () => {
    closeDb();
    let closedError: unknown;
    try {
      repo.insertIfAbsent('global', 'closed', 'synthetic-value');
    } catch (error) {
      closedError = error;
    }
    expect(closedError).toBeInstanceOf(TypeError);
    expect((closedError as Error).message).toBe('The database connection is not open');
  });

  it('does not suppress an unrelated constraint trigger error', () => {
    getDb().exec(`
      CREATE TEMP TRIGGER synthetic_non_uniqueness_rejection
      BEFORE INSERT ON secrets
      BEGIN
        SELECT RAISE(ABORT, 'synthetic non-uniqueness constraint');
      END;
    `);

    let constraintError: unknown;
    try {
      repo.insertIfAbsent('global', 'triggered', 'synthetic-value');
    } catch (error) {
      constraintError = error;
    }
    expect(constraintError).toMatchObject({ code: 'SQLITE_CONSTRAINT_TRIGGER' });
    expect(repo.has('global', 'triggered')).toBe(false);

    getDb().exec('DROP TRIGGER synthetic_non_uniqueness_rejection');
    expect(repo.insertIfAbsent('global', 'triggered', 'synthetic-value')).toBe(true);
  });

  it('propagates SQLite lock contention instead of reporting an existing row', () => {
    getDb().pragma('busy_timeout = 25');
    const contender = new Database(dbPath);
    let lockError: unknown;
    try {
      contender.exec('BEGIN IMMEDIATE');
      try {
        repo.insertIfAbsent('global', 'locked', 'synthetic-value');
      } catch (error) {
        lockError = error;
      }
      expect(lockError).toMatchObject({ name: 'SqliteError' });
      expect(String((lockError as { code?: unknown }).code).startsWith('SQLITE_BUSY')).toBe(true);
    } finally {
      if (contender.inTransaction) contender.exec('ROLLBACK');
      contender.close();
    }

    expect(repo.insertIfAbsent('global', 'locked', 'synthetic-value')).toBe(true);
  });

  it('participates in caller-owned transaction rollback and commit', () => {
    const rollback = getDb().transaction(() => {
      expect(repo.insertIfAbsent('tx', 'rollback', 'synthetic-rollback')).toBe(true);
      expect(repo.has('tx', 'rollback')).toBe(true);
      throw new Error('deliberate synthetic rollback');
    });
    expect(rollback).toThrow('deliberate synthetic rollback');
    expect(repo.has('tx', 'rollback')).toBe(false);

    getDb().transaction(() => {
      expect(repo.insertIfAbsent('tx', 'commit', 'synthetic-commit')).toBe(true);
    })();
    expect(repo.has('tx', 'commit')).toBe(true);
    expect(repo.get('tx', 'commit')?.reveal() === 'synthetic-commit').toBe(true);
  });

  it('allows exactly one insert from two synchronized competing SQLite connections', async () => {
    const scope = 'race';
    const name = 'token';
    const writers = [
      launchRaceWriter({
        dbPath,
        key: KEY_A,
        scope,
        name,
        value: 'synthetic-race-alpha',
        busyTimeoutMs: 2_000,
        now: FIXED_NOW,
        type: 'prepare',
      }),
      launchRaceWriter({
        dbPath,
        key: KEY_A,
        scope,
        name,
        value: 'synthetic-race-beta',
        busyTimeoutMs: 2_000,
        now: FIXED_NOW + 1,
        type: 'prepare',
      }),
    ];
    const lockHolder = new Database(dbPath);

    try {
      await Promise.all(writers.map((writer) => writer.ready));
      lockHolder.exec('BEGIN IMMEDIATE');

      const attempting = writers.map((writer) => writer.inbox.next('attempting'));
      const results = writers.map((writer, index) =>
        attempting[index]!.then(() => writer.inbox.next('result')),
      );
      for (const writer of writers) writer.child.send({ type: 'go' });
      await Promise.all(attempting);

      // Hold the real write lock briefly after both helpers enter their attempts so the
      // calls overlap in SQLite contention rather than merely running sequentially.
      await new Promise((resolve) => setTimeout(resolve, 50));
      lockHolder.exec('COMMIT');

      const outcomes = await Promise.all(results);
      expect(outcomes.every((outcome) => outcome.error === undefined)).toBe(true);
      expect(outcomes.filter((outcome) => outcome.inserted === true)).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome.inserted === false)).toHaveLength(1);
      expect(repo.list(scope)).toHaveLength(1);
      const expected =
        outcomes[0]!.inserted === true ? 'synthetic-race-alpha' : 'synthetic-race-beta';
      expect(repo.get(scope, name)?.reveal() === expected).toBe(true);
    } finally {
      if (lockHolder.inTransaction) lockHolder.exec('ROLLBACK');
      lockHolder.close();
      for (const writer of writers) writer.child.kill();
    }
  });
});

function onlyRow(scope: string, name: string): SecretRow {
  return getDb()
    .prepare('SELECT * FROM secrets WHERE scope = ? AND name = ?')
    .get(scope, name) as SecretRow;
}

function databaseFilesContain(plaintext: string): boolean {
  const needle = Buffer.from(plaintext, 'utf8');
  return [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]
    .filter((path) => existsSync(path))
    .some((path) => readFileSync(path).includes(needle));
}

function launchRaceWriter(message: {
  type: 'prepare';
  dbPath: string;
  key: string;
  scope: string;
  name: string;
  value: string;
  busyTimeoutMs: number;
  now: number;
}): RaceWriter {
  const helper = fileURLToPath(new URL('./secrets-insert-if-absent-process.ts', import.meta.url));
  const loader = fileURLToPath(new URL('../../node_modules/tsx/dist/loader.mjs', import.meta.url));
  const child = fork(helper, {
    cwd: fileURLToPath(new URL('../../', import.meta.url)),
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? tmpdir(),
      TMPDIR: tmpdir(),
    },
    execArgv: ['--import', loader],
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const inbox = createInbox(child);
  const ready = inbox.next('ready');
  child.send(message);
  return { child, inbox, ready };
}

function createInbox(child: ChildProcess): Inbox {
  const queued: HelperMessage[] = [];
  const waiting: {
    expectedType: string;
    resolve: (message: HelperMessage) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }[] = [];

  child.on('message', (raw: unknown) => {
    const message = raw as HelperMessage;
    const waiter = waiting.shift();
    if (!waiter) {
      queued.push(message);
      return;
    }
    clearTimeout(waiter.timer);
    deliver(waiter, message);
  });
  child.on('error', (error) => {
    for (const waiter of waiting.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  });

  return {
    next(expectedType: string): Promise<HelperMessage> {
      const queuedMessage = queued.shift();
      if (queuedMessage) {
        return new Promise((resolve, reject) => {
          deliver({ expectedType, resolve, reject }, queuedMessage);
        });
      }
      return new Promise((resolve, reject) => {
        const waiter = {
          expectedType,
          resolve,
          reject,
          timer: setTimeout(() => {
            const index = waiting.findIndex((entry) => entry.resolve === resolve);
            if (index >= 0) waiting.splice(index, 1);
            reject(new Error(`synthetic race helper timed out waiting for ${expectedType}`));
          }, 5_000),
        };
        waiting.push(waiter);
      });
    },
  };
}

function deliver(
  waiter: {
    expectedType: string;
    resolve: (message: HelperMessage) => void;
    reject: (error: Error) => void;
  },
  message: HelperMessage,
): void {
  if (message.type !== waiter.expectedType) {
    waiter.reject(new Error(`synthetic race helper expected ${waiter.expectedType}`));
    return;
  }
  waiter.resolve(message);
}
