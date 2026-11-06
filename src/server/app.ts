import Fastify, {
  LogController,
  type FastifyError,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import fastifyCookie from '@fastify/cookie';
import { mkdirSync, existsSync, writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import type { Env } from './env.js';
import { initDb, closeDb } from './db.js';
import { initCrypto, resetCrypto } from './crypto.js';
import securityHeadersPlugin, { applySecurityHeaders } from './plugins/security-headers.js';
import basePathPlugin, {
  createBasePathGate,
  loadShell,
  resolveClientDir,
  wantsShell,
} from './plugins/base-path.js';
import {
  createOriginAbsenceAuditor,
  createOriginPolicy,
  requireValidOriginAndHost,
} from './plugins/origin-check.js';
import { RateLimiter } from './plugins/rate-limit.js';
import {
  createBasePathElider,
  createRedactedLogger,
  redactSecrets,
} from './plugins/logger-redaction.js';
import apiRoutes from './routes/api.js';
import healthzRoutes, { createHealthProbe, shippedMigrationCount } from './routes/healthz.js';
import { createAuthRuntime, type AuthRuntime } from './services/auth-runtime.js';
import {
  NotifyService,
  type ScheduleTimer,
  type NotifyServiceOptions,
} from './services/notify.service.js';
import { ResourceSampler, type StartTimer } from './services/resources.service.js';
import { RUN_DIR, Watchdog } from './services/watchdog.service.js';
import { ProjectStoreService } from './services/project-store.service.js';
import { ProjectsRepository } from './services/projects.service.js';
import { FilesService } from './services/files.service.js';
import { UploadsService } from './services/uploads.service.js';
import { ExportsRepository } from './services/exports.service.js';
import { readTelegramCredentials } from './services/telegram-config.js';
import { TelegramTransport, type NotificationTransport } from './services/telegram.transport.js';
import { seedAdminUser } from './services/user.service.js';
import type { Clock, Sleep } from './utils/clock.js';
import { proxyBootWarning } from './utils/outbound-http.js';
import { resolvePublicOrigin, type PublicOrigin } from './utils/public-origin.js';
import { localeFromAcceptLanguage } from './utils/accept-language.js';
import { isErrorCode, type ErrorCode, type ErrorResponse } from '../shared/types.js';
import {
  RequestBodyTimeouts,
  REQUEST_TIMEOUT_MS,
  HEADER_RECEIVE_TIMEOUT_MS,
  HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
  UPLOAD_INACTIVITY_TIMEOUT_MS,
  type ResolvedBodyTimeouts,
} from './utils/request-body-timeouts.js';

/**
 * Global request body limit.
 *
 * 64 KiB is enormous for an authentication payload and comfortable for the
 * `settings.json` editor in Phase 2. The point is that it is bounded at all: the
 * per-field bounds in `utils/zod-schemas.ts` stop a megabyte reaching argon2, and
 * this stops a megabyte reaching the JSON parser.
 */
export const BODY_LIMIT_BYTES = 64 * 1024;

// The four receive-timeout constants and the per-request policy live in
// `utils/request-body-timeouts.ts` and are re-exported here so tests import the
// actual definitions from one stable place.
export {
  REQUEST_TIMEOUT_MS,
  HEADER_RECEIVE_TIMEOUT_MS,
  HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
  UPLOAD_INACTIVITY_TIMEOUT_MS,
};

/**
 * How often the chunked-upload sweep runs.
 *
 * A minute is far finer than the six-hour TTL it enforces and far coarser than
 * any request: the sweep exists to free staging bytes an abandoned upload will
 * never claim, and a minute of extra residency on an abandoned 2 GiB job is
 * invisible next to the guarantee that a *live* upload is never swept.
 */
export const UPLOAD_SWEEP_MS = 60_000;

/**
 * The default code for a status nobody annotated.
 *
 * Deliberately coarse. A code is only worth having where the client would otherwise have to
 * guess, and the four that matter — `step_up_required`, `csrf_invalid`, `auth_in_progress`,
 * `bad_credentials` — are set at their throw sites. Everything else maps from the status,
 * which is what the client would have inferred anyway, so the mapping adds a translatable
 * sentence without adding a disclosure.
 *
 * A 5xx is `server_error` and says nothing else: the reason is in the log, and the endpoint
 * that produced it may be unauthenticated.
 */
export function errorCodeForStatus(status: number): ErrorCode {
  switch (status) {
    case 400:
      return 'bad_request';
    case 401:
      return 'unauthenticated';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'too_large';
    case 429:
      return 'rate_limited';
    default:
      return status >= 500 ? 'server_error' : 'bad_request';
  }
}

/**
 * The JSON body every *generic* error response carries: the status's standard reason
 * phrase plus a code from the closed set.
 *
 * One function rather than three hand-written literals, because `frameworkErrors`
 * below has to produce a body byte-identical to the ordinary unknown-resource 404 and
 * the only way to guarantee that is for both to be the same expression.
 */
function genericErrorBody(status: number): string {
  return JSON.stringify({ error: STATUS_CODES[status] ?? 'Error', code: errorCodeForStatus(status) });
}

/**
 * The status a **framework-level** rejection answers with.
 *
 * Fastify reaches `frameworkErrors` for exactly three conditions — an unparsable URL
 * (`FST_ERR_BAD_URL`), a path parameter past `maxParamLength`
 * (`FST_ERR_MAX_PARAM_LENGTH`), and a failed async constraint
 * (`FST_ERR_ASYNC_CONSTRAINT`) — and each carries its own `statusCode` on the error
 * object. Two rules apply:
 *
 * - **`FST_ERR_MAX_PARAM_LENGTH` is forced to 404.** Fastify's own answer is `414`,
 *   and a `414` is a *louder* answer than the panel gives for "no such project" to
 *   what is, from outside, the same question: "I asked for this path and it is not
 *   there". The route layer already decided that a malformed uuid and an absent uuid
 *   must be one response (`routes/projects.ts`); an over-long segment is the same
 *   distinction arriving from one layer further out, and `414` would reopen it.
 * - Everything else keeps the status Fastify declared, so the body shape never has
 *   to invent a code for a library error.
 */
function frameworkErrorStatus(err: { code?: unknown; statusCode?: unknown }): number {
  if (err.code === 'FST_ERR_MAX_PARAM_LENGTH') return 404;
  return typeof err.statusCode === 'number' && err.statusCode >= 400 && err.statusCode <= 599
    ? err.statusCode
    : 500;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** The secret prefix everything is mounted under. */
    basePath: string;
    /** The authentication services, for tests and for later milestones. */
    auth: AuthRuntime;
    /** The configured public origin — the one this panel answers as. */
    publicOrigin: PublicOrigin;
    /** The resource sampler behind `GET /api/metrics`. */
    metrics: ResourceSampler;
    /** The notification queue and its worker. */
    notify: NotifyService;
    /** The always-on resource watcher. Present even when disabled, so tests can ask. */
    watchdog: Watchdog;
    /**
     * The project directory store — the filesystem half. Decorated as well as passed
     * in, because a test that needs to force the disk guard patches the very object
     * the routes will call.
     */
    projectStore: ProjectStoreService;
    /** The project identity repository — the database half of the same pair. */
    projects: ProjectsRepository;
    /**
     * The four receive-timeout numbers this server was built with, resolved —
     * so a test reads what actually applied off the running instance rather
     * than assuming a constant did.
     */
    bodyTimeouts: ResolvedBodyTimeouts;
  }
}

export interface ServerConfig {
  env: Env;
  /**
   * Test seam. When provided, the redacting logger is installed writing here,
   * even under vitest where logging is otherwise off. Nothing in production
   * passes this.
   */
  logTarget?: { write(chunk: string): void };
  /**
   * Injected time and sleep. The delay schedule tops out at thirty seconds, so
   * the suite drives both rather than waiting. Production uses the real ones.
   */
  clock?: Clock;
  sleep?: Sleep;
  /** One running authentication attempt plus this many queued. Default 1. */
  authQueueLimit?: number;
  /**
   * Test seam. How long one `origin.absent_admitted` row silences the next. The
   * suite sets it to 0 to assert the unthrottled behaviour, and leaves it alone to
   * assert the throttle. Production uses the default in `plugins/origin-check.ts`.
   */
  originAbsenceThrottleMs?: number;
  /**
   * Token-bucket sizes. Test seam only: the suite shrinks a bucket to three tokens
   * so it can empty one in three requests instead of sixty. Production uses the
   * defaults in `plugins/rate-limit.ts`.
   */
  rateLimit?: {
    anonymous?: { capacity: number; refillPerSecond: number };
    session?: { capacity: number; refillPerSecond: number };
  };
  /**
   * Test seams for the resource sampler: a fixture directory to read cgroup files
   * from, and a timer the suite drives by hand instead of waiting a second per tick.
   * Production passes none of it and reads `/sys/fs/cgroup`.
   */
  metrics?: {
    cgroupRoot?: string;
    cadenceMs?: number;
    idleMs?: number;
    startTimer?: StartTimer;
  };
  /**
   * Test seams for notifications. The suite points the Telegram transport at a local
   * fake server (so the assertions are about the bytes that left the process, not about
   * a mock's recorded arguments), drives the worker by hand, and pins the backoff jitter.
   * Production passes none of it.
   */
  notify?: {
    telegramBaseUrl?: string;
    transport?: NotificationTransport;
    startTimer?: ScheduleTimer;
    random?: () => number;
    maxAttempts?: number;
    maxPending?: number;
    /** Start the real timer chain even under vitest. Off by default, for a reason. */
    autoStart?: boolean;
  };
  /**
   * Test seams for the always-on watchdog: a fixture cgroup directory and a timer the
   * suite drives by hand. Production passes none of it.
   *
   * `cgroupRoot` is deliberately **separate** from `metrics.cgroupRoot` even though a
   * test usually points both at the same fixture — the two consumers are independent by
   * construction, and a single shared option would be the first place that stopped being
   * true.
   */
  /**
   * Where the built client is. Test seam: the suite points this at a fixture directory
   * containing a two-line `index.html` with the sentinel in it, so no test depends on
   * `dist/` — which `tests/integration/build.test.ts` deletes and rebuilds while the rest
   * of the suite is running.
   */
  client?: { dir?: string };
  watchdog?: {
    cgroupRoot?: string;
    cadenceMs?: number;
    clearWindowMs?: number;
    startTimer?: StartTimer;
    /** Arm the real 30 s interval even under vitest. Off by default. */
    autoStart?: boolean;
  };
  /**
   * The four receive-timeout numbers, resolved once per built server.
   *
   * Production passes none and gets the production defaults: a 300 s native
   * `server.requestTimeout` ceiling — high enough that a *progressing* upload is
   * never cut by it — under an application-level 30 s ordinary body budget and
   * a 30 s admitted-chunk payload-inactivity budget (see
   * `utils/request-body-timeouts.ts` for why the ordinary protection moved out
   * of the native number).
   *
   * Test seam only, and deliberately not an environment variable: the suite
   * pins the native ceiling back to 30 s on ordinary test servers (the bound
   * `rate-limit.test.ts` reads off the running server), while the >30 s
   * default-policy test passes the production numbers explicitly to assert
   * exactly what ships.
   */
  bodyTimeouts?: {
    /** Native `server.requestTimeout`. Production: `HTTP_REQUEST_RECEIVE_TIMEOUT_MS`. */
    requestMs?: number;
    /** Native `server.headersTimeout`. Production: `HEADER_RECEIVE_TIMEOUT_MS`. */
    headersMs?: number;
    /** Ordinary body budget. Production: `REQUEST_TIMEOUT_MS`. */
    ordinaryMs?: number;
    /** Admitted-chunk payload-idle budget. Production: `UPLOAD_INACTIVITY_TIMEOUT_MS`. */
    inactivityMs?: number;
  };
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true });
}

export function ensureDataLayout(dataDir: string): void {
  ensureDir(dataDir);
  ensureDir(join(dataDir, 'home'));
  ensureDir(join(dataDir, 'config'));
  ensureDir(join(dataDir, 'global', 'claude-home'));
  ensureDir(join(dataDir, 'projects'));
  ensureDir(join(dataDir, 'logs'));
  // Created now, used in M2.4. The export feature is not built, but the directory has
  // to be *owned* correctly, and the entrypoint's ownership pass runs from an explicit
  // list — so a directory added here later than the list is a root-owned directory on a
  // live volume that the panel cannot write. `incoming/` is where a partial import
  // lands; it is swept at boot, which is why it is a separate directory rather than a
  // filename convention inside `exports/`.
  ensureDir(join(dataDir, 'exports'));
  ensureDir(join(dataDir, 'exports', 'incoming'));
  // The watchdog's run marker. Its *presence* at boot is what says the previous run
  // did not shut down cleanly, so it lives in a directory of its own rather than
  // beside `instance.json` — a marker is not configuration, and a reader of `config/`
  // should not have to know that one file in it is ephemeral. Listed in
  // `entrypoint.sh`'s LAYOUT_DIRS for the same reason every other directory here is.
  ensureDir(join(dataDir, RUN_DIR));
}

export function checkDataWritable(dataDir: string): void {
  const testFile = join(dataDir, '.boot-check');
  try {
    writeFileSync(testFile, 'ok');
    unlinkSync(testFile);
  } catch {
    throw new Error(`FATAL: data directory is not writable at ${dataDir}`);
  }
}

export function resolveBasePath(env: Env): string {
  const dataDir = env.PANEL_DATA_DIR;
  if (env.PANEL_BASE_PATH) return env.PANEL_BASE_PATH;

  const configDir = join(dataDir, 'config');
  const instanceFile = join(configDir, 'instance.json');
  if (existsSync(instanceFile)) {
    const data = JSON.parse(readFileSync(instanceFile, 'utf-8'));
    if (data.basePath) return data.basePath as string;
  }

  const generated = randomBytes(16)
    .toString('base64url')
    .slice(0, 22);

  ensureDir(configDir);
  writeFileSync(
    instanceFile,
    JSON.stringify({
      basePath: generated,
      installId: randomBytes(16).toString('hex'),
      schemaVersion: 1,
    }),
  );

  // Only show banner if not in test environment
  if (env.NODE_ENV !== 'test') {
    const resolvedInstancePath = resolve(join(dataDir, 'config', 'instance.json'));
    const lines = [
      'Panel base path (copy this URL — you will need it):',
      `/${generated}`,
      '',
      `This path is persisted in ${resolvedInstancePath}`,
      'It will NOT be shown again. Set PANEL_BASE_PATH env',
      'to override.',
    ];
    const maxWidth = Math.max(...lines.map((l) => l.length));
    const border = '═'.repeat(maxWidth + 4);

    console.log('');
    console.log(`╔${border}╗`);
    lines.forEach((line) => {
      const padding = ' '.repeat(maxWidth - line.length);
      console.log(`║  ${line}${padding}  ║`);
    });
    console.log(`╚${border}╝`);
    console.log('');
  }

  return generated;
}

export async function buildServer(config: ServerConfig): Promise<FastifyInstance> {
  const { env } = config;
  const dataDir = env.PANEL_DATA_DIR;

  ensureDataLayout(dataDir);
  checkDataWritable(dataDir);

  // Resolved here, before anything is opened, because two of its outcomes are
  // fatal: a production deployment with no configured public URL, and a production
  // deployment whose public URL is not https. Both would otherwise surface as a
  // session cookie the browser quietly refuses, or one sent in the clear.
  const origin = resolvePublicOrigin(env);

  // Production guard
  if (env.NODE_ENV !== 'production' && process.env.PANEL_REQUIRE_PROD === '1') {
    throw new Error('NODE_ENV must be "production" when PANEL_REQUIRE_PROD=1');
  }

  const basePath = resolveBasePath(env);
  const dbPath = join(dataDir, 'panel.db');
  initDb(dbPath);
  initCrypto(env.PANEL_MASTER_KEY);

  // Disable logger in test environments (including when NODE_ENV=production in tests)
  const isTestEnv = env.NODE_ENV === 'test' || typeof process.env.VITEST !== 'undefined';

  // Second line of defence behind SecretString: every serialised log line is
  // scrubbed of recognised credential shapes on its way to stdout. The same
  // destination also elides the secret base path, and the pino serialisers
  // handed in with `basePath` replace Fastify's `req` serialiser so `req.url`
  // never reaches a log line with the real prefix in it.
  // Typed as FastifyServerOptions so passing a concrete pino instance does not
  // narrow the instance's logger generic away from FastifyBaseLogger.
  // `PANEL_OUTBOUND_PROXY` joins the base path as a literal to elide. It can carry
  // `user:password@host` credentials, no pattern would recognise it, and the errors it
  // turns up in are written by libraries rather than by us — which is exactly the shape
  // `SecretString` cannot help with.
  const elide = env.PANEL_OUTBOUND_PROXY === undefined ? [] : [env.PANEL_OUTBOUND_PROXY];
  const loggerOptions: FastifyServerOptions =
    config.logTarget !== undefined
      ? { loggerInstance: createRedactedLogger({ basePath, elide, target: config.logTarget }) }
      : isTestEnv
        ? { logger: false }
        : { loggerInstance: createRedactedLogger({ basePath, elide }) };

  // ── The four receive-timeout numbers, resolved once ────────────────────────
  //
  // Defaults are the production constants; the seam exists only so the suite
  // can pin the *native* ceiling to its historical 30 s on ordinary test
  // servers. The application-level budgets below are per-request timers owned
  // by `RequestBodyTimeouts`, because Node's `requestTimeout` is server-wide
  // and cannot be relaxed per route.
  const bodyTimeouts: ResolvedBodyTimeouts = {
    requestMs: config.bodyTimeouts?.requestMs ?? HTTP_REQUEST_RECEIVE_TIMEOUT_MS,
    headersMs: config.bodyTimeouts?.headersMs ?? HEADER_RECEIVE_TIMEOUT_MS,
    ordinaryMs: config.bodyTimeouts?.ordinaryMs ?? REQUEST_TIMEOUT_MS,
    inactivityMs: config.bodyTimeouts?.inactivityMs ?? UPLOAD_INACTIVITY_TIMEOUT_MS,
  };

  const app = Fastify({
    ...loggerOptions,
    // ── Framework-level rejections ────────────────────────────────────────────
    //
    // Three conditions are answered by Fastify *before* `setErrorHandler`, before
    // every hook, and before routing ever resolves a route: an unparsable URL, a
    // path parameter past `maxParamLength`, and a failed async constraint. Left
    // alone, `fastify.js` writes each one straight to the socket with
    // `res.writeHead` and a body built from the error object — which quotes the
    // path it rejected, secret base path included — on a response carrying not one
    // security header, because the synthetic reply those sites build comes from
    // `routeEventContext`, whose `onSend` is `null` and therefore runs no hook
    // registered anywhere in this file.
    //
    // Closing it here rather than per route is the only shape that closes it: the
    // rejections have no route context to hang a `preValidation` or a `setNotFoundHandler`
    // on, and raising `maxParamLength` would only move the same leak above the new
    // ceiling. Two properties of this handler matter and are tested in
    // `tests/integration/perimeter.test.ts` and `project-routes.test.ts`:
    //
    // - the body is built by `genericErrorBody`, so a `maxParamLength` rejection is
    //   byte-identical to the panel's ordinary unknown-resource 404;
    // - `applySecurityHeaders` is the same function the `onSend` hook calls, so the
    //   header map cannot be maintained twice.
    //
    // The `err.message` is never read. It quotes the path.
    frameworkErrors: (
      err: FastifyError,
      _req: FastifyRequest,
      reply: FastifyReply,
    ): void => {
      const status = frameworkErrorStatus(err);
      applySecurityHeaders(reply, env);
      reply.code(status).header('Content-Type', 'application/json').send(genericErrorBody(status));
    },
    // The matching half of the same fix, on the logging side.
    //
    // Fastify emits `incomingRequest` for a framework rejection *before* the handler
    // above runs, and the `req` serialiser keeps everything after the base path — so
    // that line carries the over-long segment itself, which the response body is
    // about to say nothing about. Suppressing it restores exactly what Fastify did
    // before `frameworkErrors` was set (no line at all), and the alternative — a
    // post-processed line — would be a second thing that has to know which parts of
    // a URL are secret.
    //
    // The discriminator is `routeOptions.handler`. It is `undefined` only on the
    // framework's own `routeEventContext`; a matched route's context and the 404
    // context both carry a handler, so ordinary requests keep their
    // `incoming request` / `request completed` lines — which
    // `tests/integration/base-path-logging.test.ts` asserts by name. `is404` is
    // *not* usable for this: `routeEventContext` has `config: {}`, so `is404` is
    // true for a framework rejection and true for a real 404 alike.
    logController: new LogController({
      disableRequestLogging: (req) => {
        const { handler } = req.routeOptions as { handler?: unknown };
        return handler === undefined;
      },
    }),
    trustProxy: env.PANEL_TRUST_PROXY,
    bodyLimit: BODY_LIMIT_BYTES,
    // The native entire-request guard, raised to the production ceiling so a
    // long *progressing* upload is never cut by it: per-request budgets below
    // (ordinary 30 s, admitted-chunk payload-idle 30 s) are what actually police
    // stalled payloads, and they can answer 408 while the client is still
    // connected. Test servers pass the historical 30 s through the seam above.
    requestTimeout: bodyTimeouts.requestMs,
    // Constant-time base path gate. Runs before routing, so a wrong prefix never
    // reaches find-my-way and cannot be brute-forced character by character
    // through the router's traversal timing. See plugins/base-path.ts.
    rewriteUrl: createBasePathGate(basePath),
  });

  // Fastify exposes `requestTimeout` as an option but not `headersTimeout`, so
  // the header-receive guard is set straight on the Node server — before
  // `listen()`, and verified rather than assumed, because a header guard that
  // silently failed to apply would leave the slow-header shape unprotected.
  app.server.headersTimeout = bodyTimeouts.headersMs;
  if (
    app.server.requestTimeout !== bodyTimeouts.requestMs ||
    app.server.headersTimeout !== bodyTimeouts.headersMs
  ) {
    throw new Error('receive timeouts failed to apply to the HTTP server');
  }

  // ── Authentication services ────────────────────────────────────────────────
  const runtime = createAuthRuntime({
    env,
    basePath,
    origin,
    ...(config.clock ? { clock: config.clock } : {}),
    ...(config.sleep ? { sleep: config.sleep } : {}),
    ...(config.authQueueLimit !== undefined ? { queueLimit: config.authQueueLimit } : {}),
  });

  // Reads four small files under /sys/fs/cgroup and one statfs, and only while
  // something is actually polling `GET /api/metrics` — see the class comment for why
  // it is neither computed per request nor kept on a permanent timer.
  const metrics = new ResourceSampler({
    dataDir,
    clock: runtime.clock,
    ...(config.metrics ?? {}),
  });

  // ── Notifications ──────────────────────────────────────────────────────────
  //
  // The transport reads the credentials itself, immediately before each request and
  // never into anything that outlives the call, because the bot token is a path segment
  // of the URL it builds. `sanitise` is the egress pass: the event's strings were
  // already scrubbed when the row was written, and this is the same scrub applied to the
  // finished body at the last possible moment — this is the first door in the project
  // that leads outside the machine, and both sides of it are worth guarding.
  //
  // **The base-path half of that pass is exactly `PANEL_NOTIFY_INCLUDE_LINKS`, and this
  // is where the milestone's two rules meet.** "Elide the base path from every outbound
  // body" and "a message may end with a deep link into the panel" cannot both hold
  // literally: the link *is* the base path, and eliding it produces
  // `https://panel.example.com/<base>/projects/…`, a URL that 404s — the setting turned
  // on and silently broken. So with links **off**, which is the default, the prefix
  // cannot leave through this door at all, belt and braces over the elision already done
  // at enqueue. With links **on**, the operator has said in one deliberate setting that
  // the prefix may go into a Telegram message, and eliding an accidental copy of a value
  // that is deliberately in the same body would protect nothing. Pattern-based credential
  // redaction applies either way, in both cases.
  const elideBasePath = createBasePathElider(basePath);
  const sanitiseOutbound = env.PANEL_NOTIFY_INCLUDE_LINKS
    ? (text: string): string => redactSecrets(text)
    : (text: string): string => elideBasePath(redactSecrets(text));

  const transport: NotificationTransport =
    config.notify?.transport ??
    new TelegramTransport({
      credentials: () => readTelegramCredentials(runtime.secrets),
      sanitise: sanitiseOutbound,
      ...(env.PANEL_OUTBOUND_PROXY !== undefined ? { proxyUrl: env.PANEL_OUTBOUND_PROXY } : {}),
      ...(config.notify?.telegramBaseUrl !== undefined
        ? { baseUrl: config.notify.telegramBaseUrl }
        : {}),
      log: (event) => {
        if (!isTestEnv) app.log.info(event, event.message);
      },
    });

  const notifyOptions: NotifyServiceOptions = {
    transport,
    audit: runtime.audit,
    db: runtime.db,
    clock: runtime.clock,
    basePath,
    locale: env.PANEL_NOTIFY_LOCALE,
    log: (event) => {
      if (!isTestEnv) app.log.info(event, event.message);
    },
    ...(config.notify?.startTimer ? { startTimer: config.notify.startTimer } : {}),
    ...(config.notify?.random ? { random: config.notify.random } : {}),
    ...(config.notify?.maxAttempts !== undefined ? { maxAttempts: config.notify.maxAttempts } : {}),
    ...(config.notify?.maxPending !== undefined ? { maxPending: config.notify.maxPending } : {}),
    // Off by default, and the setting says why in one sentence: the link contains the
    // base path, and anyone who can read that chat can reach the login page.
    ...(env.PANEL_NOTIFY_INCLUDE_LINKS
      ? { linkFor: (projectId: string) => `${origin.origin}/${basePath}/projects/${projectId}` }
      : {}),
  };
  const notify = new NotifyService(notifyOptions);

  // One subscriber, set once. `notification-rules.ts` decides which events become a
  // message; nothing here does.
  runtime.audit.setObserver((record) => notify.observeAudit(record));

  // ── The always-on watchdog ─────────────────────────────────────────────────
  //
  // A **second** sample pair from the same reading functions, at 30 s, from boot to
  // shutdown — because the sampler above is armed by a request and disarmed a minute
  // after the last one, so a crossing that happens while nobody is polling is a
  // crossing nothing observes. The two share no mutable state: each holds its own
  // previous CPU sample and the arithmetic between them is a pure function. See the
  // class comment in `services/watchdog.service.ts`.
  const watchdog = new Watchdog({
    dataDir,
    notify,
    audit: runtime.audit,
    db: runtime.db,
    clock: runtime.clock,
    memoryPercent: env.PANEL_WATCHDOG_MEMORY_PERCENT,
    diskPercent: env.PANEL_WATCHDOG_DISK_PERCENT,
    log: (event) => {
      if (!isTestEnv) app.log.info(event, event.message);
    },
    ...(config.watchdog?.cgroupRoot !== undefined ? { cgroupRoot: config.watchdog.cgroupRoot } : {}),
    ...(config.watchdog?.cadenceMs !== undefined ? { cadenceMs: config.watchdog.cadenceMs } : {}),
    ...(config.watchdog?.clearWindowMs !== undefined
      ? { clearWindowMs: config.watchdog.clearWindowMs }
      : {}),
    // So `status()` can say *switched off* rather than *no cgroup*: with the watchdog
    // disabled nothing is ever sampled, and reporting the sampler's default would send
    // the operator to look at the container instead of at the setting.
    enabled: env.PANEL_WATCHDOG_ENABLED,
    ...(config.watchdog?.startTimer ? { startTimer: config.watchdog.startTimer } : {}),
  });

  app.decorate('basePath', basePath);
  app.decorate('auth', runtime);
  app.decorate('publicOrigin', origin);
  app.decorate('metrics', metrics);
  app.decorate('notify', notify);
  app.decorate('watchdog', watchdog);
  app.decorate('bodyTimeouts', bodyTimeouts);

  // ── The per-request receive-timeout policy ─────────────────────────────────
  //
  // One instance per server, living exactly as long as it (the `onClose` hook
  // below disposes every armed timer). It owns the ordinary 30 s body budget as
  // per-request timers — the native `requestTimeout` cannot be relaxed per
  // route, so an admitted chunk swaps its own timer for payload inactivity
  // instead — and it owns the refused-connection set `routes/api.ts` marks into,
  // because the ordinary 408 is delivered here and has to join the same
  // refused-connection policy a route refusal uses. See the module comment in
  // `utils/request-body-timeouts.ts` for the full ownership rules.
  const bodyPolicy = new RequestBodyTimeouts({
    timeouts: bodyTimeouts,
    errorBody: genericErrorBody,
  });

  // ── Projects: the directory store and the identity repository ──────────────
  //
  // Built here rather than beside the boot sweep below, because `apiRoutes` needs
  // both when it registers — the routes are declared during boot and a service that
  // did not exist yet could not be passed to them. `bootSweep()` stays late, after
  // the boot guards: a deployment that dies in `seedAdminUser` must not have removed
  // staging directories it had no chance to finish using.
  const projects = new ProjectsRepository({ db: runtime.db, clock: runtime.clock });
  const projectStore = new ProjectStoreService({
    dataDir,
    db: runtime.db,
    clock: runtime.clock,
    // One repository object shared with the routes below. The store would otherwise
    // build its own over the same connection, which is correct but means "the
    // database half" is two things.
    projects,
    disk: {
      thresholdPercent: () => watchdog.diskThresholdPercent,
    },
    log: (event) => {
      if (!isTestEnv) app.log.info(event, event.message);
    },
  });

  app.decorate('projectStore', projectStore);
  app.decorate('projects', projects);

  // The file service, one instance for the eight routes registered below. Built here
  // for the reason `projectStore` is: the routes are declared during boot, and a
  // service that did not exist yet could not be handed to them.
  const files = new FilesService({
    projects,
    store: projectStore,
    audit: runtime.audit,
    clock: runtime.clock,
  });

  // The chunked-upload service (M2.3 P6b2), one instance for the five routes
  // registered below. It shares the file service's containment rather than
  // re-deriving it, and shares the one `Database` so its finalize is one
  // transaction rather than a commit plus a hope.
  const uploads = new UploadsService({
    projects,
    store: projectStore,
    files,
    audit: runtime.audit,
    clock: runtime.clock,
    uploadMaxBytes: env.PANEL_UPLOAD_MAX_BYTES,
    log: (event) => {
      if (!isTestEnv) app.log.info(event, event.message);
    },
  });

  // The read-only export list (M2.4): one repository over the `exports` table
  // that `routes/exports.ts` answers from. It shares the one `Database` like
  // every other repository here, and creates nothing in app runtime — the
  // table is seeded by the increment that records export jobs, and by the
  // test fixtures only. It takes no clock because it has no write in it.
  const exportsRepo = new ExportsRepository({ db: runtime.db });

  // Boot-time crash recovery, before the first request is served. Every surviving
  // `finalizing` row is reconciled exactly once: a link that landed is committed, a
  // destination that never appeared is reset to `open` so the client may finalize
  // again, and anything unprovable is failed closed with `recovery='unknown'`. Runs
  // after the boot guards, so a deployment that dies in `seedAdminUser` never
  // touches a staging file it had no chance to finish using.
  await uploads.reconcileAll();
  // The periodic sweep: expire what the TTL outlived, reconcile interrupted
  // finalizes, reap terminal rows once their stage is gone. Armed only outside the
  // test environment, so a test's fake clock is the only thing that ages an upload.
  if (!isTestEnv) uploads.startSweep(UPLOAD_SWEEP_MS);

  // Chain any audit row written before migration 008 existed, so `verify()` fails
  // only for tampering and not for history. No-op on every boot after the first.
  runtime.audit.initChain();

  // Rebind any secret still carrying migration 009's predecessor AAD. In code and not
  // in the migration, because re-encryption needs the master key and a migration is
  // SQL. No-op on every install that has never written a secret, which is all of them
  // until the first `PUT /api/secrets`.
  const upgraded = runtime.secrets.upgradeLegacyPayloads();
  if (upgraded.upgraded > 0 && !isTestEnv) {
    app.log.info({ upgraded: upgraded.upgraded }, 'rebound stored secrets to the (scope, name) AAD');
  }

  const limiter = new RateLimiter({
    basePath,
    clock: runtime.clock,
    ...(config.rateLimit?.anonymous ? { anonymous: config.rateLimit.anonymous } : {}),
    ...(config.rateLimit?.session ? { session: config.rateLimit.session } : {}),
  });

  // Before the server listens, so the first unknown-username login is not
  // measurably slower than the ones after it.
  await runtime.users.initDummyHash();

  // First boot seeds the one user; every boot after that only nags about the
  // password still being in the environment. Throws if there is no user and no
  // credentials to make one from — a panel nobody can log into is not a
  // recoverable state, so it fails at boot rather than at first login.
  await seedAdminUser({
    users: runtime.users,
    username: env.PANEL_ADMIN_USERNAME,
    password: env.PANEL_ADMIN_PASSWORD,
    warn: (message) => {
      if (isTestEnv) return;
      app.log.warn(message);
    },
    info: (message) => {
      if (isTestEnv) return;
      app.log.info(message);
    },
  });

  // ── The client shell ───────────────────────────────────────────────────────
  //
  // Read once, here, because the not-found handler below needs it and that handler has to
  // be installed before any `register()` call — a child encapsulation context inherits the
  // handler its parent had at the moment the child was created, which is the precedent that
  // cost a debugging session in M1.2 and is recorded in CLAUDE.md.
  //
  // `shellBody` is null only when there is no usable bundle, and in that case the fallback
  // is deliberately *not* wired: answering an unknown deep link with a diagnostic page
  // would turn every mistyped URL into "the panel is not built". The prefix root still
  // serves the diagnostic, which is where the operator will be looking.
  const clientDir = resolveClientDir(config.client?.dir);
  const shell = loadShell(clientDir, basePath);
  const shellBody = shell.html;

  // ── Generic error responses ────────────────────────────────────────────────
  //
  // Registered *before* any `register()` call, and that ordering is load-bearing:
  // a child encapsulation context inherits the error handler its parent had at the
  // moment the child was created. Setting this after the routes were registered
  // left every route under `/api` on Fastify's default handler, which puts the
  // thrown Error's `message` straight into the response body — so `throw new
  // HttpError(401, 'invalid credentials')` was answering with the string
  // "invalid credentials" instead of the reason phrase.
  //
  // That is the same class of leak the sentinel sweep caught in M1.3: an error
  // message is how a credential reaches a client verbatim. The real error is
  // logged (through the redacting destination) and the client gets nothing but the
  // status's standard reason phrase.
  app.setErrorHandler((err, req, reply) => {
    const declared = (err as { statusCode?: number }).statusCode;
    const status =
      typeof declared === 'number' && declared >= 400 && declared <= 599 ? declared : 500;

    req.log.error({ err }, 'request failed');

    // The reason phrase, plus a code from a closed set. The thrown `message` is still never
    // sent: the code is the *only* thing a throw site can say to the browser, which is why it
    // is a union and not a string. A throw that names no code takes the status's default —
    // `errorCodeForStatus` — so an existing `throw new HttpError(409, …)` says `conflict`
    // rather than nothing, and nobody has to remember to annotate every site.
    //
    // **`isErrorCode` is not a formality.** Fastify's own errors carry a `code`, so a body over
    // `bodyLimit` arrives here with `FST_ERR_CTP_BODY_TOO_LARGE` on it — and forwarding that
    // unchecked would put a library's identifier into a response body, which is the same shape
    // as the two credential leaks that came out of error *messages*. Anything not in the set
    // falls back to the status's code.
    const declaredCode = (err as { code?: unknown }).code;
    const body: ErrorResponse = {
      error: STATUS_CODES[status] ?? 'Error',
      code: isErrorCode(declaredCode) ? declaredCode : errorCodeForStatus(status),
    };
    return reply
      .code(status)
      .header('Content-Type', 'application/json')
      .send(JSON.stringify(body));
  });

  // ── Generic 404, and the SPA fallback ──────────────────────────────────────
  //
  // One handler, two answers, and the split is `wantsShell()` in `plugins/base-path.ts`
  // where the four conditions it has to satisfy at once are written out.
  //
  // The 404 half must stay byte-identical for every path outside the prefix — same status,
  // same body, same headers, same timing — because that is what keeps the base path from
  // being discoverable. It is unchanged: the sink URL the gate rewrites to
  // (`/__panel_not_found`) does not start with the prefix, so it cannot take the shell
  // branch, and every wrong prefix was already collapsed onto it before routing.
  //
  // The shell half is what makes a hard refresh of `/<base>/security` work. It is here and
  // not in a scoped `setNotFoundHandler` under the prefix, because a scoped one runs that
  // scope's hooks — which would charge every unknown `/api/` path against the anonymous
  // bucket instead of the session one — and not a `/*` route, because a wildcard has to be
  // ordered against every real route rather than being what runs when none matched.
  // Exactly the body `frameworkErrors` builds for a `maxParamLength` rejection: one
  // expression, so the two can never drift apart.
  const generic404Body = genericErrorBody(404);
  app.setNotFoundHandler((req, reply) => {
    if (
      shellBody !== null &&
      wantsShell({
        method: req.method,
        url: req.url,
        accept: typeof req.headers.accept === 'string' ? req.headers.accept : undefined,
        basePath,
      })
    ) {
      return reply
        .code(200)
        .type('text/html; charset=utf-8')
        .header('Cache-Control', 'no-store')
        .send(shellBody);
    }
    return reply
      .code(404)
      .header('Content-Type', 'application/json')
      .send(generic404Body);
  });

  // ── Security headers (all routes) ──────────────────────────────────────────
  await app.register(securityHeadersPlugin, { env });

  // ── Cookies ────────────────────────────────────────────────────────────────
  // Unsigned on purpose: the session token is 256 bits of CSPRNG output looked up
  // by hash server-side, so a signature would add a key to lose and prove nothing
  // the lookup does not already prove.
  await app.register(fastifyCookie);

  // ── Origin and Host validation (every route; /healthz exempts itself) ──────
  //
  // Root scope, and — like the error handler above — *before* the `register()` calls
  // that create the base-path and API contexts, because a child encapsulation
  // context only inherits the hooks its parent had when the child was created.
  // Installed after those, it would cover nothing but the routes declared here.
  //
  // *After* the cookie plugin, deliberately. Root `onRequest` hooks run in
  // registration order, so putting this first meant a rejected request never
  // reached the cookie parser and `req.cookies` was still null when the API's
  // `onSend` hook ran on the way out — which turned a clean 403 into a 500-shaped
  // body carrying an internal error message.
  //
  // The expected origin comes from configuration, never from the request's own
  // `Host` header. See plugins/origin-check.ts.
  //
  // The observer is the M1.6 addition: an admitted state-changing request that
  // carried no `Origin` at all is still admitted — the reasoning for that has not
  // changed — but it is no longer silent. See `createOriginAbsenceAuditor`.
  app.addHook(
    'onRequest',
    requireValidOriginAndHost(
      createOriginPolicy(env, origin),
      createOriginAbsenceAuditor({
        audit: runtime.audit,
        cookies: runtime.cookies,
        clock: runtime.clock,
        ...(config.originAbsenceThrottleMs !== undefined
          ? { throttleMs: config.originAbsenceThrottleMs }
          : {}),
      }),
    ),
  );

  // ── The ordinary receive budget, on every request that declares a body ─────
  //
  // Root scope, before any `register()` call, so the API's mutations inherit it
  // exactly as they inherit the origin check above. Arming *after* an
  // admission hook would leave the stalled bytes of a rejected request to the
  // native 300 s ceiling — which is precisely the slow-loris shape the 30 s
  // budget exists to cut. Nothing here ever blocks the hook chain: it sets a
  // timer and returns, and the admitted chunk route swaps its own timer for
  // payload inactivity once — and only once — it has admitted a body.
  app.addHook('onRequest', bodyPolicy.onRequest);
  app.addHook('onResponse', bodyPolicy.onResponse);

  // ── Health check (outside base path) ───────────────────────────────────────
  //
  // Registered here, at the root scope and after the origin hook, so it inherits that
  // hook (which exempts this one path from the `Host` check) and the root error and
  // not-found handlers. Railway decides whether a deployment goes live from this
  // route's answer, so what it does and does not assert is written out in
  // `routes/healthz.ts`.
  await app.register(healthzRoutes, {
    probe: createHealthProbe({ db: runtime.db, expectedMigrations: shippedMigrationCount() }),
  });

  // ── Base path scoped routes ────────────────────────────────────────────────
  await app.register(basePathPlugin, {
    basePath,
    clientDir,
    csrfCookieName: runtime.cookies.csrfName,
    // The *guess*, from the header, and nothing else: no database read on an
    // unauthenticated route. The operator's stored choice reaches the client through
    // `GET /api/auth/me`, is cached in `localStorage`, and is applied by this same script on
    // the next load — where it outranks the guess.
    localeFor: (req) => localeFromAcceptLanguage(req.headers['accept-language']),
    rateLimit: limiter.anonymousOnly(),
  });
  await app.register(apiRoutes, {
    runtime,
    limiter,
    metrics,
    notify,
    watchdog,
    projectStore,
    projects,
    files,
    uploads,
    uploadMaxBytes: env.PANEL_UPLOAD_MAX_BYTES,
    exports: exportsRepo,
    // The one shared refused-connection set: the ordinary 408 delivered by
    // `bodyPolicy` marks into it, and the ancestor hook in `routes/api.ts`
    // hijacks anything later arriving on a marked connection — so a stalled
    // ordinary body and a refused chunk body join the same policy.
    refusedConnections: bodyPolicy.refusedConnections,
    bodyPolicy,
    prefix: `/${basePath}`,
  });

  // ── The notification worker ────────────────────────────────────────────────
  //
  // Reclaim first, then arm. A row left `sending` by a crash is reclaimed rather than
  // stranded, which risks a duplicate message and never a lost one — for a notification
  // that is the right way round.
  //
  // Not armed under vitest unless a test asks: the suite builds hundreds of servers and
  // drives `tick()` by hand, and a real timer chain in each of them would be a
  // background job racing a database the test is about to delete.
  notify.sweepStale();
  if (!isTestEnv || config.notify?.autoStart === true) notify.start();

  // ── The watchdog: the boot check always, the timer only when it should run ──
  //
  // `bootCheck()` is the half that has to happen on every boot: it reads the previous
  // run's marker, reports an unclean shutdown if one was left behind, and writes a
  // fresh marker. It costs one `readFileSync` and one `writeFileSync` and arms nothing,
  // which is why it is not gated on the test environment — the suite's temp data
  // directories find no marker, and each server's `onClose` removes the one it wrote.
  //
  // It runs **after** the boot guards above, so a deployment that dies in
  // `seedAdminUser` or the public-origin check does not leave a marker behind and
  // report itself as an unclean restart on the next attempt.
  //
  // The timer is gated the way the notification worker's is, and additionally on
  // `PANEL_WATCHDOG_ENABLED`: a development box with a nearly-full disk would otherwise
  // queue alerts for a transport nobody has configured.
  if (env.PANEL_WATCHDOG_ENABLED) {
    watchdog.bootCheck();
    if (!isTestEnv || config.watchdog?.autoStart === true) watchdog.start();
  }

  // ── Project staging sweep ──────────────────────────────────────────────────
  //
  // Abandoned `.project-stage-*` siblings of `projects/` are removed at boot.
  // Age-guarded so a concurrent creation is never swept; logs and returns an
  // audit-worthy fact only when something was actually removed. The sweep
  // fails loudly if `projects/` itself is missing (non-vacuous exemption) —
  // a pass that read nothing is the failure mode this exists to prevent.
  projectStore.bootSweep();

  const proxyWarning = proxyBootWarning(env.PANEL_OUTBOUND_PROXY, env.NODE_ENV);
  if (proxyWarning !== null && !isTestEnv) app.log.warn(proxyWarning);


  // ── Graceful shutdown ──────────────────────────────────────────────────────
  const shutdown = async (): Promise<void> => {
    await app.close();
    closeDb();
    // Deliberately not in the onClose hook below: a test that builds two servers
    // and closes one must not pull the key out from under the other.
    resetCrypto();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  // Without this, every server built in a test run leaks two process listeners
  // and Node starts printing MaxListenersExceededWarning at eleven instances.
  app.addHook('onClose', (_instance, done) => {
    process.removeListener('SIGTERM', shutdown);
    process.removeListener('SIGINT', shutdown);
    // A sampler armed by the last request would otherwise keep ticking against a
    // closed database and a deleted data directory for a minute after every test.
    metrics.stop();
    notify.stop();
    // Disarms the upload sweep timer: a background pass would otherwise tick
    // against a closed database and a deleted data directory after `close()`.
    uploads.stop();
    // Clears every per-request body timer still armed, so a connection that was
    // mid-receive when the server closed cannot fire a 408 into a reply object
    // whose server is gone. Idempotent, and the only place that clears them all.
    bodyPolicy.dispose();
    // Disarms the timer **and** removes the run marker: `app.close()` is the panel's
    // own definition of going down deliberately, and the marker's absence at the next
    // boot is what says so. Every path that reaches a graceful shutdown goes through
    // here — the SIGTERM and SIGINT handlers below both call `app.close()` — so there is
    // no second place that has to remember.
    watchdog.stop();
    done();
  });

  return app;
}
