import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

/**
 * The permission scan in `scripts/verify-image.sh`, exercised rather than proofread.
 *
 * P27's check asked the container for `find ... 2>/dev/null | head -20` and read an empty
 * answer as "nothing under /app is unreadable". A pipeline returns its *last* command's
 * status, so a `find` that could not run at all — no `/app`, no `find`, no permission to
 * descend — exited non-zero, produced no output, and head's 0 was recorded as a clean scan.
 * Empty stdout was not evidence; it was the absence of evidence, read as a pass.
 *
 * This file runs the real thing, in two halves, the same split `container-smoke.test.ts`
 * uses for its script:
 *
 *  1. **The whole script, end to end**, with a test-only `docker` on `PATH`. The stub
 *     answers the exact command shapes the script issues and records what it was asked, so
 *     the production parsing, fail counter and exit status run unchanged — including a
 *     `docker run` that never comes back with a status line. Nothing here re-implements
 *     the verifier's decisions; only the docker CLI, which is the external dependency.
 *  2. **The container-side scan itself**, executed as real `/bin/sh` against task-owned
 *     fixtures — the same `/bin/sh` family the image has (dash) — for the paths a stub
 *     cannot honestly produce: a real `find`, real mode bits, a real missing root, a real
 *     `mktemp` failure, and the cleanup trap.
 *
 * What it cannot see: a Docker daemon, or the image itself. Those are `npm run
 * verify:image` and the real-image controls, not this.
 */

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const SCRIPT = join(ROOT, 'scripts', 'verify-image.sh');

/** Task-owned scratch, under /tmp/opencode when it exists (the approved scratch area). */
const scratchBase = (): string => (existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir());

let fixtures = '';
let stubDir = '';

beforeEach(() => {
  fixtures = mkdtempSync(join(scratchBase(), 'panel-p29-'));
  stubDir = join(fixtures, 'bin');
  mkdirSync(stubDir, { recursive: true });
});

afterEach(() => {
  rmSync(fixtures, { recursive: true, force: true });
});

/**
 * A stand-in for the docker CLI. Every answer it gives is one the *script* interprets;
 * it holds none of the verifier's logic. `P29_STUB_MODE` decides only what the permission
 * scan is answered with, and `P29_STUB_SENSITIVE` (a `<scan>=<response>` table) what each
 * sensitive-path scan is answered with — both are the variables under test.
 *
 * Two command shapes reach a container here: the permission scan (recognised by the
 * `--user 10001:10001` flag) and the sensitive-path scans (`PATH_SCAN`, recognised by the
 * sentinel name it measures the shell's "not found" status with). Everything else is
 * answered the way a good image would.
 */
const STUB_DOCKER = `#!/bin/sh
mode=\${P29_STUB_MODE:-ok}
log=\${P29_STUB_LOG:?}
scan=\${P29_STUB_SCAN:?}
pathscan=\${P29_STUB_PATHSCAN:?}
sens=\${P29_STUB_SENSITIVE:-}

c=''
p1=''
p2=''
p4=''
is_scan=0
state=0
n=0
for a in "$@"; do
  case "$state" in
    0) if [ "$a" = "-c" ]; then state=1; fi ;;
    1) c=$a; state=2 ;;
    2)
      # The positional arguments that follow \`-c <script>\`: \`scan <name> <limit>
      # <operand>\` for a sensitive-path scan, \`scan /app\` for the permission scan.
      n=$((n + 1))
      if [ "$n" -eq 1 ]; then p1=$a; fi
      if [ "$n" -eq 2 ]; then p2=$a; fi
      if [ "$n" -eq 4 ]; then p4=$a; fi
      ;;
  esac
  if [ "$a" = "10001:10001" ]; then is_scan=1; fi
done

if [ "$1" = "image" ] && [ "$2" = "inspect" ]; then
  printf 'inspect\\n' >> "$log"
  if [ "$mode" = "no-image" ]; then exit 1; fi
  case "$*" in
    *'{{json .Config}}'*)
      printf '%s' '{"Entrypoint":["/entrypoint.sh"],"Cmd":["node","dist/server/index.js"],"Env":["NODE_ENV=production","PORT=8080","PANEL_DATA_DIR=/data","PANEL_IN_CONTAINER=1","HOME=/data/home"],"Labels":{"HEALTHCHECK":"/healthz"}}'
      ;;
  esac
  exit 0
fi

if [ "$1" = "run" ]; then
  # A docker invocation that never produced a container at all: no stdout, no
  # status line, non-zero exit — for every check, not just the permission one.
  if [ "$mode" = "docker-fail" ]; then exit 125; fi

  case "$c" in
    *p30-absent-sentinel*)
      printf '%s\\n' "$c" > "$pathscan"
      resp=clean
      if [ -n "$sens" ] && [ -f "$sens" ]; then
        # \`<scan>:<operand>\` first (so the five tool probes can be overridden one
        # at a time), then \`<scan>\` for every scan of that kind.
        line=$(grep "^$p2:$p4=" "$sens" 2>/dev/null | head -1)
        if [ -z "$line" ]; then line=$(grep "^$p2=" "$sens" 2>/dev/null | head -1); fi
        if [ -n "$line" ]; then resp=\${line#*=}; fi
      fi
      case "$resp" in
        clean)      printf 'OK 0\\n'; exit 0 ;;
        found:*)    printf 'OK 1\\n%s\\n' "\${resp#found:}"; exit 0 ;;
        many:*)     n=\${resp#many:}; printf 'OK %s\\n' "$n"
                    i=0; while [ "$i" -lt 20 ]; do printf '/app/found-%02d\\n' "$i"; i=$((i+1)); done
                    exit 0 ;;
        fail:*)     printf 'FAIL %s\\n' "\${resp#fail:}"; exit 1 ;;
        silent)     exit 0 ;;
        garbage)    printf 'not a status line\\n'; exit 0 ;;
        ok-exit3)   printf 'OK 0\\n'; exit 3 ;;
        zero-paths) printf 'OK 0\\n/app/leak.sql\\n'; exit 0 ;;
        ok-nopaths) printf 'OK 1\\n'; exit 0 ;;
        badcount)   printf 'OK abc\\n'; exit 0 ;;
        *)          printf 'unknown sensitivity response: %s\\n' "$resp" >&2; exit 70 ;;
      esac
      ;;
  esac

  if [ "$is_scan" -eq 1 ]; then
    printf 'scan\\n' >> "$log"
    printf '%s\\n' "$c" > "$scan"
    case "$mode" in
      ok)          printf 'OK 0\\n'; exit 0 ;;
      offenders)   printf 'OK 1\\n/app/dist/server/migrations/001_users.sql\\n'; exit 0 ;;
      scan-fail)   printf 'FAIL find exited 3\\n'; exit 1 ;;
      docker-fail) exit 125 ;;
      *)           printf 'unexpected mode\\n' >&2; exit 70 ;;
    esac
  fi
  printf 'run\\n' >> "$log"
  # Every other in-image check: answer the way a good image would.
  case "$c" in
    *"tr -cd"*)         printf '0\\n'; exit 0 ;;
    *"head -c 9"*)      printf '#!/bin/sh'; exit 0 ;;
    *"assets/*.map"*)   exit 1 ;;
    *"command -v g++"*) exit 1 ;;
    *"command -v git"*|*"command -v tmux"*|*"command -v rg"*|*"command -v jq"*|*"command -v claude"*)
      exit 1 ;;
    *) exit 0 ;;
  esac
fi

printf 'other\\n' >> "$log"
exit 0
`;

interface Verifier {
  status: number | null;
  stdout: string;
  stderr: string;
  all: string;
  log: string;
  /** The exact `-c` string the script handed to the container for the permission scan. */
  scan: string;
  /** The exact `-c` string the script handed to the container for a sensitive-path scan. */
  pathscan: string;
}

/**
 * Run the real `scripts/verify-image.sh` with the stub first on PATH.
 *
 * PATH is rebuilt rather than prefixed so a docker installed anywhere else cannot be
 * reached: the stub directory leads, and the resolved path is asserted before any run
 * is believed.
 *
 * `sensitive` is a `<scan>=<response>` table telling the stub how to answer each
 * sensitive-path scan (default: every one of them ran clean). Every other scan is
 * answered normally, so a failure recorded for one check is that check's own.
 */
function runVerifier(mode: string, sensitive: Record<string, string> = {}): Verifier {
  const docker = join(stubDir, 'docker');
  writeFileSync(docker, STUB_DOCKER);
  chmodSync(docker, 0o755);

  const id =
    `${mode}-${Object.entries(sensitive).map(([k, v]) => `${k}_${v}`).join('-') || 'plain'}-${runSeq++}`.replace(
      /[^A-Za-z0-9._-]/g,
      '_',
    );
  const log = join(fixtures, `log-${id}`);
  const scan = join(fixtures, `scan-${id}`);
  const pathscan = join(fixtures, `pathscan-${id}`);
  const sensFile = join(fixtures, `sens-${id}`);
  writeFileSync(log, '');
  writeFileSync(scan, '');
  writeFileSync(pathscan, '');
  writeFileSync(sensFile, Object.entries(sensitive).map(([k, v]) => `${k}=${v}`).join('\n'));

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stubDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    P29_STUB_MODE: mode,
    P29_STUB_LOG: log,
    P29_STUB_SCAN: scan,
    P29_STUB_PATHSCAN: pathscan,
    P29_STUB_SENSITIVE: sensFile,
  };

  const resolved = spawnSync('bash', ['-c', 'command -v docker'], { encoding: 'utf-8', env });
  expect(resolved.stdout.trim(), 'the test docker is not what PATH resolves').toBe(docker);

  const run = spawnSync('bash', [SCRIPT, 'cc-panel:p29-test'], {
    encoding: 'utf-8',
    env,
    cwd: ROOT,
    timeout: 60_000,
  });

  return {
    status: run.status,
    stdout: run.stdout ?? '',
    stderr: run.stderr ?? '',
    all: `${run.stdout ?? ''}${run.stderr ?? ''}`,
    log: readFileSync(log, 'utf-8'),
    scan: readFileSync(scan, 'utf-8'),
    pathscan: readFileSync(pathscan, 'utf-8'),
  };
}

/** Monotonic suffix so two runs with the same arguments never share a log file. */
let runSeq = 0;

const PERMISSION_PASS = 'every file under /app is readable and every directory traversable by uid 10001';

describe('scripts/verify-image.sh syntax', () => {
  it('parses under bash', () => {
    // The rest of this file executes the script; this is the cheap guard that it is
    // well-formed before anything runs it.
    const run = spawnSync('bash', ['-n', SCRIPT], { encoding: 'utf-8' });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
  });
});

describe('the permission check, run end to end against a stub docker', () => {
  it('records a clean scan only when the container says the scan ran', () => {
    const run = runVerifier('ok');

    expect(run.log).toContain('scan\n');
    expect(run.all).toContain(PERMISSION_PASS);
    expect(run.status, run.all).toBe(0);
  });

  it('fails on offenders and names the path, without claiming the scan broke', () => {
    const run = runVerifier('offenders');

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('unreadable by uid 10001');
    expect(run.stderr).toContain('/app/dist/server/migrations/001_users.sql');
    expect(run.all).not.toContain(PERMISSION_PASS);
    expect(run.all).not.toContain('did not run to completion');
  });

  it('fails when find itself fails, instead of reading the empty list as clean', () => {
    // The P27 defect: find exits non-zero, prints nothing to stdout, and the old pipeline
    // returned head's 0. Here the container's status line is `FAIL`, and an empty list of
    // offenders is never consulted.
    const run = runVerifier('scan-fail');

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('did not run to completion: find exited 3');
    expect(run.all).not.toContain(PERMISSION_PASS);
  });

  it('fails when docker run never produces a status line', () => {
    const run = runVerifier('docker-fail');

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('did not run to completion: docker run produced no scan status (exit 125)');
    expect(run.all).not.toContain(PERMISSION_PASS);
  });

  it('fails closed when there is no image to scan at all', () => {
    const run = runVerifier('no-image');

    expect(run.status).toBe(2);
    expect(run.stderr).toContain('no such image');
    expect(run.all).not.toContain(PERMISSION_PASS);
  });
});

describe('the container-side scan, executed for real as /bin/sh', () => {
  /** Run the captured production snippet against `root`, as the image would. */
  function scan(
    snippet: string,
    root: string,
    tmp?: string,
    opts: { path?: string; extraEnv?: Record<string, string> } = {},
  ): { status: number | null; stdout: string; stderr: string } {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.extraEnv ?? {}) };
    if (tmp !== undefined) env.TMPDIR = tmp;
    // Prepended rather than isolated, so everything the scan needs except the
    // one shimmed utility still resolves to the real thing.
    if (opts.path) env.PATH = `${opts.path}:${process.env.PATH ?? ''}`;
    const run = spawnSync('/bin/sh', ['-c', snippet, 'scan', root], { encoding: 'utf-8', env });
    return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  }

  /** The snippet the script actually passed, captured from the stub during a clean run. */
  function snippet(): string {
    const captured = runVerifier('ok').scan;
    expect(captured, 'the script never handed a scan to the container').toContain('find ');
    expect(captured).toContain('-perm -004');
    return captured;
  }

  const lines = (out: string): string[] => (out === '' ? [] : out.replace(/\n$/, '').split('\n'));

  it('reports a clean scan as OK with a count of zero, and leaves no temp file behind', () => {
    const root = join(fixtures, 'clean');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'server.sql'), 'select 1');
    const tmp = join(fixtures, 'tmp');
    mkdirSync(tmp, { recursive: true });

    const run = scan(snippet(), root, tmp);

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('OK 0\n');
    expect(run.stderr).toBe('');
    // The trap is the only thing that removes the file the scan wrote to.
    expect(readdirSync(tmp)).toEqual([]);
  });

  it('reports offenders with their paths, and still exits zero', () => {
    const root = join(fixtures, 'offenders');
    mkdirSync(root, { recursive: true });
    const bad = join(root, '001_users.sql');
    writeFileSync(bad, 'select 1');
    chmodSync(bad, 0o600); // owner-readable only: the other-read bit is what is checked

    const run = scan(snippet(), root);

    expect(run.status, run.stderr).toBe(0);
    expect(lines(run.stdout)).toEqual(['OK 1', bad]);
  });

  it('shows at most 20 paths when there are 25, and completes', () => {
    // `head -20` in a pipeline sends find a SIGPIPE the moment it stops reading. Reading
    // head from the finished temp file instead truncates without killing the scan, so the
    // count and the exit status both survive.
    const root = join(fixtures, 'many');
    mkdirSync(root, { recursive: true });
    for (let i = 0; i < 25; i++) {
      const path = join(root, `unreadable-${String(i).padStart(2, '0')}.sql`);
      writeFileSync(path, 'select 1');
      chmodSync(path, 0o600);
    }

    const run = scan(snippet(), root);

    expect(run.status, run.stderr).toBe(0);
    const out = lines(run.stdout);
    expect(out[0]).toBe('OK 25');
    expect(out).toHaveLength(21); // status line + exactly 20 paths
    expect(new Set(out.slice(1)).size).toBe(20);
  });

  it('fails when the scan root is missing rather than scanning nothing', () => {
    const run = scan(snippet(), join(fixtures, 'absent'));

    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/^FAIL .* is not present in the image\n$/);
  });

  it('fails when find cannot descend, and keeps find reason on stderr', () => {
    const root = join(fixtures, 'locked');
    mkdirSync(join(root, 'inner'), { recursive: true });
    writeFileSync(join(root, 'inner', 'f.sql'), 'select 1');
    chmodSync(root, 0o000);

    const run = scan(snippet(), root);
    chmodSync(root, 0o755); // restore so the fixture can be removed

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('FAIL find exited 1\n');
    expect(run.stderr).toContain('Permission denied');
  });

  it('fails when no temporary file can be created, instead of scanning nothing', () => {
    const root = join(fixtures, 'clean-root');
    mkdirSync(root, { recursive: true });

    const run = scan(snippet(), root, join(fixtures, 'no-such-tmpdir'));

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('FAIL could not create a temporary file for the scan\n');
    expect(run.stderr).toContain('mktemp');
  });
});

// ── The sensitive-path scans P29 left open ────────────────────────────────────
//
// P29's report listed the whole-filesystem secret checks as still running the old
// `find ... 2>/dev/null | head -N` shape, and the same shape turned out to cover the
// entrypoint CR count, the source-map listing and the "deliberately absent" tool
// probes: every check whose clean answer is *no output* read an operation that never
// ran as an operation that found nothing.
//
// The two halves are the same split as above. The host half drives the real script
// through the stub and answers each scan individually, so a failure recorded for one
// check is provably that check's — the other scans are answered normally. The
// container half executes the production `PATH_SCAN` snippet for real as /bin/sh
// against task-owned fixtures.

/** Clean-answer messages, one per affected check: all thirteen must be present on a good run. */
const CLEAN_MESSAGES = [
  'no .env anywhere in the image',
  'no .localdata / .localdate path in the image',
  'no panel.db baked into the image',
  'no .git directory in /app',
  'no test suite in the image',
  '/entrypoint.sh contains no CR bytes',
  'no source map in the client output',
  'no compiler in the runtime stage',
  'git is not installed',
  'tmux is not installed',
  'rg is not installed',
  'jq is not installed',
  'claude is not installed',
];

/** Lines the sensitive-path checks print, whichever way they went. */
const sensitiveLines = (text: string): string[] =>
  text
    .replace(/\x1b\[[0-9]*m/g, '')
    .split('\n')
    .filter((l) =>
      /no \.env anywhere|no \.localdata|no panel\.db|no \.git directory|no test suite|CR byte|no source map|no compiler|is not installed|a \.env file|a local data|a database file|\.git is in|test code is|source map shipped|compiler is present|is installed, but|did not run to completion/.test(
        l,
      ),
    );

describe('the sensitive-path checks, run end to end against a stub docker', () => {
  it('records all thirteen as clean only when every scan reports it ran', () => {
    const run = runVerifier('ok');

    expect(run.status, run.all).toBe(0);
    for (const message of CLEAN_MESSAGES) expect(run.stdout, run.all).toContain(message);
    expect(run.stderr).not.toContain('did not run to completion');
  });

  it('fails the .env check on a matching finding while the other scans still pass', () => {
    const run = runVerifier('ok', { env: 'found:/app/.env' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('a .env file is in the image: /app/.env');
    // Not a scan failure, and not somebody else's failure either.
    expect(run.all).not.toContain('the .env did not run to completion');
    expect(run.stdout).toContain('no panel.db baked into the image');
    expect(run.stdout).toContain('no .git directory in /app');
    expect(run.stdout).toContain('no source map in the client output');
  });

  it('fails only the .env check when the .env scan itself cannot run', () => {
    const run = runVerifier('ok', { env: 'fail:find exited 3' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('the .env scan did not run to completion: find exited 3');
    // The scan error must never be reported as a finding, nor as a clean scan.
    expect(run.all).not.toContain('a .env file is in the image');
    expect(run.all).not.toContain('no .env anywhere in the image');
    // Selective: every other scan was answered normally and still passed.
    expect(run.stdout).toContain('no panel.db baked into the image');
    expect(run.stdout).toContain('no .localdata / .localdate path in the image');
    expect(run.stdout).toContain('no .git directory in /app');
    expect(run.stdout).toContain('no test suite in the image');
  });

  it('fails every sensitive check when docker cannot run a container at all', () => {
    const run = runVerifier('docker-fail');

    expect(run.status).toBe(1);
    for (const message of CLEAN_MESSAGES) {
      expect(run.all, `clean message leaked: ${message}`).not.toContain(message);
    }
    const failures = sensitiveLines(run.stderr).filter((l) => !l.includes('/app permission scan'));
    expect(failures).toHaveLength(13);
    for (const line of failures) {
      expect(line, line).toContain('did not run to completion: docker run produced no scan status (exit 125)');
    }
  });

  it('rejects a status line it cannot believe', () => {
    const run = runVerifier('ok', { db: 'garbage' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('the panel.db scan did not run to completion: unrecognisable scan status: not a status line');
    expect(run.all).not.toContain('no panel.db baked into the image');
  });

  it('records a container-side processing failure as a scan error, never as a clean scan', () => {
    // The other end of the wiring: what the *real host parser* makes of the FAIL
    // line the container now answers with when a post-find command fails. The
    // verdict has to reach the operator as "did not run", and the clean message
    // for that check must not appear anywhere in the output.
    const run = runVerifier('ok', { sourcemap: 'fail:head exited 9 while listing matches' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain(
      'the source-map scan did not run to completion: head exited 9 while listing matches',
    );
    expect(run.all).not.toContain('no source map in the client output');
    // Selective: the other twelve sensitive checks were answered normally.
    expect(run.stdout).toContain('no .env anywhere in the image');
    expect(run.stdout).toContain('no panel.db baked into the image');
  });

  it('rejects an OK that disagrees with the container exit status', () => {
    const run = runVerifier('ok', { db: 'ok-exit3' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('the panel.db scan did not run to completion: scan reported success but the container exited 3');
    expect(run.all).not.toContain('no panel.db baked into the image');
  });

  it('rejects an empty scan output that docker reported as success', () => {
    const run = runVerifier('ok', { db: 'silent' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('the panel.db scan did not run to completion: docker run produced no scan status (exit 0)');
    expect(run.all).not.toContain('no panel.db baked into the image');
  });

  it('rejects a count the paths do not support, in both directions', () => {
    const withPaths = runVerifier('ok', { db: 'zero-paths' });
    expect(withPaths.status).toBe(1);
    expect(withPaths.stderr).toContain('scan reported 0 offenders but also reported paths');
    expect(withPaths.all).not.toContain('no panel.db baked into the image');

    const withoutPaths = runVerifier('ok', { db: 'ok-nopaths' });
    expect(withoutPaths.status).toBe(1);
    expect(withoutPaths.stderr).toContain('scan reported 1 offenders but reported no paths');
    expect(withoutPaths.all).not.toContain('no panel.db baked into the image');

    const notANumber = runVerifier('ok', { db: 'badcount' });
    expect(notANumber.status).toBe(1);
    expect(notANumber.stderr).toContain("scan status carried a non-numeric offender count: 'abc'");
    expect(notANumber.all).not.toContain('no panel.db baked into the image');
  });

  it('says how many matches there were when it can only show twenty', () => {
    const run = runVerifier('ok', { db: 'many:25' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('a database file is in the image — 25 matches, first 20 shown:');
    expect(run.stderr).not.toContain('did not run to completion');
    // Exactly 20 paths travel with the count.
    const paths = run.stderr
      .replace(/\x1b\[[0-9]*m/g, '')
      .split('\n')
      .filter((l) => l.includes('/app/found-'));
    expect(paths).toHaveLength(20);
  });

  it('treats a missing required root as a scan that did not run, not as nothing found', () => {
    const run = runVerifier('ok', { git: 'fail:/app is not present in the image' });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('the .git scan did not run to completion: /app is not present in the image');
    expect(run.all).not.toContain('no .git directory in /app');
    // The other scans, which do not need /app, are unaffected.
    expect(run.stdout).toContain('no .env anywhere in the image');
  });

  it('handles the entrypoint CR-byte scan as a finding or as a failure, never as silence', () => {
    const found = runVerifier('ok', { crbytes: 'found:/entrypoint.sh' });
    expect(found.status).toBe(1);
    expect(found.stderr).toContain("/entrypoint.sh contains 1 CR byte(s) — it will fail with 'no such file or directory'");

    const broken = runVerifier('ok', { crbytes: 'fail:cannot read /entrypoint.sh' });
    expect(broken.status).toBe(1);
    expect(broken.stderr).toContain('the /entrypoint.sh CR-byte scan did not run to completion: cannot read /entrypoint.sh');
    expect(broken.all).not.toContain('contains no CR bytes');
  });

  it('handles the source-map listing as a finding or as a failure', () => {
    const found = runVerifier('ok', { sourcemap: 'found:/app/dist/client/assets/app.js.map' });
    expect(found.status).toBe(1);
    expect(found.stderr).toContain('a source map shipped in the image: /app/dist/client/assets/app.js.map');
    expect(found.all).not.toContain('no source map in the client output');

    const missing = runVerifier('ok', { sourcemap: 'fail:/app/dist/client/assets is not present in the image' });
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain('the source-map scan did not run to completion: /app/dist/client/assets is not present in the image');
    expect(missing.all).not.toContain('no source map in the client output');
  });

  it('handles the tool and compiler presence probes as findings or as failures', () => {
    const installed = runVerifier('ok', { 'tool:git': 'found:/usr/bin/git' });
    expect(installed.status).toBe(1);
    expect(installed.stderr).toContain('git is installed, but no phase before Phase 3 needs it: /usr/bin/git');
    // The other four probes ran normally and still found nothing.
    expect(installed.stdout).toContain('rg is not installed');
    expect(installed.stdout).toContain('tmux is not installed');
    expect(installed.stdout).toContain('jq is not installed');
    expect(installed.stdout).toContain('claude is not installed');
    expect(installed.stdout).toContain('no compiler in the runtime stage');

    const compiler = runVerifier('ok', { compiler: 'found:/usr/bin/g++' });
    expect(compiler.status).toBe(1);
    expect(compiler.stderr).toContain('a C/C++ compiler is present in the runtime stage: /usr/bin/g++');
    expect(compiler.stdout).toContain('git is not installed');

    const brokenProbe = runVerifier('ok', { 'tool:git': 'fail:the presence probe exited 42' });
    expect(brokenProbe.status).toBe(1);
    expect(brokenProbe.stderr).toContain('the git presence scan did not run to completion: the presence probe exited 42');
    expect(brokenProbe.all).not.toContain('git is not installed');
    expect(brokenProbe.stdout).toContain('rg is not installed');
  });
});

describe('the sensitive-path container scan, executed for real as /bin/sh', () => {
  /** The snippet the script actually passed, captured from the stub during a clean run. */
  function snippet(): string {
    const captured = runVerifier('ok').pathscan;
    expect(captured, 'the script never handed a sensitive-path scan to the container').toContain(
      'p30-absent-sentinel',
    );
    expect(captured).toContain('-xdev');
    return captured;
  }

  interface Run {
    status: number | null;
    stdout: string;
    stderr: string;
  }

  /** Run the captured production snippet the way the container would: `sh -c <it> scan …`. */
  function pathScan(
    text: string,
    name: string,
    limit: number,
    operand: string,
    opts: { path?: string; tmp?: string; isolate?: boolean; extraEnv?: Record<string, string> } = {},
  ): Run {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.extraEnv ?? {}) };
    // `isolate` makes opts.path the whole PATH, so a probe's answer cannot come
    // from a compiler or tool the host happens to have installed.
    if (opts.path) env.PATH = opts.isolate ? opts.path : `${opts.path}:${process.env.PATH ?? ''}`;
    if (opts.tmp) env.TMPDIR = opts.tmp;
    const run = spawnSync('/bin/sh', ['-c', text, 'scan', name, String(limit), operand], {
      encoding: 'utf-8',
      env,
    });
    return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  }

  const lines = (out: string): string[] => (out === '' ? [] : out.replace(/\n$/, '').split('\n'));

  /**
   * A `find` that rewrites the scan's leading root (`/` or `/app`) to a task-owned
   * fixture before running the *real* find. The production expression, its device
   * boundary and its exclusions are therefore executed unchanged — only the tree
   * they walk is the test's — and setting P30_FIND_FAIL makes the scan itself fail.
   */
  function findShim(fail: boolean): string {
    const realFind = spawnSync('bash', ['-c', 'command -v find'], { encoding: 'utf-8' }).stdout.trim();
    expect(realFind).not.toBe('');
    const dir = join(fixtures, `shim-${fail ? 'fail' : 'ok'}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'find'),
      `#!/bin/sh
if [ -n "\${P30_FIND_FAIL:-}" ]; then
  printf 'find: injected scan failure\n' >&2
  exit 3
fi
root=\${P30_FIND_ROOT:?}
for a in "$@"; do
  shift
  case "$a" in
    /|/app) set -- "$@" "$root" ;;
    *)      set -- "$@" "$a" ;;
  esac
done
exec ${realFind} "$@"
`,
    );
    chmodSync(join(dir, 'find'), 0o755);
    return dir;
  }

  it('reports a clean whole-filesystem scan as OK 0', () => {
    const root = join(fixtures, 'clean-tree');
    mkdirSync(join(root, 'dist'), { recursive: true });
    writeFileSync(join(root, 'dist', 'server.sql'), 'select 1');
    writeFileSync(join(root, '.env.example'), 'SAFE=1');

    const run = pathScan(snippet(), 'env', 20, '/', {
      path: findShim(false),
      extraEnv: { P30_FIND_ROOT: root },
    });

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('OK 0\n');
    expect(run.stderr).toBe('');
  });

  it('fails the .env check on a synthetic .env, and still excludes .env.example', () => {
    const root = join(fixtures, 'leaky-tree');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.env'), 'SYNTHETIC=1');
    writeFileSync(join(root, '.env.example'), 'SAFE=1');

    const run = pathScan(snippet(), 'env', 20, '/', {
      path: findShim(false),
      extraEnv: { P30_FIND_ROOT: root },
    });

    expect(run.status, run.stderr).toBe(0);
    expect(lines(run.stdout)).toEqual(['OK 1', join(root, '.env')]);
  });

  it('completes a 25-match scan and shows only twenty paths', () => {
    const root = join(fixtures, 'many-trees');
    mkdirSync(root, { recursive: true });
    for (let i = 1; i <= 25; i++) writeFileSync(join(root, `.env.${String(i).padStart(2, '0')}`), 'x=1');

    const run = pathScan(snippet(), 'env', 20, '/', {
      path: findShim(false),
      extraEnv: { P30_FIND_ROOT: root },
    });

    expect(run.status, run.stderr).toBe(0);
    const out = lines(run.stdout);
    expect(out[0]).toBe('OK 25');
    expect(out).toHaveLength(21); // status line + exactly 20 paths
    expect(new Set(out.slice(1)).size).toBe(20);
  });

  it('reports a find that could not run as a failure, with its own reason', () => {
    const root = join(fixtures, 'any-tree');
    mkdirSync(root, { recursive: true });

    const run = pathScan(snippet(), 'env', 20, '/', {
      path: findShim(true),
      extraEnv: { P30_FIND_ROOT: root, P30_FIND_FAIL: '1' },
    });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('FAIL find exited 3\n');
    expect(run.stderr).toContain('injected scan failure');
  });

  it.skipIf(existsSync('/app'))('treats a missing /app as a scan that did not run', () => {
    const run = pathScan(snippet(), 'git', 5, '/app');

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('FAIL /app is not present in the image\n');
  });

  it('treats a missing source-map directory as a scan that did not run, not an empty listing', () => {
    const run = pathScan(snippet(), 'sourcemap', 20, join(fixtures, 'no-assets'));

    expect(run.status).toBe(1);
    expect(run.stdout).toBe(`FAIL ${join(fixtures, 'no-assets')} is not present in the image\n`);
  });

  it('reports a source-map-free assets directory as OK 0', () => {
    const dir = join(fixtures, 'assets-clean');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index-abc123.js'), 'x');
    writeFileSync(join(dir, 'index-abc123.css'), 'x');

    const run = pathScan(snippet(), 'sourcemap', 20, dir);

    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe('OK 0\n');
  });

  it('finds .map files without picking up hidden names, as the old glob did not', () => {
    const dir = join(fixtures, 'assets-maps');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'index-abc.js.map'), '{}');
    writeFileSync(join(dir, 'index-abc.css.map'), '{}');
    writeFileSync(join(dir, 'vendor.js.map'), '{}');
    writeFileSync(join(dir, '.hidden.js.map'), '{}'); // `*` does not match a leading dot

    const run = pathScan(snippet(), 'sourcemap', 20, dir);

    expect(run.status, run.stderr).toBe(0);
    const out = lines(run.stdout);
    expect(out[0]).toBe('OK 3');
    expect(out).toHaveLength(4);
    expect(out).not.toContain(join(dir, '.hidden.js.map'));
  });

  it('truncates a 25-map listing at twenty paths without losing the count', () => {
    const dir = join(fixtures, 'assets-many-maps');
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 25; i++) writeFileSync(join(dir, `chunk-${String(i).padStart(2, '0')}.js.map`), '{}');

    const run = pathScan(snippet(), 'sourcemap', 20, dir);

    expect(run.status, run.stderr).toBe(0);
    const out = lines(run.stdout);
    expect(out[0]).toBe('OK 25');
    expect(out).toHaveLength(21);
  });

  it('counts CR bytes only when the entrypoint could actually be read', () => {
    const lf = join(fixtures, 'entrypoint-lf.sh');
    writeFileSync(lf, '#!/bin/sh\nset -e\nexit 0\n');
    const crlf = join(fixtures, 'entrypoint-crlf.sh');
    writeFileSync(crlf, '#!/bin/sh\r\nset -e\r\nexit 0\r\n');

    const clean = pathScan(snippet(), 'crbytes', 1, lf);
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toBe('OK 0\n');

    const dirty = pathScan(snippet(), 'crbytes', 1, crlf);
    expect(dirty.status, dirty.stderr).toBe(0);
    expect(lines(dirty.stdout)).toEqual(['OK 3', crlf]);

    const missing = pathScan(snippet(), 'crbytes', 1, join(fixtures, 'absent-entrypoint.sh'));
    expect(missing.status).toBe(1);
    expect(missing.stdout).toBe(`FAIL cannot read ${join(fixtures, 'absent-entrypoint.sh')}\n`);
    expect(missing.stderr).toContain('No such file');
  });

  it('separates a tool that is absent from a probe that could not run', () => {
    const bin = join(fixtures, 'bin-present');
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, 'p30-fake-tool'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'p30-fake-tool'), 0o755);

    const absent = pathScan(snippet(), 'tool', 5, 'p30-tool-that-does-not-exist', { path: bin });
    expect(absent.status, absent.stderr).toBe(0);
    expect(absent.stdout).toBe('OK 0\n');

    const present = pathScan(snippet(), 'tool', 5, 'p30-fake-tool', { path: bin });
    expect(present.status, present.stderr).toBe(0);
    expect(lines(present.stdout)).toEqual(['OK 1', join(bin, 'p30-fake-tool')]);
  });

  it('separates an absent compiler from one that is there', () => {
    // The scan measures `command -v` against PATH, so the "absent" half needs a PATH
    // with the scan's own utilities but no compiler — a host that happens to have g++
    // installed would otherwise make the clean answer untestable.
    const bin = join(fixtures, 'bin-compiler');
    mkdirSync(bin, { recursive: true });
    for (const tool of ['mktemp', 'rm', 'find', 'tr', 'wc', 'head']) {
      const real = spawnSync('bash', ['-c', `command -v ${tool}`], { encoding: 'utf-8' }).stdout.trim();
      expect(real, tool).not.toBe('');
      symlinkSync(real, join(bin, tool));
    }

    const absent = pathScan(snippet(), 'compiler', 5, '', { path: bin, isolate: true });
    expect(absent.status).toBe(0);
    expect(absent.stderr, 'a utility the scan needs is missing from the isolated PATH').toBe('');
    expect(absent.stdout).toBe('OK 0\n');

    writeFileSync(join(bin, 'g++'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(bin, 'g++'), 0o755);

    const present = pathScan(snippet(), 'compiler', 5, '', { path: bin, isolate: true });
    expect(present.status, present.stderr).toBe(0);
    expect(lines(present.stdout)).toEqual(['OK 1', join(bin, 'g++')]);
  });

  it('fails when no temporary file can be created, instead of scanning nothing', () => {
    const dir = join(fixtures, 'assets-for-tmp');
    mkdirSync(dir, { recursive: true });

    const run = pathScan(snippet(), 'sourcemap', 20, dir, { tmp: join(fixtures, 'no-such-tmpdir') });

    expect(run.status).toBe(1);
    expect(run.stdout).toBe('FAIL could not create a temporary file for the scan\n');
    expect(run.stderr).toContain('mktemp');
  });

  it('leaves no temporary file behind after a scan', () => {
    const dir = join(fixtures, 'assets-tmpcheck');
    mkdirSync(dir, { recursive: true });
    const tmp = join(fixtures, 'tmp-scan');
    mkdirSync(tmp, { recursive: true });

    pathScan(snippet(), 'sourcemap', 20, dir, { tmp });

    expect(readdirSync(tmp)).toEqual([]);
  });
});

// ── P31: the processing commands *after* find ────────────────────────────────
//
// P30 made `find`'s own exit status readable, but everything the scan then did
// with find's output was still executed for its output alone. Two failures were
// demonstrated against the exact P30 snippet on an empty synthetic source-map
// directory, and the host parser recorded both as a clean scan:
//
//   • a `head` that exits 9, everything else normal → stdout `OK 0`, exit 0
//   • a `wc` that prints `0` and exits 9            → stdout `OK 0`, exit 0
//
// The first ran after the `OK` line with its status discarded; the second was
// swallowed by `$( wc -l < file | tr -d ... )`, and a command substitution
// reports only its *last* command's status. Neither is a claim that any real
// image contains a secret: these are injected failures in a shim, and each test
// proves the shim ran before asserting what the scan made of it.
//
// The controls carry as much weight as the failures. The same scan with no shim,
// and the same scan with a shim that behaves, both have to stay clean — or a
// broken harness would satisfy these assertions for the wrong reason — and the
// genuine finding and more-than-the-limit cases have to stay findings, or the
// fix could have bought its "cannot read as clean" by reading everything as a
// failure.
describe('the processing commands after find, executed for real as /bin/sh', () => {
  let shimSeq = 0;

  /**
   * A directory holding exactly one replacement utility. The shim appends a line
   * to `marker` before doing anything else, so "the shim ran" is evidence rather
   * than an assumption. The directory is *prepended* to PATH rather than used in
   * isolation, so every other command the scan needs still resolves to the real
   * thing — a failure recorded here is the shim's and nothing else's.
   */
  function shim(utility: string, body: string): { dir: string; marker: string } {
    const id = `p31-${utility}-${shimSeq++}`;
    const dir = join(fixtures, id);
    const marker = join(fixtures, `marker-${id}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(marker, '');
    writeFileSync(join(dir, utility), `#!/bin/sh\nprintf 'ran\\n' >> "$P31_MARKER"\n${body}`);
    chmodSync(join(dir, utility), 0o755);
    return { dir, marker };
  }

  /** How many times the shim actually executed. */
  const ran = (marker: string): number =>
    readFileSync(marker, 'utf-8')
      .split('\n')
      .filter((line) => line !== '').length;

  const lines = (out: string): string[] => (out === '' ? [] : out.replace(/\n$/, '').split('\n'));

  /** A task-owned TMPDIR, so the scan's own temp file lands somewhere we own and can inspect. */
  function ownedTmp(id: string): string {
    const tmp = join(fixtures, `p31-tmp-${id}`);
    mkdirSync(tmp, { recursive: true });
    return tmp;
  }

  /** The snippet the script actually passed, captured from the stub during a clean run. */
  function pathSnippet(): string {
    const captured = runVerifier('ok').pathscan;
    expect(captured, 'the script never handed a sensitive-path scan to the container').toContain(
      'p30-absent-sentinel',
    );
    return captured;
  }

  function permissionSnippet(): string {
    const captured = runVerifier('ok').scan;
    expect(captured, 'the script never handed a permission scan to the container').toContain('-perm -004');
    return captured;
  }

  /** Run a captured snippet the way the container would: `sh -c <it> scan <args…>`. */
  function runSnippet(
    text: string,
    args: string[],
    opts: { path?: string; tmp?: string; extraEnv?: Record<string, string> } = {},
  ): { status: number | null; stdout: string; stderr: string } {
    const env: NodeJS.ProcessEnv = { ...process.env, ...(opts.extraEnv ?? {}) };
    if (opts.tmp) env.TMPDIR = opts.tmp;
    if (opts.path) env.PATH = `${opts.path}:${process.env.PATH ?? ''}`;
    const run = spawnSync('/bin/sh', ['-c', text, 'scan', ...args], { encoding: 'utf-8', env });
    return { status: run.status, stdout: run.stdout ?? '', stderr: run.stderr ?? '' };
  }

  describe('the source-map scan — the scan both defects were demonstrated against', () => {
    /** An empty synthetic assets directory: a genuine clean answer for this scan. */
    function emptyAssets(): string {
      const dir = join(fixtures, 'p31-empty-assets');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index-abc123.js'), 'x'); // not a `.map`: the glob finds nothing
      return dir;
    }

    it('control: with no shim the same scan is genuinely clean', () => {
      const tmp = ownedTmp('assets-clean');
      const run = runSnippet(pathSnippet(), ['sourcemap', '20', emptyAssets()], { tmp });

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe('OK 0\n');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('control: a head that behaves still reports the empty listing as clean', () => {
      // The identical harness with a faithful shim. Without this, an extra
      // directory on PATH — or a shim that breaks something else the scan
      // needs — would produce the same FAIL and the test would still pass.
      const realHead = spawnSync('bash', ['-c', 'command -v head'], { encoding: 'utf-8' }).stdout.trim();
      expect(realHead, 'no head to delegate to').not.toBe('');
      const { dir, marker } = shim('head', `exec ${realHead} "$@"\n`);
      const tmp = ownedTmp('assets-faithful-head');
      const run = runSnippet(pathSnippet(), ['sourcemap', '20', emptyAssets()], {
        path: dir,
        tmp,
        extraEnv: { P31_MARKER: marker },
      });

      expect(ran(marker)).toBe(1);
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe('OK 0\n');
    });

    it('defect 1: a head that exits 9 is a scan error, not the clean scan P30 reported', () => {
      const { dir, marker } = shim('head', "printf 'p31: injected head failure\\n' >&2\nexit 9\n");
      const tmp = ownedTmp('assets-head-fail');
      const run = runSnippet(pathSnippet(), ['sourcemap', '20', emptyAssets()], {
        path: dir,
        tmp,
        extraEnv: { P31_MARKER: marker },
      });

      expect(ran(marker), 'the shim never ran, so this proves nothing about it').toBe(1);
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(1);
      expect(run.stdout).toBe('FAIL head exited 9 while listing matches\n');
      expect(run.stderr).toContain('injected head failure');
      // No verdict of any kind is printed: `OK` must never appear.
      expect(run.stdout).not.toContain('OK ');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('defect 2: a wc that prints 0 and exits 9 is a scan error, not a count of zero', () => {
      const { dir, marker } = shim('wc', "printf '0\\n'\nexit 9\n");
      const tmp = ownedTmp('assets-wc-fail');
      const run = runSnippet(pathSnippet(), ['sourcemap', '20', emptyAssets()], {
        path: dir,
        tmp,
        extraEnv: { P31_MARKER: marker },
      });

      expect(ran(marker), 'the shim never ran, so this proves nothing about it').toBe(1);
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(1);
      expect(run.stdout).toBe('FAIL wc exited 9 while counting matches\n');
      expect(run.stdout).not.toContain('OK ');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('rejects a count that is not a number rather than printing it as one', () => {
      // The contradictory-status half: `wc` answers, but the answer is not a
      // number, so it cannot be believed as a count either way round.
      const { dir, marker } = shim('wc', "printf 'abc\\n'\nexit 0\n");
      const tmp = ownedTmp('assets-wc-nonnumeric');
      const run = runSnippet(pathSnippet(), ['sourcemap', '20', emptyAssets()], {
        path: dir,
        tmp,
        extraEnv: { P31_MARKER: marker },
      });

      expect(ran(marker)).toBe(1);
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(1);
      expect(run.stdout).toBe('FAIL the count was not a number: abc\n');
      expect(run.stdout).not.toContain('OK ');
    });

    it('control: a real source map is still a finding, and twenty-five still truncate', () => {
      const one = join(fixtures, 'p31-assets-one');
      mkdirSync(one, { recursive: true });
      writeFileSync(join(one, 'app.js.map'), '{}');

      const found = runSnippet(pathSnippet(), ['sourcemap', '20', one], { tmp: ownedTmp('assets-one') });
      expect(found.status, found.stderr).toBe(0);
      expect(lines(found.stdout)).toEqual(['OK 1', join(one, 'app.js.map')]);

      const many = join(fixtures, 'p31-assets-many');
      mkdirSync(many, { recursive: true });
      for (let i = 0; i < 25; i++) writeFileSync(join(many, `chunk-${String(i).padStart(2, '0')}.js.map`), '{}');

      const run = runSnippet(pathSnippet(), ['sourcemap', '20', many], { tmp: ownedTmp('assets-many') });
      expect(run.status, run.stderr).toBe(0);
      const out = lines(run.stdout);
      expect(out[0]).toBe('OK 25');
      expect(out).toHaveLength(21); // status line + exactly 20 paths
    });
  });

  describe('the permission scan — the same count/head shape, P29', () => {
    /** A synthetic tree with nothing unreadable in it: a genuine clean answer. */
    function cleanRoot(): string {
      const root = join(fixtures, 'p31-perm-clean');
      mkdirSync(join(root, 'dist'), { recursive: true });
      writeFileSync(join(root, 'dist', 'server.sql'), 'select 1');
      return root;
    }

    it('control: with no shim the permission scan is genuinely clean', () => {
      const tmp = ownedTmp('perm-clean');
      const run = runSnippet(permissionSnippet(), [cleanRoot()], { tmp });

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toBe('OK 0\n');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('defect 1 (analogous): a head that exits 9 fails the permission scan', () => {
      const { dir, marker } = shim('head', "printf 'p31: injected head failure\\n' >&2\nexit 9\n");
      const tmp = ownedTmp('perm-head-fail');
      const run = runSnippet(permissionSnippet(), [cleanRoot()], {
        path: dir,
        tmp,
        extraEnv: { P31_MARKER: marker },
      });

      expect(ran(marker), 'the shim never ran, so this proves nothing about it').toBe(1);
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(1);
      expect(run.stdout).toBe('FAIL head exited 9 while listing offenders\n');
      expect(run.stderr).toContain('injected head failure');
      expect(run.stdout).not.toContain('OK ');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('defect 2 (analogous): a wc that prints 0 and exits 9 fails the permission scan', () => {
      const { dir, marker } = shim('wc', "printf '0\\n'\nexit 9\n");
      const tmp = ownedTmp('perm-wc-fail');
      const run = runSnippet(permissionSnippet(), [cleanRoot()], {
        path: dir,
        tmp,
        extraEnv: { P31_MARKER: marker },
      });

      expect(ran(marker), 'the shim never ran, so this proves nothing about it').toBe(1);
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(1);
      expect(run.stdout).toBe('FAIL wc exited 9 while counting offenders\n');
      expect(run.stdout).not.toContain('OK ');
      expect(readdirSync(tmp)).toEqual([]);
    });

    it('control: an offender is still a finding, and twenty-five still truncate', () => {
      const root = join(fixtures, 'p31-perm-offender');
      mkdirSync(root, { recursive: true });
      const bad = join(root, '001_users.sql');
      writeFileSync(bad, 'select 1');
      chmodSync(bad, 0o600); // owner-readable only: the other-read bit is what is checked

      const found = runSnippet(permissionSnippet(), [root], { tmp: ownedTmp('perm-one') });
      expect(found.status, found.stderr).toBe(0);
      expect(lines(found.stdout)).toEqual(['OK 1', bad]);

      const many = join(fixtures, 'p31-perm-many');
      mkdirSync(many, { recursive: true });
      for (let i = 0; i < 25; i++) {
        const path = join(many, `unreadable-${String(i).padStart(2, '0')}.sql`);
        writeFileSync(path, 'select 1');
        chmodSync(path, 0o600);
      }

      const run = runSnippet(permissionSnippet(), [many], { tmp: ownedTmp('perm-many') });
      expect(run.status, run.stderr).toBe(0);
      const out = lines(run.stdout);
      expect(out[0]).toBe('OK 25');
      expect(out).toHaveLength(21);
    });
  });
});
