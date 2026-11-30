import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
 * scan is answered with, which is the variable under test.
 */
const STUB_DOCKER = `#!/bin/sh
mode=\${P29_STUB_MODE:-ok}
log=\${P29_STUB_LOG:?}
scan=\${P29_STUB_SCAN:?}

c=''
prev=''
is_scan=0
for a in "$@"; do
  if [ "$prev" = "-c" ]; then c=$a; fi
  if [ "$a" = "10001:10001" ]; then is_scan=1; fi
  prev=$a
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
}

/**
 * Run the real `scripts/verify-image.sh` with the stub first on PATH.
 *
 * PATH is rebuilt rather than prefixed so a docker installed anywhere else cannot be
 * reached: the stub directory leads, and the resolved path is asserted before any run
 * is believed.
 */
function runVerifier(mode: string): Verifier {
  const docker = join(stubDir, 'docker');
  writeFileSync(docker, STUB_DOCKER);
  chmodSync(docker, 0o755);

  const log = join(fixtures, `log-${mode}`);
  const scan = join(fixtures, `scan-${mode}`);
  writeFileSync(log, '');
  writeFileSync(scan, '');

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: `${stubDir}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
    P29_STUB_MODE: mode,
    P29_STUB_LOG: log,
    P29_STUB_SCAN: scan,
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
  };
}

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
  function scan(snippet: string, root: string, tmp?: string): { status: number | null; stdout: string; stderr: string } {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (tmp !== undefined) env.TMPDIR = tmp;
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
