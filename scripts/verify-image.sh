#!/usr/bin/env bash
#
# Checks a *built* image, not the files that went into it.
#
# Everything here could in principle be read off .dockerignore and the Dockerfile, and
# that is exactly why it is not: a .dockerignore pattern that stops matching is silent,
# a COPY that widens is silent, and a line-ending change that breaks the entrypoint
# names a missing file rather than a formatting problem. The only trustworthy answer
# comes from the image itself.
#
#   usage: scripts/verify-image.sh [image-tag]     (default cc-panel:local)
#
# Exits non-zero on the first failure, with the finding on stderr.

set -uo pipefail

IMAGE="${1:-cc-panel:local}"
FAILURES=0

pass() { printf '  \033[32mPASS\033[0m  %s\n' "$1"; }
fail() {
  printf '  \033[31mFAIL\033[0m  %s\n' "$1" >&2
  FAILURES=$((FAILURES + 1))
}

# One shell inside the image. Every check below runs against that filesystem rather
# than against the build context.
in_image() {
  docker run --rm --entrypoint sh "$IMAGE" -c "$1"
}

printf 'Verifying image %s\n\n' "$IMAGE"

docker image inspect "$IMAGE" >/dev/null 2>&1 || {
  echo "FATAL: no such image: $IMAGE (build it with: docker build -t $IMAGE .)" >&2
  exit 2
}

# ── Sensitive paths, scanned so that a scan which could not run cannot pass ───
#
# Every check in this section answers "is <forbidden thing> in the image?", and
# every one of them used to be written as `find ... 2>/dev/null | head -N` whose
# empty stdout was read as "nothing is there". A pipeline reports its *last*
# command's status, so a `find` that could not run at all — no /app, no permission
# to descend, no container — produced nothing, head exited 0, and the absence of
# evidence was recorded as evidence of absence. P29 fixed that for the /app
# permission scan; this is the same fix for the scans P29 listed as still open.
#
# So each scan answers with a status line the host must read before it believes
# anything, and the three outcomes stay distinct: the scan ran and found nothing,
# the scan ran and found matches, the scan did not run. A missing, unparsable or
# contradictory status line is the third case, never the first.
#
# The container half, handed to `sh -c` inside the image (POSIX sh — the image's
# /bin/sh is dash). stdout carries exactly one status line first:
#
#   OK <total>   the scan completed; up to <limit> matched paths follow it
#   FAIL <why>   the scan itself failed; nothing after it is a verdict
#
# `find` writes into a container-owned temp file rather than into a pipe, which is
# what makes its own exit status readable (a `find | head` pipeline would report
# head's) and what stops `head` from cutting find off with SIGPIPE after <limit>
# lines — the truncation happens after find has finished, on the file. stderr is
# deliberately not discarded: the reason a scan failed is the message find printed.
#
# Finding `find` was only half of it. Everything *after* find — counting the
# temp file, normalising the count, listing the first <limit> lines — was still
# run for its output alone, and a command that produced the expected bytes and
# then failed was indistinguishable from one that worked: `wc -l | tr` reports
# only `tr`'s status, and `head` ran after the `OK` line with its status thrown
# away. So each of those commands is now checked on its own, and the `OK`
# verdict is not written until everything that produced it has succeeded. The
# three outcomes stay as they were: ran and found nothing, ran and found
# matches, did not run.
#
# `scan <name> <limit> <operand>` — one case per check, each carrying that check's
# original root, expression, exclusions and device boundary verbatim.
PATH_SCAN=$(cat <<'SCAN'
set -u
name=${1:-}
limit=${2:-20}
operand=${3:-}
rc=0
total=''
raw=''
list=''

# Which status this shell uses for "not on PATH" — dash answers 127 and bash 1,
# so it is measured here rather than assumed: guessing either way would turn an
# absence into a failure or a failed probe into an absence. The sentinel name
# cannot be on any PATH.
command -v p30-absent-sentinel >/dev/null 2>&1
not_found=$?

if ! tmp=$(mktemp); then
  printf 'FAIL could not create a temporary file for the scan\n'
  exit 1
fi
trap 'rm -f "$tmp"' 0 1 2 3 15

# A rooted scan: the root has to be there, and find has to finish. "The root is
# missing" and "find could not descend" are both failures to scan, never an empty
# result — /app and /entrypoint.sh are required, not optional finds.
rooted() {
  r=$1; shift
  if [ ! -e "$r" ]; then
    printf 'FAIL %s is not present in the image\n' "$r"
    exit 1
  fi
  find "$r" "$@" > "$tmp"
  rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'FAIL find exited %s\n' "$rc"
    exit 1
  fi
}

# Turn wc's raw answer into a count the host can believe, or fail the scan.
#
# The old shape was `total=$(wc -l < "$tmp" | tr -d '[:space:]')`, and a command
# substitution reports only the *last* command's status — so a `wc` that printed
# `0` and exited 9 still left `total=0`, and the scan printed `OK 0` and exited 0.
# The host had nothing to reject: this was P30's second demonstrated defect.
# Each stage is now run and checked on its own, and the answer has to be a plain
# number before it is used as one — a count that is not a number is a scan that
# did not run, never a count of zero.
#
#   take_count <wc's raw output>    sets `total`, or prints FAIL and exits
take_count() {
  total=$(printf '%s' "$1" | tr -d '[:space:]')
  rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'FAIL tr exited %s while normalising the count\n' "$rc"
    exit 1
  fi
  case "$total" in
    ''|*[!0-9]*)
      printf 'FAIL the count was not a number: %s\n' "$total"
      exit 1
      ;;
  esac
}

case "$name" in
  env)
    rooted / -xdev -name '.env' -o -xdev -name '.env.*' ! -name '.env.example'
    ;;
  localdata)
    rooted / -xdev \( -name '.localdata' -o -name '.localdate' \)
    ;;
  db)
    rooted / -xdev -name 'panel.db*'
    ;;
  git)
    rooted /app -maxdepth 2 -name '.git'
    ;;
  tests)
    rooted /app -maxdepth 2 -name 'tests' -o -maxdepth 2 -name '*.test.js'
    ;;
  sourcemap)
    # The same selection `ls <dir>/*.map` made: entries directly in <dir> whose
    # name ends in `.map`, with a leading dot not matched — which is why the
    # glob's own test is used rather than a `-name '*.map'`. An unmatched glob
    # stays literal and matches nothing, so the directory is checked first: a
    # missing required root is a scan that did not run, not an empty listing.
    if [ ! -d "$operand" ]; then
      printf 'FAIL %s is not present in the image\n' "$operand"
      exit 1
    fi
    for f in "$operand"/*.map; do
      if [ -e "$f" ] || [ -L "$f" ]; then
        printf '%s\n' "$f"
      fi
    done > "$tmp"
    # A listing that could not be written leaves the temp file empty, and an
    # empty temp file counted as zero matches is a clean verdict — so the
    # loop's own status is the difference between "no source map" and "the
    # listing never happened".
    rc=$?
    if [ "$rc" -ne 0 ]; then
      printf 'FAIL listing %s failed with status %s\n' "$operand" "$rc"
      exit 1
    fi
    ;;
  crbytes)
    # `$( )` reports tr's own status, which the old `tr | wc -c` pipeline could
    # not: a missing or unreadable entrypoint made tr fail, wc counted the empty
    # input as 0, and "0 CR bytes" was recorded as a clean read.
    if ! cr=$(tr -cd '\r' < "$operand"); then
      printf 'FAIL cannot read %s\n' "$operand"
      exit 1
    fi
    # Same treatment for the count: `printf | wc -c | tr` could only ever report
    # `tr`. Note this count is *bytes* while the list below is exactly one path
    # however many CR bytes there are, so it is deliberately not a line count —
    # the host's consistency check only ever asks whether it is zero.
    raw=$(printf '%s' "$cr" | wc -c)
    rc=$?
    if [ "$rc" -ne 0 ]; then
      printf 'FAIL wc exited %s while counting CR bytes\n' "$rc"
      exit 1
    fi
    take_count "$raw"
    if [ "$total" -gt 0 ]; then
      if ! printf '%s\n' "$operand" > "$tmp"; then
        printf 'FAIL could not record the entrypoint path for the scan\n'
        exit 1
      fi
    fi
    ;;
  tool)
    command -v "$operand" > "$tmp"
    rc=$?
    ;;
  compiler)
    command -v g++ > "$tmp" || command -v cc > "$tmp"
    rc=$?
    ;;
  *)
    printf 'FAIL unknown scan %s\n' "$name"
    exit 1
    ;;
esac

# `tool` and `compiler` are absence checks: they are the two scans whose clean
# answer is a non-zero exit. `not_found` is that shell's own "not on PATH"
# status; anything else means the probe itself failed, which is not an absence.
# P31 inspected these two again and left them as they are: in the image's dash a
# failed output redirection answers 2 while a genuine absence answers 127, so the
# two are already separate, and the sentinel above makes the absence side
# shell-specific rather than guessed. What is *not* covered, and is not claimed
# to be: a probe that returned exactly this shell's "not on PATH" status for some
# other reason would read as an absence.
case "$name" in
  tool|compiler)
    if [ "$rc" -ne 0 ] && [ "$rc" -ne "$not_found" ]; then
      printf 'FAIL the presence probe exited %s\n' "$rc"
      exit 1
    fi
    ;;
esac

# The count and the listing. Both used to run for their output alone —
# `total=$(wc -l < "$tmp" | tr -d ...)` took only `tr`'s status, and `head`
# printed after `OK` with its status discarded — so a `wc` or `head` that failed
# still produced `OK 0` and exit 0. Now every stage is checked and the verdict is
# written last, so no operation whose failure could be hidden comes after a
# success the host has already accepted.
if [ -z "$total" ]; then
  raw=$(wc -l < "$tmp")
  rc=$?
  if [ "$rc" -ne 0 ]; then
    printf 'FAIL wc exited %s while counting matches\n' "$rc"
    exit 1
  fi
  take_count "$raw"
fi

# The listing is built before the verdict, not after it, and it is bounded by
# `limit` lines so holding it costs nothing. stderr still passes straight
# through: a head that could not run says why, and the host records that reason.
list=$(head -n "$limit" "$tmp")
rc=$?
if [ "$rc" -ne 0 ]; then
  printf 'FAIL head exited %s while listing matches\n' "$rc"
  exit 1
fi

printf 'OK %s\n' "$total" || exit 1
if [ -n "$list" ]; then
  printf '%s\n' "$list"
fi
exit 0
SCAN
)

# The shared host half of a container scan: 0 = ran clean, 1 = ran and found
# matches, 2 = did not run. Takes the container's stdout and its exit status and
# sets scan_total, scan_paths and scan_error.
#
# This is P29's permission-scan parsing, moved out unchanged — same messages, same
# outcomes — so the permission check and the sensitive-path checks cannot drift
# apart: an empty answer, a `FAIL` status line, a status line that cannot be
# believed, an `OK` that disagrees with the container's own exit status, and a
# count that the paths do not support are all "did not run", never "ran clean".
parse_scan_status() {
  scan_total=''
  scan_paths=''
  scan_error=''

  local out=$1 rc=$2 line rest

  if [ -z "$out" ]; then
    scan_error="docker run produced no scan status (exit $rc)"
    return 2
  fi

  line=${out%%$'\n'*}
  if [ "$line" = "$out" ]; then
    rest=''
  else
    rest=${out#*$'\n'}
  fi

  case "$line" in
    FAIL\ *)
      scan_error=${line#FAIL }
      return 2
      ;;
    OK\ *) ;;
    *)
      scan_error="unrecognisable scan status: $line"
      return 2
      ;;
  esac

  if [ "$rc" -ne 0 ]; then
    scan_error="scan reported success but the container exited $rc"
    return 2
  fi

  scan_total=${line#OK }
  case "$scan_total" in
    ''|*[!0-9]*)
      scan_error="scan status carried a non-numeric offender count: '$scan_total'"
      return 2
      ;;
  esac

  if [ "$scan_total" -eq 0 ]; then
    if [ -n "$rest" ]; then
      scan_error="scan reported 0 offenders but also reported paths"
      return 2
    fi
    return 0
  fi

  if [ -z "$rest" ]; then
    scan_error="scan reported $scan_total offenders but reported no paths"
    return 2
  fi

  scan_paths=$rest
  return 1
}

# Run one sensitive-path scan as root, the way every other check here runs, and
# hand back parse_scan_status's verdict.   $1 name   $2 limit   $3 operand
file_scan() {
  local out='' rc=0
  out="$(docker run --rm --entrypoint sh "$IMAGE" -c "$PATH_SCAN" scan "$1" "$2" "$3")" || rc=$?
  parse_scan_status "$out" "$rc"
}

# Record one sensitive-path check's outcome.
#   $1 name   $2 limit   $3 operand   $4 clean message
#   $5 finding message (paths are appended)   $6 scan label for the error line
sensitive_scan() {
  local name=$1 limit=$2 operand=$3 clean=$4 found=$5 label=$6 status=0
  file_scan "$name" "$limit" "$operand" || status=$?
  case "$status" in
    0)
      pass "$clean"
      ;;
    1)
      if [ "$scan_total" -gt "$limit" ]; then
        fail "$found — $scan_total matches, first $limit shown: $scan_paths"
      else
        fail "$found: $scan_paths"
      fi
      ;;
    *)
      fail "the $label did not run to completion: $scan_error"
      ;;
  esac
}

# ── Nothing secret came along for the ride ────────────────────────────────────
#
# `find` over the whole filesystem, not a spot check of /app: a stray COPY, or a
# .dockerignore pattern that quietly stopped matching, can land these anywhere.
printf 'Secrets and local state\n'

sensitive_scan env 20 / \
  "no .env anywhere in the image" \
  "a .env file is in the image" \
  ".env scan"

sensitive_scan localdata 20 / \
  "no .localdata / .localdate path in the image" \
  "a local data directory is in the image" \
  "local-data scan"

sensitive_scan db 20 / \
  "no panel.db baked into the image" \
  "a database file is in the image" \
  "panel.db scan"

# The git history is the largest and worst of these: it carries every earlier version
# of every file, so a secret committed once and removed later is still in there.
sensitive_scan git 5 /app \
  "no .git directory in /app" \
  ".git is in the image" \
  ".git scan"

sensitive_scan tests 5 /app \
  "no test suite in the image" \
  "test code is in the image" \
  "test-code scan"

# ── The entrypoint is executable, and is LF ───────────────────────────────────
#
# A CRLF entrypoint dies as `exec /entrypoint.sh: no such file or directory`, which
# names the file it just found and reads like a missing-file problem. .gitattributes
# pins the endings; this is the check that the pin held all the way into the image.
printf '\nEntrypoint\n'

cr_status=0
file_scan crbytes 1 /entrypoint.sh || cr_status=$?
case "$cr_status" in
  0)
    pass "/entrypoint.sh contains no CR bytes"
    ;;
  1)
    fail "/entrypoint.sh contains $scan_total CR byte(s) — it will fail with 'no such file or directory'"
    ;;
  *)
    fail "the /entrypoint.sh CR-byte scan did not run to completion: $scan_error"
    ;;
esac

if in_image "test -x /entrypoint.sh"; then
  pass "/entrypoint.sh is executable"
else
  fail "/entrypoint.sh is not executable"
fi

shebang="$(in_image "head -c 9 /entrypoint.sh")"
if [ "$shebang" = "#!/bin/sh" ]; then
  pass "/entrypoint.sh starts with #!/bin/sh"
else
  fail "/entrypoint.sh has an unexpected shebang: $shebang"
fi

# ── What the container needs to do its job ────────────────────────────────────
printf '\nRuntime contents\n'

if in_image "command -v setpriv >/dev/null"; then
  pass "setpriv is present (the privilege drop depends on it)"
else
  fail "setpriv is missing — the entrypoint cannot drop privileges"
fi

if in_image "test -f /etc/ssl/certs/ca-certificates.crt"; then
  pass "a CA bundle is present (M1.7's outbound TLS needs one)"
else
  fail "no CA bundle — an outbound https request will fail unhelpfully"
fi

if in_image "getent passwd 10001 >/dev/null"; then
  pass "uid 10001 exists in /etc/passwd"
else
  fail "uid 10001 has no passwd entry"
fi

if in_image "test -f /app/dist/server/index.js"; then
  pass "the server entry point is at the path CMD names"
else
  fail "/app/dist/server/index.js is missing"
fi

# ── The uid the entrypoint drops to can actually read this tree ───────────────
#
# `COPY` carries the build-context file modes into the image, and Git records only
# "is executable" — so a checkout or archive extraction under a restrictive umask
# (umask 077) puts tracked files on disk as 0600. Those modes land root-owned in the
# image, the build succeeds, the container starts, and it dies with
# `EACCES ... dist/server/migrations/001_users.sql` the moment it reads a migration.
#
# Every other check here runs as root and would pass on that image, which is exactly
# why this one does not: the probe runs as the unprivileged uid instead.
#
# It also used to be the one check here whose *failure* was silent. The old probe was
# `find ... 2>/dev/null | head -20`, and a pipeline reports its last command's status —
# so a `find` that could not run at all (no /app, no find, no permission to descend)
# produced empty stdout, head exited 0, and the empty list was recorded as "every file
# under /app is readable". Silence was being read as success.
#
# So the container now answers with a status line the host must read before it believes
# anything, and the three outcomes stay distinct: the scan ran and found nothing, the
# scan ran and found offenders, the scan did not run. A missing, unparsable or
# contradictory status line is the third case, never the first.
#
# The scan half, handed to `sh -c` inside the image (POSIX sh — the image's /bin/sh is
# dash). stdout carries exactly one status line first:
#
#   OK <total>   the scan completed; up to 20 offending paths follow it
#   FAIL <why>   the scan itself failed; nothing after it is a verdict
#
# `find` writes into a container-owned temp file rather than into a pipe. That is what
# makes its own exit status readable (a `find | head` pipeline would report head's) and
# what stops `head` from cutting find off with SIGPIPE after 20 lines — the truncation
# happens after find has finished, on the file. stderr is deliberately not discarded:
# the reason a scan failed is the message find printed.
#
# Counting and listing that temp file had the same shape as the sensitive-path scans'
# and the same hole, so P31 gives them the same treatment: `$( ... | tr )` reports only
# the last command's status, and `head` used to run after the `OK` line with its status
# thrown away. Every stage is checked on its own and the verdict is written last.
PERMISSION_SCAN=$(cat <<'SCAN'
set -u
root=${1:-/app}
limit=20
total=''
raw=''
list=''

if ! tmp=$(mktemp); then
  printf 'FAIL could not create a temporary file for the scan\n'
  exit 1
fi
trap 'rm -f "$tmp"' 0 1 2 3 15

if [ ! -e "$root" ]; then
  printf 'FAIL %s is not present in the image\n' "$root"
  exit 1
fi

find "$root" \( -type f ! -perm -004 \) -o \( -type d ! -perm -001 \) > "$tmp"
rc=$?
if [ "$rc" -ne 0 ]; then
  printf 'FAIL find exited %s\n' "$rc"
  exit 1
fi

raw=$(wc -l < "$tmp")
rc=$?
if [ "$rc" -ne 0 ]; then
  printf 'FAIL wc exited %s while counting offenders\n' "$rc"
  exit 1
fi

total=$(printf '%s' "$raw" | tr -d '[:space:]')
rc=$?
if [ "$rc" -ne 0 ]; then
  printf 'FAIL tr exited %s while normalising the count\n' "$rc"
  exit 1
fi
case "$total" in
  ''|*[!0-9]*)
    printf 'FAIL the offender count was not a number: %s\n' "$total"
    exit 1
    ;;
esac

list=$(head -n "$limit" "$tmp")
rc=$?
if [ "$rc" -ne 0 ]; then
  printf 'FAIL head exited %s while listing offenders\n' "$rc"
  exit 1
fi

printf 'OK %s\n' "$total" || exit 1
if [ -n "$list" ]; then
  printf '%s\n' "$list"
fi
exit 0
SCAN
)

# The host half: 0 = ran clean, 1 = ran and found offenders, 2 = did not run.
# Exit status 2 covers a docker invocation that never produced a status line, a
# container that died mid-scan, and a status line this script cannot believe.
# The verdict comes from the shared parse_scan_status above, so this check and
# the sensitive-path checks interpret a container answer the same way.
permission_scan() {
  local out='' rc=0
  out="$(docker run --rm --user 10001:10001 --entrypoint sh "$IMAGE" -c \
    "$PERMISSION_SCAN" scan /app)" || rc=$?
  parse_scan_status "$out" "$rc"
}

# The status is captured through `||` rather than read straight after the call: the
# script itself runs under `set -uo pipefail` (no `-e`), but a non-zero return here must
# record a failure rather than terminate the script before it does.
scan_status=0
permission_scan || scan_status=$?
case "$scan_status" in
  0)
    pass "every file under /app is readable and every directory traversable by uid 10001"
    ;;
  1)
    if [ "$scan_total" -gt 20 ]; then
      fail "unreadable by uid 10001 (build-context modes were copied through): $scan_total offenders, first 20 shown: $scan_paths"
    else
      fail "unreadable by uid 10001 (build-context modes were copied through): $scan_total offender(s): $scan_paths"
    fi
    ;;
  *)
    fail "the /app permission scan did not run to completion: $scan_error"
    ;;
esac

# ── The client bundle, new in M2.1 ────────────────────────────────────────────
#
# The failure this catches is the worst kind this milestone can produce: an image that
# builds cleanly, starts cleanly, answers /healthz with 200, and serves the operator a
# page saying the interface was never built. Nothing in the server's own tests can see
# it, because they run against a fixture client directory on purpose.
if in_image "test -f /app/dist/client/index.html"; then
  pass "the client shell is at the path resolveClientDir() looks in"
else
  fail "/app/dist/client/index.html is missing — vite build did not run, or dist/client was not copied"
fi

# The sentinel must still be *in the file on disk*. Its absence means either that the
# substitution was baked in at build time — a per-installation secret in a layer anyone
# with the image can read — or that the file was produced by something other than this
# build, in which case its asset URLs are wrong for every prefix.
if in_image "grep -q __PANEL_BASE__ /app/dist/client/index.html"; then
  pass "the base-path sentinel is still in the shell on disk (substituted per boot, never baked)"
else
  fail "dist/client/index.html has no sentinel — the prefix may have been baked into the image"
fi

if in_image "test -d /app/dist/client/assets && test -n \"\$(ls -A /app/dist/client/assets)\""; then
  pass "the assets directory is non-empty"
else
  fail "/app/dist/client/assets is missing or empty — the page will load and render nothing"
fi

# Exactly one JS and one CSS asset are expected today (one entry, no code splitting), but
# the assertion is "at least one of each": pinning the count would fail the day a font or
# an image is added, which is not a defect.
for kind in js css; do
  if in_image "ls /app/dist/client/assets/*.$kind >/dev/null 2>&1"; then
    pass "at least one .$kind asset was emitted"
  else
    fail "no .$kind asset in /app/dist/client/assets"
  fi
done

# The OFL requires the licence to travel with the font software. `copy-assets` puts it
# there, after `vite build`, because emptyOutDir would otherwise delete it.
if in_image "test -f /app/dist/client/OFL-Vazirmatn.txt && test -f /app/dist/client/OFL-JetBrainsMono.txt"; then
  pass "the font licences shipped beside the fonts"
else
  fail "a font licence is missing from dist/client — the OFL requires it to be distributed"
fi

# No source map: it is a second copy of the client source in an image that also holds
# PANEL_MASTER_KEY, and nothing debugs this in production.
sensitive_scan sourcemap 20 /app/dist/client/assets \
  "no source map in the client output" \
  "a source map shipped in the image" \
  "source-map scan"

if in_image "test -f /app/node_modules/better-sqlite3/build/Release/better_sqlite3.node"; then
  pass "the better-sqlite3 native binary was carried forward by the prune"
else
  fail "better-sqlite3's compiled binary is not in the runtime stage"
fi

# The compiler must not be. It is the largest thing the builder installs and a
# toolchain inside a container that will later execute agent processes is a liability.
sensitive_scan compiler 5 "" \
  "no compiler in the runtime stage" \
  "a C/C++ compiler is present in the runtime stage" \
  "compiler-presence scan"

# Phase 3 and Phase 5 tools are deliberately absent. If one of these starts passing it
# means someone added it early — which is a decision, and should be a visible one.
printf '\nDeliberately absent until Phase 3 / Phase 5\n'
for tool in git tmux rg jq claude; do
  sensitive_scan tool 5 "$tool" \
    "$tool is not installed" \
    "$tool is installed, but no phase before Phase 3 needs it" \
    "$tool presence scan"
done

# ── Declared configuration ────────────────────────────────────────────────────
printf '\nImage configuration\n'

config="$(docker image inspect "$IMAGE" --format '{{json .Config}}')"
for expected in '"NODE_ENV=production"' '"PORT=8080"' '"PANEL_DATA_DIR=/data"' \
  '"PANEL_IN_CONTAINER=1"' '"HOME=/data/home"'; do
  if printf '%s' "$config" | grep -q -- "$expected"; then
    pass "ENV ${expected//\"/}"
  else
    fail "ENV ${expected//\"/} is not set on the image"
  fi
done

if printf '%s' "$config" | grep -q '"/entrypoint.sh"'; then
  pass "ENTRYPOINT is /entrypoint.sh"
else
  fail "ENTRYPOINT is not /entrypoint.sh — the privilege drop would be skipped"
fi

# No USER directive, on purpose: the container has to start as root to prepare a
# volume that does not exist until it starts. If this ever becomes `10001` the
# entrypoint's chown stops working and the first boot on a fresh volume fails.
user="$(docker image inspect "$IMAGE" --format '{{.Config.User}}')"
if [ -z "$user" ]; then
  pass "no USER directive (the entrypoint drops instead)"
else
  fail "image declares USER=$user; the entrypoint must own the drop"
fi

if printf '%s' "$config" | grep -q 'healthz'; then
  pass "a HEALTHCHECK on /healthz is declared"
else
  fail "no HEALTHCHECK on /healthz"
fi

printf '\n'
if [ "$FAILURES" -eq 0 ]; then
  printf 'All image checks passed.\n'
  exit 0
fi
printf '%d image check(s) failed.\n' "$FAILURES" >&2
exit 1
