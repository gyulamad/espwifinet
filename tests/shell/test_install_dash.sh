#!/usr/bin/env bash
#
# tests/shell/test_install_dash.sh - Task #252 test suite for install.php
#
# Evidence standard of this suite (the #249 pattern, adapted to the
# dashboard's own setup.php flow):
#   - parser lint: php -l on the installer
#   - bootstrap pin: a docroot holding ONLY install.php serves the step-1
#     source form (GitHub branch default develop + zip upload + destination
#     folder default espdash), CSRF-carrying
#   - E2E pins: the FULL flow over a real php -S server - zip upload of the
#     repository package, the dashboard subtree extracted into espdash/,
#     config.php NOT created (the app's own setup.php owns that step), the
#     done page naming espdash/setup.php, and the installer GONE (self-delete)
#   - contract pins: only-works-on-first-run (404 after success; the lock
#     file + refusal gate when the unlink is refused), config.php in the
#     destination is NEVER clobbered (and the done page then says the
#     dashboard is already configured), error pages carry details + the
#     restart link, the zip-slip guard, the junk-entry filtering, the
#     no-dashboard-in-package refusal, and both accepted package shapes
#     (repository-wrapped and dashboard-flat)
#   - the GitHub source route is pinned for the bad-reference error (and
#     skipped honestly when the sandbox has no outbound connectivity)
#   - the removal pin: install-dash.sh is gone from the tree
#
# Usage:  tests/shell/test_install_dash.sh
# Env:    PHP (default php)  CURL (default curl)
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
PHP=${PHP:-php}
CURL=${CURL:-curl}
INSTALLER="$ROOT/install.php"

# The installer is a PHP file: without any php runtime every pin below would
# fail for the wrong reason. Skip honestly, exactly like run_tests.sh's
# #144 php gate skips ("php checks skipped (no php)") - the PHP= env var
# or PATH decides which runtime this suite uses.
if ! command -v "$PHP" >/dev/null 2>&1; then
    echo "install.php suite skipped (no php on PATH; set PHP=... to run it)"
    exit 0
fi

SANDBOX=$(mktemp -d "${TMPDIR:-/tmp}/espdash-install-tests.XXXXXX")
PASS=0
FAIL=0
FAILED_NAMES=""
SRV_PID=""

cleanup() {
    [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null
    rm -rf "$SANDBOX"
    return 0
}
trap cleanup EXIT

# --- tiny TAP-ish framework (same shape as the other tests/shell suites) -----

ok()   { PASS=$((PASS + 1)); printf 'ok %d - %s\n' "$PASS" "$1"; }
notok(){ FAIL=$((FAIL + 1)); FAILED_NAMES="$FAILED_NAMES
  - $1"; printf 'not ok - %s\n' "$1"; }

assert_eq()        { if [ "$2" = "$3" ]; then ok "$1"; else notok "$1 (got: '$2' want: '$3')"; fi; }
assert_contains()  { if [[ "$2" == *"$3"* ]]; then ok "$1"; else notok "$1 (missing: '$3')"; fi; }
assert_absent()    { if [[ "$2" == *"$3"* ]]; then notok "$1 (unexpected: '$3')"; else ok "$1"; fi; }
assert_file()      { if [ -f "$2" ]; then ok "$1"; else notok "$1 (file missing: $2)"; fi; }
assert_no_file()   { if [ -e "$2" ]; then notok "$1 (unexpectedly present: $2)"; else ok "$1"; fi; }

# --- helpers ------------------------------------------------------------------

# One server, many install roots: the docroot is the sandbox parent and every
# test group lives in its own subdirectory (install.php resolves __DIR__, so
# each group installs into ITS directory).
PORT=""
BASE=""
start_server() {
    # A fresh port per run (a stale server from an earlier run must never
    # answer for THIS sandbox), and the readiness probe fetches a file the
    # sandbox actually holds - a bare / can 200 from anything.
    PORT=$((20000 + RANDOM % 20000))
    printf 'probe-%s\n' "$PORT" > "$SANDBOX/probe.txt"
    BASE_CHECK="http://127.0.0.1:$PORT/probe.txt"
    "$PHP" -S "127.0.0.1:$PORT" -t "$SANDBOX" >/dev/null 2>&1 &
    SRV_PID=$!
    for _ in $(seq 1 40); do
        if "$CURL" -s -f "$BASE_CHECK" 2>/dev/null | grep -q "probe-$PORT"; then break; fi
        sleep 0.25
    done
    if ! "$CURL" -s -f "$BASE_CHECK" 2>/dev/null | grep -q "probe-$PORT"; then
        echo "server did not start" >&2
        exit 1
    fi
    BASE="http://127.0.0.1:$PORT"
}

COOKIES="$SANDBOX/cookies.jar"

# GETs a group's installer page and echoes the body.
get_page() {  # GROUP
    "$CURL" -s -b "$COOKIES" -c "$COOKIES" -w '\n__HTTP__%{http_code}' "$BASE/$1/install.php"
}

# Extracts the CSRF token from a page body.
csrf_of() { printf '%s' "$1" | grep -o 'name="csrf" value="[^"]*"' | head -1 | sed 's/.*value="//;s/"//'; }

# Extracts the trailing HTTP status marker.
status_of() { printf '%s' "$1" | grep -o '__HTTP__[0-9]*$' | sed 's/__HTTP__//'; }

body_of() { printf '%s' "$1" | sed 's/__HTTP__[0-9]*$//'; }

# Builds a repository-shaped fixture zip from the tracked files (the real
# git-archive package: php/espdash/ among the repo root entries).
build_repo_zip() {  # TARGET.zip [PREFIX_DIR]
    local target=$1 prefix=$2
    (cd "$ROOT" && git archive --format=zip HEAD) > "$target.orig.zip"
    "$PHP" -r '
        $zip = new ZipArchive();
        $zip->open($argv[1]);
        $out = new ZipArchive();
        $out->open($argv[2], ZipArchive::CREATE | ZipArchive::OVERWRITE);
        $prefix = $argv[3];
        for ($i = 0; $i < $zip->numFiles; $i++) {
            $name = $zip->getNameIndex($i);
            $content = $zip->getFromIndex($i);
            if ($content === false) continue;
            $out->addFromString($prefix === "" ? $name : $prefix . "/" . $name, $content);
        }
        $out->close(); $zip->close();
    ' "$target.orig.zip" "$target" "$prefix"
    rm -f "$target.orig.zip"
}

# Builds a dashboard-shaped fixture zip (the php/espdash folder zipped by
# itself, no wrapper): S5 does this inline from the repository zip.

# ==========================================================================
# S0. the removal: install-dash.sh is gone from the tree
# ==========================================================================

assert_no_file "S0 install-dash.sh is removed" "$ROOT/install-dash.sh"

# ==========================================================================
# S1. lint + bootstrap: only install.php on the host
# ==========================================================================

"$PHP" -l "$INSTALLER" >/dev/null 2>&1
assert_eq "S1 php -l install.php" "$?" "0"

G1="$SANDBOX/g1"; mkdir -p "$G1"
cp "$INSTALLER" "$G1/install.php"
start_server

PAGE=$(get_page g1)
assert_eq "S1 step1 renders with HTTP 200" "$(status_of "$PAGE")" "200"
BODY=$(body_of "$PAGE")
assert_contains "S1 step1 shows the source form" "$BODY" "step 1 of 1"
assert_contains "S1 github default branch is develop" "$BODY" 'id="ref" value="develop"'
assert_contains "S1 destination folder defaults to espdash" "$BODY" 'id="folder" value="espdash"'
assert_contains "S1 offers the zip upload" "$BODY" 'type="file" name="zip"'
assert_contains "S1 form carries a CSRF token" "$BODY" 'name="csrf" value="'

# ==========================================================================
# S2. the zip upload route, end to end (repository-wrapped package)
# ==========================================================================

FIXZIP="$SANDBOX/fixture-repo.zip"
build_repo_zip "$FIXZIP" "espwifinet-develop"

PAGE=$(get_page g1)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$FIXZIP" "$BASE/g1/install.php")
assert_contains "S2 the install completes" "$RESP" "Install complete"
assert_contains "S2 the extraction report counts files" "$RESP" "extracted into"
assert_contains "S2 the done page hands over to setup.php" "$RESP" "espdash/setup.php"
assert_file "S2 index.php extracted into espdash/" "$G1/espdash/index.php"
assert_file "S2 setup.php extracted" "$G1/espdash/setup.php"
assert_file "S2 app.php extracted" "$G1/espdash/app.php"
assert_file "S2 config.example.php extracted" "$G1/espdash/config.example.php"
assert_file "S2 lib extracted" "$G1/espdash/lib/Relay.php"
assert_no_file "S2 no config.php created (setup.php owns that step)" "$G1/espdash/config.php"
assert_no_file "S2 no wrapper directory left behind" "$G1/espwifinet-develop"
assert_no_file "S2 no repo files outside the dashboard" "$G1/flash-node.sh"
assert_no_file "S2 the relay source did not leak into the web folder" "$G1/espdash/../nodejs"
assert_no_file "S2 the installer deleted itself" "$G1/install.php"

# ==========================================================================
# S3. only-works-on-first-run: 404 after the self-delete
# ==========================================================================

CODE=$("$CURL" -s -o /dev/null -w '%{http_code}' "$BASE/g1/install.php")
assert_eq "S3 install.php answers 404 after the install" "$CODE" "404"

# ==========================================================================
# S4. the refused-unlink contract: lock file + refusal gate
# ==========================================================================

G4="$SANDBOX/g4"; mkdir -p "$G4"
cp "$INSTALLER" "$G4/install.php"
touch "$G4/install.lock"
CODE=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -o "$SANDBOX/g4.out" -w '%{http_code}' "$BASE/g4/install.php")
assert_eq "S4 the gate answers 200 with the refusal" "$CODE" "200"
assert_contains "S4 the gate says already installed" "$(cat "$SANDBOX/g4.out")" "Already installed"
assert_contains "S4 the gate asks for the leftover file to be deleted" "$(cat "$SANDBOX/g4.out")" "delete it"

# ==========================================================================
# S5. the dashboard-shaped zip (no wrapper) installs too
# ==========================================================================

G5="$SANDBOX/g5"; mkdir -p "$G5"
cp "$INSTALLER" "$G5/install.php"
build_repo_zip "$SANDBOX/repo-raw.zip" ""
"$PHP" -r '
    $src = new ZipArchive();
    $src->open($argv[2]);
    $out = new ZipArchive();
    $out->open($argv[1], ZipArchive::CREATE | ZipArchive::OVERWRITE);
    for ($i = 0; $i < $src->numFiles; $i++) {
        $name = $src->getNameIndex($i);
        $content = $src->getFromIndex($i);
        if ($content === false) continue;
        if (strpos($name, "php/espdash/") === 0) $out->addFromString(substr($name, strlen("php/espdash/")), $content);
    }
    $out->close(); $src->close();
' "$SANDBOX/fixture-flat.zip" "$SANDBOX/repo-raw.zip"
rm -f "$SANDBOX/repo-raw.zip"
PAGE=$(get_page g5)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$SANDBOX/fixture-flat.zip" "$BASE/g5/install.php")
assert_contains "S5 the flat dashboard zip installs" "$RESP" "Install complete"
assert_file "S5 index.php landed in the destination" "$G5/espdash/index.php"
assert_file "S5 setup.php landed in the destination" "$G5/espdash/setup.php"

# ==========================================================================
# S6. config.php in the destination is never clobbered
# ==========================================================================

G6="$SANDBOX/g6"; mkdir -p "$G6"
cp "$INSTALLER" "$G6/install.php"
mkdir -p "$G6/espdash"
cat > "$G6/espdash/config.php" <<'CFG'
<?php
return ['relay_url' => 'http://127.0.0.1:8080', 'relay_key' => 'kept-key-12345678', 'users' => ['admin' => 'kept-hash'], 'session_name' => 'espdash'];
CFG
BEFORE=$("$PHP" -r 'echo sha1_file($argv[1]);' "$G6/espdash/config.php")
PAGE=$(get_page g6)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$FIXZIP" "$BASE/g6/install.php")
assert_contains "S6 the install onto a configured folder completes" "$RESP" "Install complete"
assert_contains "S6 the done page says the config was kept" "$RESP" "already configured"
assert_contains "S6 the done page points at the dashboard login" "$RESP" "espdash/index.php"
AFTER=$("$PHP" -r 'echo sha1_file($argv[1]);' "$G6/espdash/config.php")
assert_eq "S6 config.php untouched by the install" "$AFTER" "$BEFORE"
assert_file "S6 the app files were still extracted around it" "$G6/espdash/index.php"

# ==========================================================================
# S7. the error contract: bad upload shows details + restart
# ==========================================================================

G7="$SANDBOX/g7"; mkdir -p "$G7"
cp "$INSTALLER" "$G7/install.php"
printf 'this is definitely not a zip archive\n' > "$SANDBOX/notazip.txt"
PAGE=$(get_page g7)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$SANDBOX/notazip.txt" "$BASE/g7/install.php")
assert_contains "S7 the error page names the step" "$RESP" "Install - error"
assert_contains "S7 the error shows the details" "$RESP" "not a readable zip archive"
assert_contains "S7 the error offers the restart" "$RESP" "Restart the install process"
PAGE=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -d "csrf=$CSRF" -d "step=restart" "$BASE/g7/install.php")
assert_contains "S7 restarting reaches step 1 again" "$PAGE" "step 1 of 1"

# ==========================================================================
# S8. the zip-slip guard
# ==========================================================================

G8="$SANDBOX/g8"; mkdir -p "$G8"
cp "$INSTALLER" "$G8/install.php"
"$PHP" -r '
$zip = new ZipArchive();
$zip->open($argv[1], ZipArchive::CREATE | ZipArchive::OVERWRITE);
$zip->addFromString("espwifinet-develop/php/espdash/index.php", "<?php // app\n");
$zip->addFromString("espwifinet-develop/php/espdash/../../escaped.txt", "pwned");
$zip->close();
' "$SANDBOX/slip.zip"
PAGE=$(get_page g8)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$SANDBOX/slip.zip" "$BASE/g8/install.php")
assert_contains "S8 the zip-slip entry is refused" "$RESP" "escapes the install folder"
assert_no_file "S8 nothing escaped the docroot" "$SANDBOX/escaped.txt"
assert_file "S8 the installer survived the abort" "$G8/install.php"

# ==========================================================================
# S9. a package without the dashboard is refused with a friendly error
# ==========================================================================

G9="$SANDBOX/g9"; mkdir -p "$G9"
cp "$INSTALLER" "$G9/install.php"
"$PHP" -r '
$zip = new ZipArchive();
$zip->open($argv[1], ZipArchive::CREATE | ZipArchive::OVERWRITE);
$zip->addFromString("espwifinet-develop/README.md", "no dashboard here\n");
$zip->addFromString("espwifinet-develop/flash-node.sh", "#!/bin/sh\n");
$zip->close();
' "$SANDBOX/nodash.zip"
PAGE=$(get_page g9)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$SANDBOX/nodash.zip" "$BASE/g9/install.php")
assert_contains "S9 the no-dashboard package is refused" "$RESP" "does not contain the dashboard"
assert_contains "S9 the refusal offers the restart" "$RESP" "Restart the install process"
assert_no_file "S9 nothing was extracted" "$G9/espdash"

# ==========================================================================
# S10. junk entries some zip writers carry are not extracted
# ==========================================================================

G10="$SANDBOX/g10"; mkdir -p "$G10"
cp "$INSTALLER" "$G10/install.php"
"$PHP" -r '
$zip = new ZipArchive();
$zip->open($argv[1], ZipArchive::CREATE | ZipArchive::OVERWRITE);
$zip->addFromString("espwifinet-develop/php/espdash/index.php", "<?php // app\n");
$zip->addFromString("espwifinet-develop/__MACOSX/php/espdash/index.php.zipicns", "junk\n");
$zip->addFromString("espwifinet-develop/php/espdash/.DS_Store", "junk\n");
$zip->close();
' "$SANDBOX/junk.zip"
PAGE=$(get_page g10)
CSRF=$(csrf_of "$PAGE")
RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -F "csrf=$CSRF" -F "step=source" -F "folder=espdash" -F "mode=upload" -F "zip=@$SANDBOX/junk.zip" "$BASE/g10/install.php")
assert_contains "S10 the junk-carrying zip installs" "$RESP" "Install complete"
assert_file "S10 the real file extracted" "$G10/espdash/index.php"
assert_no_file "S10 no __MACOSX entry extracted" "$G10/espdash/../__MACOSX"
assert_no_file "S10 no .DS_Store extracted" "$G10/espdash/.DS_Store"

# ==========================================================================
# S11. the GitHub route: the bad-reference error (needs outbound network)
# ==========================================================================

NET=$("$CURL" -s --max-time 8 -o /dev/null -w '%{http_code}' "https://codeload.github.com/gyulamad/espwifinet/zip/refs/heads/develop" 2>/dev/null)
if [ "$NET" = "200" ]; then
    G11="$SANDBOX/g11"; mkdir -p "$G11"
    cp "$INSTALLER" "$G11/install.php"
    PAGE=$(get_page g11)
    CSRF=$(csrf_of "$PAGE")
    RESP=$("$CURL" -s -b "$COOKIES" -c "$COOKIES" -d "csrf=$CSRF" -d "step=source" -d "folder=espdash" -d "mode=github" -d "ref=this-branch-does-not-exist-9x" --max-time 60 "$BASE/g11/install.php")
    assert_contains "S11 a bad GitHub ref shows the friendly error" "$RESP" "HTTP 404"
    assert_contains "S11 the bad-ref error offers the restart" "$RESP" "Restart the install process"
    assert_no_file "S11 nothing extracted on a failed fetch" "$G11/espdash"
else
    ok "S11 skipped: no outbound connectivity to codeload.github.com (HTTP $NET)"
fi

# ==========================================================================
# S12. the installed dashboard actually boots: the installer's output works
# ==========================================================================

# g1 holds a COMPLETE install (the repository-wrapped upload flow). Boot the
# dashboard folder the way the operator would and pin the initial setup page -
# the installer's output is not a file pile, it is the working hand-off point.
# (No config.php exists, so setup.php must serve its form.)
G1PORT=$((25000 + RANDOM % 20000))
"$PHP" -S "127.0.0.1:$G1PORT" -t "$G1" >/dev/null 2>&1 &
APP_PID=$!
APP=""
for _ in $(seq 1 40); do
    APP=$("$CURL" -s "http://127.0.0.1:$G1PORT/espdash/setup.php" 2>/dev/null)
    [[ "$APP" == *'name="relay_url"'* ]] && break
    sleep 0.25
done
kill $APP_PID 2>/dev/null
assert_contains "S12 the installed dashboard serves its setup form" "$APP" 'name="relay_url"'
assert_contains "S12 the setup page carries the login fields" "$APP" 'name="username"'
assert_absent "S12 no raw PHP error leaked into the page" "$APP" "Fatal error"

# ==========================================================================
# Summary
# ==========================================================================

printf '\n# result: %d passed, %d failed\n' "$PASS" "$FAIL"
if [ "$FAIL" -gt 0 ]; then
    printf '# failed pins:%s\n' "$FAILED_NAMES"
    exit 1
fi
exit 0
