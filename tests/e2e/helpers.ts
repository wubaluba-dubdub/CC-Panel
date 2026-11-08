import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateSync } from 'otplib';
import { seedExportRecords } from './seed-exports.js';

/**
 * Boots the **built** panel as a child process and gets one account into it.
 *
 * Nothing is written to the repo or echoed: the temp data dir, base path, master key,
 * password and TOTP secret are generated here, handed to the child through its
 * environment, and kept only in memory. `logs()` is the only way out and it returns the
 * child's last thirty lines already redacted — a boot failure is exactly the moment
 * somebody would paste a log line into a report. The account is created the way a fresh
 * install creates it (`PANEL_ADMIN_*` on first boot, per `docs/DEPLOY.md`); two-factor
 * is enrolled over HTTP through the same three endpoints the setup screen calls, with a
 * code from the *previous* step so the browser's own code is never a replay.
 */

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');
const BOOT_TIMEOUT_MS = 60_000;
const LOG_LINES_KEPT = 30;
const STOP_TIMEOUT_MS = 5_000;

/** Mirrors the constants `services/totp.service.ts` verifies with. */
const TOTP_ALGORITHM = 'sha1';
const TOTP_DIGITS = 6;
const TOTP_PERIOD_SECONDS = 30;

export interface Panel {
  /** `http://127.0.0.1:<port>/<basePath>` — where the walk starts; `origin` is that without the base path. */
  readonly baseUrl: string;
  readonly origin: string;
  readonly username: string;
  readonly password: string;
  /** A six-digit code for `epochMs` (now by default), generated the way the server checks. */
  code(epochMs?: number): string;
  /** Absolute path of a workspace entry, resolved exactly as `ProjectStoreService` does. */
  workspacePath(uuid: string, name: string): string;
  /** Writes a payload outside the repo and returns its absolute path, for `setInputFiles`. */
  payload(name: string, body: string): Promise<string>;
  /** Absolute path of the workspace entry, resolved exactly as `ProjectStoreService` does. */
  workspacePath(uuid: string, name: string): string;
  /** Every value that must never be printed, logged or matched against on-screen text. */
  secrets(): readonly string[];
  /** The child's last thirty stdout/stderr lines, redacted. */
  logs(): readonly string[];
  /** Absolute path of the isolated database that the panel is reading from right now. */
  dbPath(): string;
  /** Seed synthetic export records into the isolated database. */
  seedExports(): Promise<void>;
  stop(): Promise<void>;
}

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

/** A port nothing is listening on, released before the child is started. */
async function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const probe = createServer();
    probe.once('error', fail);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      if (address === null || typeof address === 'string') {
        probe.close(() => fail(new Error('no port was assigned')));
        return;
      }
      probe.close(() => done(address.port));
    });
  });
}

function totpCode(secret: string, epochMs: number): string {
  const epoch = Math.floor(epochMs / 1000);
  return generateSync({
    secret, algorithm: TOTP_ALGORITHM, digits: TOTP_DIGITS, period: TOTP_PERIOD_SECONDS, epoch,
  });
}

/** One cookie as the jar keeps it. */
interface JarCookie {
  value: string;
  httpOnly: boolean;
}

function absorb(jar: Map<string, JarCookie>, setCookies: readonly string[]): void {
  for (const line of setCookies) {
    const [pair, ...attributes] = line.split(';');
    if (pair === undefined) continue;
    const cut = pair.indexOf('=');
    if (cut <= 0) continue;
    const name = pair.slice(0, cut).trim();
    const value = pair.slice(cut + 1).trim();
    const httpOnly = attributes.some((one) => one.trim().toLowerCase() === 'httponly');
    const cleared =
      value === '' ||
      attributes.some((one) => /^\s*max-age=0\s*$/i.test(one)) ||
      attributes.some((one) => /^\s*expires=.*1970/i.test(one));
    if (cleared) jar.delete(name);
    else jar.set(name, { value, httpOnly });
  }
}

/** POSTs through the jar; the CSRF header comes from the non-HttpOnly cookie. `origin` carries the base path. */
async function post(
  origin: string,
  path: string,
  jar: Map<string, JarCookie>,
  body: unknown,
): Promise<{ status: number; text: string }> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const cookie = [...jar].map(([name, one]) => `${name}=${one.value}`).join('; ');
  if (cookie !== '') headers.cookie = cookie;
  const csrf = [...jar].find(([, one]) => !one.httpOnly);
  if (csrf !== undefined) headers['x-csrf-token'] = csrf[1].value;

  const response = await fetch(origin + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  absorb(jar, response.headers.getSetCookie());
  const text = await response.text();
  return { status: response.status, text };
}

function jsonOf(text: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed !== null && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    /* unparseable: the caller reports the status it already has */
  }
  return {};
}

export async function startPanel(): Promise<Panel> {
  const root = await mkdtemp(join(tmpdir(), 'panel-e2e-'));
  const dataDir = join(root, 'data');
  const payloadDir = join(root, 'payloads');
  await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(payloadDir, { recursive: true })]);

  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  // No leading slash: `resolveBasePath` stores the bare segment and the gate compares
  // the URL's first segment against it verbatim (`plugins/base-path.ts`).
  const basePath = randomBytes(16).toString('base64url').slice(0, 22);
  const masterKey = randomBytes(32).toString('base64');
  const username = 'admin';
  const password = randomBytes(18).toString('base64url');
  const secrets: string[] = [basePath, masterKey, password, dataDir, payloadDir];

  // Redacted at capture: no raw line is even kept.
  const redact = (t: string): string => secrets.reduce((s, one) => s.split(one).join('[redacted]'), t);

  const child = spawn(process.execPath, ['dist/server/index.js'], {
    cwd: REPO_ROOT,
    // An allowlist, not `...process.env`: a stray PANEL_* or VITEST in the shell must not reach this child.
    env: {
      PATH: process.env.PATH ?? '',
      HOME: process.env.HOME ?? '',
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      TZ: process.env.TZ ?? 'UTC',
      NODE_ENV: 'development',
      PORT: String(port),
      PANEL_LISTEN_HOST: '127.0.0.1',
      PANEL_TRUST_PROXY: 'false',
      PANEL_PUBLIC_URL: origin,
      PANEL_BASE_PATH: basePath,
      PANEL_DATA_DIR: dataDir,
      PANEL_MASTER_KEY: masterKey,
      PANEL_ADMIN_USERNAME: username,
      PANEL_ADMIN_PASSWORD: password,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  /** Captured, never echoed: redacted at capture, so no raw line is even kept. */
  const lines: string[] = [];
  const capture = (chunk: Buffer | string): void => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim() === '') continue;
      lines.push(redact(line));
      if (lines.length > LOG_LINES_KEPT) lines.shift();
    }
  };
  child.stdout?.on('data', capture);
  child.stderr?.on('data', capture);

  const stopChild = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    while (child.exitCode === null && Date.now() < deadline) await sleep(50);
    if (child.exitCode === null) child.kill('SIGKILL');
  };

  const die = async (reason: string): Promise<never> => {
    await stopChild();
    await rm(root, { recursive: true, force: true });
    throw new Error(`${reason}\n--- last panel output (redacted) ---\n${lines.join('\n')}`);
  };

  // Readiness only: `/healthz` answers `{"ok":true}` once the database is readable.
  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  let healthy = false;
  while (Date.now() < deadline && child.exitCode === null && !healthy) {
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok) {
        const body = jsonOf(await response.text());
        healthy = body.ok === true;
      }
    } catch {
      /* not listening yet */
    }
    if (!healthy) await sleep(150);
  }
  if (!healthy) await die('the panel never answered /healthz');

  // The account, enrolled the way the setup screen does it.
  const jar = new Map<string, JarCookie>();
  const api = `${origin}/${basePath}`;
  const login = await post(api, '/api/auth/login', jar, { username, password });
  if (login.status !== 200) await die(`password step answered ${login.status}`);

  const enrol = await post(api, '/api/auth/totp/enroll', jar, {});
  if (enrol.status !== 200) await die(`enrolment answered ${enrol.status}`);
  const totpSecret = String(jsonOf(enrol.text).secret ?? '');
  if (totpSecret === '') await die('enrolment returned no secret');

  // One step back, so the step the browser is about to use has not been burned.
  const enrolledAt = Date.now();
  const verify = await post(api, '/api/auth/totp/enroll/verify', jar, {
    code: totpCode(totpSecret, enrolledAt - TOTP_PERIOD_SECONDS * 1000),
  });
  if (verify.status !== 200) await die(`enrolment confirmation answered ${verify.status}`);

  const recoveryCodes = (jsonOf(verify.text).recoveryCodes as unknown) as string[];
  secrets.push(totpSecret, ...recoveryCodes.filter((one) => typeof one === 'string'));
  jar.clear(); // The browser signs in for itself; this session is done.

  // Seed synthetic export records into the isolated database: opened by path, in this
  // process, with no environment of its own — it sees only the temp path it is handed.
  const seedExports: Panel['seedExports'] = async () => {
    seedExportRecords(join(dataDir, 'panel.db'));
  };

  return {
    baseUrl: `${origin}/${basePath}`,
    origin,
    username,
    password,
    code: (epochMs = Date.now()) => totpCode(totpSecret, epochMs),
    workspacePath: (uuid, name) => join(dataDir, 'projects', uuid, 'workspace', name),
    payload: async (name, body) => {
      const path = join(payloadDir, name);
      await writeFile(path, body, 'utf8');
      return path;
    },
    secrets: () => secrets,
    logs: () => lines,
    dbPath: () => join(dataDir, 'panel.db'),
    seedExports,
    stop: async () => {
      await stopChild();
      await rm(root, { recursive: true, force: true });
    },
  };
}
