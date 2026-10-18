import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildServer, REQUEST_TIMEOUT_MS } from '../../src/server/app.js';
import { closeDb } from '../../src/server/db.js';
import type { Env } from '../../src/server/env.js';
import type { Clock, Sleep } from '../../src/server/utils/clock.js';
import type { StartTimer } from '../../src/server/services/resources.service.js';
import type { ScheduleTimer } from '../../src/server/services/notify.service.js';
import type { FastifyInstance } from 'fastify';

export interface TestContext {
  app: FastifyInstance;
  dataDir: string;
  env: Env;
  cleanup: () => Promise<void>;
}

/** Collects everything the server's logger writes, so log lines can be asserted. */
export interface LogCapture {
  readonly target: { write(chunk: string): void };
  /** Every line written so far, joined. */
  text(): string;
  /** Each JSON log line, parsed. Non-JSON lines are skipped. */
  lines(): Record<string, unknown>[];
}

export function createLogCapture(): LogCapture {
  const chunks: string[] = [];
  return {
    target: {
      write(chunk: string): void {
        chunks.push(chunk);
      },
    },
    text: () => chunks.join(''),
    lines: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

/**
 * Env overrides for a test server.
 *
 * A key set explicitly to `undefined` *removes* the default rather than being
 * ignored, which is how a test exercises "no `PANEL_ADMIN_PASSWORD` in the
 * environment" or "no `PANEL_BASE_PATH`, so generate one".
 */
export type EnvOverrides = { [K in keyof Env]?: Env[K] | undefined };

/**
 * The stand-in for `dist/client`, created once per process.
 *
 * Two assets with fixed names, because a content hash is exactly what a test cannot assert
 * against: `tests/integration/perimeter.test.ts` reads one of these back and checks the
 * complete header map byte-for-byte, which needs a filename it can write down.
 *
 * The `index.html` carries the sentinel in the three places the real one does — the
 * bootstrap `src`, the module `src` and the stylesheet `href` — so the substitution is
 * exercised on the same shape rather than on a simplified one.
 */
let fixtureDir: string | null = null;

export const FIXTURE_ASSET_JS = 'app-fixture.js';
export const FIXTURE_ASSET_CSS = 'style-fixture.css';

export function clientFixtureDir(): string {
  if (fixtureDir !== null) return fixtureDir;
  const dir = mkdtempSync(join(tmpdir(), 'panel-client-fixture-'));
  mkdirSync(join(dir, 'assets'), { recursive: true });
  writeFileSync(
    join(dir, 'index.html'),
    [
      '<!doctype html>',
      '<html>',
      '<head>',
      '<meta charset="UTF-8">',
      '<script src="/__PANEL_BASE__/bootstrap.js"></script>',
      `<script type="module" crossorigin src="/__PANEL_BASE__/assets/${FIXTURE_ASSET_JS}"></script>`,
      `<link rel="stylesheet" crossorigin href="/__PANEL_BASE__/assets/${FIXTURE_ASSET_CSS}">`,
      '</head>',
      '<body><div id="root"></div></body>',
      '</html>',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'assets', FIXTURE_ASSET_JS), 'export const fixture = 1;\n');
  writeFileSync(join(dir, 'assets', FIXTURE_ASSET_CSS), ':root { --fixture: 1; }\n');
  fixtureDir = dir;
  process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function makeTestEnv(overrides: EnvOverrides = {}): Env {
  const dataDir = mkdtempSync(join(tmpdir(), 'panel-test-'));
  const result: Env = {
    PANEL_MASTER_KEY: Buffer.from('a'.repeat(32)).toString('base64'),
    PANEL_ADMIN_USERNAME: 'admin',
    PANEL_ADMIN_PASSWORD: 'correct-horse-battery-staple',
    PANEL_TRUST_PROXY: true,
    PANEL_DATA_DIR: dataDir,
    PORT: 0,
    PANEL_NOTIFY_INCLUDE_LINKS: false,
    PANEL_NOTIFY_LOCALE: 'en',
    PANEL_WATCHDOG_ENABLED: true,
    PANEL_WATCHDOG_MEMORY_PERCENT: 85,
    PANEL_WATCHDOG_DISK_PERCENT: 80,
    PANEL_UPLOAD_MAX_BYTES: 104857600,
    NODE_ENV: 'test',
  };

  const mutable = result as unknown as Record<string, unknown>;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete mutable[key];
    else mutable[key] = value;
  }

  // PANEL_BASE_PATH intentionally has no default, so base-path generation is
  // exercised. Pass { PANEL_BASE_PATH: 'x' } to pin it.
  return result;
}

export interface CreateTestServerOptions {
  beforeReady?: (app: FastifyInstance) => void;
  logTarget?: { write(chunk: string): void };
  clock?: Clock;
  sleep?: Sleep;
  authQueueLimit?: number;
  /** How long one `origin.absent_admitted` row silences the next. */
  originAbsenceThrottleMs?: number;
  /**
   * Token-bucket sizes. Shrinking a bucket to a handful of tokens is what lets the
   * rate-limit suite empty one in three requests instead of sixty.
   */
  rateLimit?: {
    anonymous?: { capacity: number; refillPerSecond: number };
    session?: { capacity: number; refillPerSecond: number };
  };
  /**
   * Resource sampler seams: a fixture cgroup directory, and a timer the test drives.
   * Without the fixture directory the sampler reads this machine's `/sys/fs/cgroup`,
   * and the answer differs between a developer's box and CI — which is the one thing a
   * test of these figures must not depend on.
   */
  metrics?: {
    cgroupRoot?: string;
    cadenceMs?: number;
    idleMs?: number;
    startTimer?: StartTimer;
  };
  /**
   * Notification seams: point the Telegram transport at a local fake server, drive the
   * worker by hand, pin the jitter. The suite never talks to Telegram.
   */
  notify?: {
    telegramBaseUrl?: string;
    startTimer?: ScheduleTimer;
    random?: () => number;
    maxAttempts?: number;
    maxPending?: number;
    autoStart?: boolean;
  };
  /**
   * Watchdog seams. A separate `cgroupRoot` from `metrics` on purpose: a test that
   * points both at one fixture is asserting that two independent consumers agree, and a
   * single shared option would make that assertion vacuous.
   */
  watchdog?: {
    cgroupRoot?: string;
    cadenceMs?: number;
    clearWindowMs?: number;
    startTimer?: StartTimer;
    autoStart?: boolean;
  };
  /**
   * Where the "built" client is.
   *
   * Defaults to {@link clientFixtureDir}, a two-file fixture in a temp directory. **No test
   * depends on `dist/`**, and that is not tidiness: `tests/integration/build.test.ts`
   * deletes `dist` and rebuilds it while the rest of the suite is running, so a server that
   * read the real output would fail intermittently, in a different file, for a reason
   * nothing in its own assertions could explain.
   *
   * Pass `''` to simulate a tree with no client bundle at all.
   */
  clientDir?: string;
  /**
   * Receive-timeout overrides.
   *
   * By default a test server pins the **native** `server.requestTimeout` to the
   * historical 30 s (`REQUEST_TIMEOUT_MS`) — the number `rate-limit.test.ts`
   * reads off the running server — while the application-level ordinary and
   * inactivity budgets keep their production 30 s values. A test that needs the
   * *production* native ceiling (the >30 s default-policy upload test) passes
   * `{ requestMs: HTTP_REQUEST_RECEIVE_TIMEOUT_MS }` explicitly.
   */
  bodyTimeouts?: {
    requestMs?: number;
    headersMs?: number;
    ordinaryMs?: number;
    inactivityMs?: number;
  };
  /** Reuse an existing data directory, to simulate a restart against the same volume. */
  dataDir?: string;
  /** Skip removing the data directory on cleanup, so a restart can reuse it. */
  keepDataDir?: boolean;
}

export async function createTestServer(
  envOverrides: EnvOverrides = {},
  opts: CreateTestServerOptions = {},
): Promise<TestContext> {
  const env = makeTestEnv({
    ...envOverrides,
    ...(opts.dataDir ? { PANEL_DATA_DIR: opts.dataDir } : {}),
  });
  const dataDir = env.PANEL_DATA_DIR;

  const app = await buildServer({
    env,
    ...(opts.logTarget ? { logTarget: opts.logTarget } : {}),
    ...(opts.clock ? { clock: opts.clock } : {}),
    ...(opts.sleep ? { sleep: opts.sleep } : {}),
    ...(opts.authQueueLimit !== undefined ? { authQueueLimit: opts.authQueueLimit } : {}),
    ...(opts.originAbsenceThrottleMs !== undefined
      ? { originAbsenceThrottleMs: opts.originAbsenceThrottleMs }
      : {}),
    ...(opts.rateLimit ? { rateLimit: opts.rateLimit } : {}),
    ...(opts.metrics ? { metrics: opts.metrics } : {}),
    ...(opts.notify ? { notify: opts.notify } : {}),
    ...(opts.watchdog ? { watchdog: opts.watchdog } : {}),
    // Test servers keep the historical 30 s native `requestTimeout` (what
    // `rate-limit.test.ts` reads off the running server); production — and any
    // test that asks for it explicitly — gets the 300 s ceiling. The
    // application-level budgets are 30 s either way.
    bodyTimeouts: { requestMs: REQUEST_TIMEOUT_MS, ...opts.bodyTimeouts },
    client: { dir: opts.clientDir ?? clientFixtureDir() },
  });

  // Routes must be added before the first inject(), which triggers ready().
  // Used to register a deliberately-throwing route so the security-header
  // assertions can cover a 500 as well as a 200 and a 404.
  opts.beforeReady?.(app);

  const cleanup = async (): Promise<void> => {
    await app.close();
    closeDb();
    if (!opts.keepDataDir) rmSync(dataDir, { recursive: true, force: true });
  };

  return { app, dataDir, env, cleanup };
}
