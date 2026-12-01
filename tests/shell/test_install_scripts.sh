#!/usr/bin/env bash
#
# tests/shell/test_install_scripts.sh - Task #279 test suite for the combined
# installer: install.sh (relay AND dashboard on one machine - the task's
# primary flow) and the install-relay.sh closing pointer that names it.
#
# The two half-installers keep their own suites: tests/shell/test_install_dash.sh
# owns install-dash.sh + install.php (#277), the relay's npm/node unit + e2e
# suites own the relay itself. THIS suite pins the orchestration contracts on
# the REAL scripts in user space (the #249/#206 stub pattern: a sudo shim that
# execs, PATH surgery for the missing-tool legs, sandbox RELAY_DIR/DASH_DIR):
#   - lint + executability of all three shell installers
#   - the combined run: relay half then dashboard half in order, the NO_SYSTEMD
#     auto-set on a machine without systemctl, both halves' summaries on screen,
#     the installer URL the summary promises, exit 0
#   - the relay half failing stops the chain BEFORE the dashboard is touched
#   - the dashboard half failing keeps the relay's installed state and says so
#   - the relay's closing pointer names the combined route, the separate-server
#     route and the folder's own install.php (the #252/#277 reality)
#
# Usage:  tests/shell/test_install_scripts.sh
# Env:    PHP (default php; the dashboard half needs a php with the curl
#         extension on PATH - export NO_APT=1 is set for you in the legs)
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)

SANDBOX=$(mktemp -d "${TMPDIR:-/tmp}/espwifinet-install-combined.XXXXXX")
PASS=0
FAIL=0
FAILED_NAMES=""

cleanup() {
    rm -rf "$SANDBOX"
    return 0
}
trap cleanup EXIT

ok()   { PASS=$((PASS + 1)); printf 'ok %d - %s\n' "$PASS" "$1"; }
notok(){ FAIL=$((FAIL + 1)); FAILED_NAMES="$FAILED_NAMES
  - $1"; printf 'not ok - %s\n' "$1"; }

assert_eq()       { if [ "$2" = "$3" ]; then ok "$1"; else notok "$1 (got: '$2' want: '$3')"; fi; }
assert_contains() { if [[ "$2" == *"$3"* ]]; then ok "$1"; else notok "$1 (missing: '$3')"; fi; }
assert_absent()   { if [[ "$2" == *"$3"* ]]; then notok "$1 (unexpected: '$3')"; else ok "$1"; fi; }
assert_file()     { if [ -f "$2" ]; then ok "$1"; else notok "$1 (file missing: $2)"; fi; }

run_capture() { # OUTVAR EXITVAR script...
    local outvar=$1 exitvar=$2
    shift 2
    local out rc
    out=$("$@" 2>&1)
    rc=$?
    printf -v "$outvar" '%s' "$out"
    printf -v "$exitvar" '%d' "$rc"
    return 0
}

# A sudo shim that runs the command as the current user: the installers' sudo
# call sites stay REAL (the exact code a root run executes) while the suite
# stays user-space - the same shim the #279 install walk used on the VM.
make_sudo_shim() { # DIR
    mkdir -p "$1"
    printf '#!/usr/bin/env bash\nexec "$@"\n' > "$1/sudo"
    chmod +x "$1/sudo"
}

# A php shim for sandboxes where the static/php binary is not on PATH as php:
# the dashboard half needs a php with the curl extension (NO_APT=1 legs).
make_php_shim() { # DIR
    mkdir -p "$1"
    printf '#!/usr/bin/env bash\nexec "%s" "$@"\n' "$(command -v "$PHP_BIN")" > "$1/php"
    chmod +x "$1/php"
}

# A php shim is only useful when the PHP env value actually resolves.
have_php_bin() { command -v "$PHP_BIN" >/dev/null 2>&1; }

# A PATH directory that mirrors $PATH minus the given executable names: the
# failure legs must SEE the tool missing exactly like the real machine would.
make_path_without() { # DIR, names...
    local dir=$1; shift
    mkdir -p "$dir"
    local IFS=':'
    for d in $PATH; do
        [ -d "$d" ] || continue
        local f base skip
        for f in "$d"/*; do
            base=$(basename "$f" 2>/dev/null) || continue
            skip=0
            local n
            for n in "$@"; do [ "$base" = "$n" ] && skip=1; done
            [ "$skip" = 1 ] && continue
            [ -e "$dir/$base" ] || ln -s "$f" "$dir/$base" 2>/dev/null
        done
    done
}

# ==========================================================================
# S0. lint + executability
# ==========================================================================

for sh in install.sh install-relay.sh install-dash.sh; do
    bash -n "$ROOT/$sh"
    assert_eq "S0 bash -n $sh" "$?" "0"
    if [ -x "$ROOT/$sh" ]; then ok "S0 $sh is executable"; else notok "S0 $sh not executable"; fi
done

# Tool gates for the real-script legs: node/npm (the relay half installs the
# express dependency) and php with curl (the dashboard half's check). A leg
# whose tool is missing skips honestly - the same gate the other suites use.
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
    echo "combined-run legs skipped (no node/npm on PATH - the relay half cannot run its npm step)"
    PASS=$((PASS + 1))
    RUN_LEGS=0
else
    RUN_LEGS=1
fi
PHP_BIN="${PHP:-php}"
if ! command -v "$PHP_BIN" >/dev/null 2>&1; then
    echo "php legs note: no php on PATH - the dashboard half would refuse without NO_APT; the legs set NO_APT=1 and need the php shim only for the curl check"
fi

# ==========================================================================
# S1. the combined run: install.sh drives BOTH real halves in order
# ==========================================================================

if [ "$RUN_LEGS" = "1" ]; then
    W1="$SANDBOX/w1"
    mkdir -p "$W1/bin"
    make_sudo_shim "$W1/bin"
    if ! command -v php >/dev/null 2>&1 && have_php_bin; then
        make_php_shim "$W1/bin"
    fi
    # A PATH without systemctl pins the NO_SYSTEMD auto-set on ANY machine
    # (systemd boxes included): the mirror IS the whole PATH - appending the
    # original PATH would hand systemctl back through the tail (the first
    # draft's bug: the relay half then walked into the systemd branch and
    # died at the unit write instead of exercising the auto-set).
    make_path_without "$W1/nosystemd" systemctl
    W1PATH="$W1/bin:$W1/nosystemd"

    run_capture OUT RC env -i "PATH=$W1PATH" "HOME=$HOME" \
        RELAY_DIR="$W1/relay" DASH_DIR="$W1/www/espdash" DASH_USER="$(id -un)" NO_APT=1 \
        "$ROOT/install.sh"
    assert_eq "S1 exit code" "$RC" "0"
    assert_contains "S1 step 1 announces the relay" "$OUT" "install: step 1/2: the relay (nodejs)"
    assert_contains "S1 the NO_SYSTEMD auto-set is announced" "$OUT" "no systemctl on this machine - running the relay part with NO_SYSTEMD=1"
    assert_contains "S1 the relay keys are on screen (step 1 done)" "$OUT" "relayKey (PHP dashboard -> setup page)"
    assert_contains "S1 step 2 announces the dashboard" "$OUT" "install: step 2/2: the dashboard (php)"
    assert_contains "S1 the dashboard half ran its copy" "$OUT" "copying php/espdash to $W1/www/espdash"
    assert_contains "S1 the summary is printed" "$OUT" "install: done - relay and dashboard are installed on this machine"
    assert_contains "S1 the summary points at the installer URL" "$OUT" "/espdash/install.php"
    assert_contains "S1 the summary points at flash-node.sh" "$OUT" "./flash-node.sh"
    assert_file "S1 relay config.js written" "$W1/relay/config.js"
    assert_file "S1 dashboard app deployed" "$W1/www/espdash/index.php"
    assert_file "S1 the folder's own install.php deployed with it (#277)" "$W1/www/espdash/install.php"

    # S4. the relay's closing pointer (captured from the combined run):
    # names the combined route, the separate-server route and the folder's
    # own install.php - the three routes a fresh user can actually take.
    assert_contains "S4 the relay pointer names install.sh" "$OUT" "./install.sh installs the relay AND the"
    assert_contains "S4 the relay pointer names the separate-server route" "$OUT" "./install-dash.sh THERE"
    assert_contains "S4 the relay pointer names install.php" "$OUT" "install.php does the setup"

    # ==========================================================================
    # S2. the relay half failing stops the chain BEFORE the dashboard
    # ==========================================================================

    W2="$SANDBOX/w2"
    mkdir -p "$W2/bin"
    make_sudo_shim "$W2/bin"
    make_path_without "$W2/nonpm" npm
    run_capture OUT2 RC2 env -i "PATH=$W2/bin:$W2/nonpm" "HOME=$HOME" \
        RELAY_DIR="$W2/relay" DASH_DIR="$W2/www/espdash" DASH_USER="$(id -un)" NO_APT=1 \
        "$ROOT/install.sh"
    assert_eq "S2 exit code" "$RC2" "1"
    assert_contains "S2 the failure names the relay step" "$OUT2" "FAILED at the relay step"
    assert_contains "S2 the failure says the dashboard was not touched" "$OUT2" "the dashboard was not touched"
    if [ -e "$W2/www" ]; then notok "S2 the dashboard tree was not created"; else ok "S2 the dashboard tree was not created"; fi

    # ==========================================================================
    # S3. the dashboard half failing keeps the relay's installed state
    # ==========================================================================

    W3="$SANDBOX/w3"
    mkdir -p "$W3/bin"
    make_sudo_shim "$W3/bin"
    if ! command -v php >/dev/null 2>&1 && have_php_bin; then
        make_php_shim "$W3/bin"
    fi
    # The relay half must SUCCEED here (its state is the pin), so systemctl
    # stays stripped and the php shim (when needed) rides W3/bin.
    make_path_without "$W3/nosystemd" systemctl
    run_capture OUT3 RC3 env -i "PATH=$W3/bin:$W3/nosystemd" "HOME=$HOME" \
        RELAY_DIR="$W3/relay" DASH_DIR="$W3/www/espdash" DASH_USER="no-such-web-user-279" NO_APT=1 \
        "$ROOT/install.sh"
    assert_eq "S3 exit code" "$RC3" "1"
    assert_contains "S3 the failure names the dashboard step" "$OUT3" "FAILED at the dashboard step"
    assert_contains "S3 the failure says the relay IS installed" "$OUT3" "the relay IS installed"
    assert_file "S3 the relay state is kept" "$W3/relay/config.js"
else
    ok "S1-S3 combined-run legs skipped (no node/npm)"
fi

# ==========================================================================
# Summary
# ==========================================================================

echo ""
if [ "$FAIL" -eq 0 ]; then
    echo "ALL TESTS PASSED ($PASS passed)"
    exit 0
fi
echo "FAILED ($FAIL of $((PASS + FAIL))):"
printf '%s\n' "$FAILED_NAMES"
exit 1
