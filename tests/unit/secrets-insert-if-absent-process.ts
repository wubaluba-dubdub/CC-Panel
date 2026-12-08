import Database from 'better-sqlite3';
import { initCrypto, resetCrypto } from '../../src/server/crypto.js';
import { SecretsRepository } from '../../src/server/services/secrets.service.js';

type PrepareMessage = {
  type: 'prepare';
  dbPath: string;
  key: string;
  scope: string;
  name: string;
  value: string;
  busyTimeoutMs: number;
  now: number;
};

function send(message: unknown): void {
  if (!process.send) throw new Error('synthetic race helper requires IPC');
  process.send(message);
}

process.once('message', (message: PrepareMessage) => {
  if (message.type !== 'prepare') {
    send({ type: 'fatal' });
    return;
  }

  const db = new Database(message.dbPath);
  let repo: SecretsRepository;
  try {
    db.pragma('foreign_keys = ON');
    db.pragma(`busy_timeout = ${message.busyTimeoutMs}`);
    initCrypto(message.key);
    repo = new SecretsRepository({ db, clock: { now: () => message.now } });
    send({ type: 'ready' });
  } catch {
    resetCrypto();
    db.close();
    send({ type: 'fatal' });
    return;
  }

  process.once('message', (go: { type?: string }) => {
    if (go.type !== 'go') {
      send({ type: 'fatal' });
      resetCrypto();
      db.close();
      return;
    }

    send({ type: 'attempting' });
    try {
      const inserted = repo.insertIfAbsent(message.scope, message.name, message.value);
      send({ type: 'result', inserted });
    } catch (error) {
      send({
        type: 'result',
        error: {
          name: error instanceof Error ? error.name : 'Error',
          code:
            typeof error === 'object' && error !== null && 'code' in error
              ? String(error.code)
              : undefined,
        },
      });
    } finally {
      resetCrypto();
      db.close();
    }
  });
});
