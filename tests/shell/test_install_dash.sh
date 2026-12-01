#!/usr/bin/env bash
#
# tests/shell/test_install_dash.sh - #277: the two portal installers are complements
#
# The report's line: install-dash.sh puts the portal files ON THE SERVER (copy
# php/espdash into the web root, modes, ownership, PHP + curl check) and the
# espdash folder's own install.php does the APP-LEVEL SETUP (relay address, relay
# key, first dashboard login) and disables itself once the setup is complete.
# Round 12 lost the script and reshaped install.php into a code-fetching root
# installer; this suite pins the restored division of labour. It drives the REAL
# script (the #206 stub pattern: stub sudo / apt-get / php where the scenario
# needs them) and the REAL installer page over a real php -S server:
#
#   install-dash.sh:
#     - bash -n clean (run_tests.sh runs the same check)
#     - the happy path: copies php/espdash - every php file INCLUDING install.php,
#       README.txt, lib/ and assets/ - with 644/755 regardless of the umask, skips
#       the web folder's own config.php, chowns the folder to the web user and
#       prints the first-run installer's URL (espdash/install.php)
#     - a re-run keeps an existing config.php byte-for-byte (the login is never
#       touched)
#     - without php on PATH: NO_APT=1 refuses naming the manual install; with a
#       stub apt-get the install runs and the script continues past the check
#     - from a directory that is not the repository root it refuses
#
#   install.php (in the espdash folder):
#     - fresh portal, no config.php: a 302 hand-off to setup.php - the ONE
#       credentials wizard - and the installer itself writes nothing (no
#       config.php, no codeload/zip code left: the file-placement role is the
#       script's)
#     - the wizard completes for real over the server (stub relay answering
#       /api/status with the key): config.php written, then install.php
#       DISABLES ITSELF - the file is gone, the next request 404s
#     - an already-configured portal: the installer says the portal is ready and
#       self-disables on that first request too
#     - a refused self-deletion leaves install.lock and the gate refuses every
#       later request (pinned through the lock the branch produces: a directory
#       that allows creating files but refuses unlinking cannot be arranged here
#       without privileges)
#     - a template config.php (CHANGE-ME values still in place): the hand-off
#       carries the reason and the wizard renders it
#     - no portal files around: the page names install-dash.sh and fetches
#       nothing
#
# Usage:  tests/shell/test_install_dash.sh
# Env:    PHP (default php)  CURL (default curl)
set -uo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
PHP=${PHP:-php}
CURL=${CURL:-curl}
DASH_SCRIPT="$ROOT/install-dash.sh"
INSTALLER_SRC="$ROOT/php/espdash/install.php"

SANDBOX=$(mktemp -d "${TMPDIR:-/tmp}/espdash-install-tests.XXXXXX")
PASS=0
FAIL=0
FAILED_NAMES=""
SRV_PID=""

cleanup() {
    [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null
    chmod -R u+w "$SANDBOX" 2>/dev/null   # the read-only group dirs must let go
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

PHPBIN=$(command -v "$PHP" 2>/dev/null || true)
PHPDIR=$(dirname "${PHPBIN:-/nonexistent}")
STUBBIN="$SANDBOX/stubbin"; mkdir -p "$STUBBIN"
# The sudo-only stub dir (A3/A4): a PATH where the script's sudo is the
# pass-through stub (the real one would ask for a password) and php does not
# exist at all - which is the state both scenarios start from.
SUDOBIN="$SANDBOX/sudobin"; mkdir -p "$SUDOBIN"
cat > "$SUDOBIN/sudo" <<'EOF'
#!/bin/sh
exec "$@"
EOF
chmod +x "$SUDOBIN/sudo"

# The stub apt-get (A4): "installs" php by dropping the module-list wrapper the
# script's post-install check resolves through this same PATH entry.
cat > "$SUDOBIN/apt-get" <<'EOF'
#!/bin/sh
cat > "$(dirname "$0")/php" <<'INNER'
#!/bin/sh
if [ "$1" = "-r" ]; then echo "8"; exit 0; fi
if [ "$1" = "-m" ]; then printf 'Core\ncurl\ndate\njson\n'; exit 0; fi
exit 0
INNER
chmod +x "$(dirname "$0")/php"
echo "stub-apt: installed $*"
exit 0
EOF
chmod +x "$SUDOBIN/apt-get"

# Copies the tracked portal source into a group directory (install.php
# resolves __DIR__, so every group installs into ITS directory).
portal_into() {  # GROUP_DIR
    mkdir -p "$1"
    cp -r "$ROOT/php/espdash/." "$1/"
}

PORT=""
BASE=""
ROUTER="$SANDBOX/router.php"
start_server() {
    PORT=$((20000 + RANDOM % 20000))
    printf 'probe-%s\n' "$PORT" > "$SANDBOX/probe.txt"
    # The router serves the sandbox statically and answers the stub relay's
    # /api/status (php -S alone would not map that path to an index.php).
    cat > "$ROUTER" <<'EOF'
<?php
$uri = $_SERVER['REQUEST_URI'] ?? '/';
if (preg_match('#^/(g\d+)/stub-relay/api/status(\?.*)?$#', $uri)) {
    header('Content-Type: application/json');
    if (($_SERVER['HTTP_X_API_KEY'] ?? '') !== 'test-relay-key-1') { http_response_code(401); echo '{"error":"bad key"}'; exit; }
    echo '{"devices":[{"id":"esp-1","online":true}]}';
    exit;
}
return false;   // everything else: the static file the built-in server serves
EOF
    # Workers: the wizard PROBES the relay address from inside its own request,
    # and the stub relay is this same server - one process would serve the POST
    # and never answer the probe (a five-second deadlock every run).
    PHP_CLI_SERVER_WORKERS=4 "$PHP" -S "127.0.0.1:$PORT" -t "$SANDBOX" "$ROUTER" >/dev/null 2>&1 &
    SRV_PID=$!
    for _ in $(seq 1 40); do
        if "$CURL" -s -f "http://127.0.0.1:$PORT/probe.txt" 2>/dev/null | grep -q "probe-$PORT"; then break; fi
        sleep 0.25
    done
    if ! "$CURL" -s -f "http://127.0.0.1:$PORT/probe.txt" 2>/dev/null | grep -q "probe-$PORT"; then
        echo "server did not start" >&2
        exit 1
    fi
    BASE="http://127.0.0.1:$PORT"
}

# GETs one group's installer page (headers included: the hand-off is a 302 with
# a Location header): status code in the trailing marker, body on stdout.
get_page() {  # GROUP
    "$CURL" -s -i -w '\n__HTTP__%{http_code}' "$BASE/$1/install.php"
}
status_of() { printf '%s' "$1" | grep -o '__HTTP__[0-9]*$' | sed 's/__HTTP__//'; }
body_of()  { printf '%s' "$1" | sed 's/__HTTP__[0-9]*$//'; }
location_of() { printf '%s' "$1" | sed 's/__HTTP__[0-9]*$//' | grep -i '^location:' | head -1 | tr -d '\r' | sed 's/^[Ll]ocation: //'; }

# A valid config.php (the shape dash_setup_state calls 'ok') written by php -r.
write_valid_config() {  # GROUP_DIR [RELAY_URL]
    "$PHP" -r '
$dir = $argv[1]; $relayUrl = $argv[2];
$config = [
    "relay_url" => $relayUrl,
    "relay_key" => "a-real-relay-key-1",
    "users" => ["admin" => password_hash("a-good-login-pass", PASSWORD_DEFAULT)],
    "session_name" => "espdash",
];
file_put_contents($dir . "/config.php", "<?php\nreturn " . var_export($config, true) . ";\n");
' "$1" "${2:-http://127.0.0.1:8080}"
}

# ==========================================================================
# A. install-dash.sh — the restored file-placement script
# ==========================================================================

bash -n "$DASH_SCRIPT"
assert_eq "A0 install-dash.sh passes bash -n" "$?" "0"

# A1. the happy path: real php on PATH, stub sudo, the web folder inside the sandbox.
G="$SANDBOX/a1"; WEB="$G/www/espdash"; mkdir -p "$WEB"
A1_LOG="$SANDBOX/a1.log"
PATH="$PHPDIR:$SUDOBIN:$PATH" DASH_DIR="$WEB" DASH_USER="$(id -un)" NO_APT=0 \
    bash "$DASH_SCRIPT" > "$A1_LOG" 2>&1
assert_eq "A1 the script exits 0" "$?" "0"
for f in index.php login.php devices.php logs.php ota.php settings.php status_json.php app.php setup.php install.php README.txt; do
    assert_file "A1 copies $f" "$WEB/$f"
done
assert_file "A1 copies lib/Layout.php" "$WEB/lib/Layout.php"
assert_file "A1 copies lib/SetupState.php (#277)" "$WEB/lib/SetupState.php"
fmode=$(stat -c '%a' "$WEB/index.php" 2>/dev/null)
assert_eq "A1 files land 644 regardless of the umask" "$fmode" "644"
dmode=$(stat -c '%a' "$WEB" 2>/dev/null)
assert_eq "A1 the folder lands 755" "$dmode" "755"
owner=$(stat -c '%U' "$WEB" 2>/dev/null)
assert_eq "A1 the folder belongs to the web user" "$owner" "$(id -un)"
assert_contains "A1 prints the first-run installer's URL" "$(cat "$A1_LOG")" "/espdash/install.php"
assert_absent "A1 does not print the old setup.php URL" "$(cat "$A1_LOG")" "espdash/setup.php"
assert_no_file "A1 no config.php is invented by the script" "$WEB/config.php"

# A2. a re-run keeps the web folder's own config.php byte-for-byte.
G="$SANDBOX/a2"; WEB="$G/www/espdash"; mkdir -p "$WEB"
printf '<?php return ["relay_key" => "the-operator-login-config"];' > "$WEB/config.php"
BEFORE=$(cat "$WEB/config.php")
PATH="$PHPDIR:$SUDOBIN:$PATH" DASH_DIR="$WEB" DASH_USER="$(id -un)" NO_APT=0 \
    bash "$DASH_SCRIPT" > "$SANDBOX/a2.log" 2>&1
assert_eq "A2 the re-run exits 0" "$?" "0"
assert_eq "A2 the existing config.php is untouched" "$(cat "$WEB/config.php")" "$BEFORE"
assert_contains "A2 the log says it kept the config" "$(cat "$SANDBOX/a2.log")" "keeping it"

# A3. without php on PATH, NO_APT=1 refuses naming the manual install.
#     The stub dir comes FIRST: the script's sudo must be the pass-through stub
#     (the real one would ask for a password), and there must be no php for the
#     check to fail into the NO_APT branch.
G="$SANDBOX/a3"; WEB="$G/www/espdash"; mkdir -p "$WEB"
PATH="$SUDOBIN:/usr/bin:/bin" DASH_DIR="$WEB" DASH_USER="$(id -un)" NO_APT=1 \
    bash "$DASH_SCRIPT" > "$SANDBOX/a3.log" 2>&1
assert_eq "A3 the NO_APT run exits 1" "$?" "1"
assert_contains "A3 the refusal names the manual install" "$(cat "$SANDBOX/a3.log")" "install php and php-curl yourself"

# A4. without php on PATH but with the stub apt-get, the script installs and continues.
G="$SANDBOX/a4"; WEB="$G/www/espdash"; mkdir -p "$WEB"
PATH="$SUDOBIN:/usr/bin:/bin" DASH_DIR="$WEB" DASH_USER="$(id -un)" NO_APT=0 \
    bash "$DASH_SCRIPT" > "$SANDBOX/a4.log" 2>&1
assert_eq "A4 the apt path exits 0" "$?" "0"
assert_file "A4 the dashboard is copied after the stub install" "$WEB/index.php"
assert_contains "A4 the log names the apt install" "$(cat "$SANDBOX/a4.log")" "installing php and php-curl via apt"

# A5. from a directory that is not the repository root it refuses: the script
#     cds to its own location, so the guard fires when the SCRIPT is copied
#     somewhere else and run there.
G="$SANDBOX/a5"; mkdir -p "$G"
cp "$DASH_SCRIPT" "$G/install-dash.sh"
PATH="$SUDOBIN:/usr/bin:/bin" DASH_DIR="$G/www" DASH_USER="$(id -un)" NO_APT=0 \
    bash "$G/install-dash.sh" > "$SANDBOX/a5.log" 2>&1
assert_eq "A5 the wrong-dir run exits 1" "$?" "1"
assert_contains "A5 the refusal names the repository root" "$(cat "$SANDBOX/a5.log")" "run this from the repository root"

# ==========================================================================
# B. install.php — the first-run app-level setup, then self-disable
# ==========================================================================

"$PHP" -l "$INSTALLER_SRC" >/dev/null 2>&1
assert_eq "B0 php -l install.php" "$?" "0"

start_server

# B1. a fresh portal: the hand-off to the ONE wizard, nothing written by the installer.
G="$SANDBOX/g1"; portal_into "$G"
RAW=$(get_page "g1")
assert_eq "B1 a fresh portal hands off with a 302" "$(status_of "$RAW")" "302"
assert_eq "B1 the hand-off points at setup.php" "$(location_of "$RAW")" "setup.php"
assert_contains "B1 the fallback body names the wizard" "$(body_of "$RAW")" "Run the setup wizard"
assert_no_file "B1 the installer itself writes no config.php" "$G/config.php"
assert_absent "B1 the file-fetching role is gone" "$(body_of "$RAW")" "codeload"

# B2. the wizard completes for real; then install.php disables itself.
# The stub relay answers /api/status with the right key (served by the router):
# 200 {"devices":[...]} for the right key, 401 otherwise.
JAR="$SANDBOX/cookies-b2.jar"
SETUP_PAGE=$("$CURL" -s -b "$JAR" -c "$JAR" "$BASE/g1/setup.php")
CSRF=$(printf '%s' "$SETUP_PAGE" | grep -o 'name="csrf" value="[^"]*"' | head -1 | sed 's/.*value="//;s/"//')
[ -n "$CSRF" ]
assert_eq "B2 the wizard renders with a CSRF token" "$?" "0"
DONE=$("$CURL" -s -b "$JAR" -c "$JAR" -X POST \
    --data-urlencode "csrf=$CSRF" \
    --data-urlencode "relay_url=http://127.0.0.1:$PORT/g1/stub-relay" \
    --data-urlencode "relay_key=test-relay-key-1" \
    --data-urlencode "username=admin" \
    --data-urlencode "password=a-good-login-pass" \
    --data-urlencode "password_confirm=a-good-login-pass" \
    "$BASE/g1/setup.php")
assert_contains "B2 the wizard completes" "$DONE" "Setup complete"
assert_contains "B2 the relay probe named the accepted key" "$DONE" "relay reachable, key accepted"
assert_file "B2 config.php exists after the wizard" "$G/config.php"
VALID=$("$PHP" -r '$c=require $argv[1]; echo (isset($c["relay_url"],$c["relay_key"],$c["users"]["admin"]) && strpos((string)$c["relay_key"],"CHANGE-ME")!==0 && strpos((string)$c["users"]["admin"],"REPLACE-WITH")!==0) ? "ok" : "bad";' "$G/config.php")
assert_eq "B2 the written config carries the login and the real key" "$VALID" "ok"

RAW=$(get_page "g1")
assert_eq "B2 the completed install answers 200 once" "$(status_of "$RAW")" "200"
assert_contains "B2 the done page says the portal is ready" "$(body_of "$RAW")" "Portal ready"
assert_contains "B2 the done page says the self-disable" "$(body_of "$RAW")" "deleted itself"
assert_no_file "B2 install.php is gone (self-disable)" "$G/install.php"
RAW=$(get_page "g1")
assert_eq "B2 the next request after the self-disable is a 404" "$(status_of "$RAW")" "404"
assert_no_file "B2 the clean path leaves no install.lock behind" "$G/install.lock"

# B3. an already-configured portal: the first request says ready and self-disables too.
G="$SANDBOX/g3"; portal_into "$G"
write_valid_config "$G" "http://127.0.0.1:8080"
RAW=$(get_page "g3")
assert_eq "B3 the already-configured portal answers 200 once" "$(status_of "$RAW")" "200"
assert_contains "B3 the page names the ready portal" "$(body_of "$RAW")" "Portal ready"
assert_no_file "B3 install.php is gone after it" "$G/install.php"

# B4. a refused self-deletion: the lock stands and the gate refuses every later request.
#     (A directory that allows creating files but refuses unlinking cannot be arranged
#     here without privileges, so the pin exercises the lock the branch produces.)
G="$SANDBOX/g4"; portal_into "$G"
write_valid_config "$G" "http://127.0.0.1:8080"
printf 'locked\n' > "$G/install.lock"
RAW=$(get_page "g4")
assert_eq "B4 the lock gate answers 404" "$(status_of "$RAW")" "404"
assert_contains "B4 the gate explains the lock" "$(body_of "$RAW")" "install.lock"
assert_file "B4 the installer file survives behind the gate" "$G/install.php"

# B5. a template config.php: the hand-off carries the reason to the wizard.
G="$SANDBOX/g5"; portal_into "$G"
printf '<?php return ["relay_url"=>"http://127.0.0.1:8080","relay_key"=>"CHANGE-ME-relay-key","users"=>["admin"=>"REPLACE-WITH-password_hash-OUTPUT"],"session_name"=>"espdash"];' > "$G/config.php"
RAW=$(get_page "g5")
assert_eq "B5 the template portal hands off with a 302" "$(status_of "$RAW")" "302"
assert_eq "B5 the hand-off names the template state" "$(location_of "$RAW")" "setup.php?state=template"
assert_contains "B5 the fallback body carries the reason" "$(body_of "$RAW")" "template values"

# B6. no portal files around: the page names install-dash.sh and fetches nothing.
G="$SANDBOX/g6"; mkdir -p "$G"
cp "$INSTALLER_SRC" "$G/install.php"
RAW=$(get_page "g6")
assert_eq "B6 the no-portal page answers 200" "$(status_of "$RAW")" "200"
assert_contains "B6 it names the file-placement script" "$(body_of "$RAW")" "install-dash.sh"
assert_contains "B6 it names the manual copy" "$(body_of "$RAW")" "section 2"
assert_absent "B6 it fetches nothing (no codeload, no zip upload)" "$(body_of "$RAW")" "codeload"
assert_absent "B6 no zip form either" "$(body_of "$RAW")" "ZipArchive"

# ==========================================================================
# summary
# ==========================================================================

echo ""
if [ "$FAIL" -eq 0 ]; then
    echo "ALL TESTS PASSED ($PASS checks)"
else
    echo "FAILED ($FAIL of $((PASS + FAIL)) checks):"
    printf '%s\n' "$FAILED_NAMES"
    exit 1
fi
