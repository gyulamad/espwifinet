#!/usr/bin/env bash
# test_ota_deploy.sh — drives the REAL ota-deploy.sh with stub arduino-cli /
# curl / git. COMPOSED RELEASE FILE (espwifinet round 11): task #160 (v4, the
# boot-loop fix) and task #206 (v1, the core provisioning) each shipped their
# own version of this file from the same base (develop @ cc7a002), so the
# release composed the two onto one tree — the shared stub carries BOTH
# feature sets and the scenario list runs BOTH authors' pins unchanged:
#
#   task #160 (v4) - the boot-loop fix (the deployed image bakes its version):
#     v1: THE regression pin — the compile argv carries
#         -DFW_VERSION=<published version> (a bare token, #241) and the
#         publish URL the same string (fails on the pre-fix script: negative
#         control);
#     v2: `all` bakes the version into BOTH chip builds and publishes both;
#     v3: a dirty tree (stub git describes abc1234-dirty) deploys
#         abc1234-dirty.t<epoch>, warns, and the version reaches BOTH the
#         compile and the publish;
#     v4: --wait exits 0 when every online node reports the published version;
#     v5: --wait exits 1 while an online node still runs an older one;
#     v6: a version with characters the relay refuses dies BEFORE the build;
#     v7: a build without the ESP image magic 0xE9 dies before the publish.
#
#   task #206 (v1) - the first OTA deploy provisions its own cores:
#     c1: a missing esp8266 core installs itself (the documented Boards
#         Manager URL) BEFORE the compile, the publish follows;
#     c2: an installed core -> NO update-index/install churn at all;
#     c3: `all` provisions BOTH cores, each with its own documented URL;
#     c4: a failed core install stops with the exact by-hand command;
#     c5: a failed index update stops before anything else;
#     c6: a real compile failure still fails (provisioning must not swallow it);
#     c7: the install "succeeds" but the platform never shows in core list
#         -> exit 1 naming the check.
#
# Composition notes (rebase resolution, release round 11):
# - The v-scenarios seed the stub core state, so the provisioning feature
#   stays out of their pins (v6's "nothing was compiled or published" holds
#   against the merged script, whose provisioning loop now runs before the
#   version check); the c-scenarios start from the core state their scenario
#   names and pin the churn (or its absence) exactly as their author wrote it.
# - The two conf variants isolate the FQBN pins: the v-scenarios run the
#   default esp8266:esp8266:nodemcuv2 build (their author's conf), the
#   c-scenarios run the 1MB-fleet conf with FQBN_ESP8266 override (their
#   author's conf mirrors the reporter's setup).
# - The curl stub logs both shapes the two authors' assertions grep: the
#   full argv line into curl.log (the c-scenarios) and the POST/GET URL line
#   into stub.log (the v-scenarios).
set -u

command -v bash >/dev/null 2>&1 || { echo "SKIP: bash not available"; exit 0; }
command -v node >/dev/null 2>&1 || { echo "SKIP: node not available"; exit 0; }

repo="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
fail=0

cleanup() {
  chmod -R u+rwX "$tmp" 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

# an isolated repository root: ota-deploy.sh cd's to its own directory, so a
# copy of the script plus a dummy sketch keep the real tree untouched
mkdir -p "$tmp/repo/arduino/ESP_node"
cp "$repo/ota-deploy.sh" "$tmp/repo/ota-deploy.sh"
printf 'void setup() {}\nvoid loop() {}\n' > "$tmp/repo/arduino/ESP_node/ESP_node.ino"

# the two conf variants (see the composition notes): the relay host is fake -
# curl is a stub, nothing ever leaves this process
cat > "$tmp/conf-default" <<'CONF'
RELAY_URL="http://relay.test"
RELAY_KEY="test-key-123"
CONF
cat > "$tmp/conf-fqbn" <<'CONF'
RELAY_URL="http://127.0.0.1:8080"
RELAY_KEY="test-key"
FQBN_ESP8266="esp8266:esp8266:generic:eesz=1M"
CONF

# stub arduino-cli: the merged stub. The core subcommand (list / update-index
# / install) is the #206 surface: core list answers from $STUB_CORE_STATE (the
# real output shape), installs append to it, every call lands in $STUB_LOG,
# and the exits are scriptable for the failure scenarios. The compile branch
# carries both authors' needs: the #206 platform-installed refusal (gated on
# STUB_CHECK_CORE so the v-scenarios' seeding decides its behaviour, the
# wording exactly what a real arduino-cli prints), the #160 binary whose
# first byte honours $STUB_BIN_MAGIC (default the real image magic 0xE9), and
# the #206 compile-failure switch.
mkdir -p "$tmp/bin"
cat > "$tmp/bin/arduino-cli" <<'STUB'
#!/usr/bin/env bash
cmd="$1"; shift
case "$cmd" in
  core)
    sub="$1"; shift
    case "$sub" in
      list) [ -s "$STUB_CORE_STATE" ] && cat "$STUB_CORE_STATE" ;;
      update-index)
        echo "core update-index $*" >> "$STUB_LOG"
        exit "${STUB_UPDATE_EXIT:-0}" ;;
      install)
        echo "core install $*" >> "$STUB_LOG"
        [ "${STUB_INSTALL_EXIT:-0}" -ne 0 ] && exit "$STUB_INSTALL_EXIT"
        [ -n "${STUB_INSTALL_SILENT:-}" ] && exit 0
        plat="${1%% *}"; printf '%s 1.0.0\n' "$plat" >> "$STUB_CORE_STATE" ;;
    esac ;;
  compile)
    echo "compile $*" >> "$STUB_LOG"
    [ "${STUB_COMPILE_EXIT:-0}" -ne 0 ] && { echo "Error during build: mocked compile failure" >&2; exit "$STUB_COMPILE_EXIT"; }
    fqbn=""; dir=""; prev=""
    for a in "$@"; do
      [ "$prev" = "--fqbn" ] && fqbn="$a"
      [ "$prev" = "--output-dir" ] && dir="$a"
      prev="$a"
    done
    if [ -n "${STUB_CHECK_CORE:-}" ]; then
      plat="$(printf '%s' "$fqbn" | cut -d: -f1-2)"
      if ! awk -v p="$plat" '$1 == p { found=1 } END { exit found ? 0 : 1 }' "$STUB_CORE_STATE" 2>/dev/null; then
        { echo "Error during build: Platform '$plat' not found: platform not installed"
          echo "Platform $plat is not found in any known index"
          echo "Maybe you need to add a 3rd party URL?"; } >&2
        exit 1
      fi
    fi
    mkdir -p "$dir"
    if [ "${STUB_BIN_MAGIC:-e9}" = "e9" ]; then
      printf '\xe9\xab\xcd\xef' > "$dir/ESP_node.ino.bin"
    else
      printf '\x00\x00\x00\x00' > "$dir/ESP_node.ino.bin"
    fi ;;
esac
exit 0
STUB
chmod +x "$tmp/bin/arduino-cli"

# stub curl: the publish POST answers HTTP 200 with a body, the status GET
# serves $STUB_STATUS; every call is logged with its URL both ways (see the
# composition notes), the reply body goes to the -o file, the emulated -w
# code to stdout (the script captures everything on stdout as the http code)
cat > "$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
args="$*"
url=""; out=""; prev=""
for a in "$@"; do
  [ "$prev" = "-o" ] && out="$a"
  case "$a" in
    http://*|https://*) url="$a" ;;
  esac
  prev="$a"
done
printf 'curl %s\n' "$args" >> "${STUB_CURL_LOG:-/dev/null}"
case "$url" in
  */api/firmware*) echo "POST $url" >> "${STUB_LOG:-/dev/null}"; printf '{"ok":true}' > "${out:-/dev/null}"; echo 200 ;;
  */api/status)    echo "GET $url" >> "${STUB_LOG:-/dev/null}"; cat "${STUB_STATUS:-/dev/null}" > "${out:-/dev/null}"; echo 200 ;;
  *) echo 404 ;;
esac
exit 0
STUB
chmod +x "$tmp/bin/curl"

# stub git: only describe is called, and only when --version is not given
cat > "$tmp/bin/git" <<'STUB'
#!/usr/bin/env bash
case "$1 $2 $3" in
  "describe --always --dirty") printf '%s\n' "${STUB_GIT_DESCRIBE:-abc1234}"; exit 0 ;;
esac
exit 0
STUB
chmod +x "$tmp/bin/git"

# everything else the script touches stays the host's real binary, on a PATH
# of its own so no host toolchain leaks in (bash itself rides along: the
# prefix assignment replaces PATH, and the stubs' `#!/usr/bin/env bash`
# shebangs resolve through it too)
mkdir -p "$tmp/sysbin"
for t in env bash sed awk cut date od wc tr head cat mktemp rm sleep dirname basename mkdir chmod node column grep; do
  src="$(command -v "$t" 2>/dev/null)" && ln -sf "$src" "$tmp/sysbin/$t"
done
HERMETIC_BASE="$tmp/bin:$tmp/sysbin"

run_ota() { # [args...] — fresh logs each call; env pins the scenario
  printf '%s\n' "${OTA_CORES_INITIAL:-}" > "$tmp/cores.txt"
  : > "$tmp/stub.log"; : > "$tmp/curl.log"
  STUB_LOG="$tmp/stub.log" STUB_CURL_LOG="$tmp/curl.log" STUB_CORE_STATE="$tmp/cores.txt" \
    STUB_CHECK_CORE=1 OTA_CONF="${OTA_CONF_FILE:-$tmp/conf-default}" \
    PATH="$HERMETIC_BASE" bash "$tmp/repo/ota-deploy.sh" "$@" > "$tmp/out.txt" 2> "$tmp/err.txt"
}

expect() { # <label> <condition...>
  local label="$1"; shift
  if "$@"; then
    echo "[PASS] $label"
  else
    echo "[FAIL] $label"
    cat "$tmp/out.txt" "$tmp/err.txt" "$tmp/stub.log" "$tmp/curl.log" 2>/dev/null
    fail=1
  fi
}

# ═══════════════ task #160 (v4) pins — the version baking ═══════════════

# ── v1: the regression pin (#160) ──
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" run_ota --version vtest.1 esp8266
rc=$?
expect "v1 pin: exit 0 on a one-chip deploy" test "$rc" -eq 0
expect "v1 pin: the compile bakes the published version (the boot-loop fix)" \
  grep -Fq 'compile --fqbn esp8266:esp8266:nodemcuv2 --build-property compiler.cpp.extra_flags=-DFW_VERSION=vtest.1 --output-dir' "$tmp/stub.log"
expect "v1 pin: the publish URL carries the same version" \
  grep -Fq 'POST http://relay.test/api/firmware?chip=esp8266&version=vtest.1' "$tmp/stub.log"

# ── v2: `all` bakes and publishes both chips ──
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2
esp32:esp32 3.0.0" run_ota --version vtest.2 all
rc=$?
expect "v2: exit 0 for both chips" test "$rc" -eq 0
n="$(grep -Fc -- '-DFW_VERSION=vtest.2' "$tmp/stub.log")"
expect "v2: both chip builds bake the version" test "$n" -eq 2
n="$(grep -Ec 'POST http://relay.test/api/firmware\?chip=.*&version=vtest.2' "$tmp/stub.log")"
expect "v2: both publish URLs carry it" test "$n" -eq 2

# ── v3: a dirty tree deploys a .t-suffixed dev build, warned ──
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" STUB_GIT_DESCRIBE="abc1234-dirty" run_ota esp8266
rc=$?
expect "v3: exit 0 on the dev build" test "$rc" -eq 0
expect "v3: the dev-build warning is printed" \
  grep -q 'WARNING: uncommitted changes' "$tmp/out.txt"
expect "v3: the suffixed version reaches the compile" \
  grep -Eq -- '-DFW_VERSION=abc1234-dirty\.t[0-9]+' "$tmp/stub.log"
expect "v3: the suffixed version reaches the publish URL" \
  grep -Eq 'POST http://relay.test/api/firmware\?chip=esp8266&version=abc1234-dirty\.t[0-9]+' "$tmp/stub.log"

# ── v4: --wait succeeds when every online node runs the release ──
printf '{"devices":[{"deviceId":"esp-AAAA","name":"Node A","online":true,"fwVersion":"vtest.3"}]}' > "$tmp/status-ok.json"
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" STUB_STATUS="$tmp/status-ok.json" run_ota --version vtest.3 esp8266 --wait 3
rc=$?
expect "v4: --wait exits 0 when the fleet reports the version" test "$rc" -eq 0
expect "v4: the verdict line names the version" \
  grep -q 'All online nodes run vtest.3' "$tmp/out.txt"

# ── v5: --wait fails while an online node still runs an older one ──
printf '{"devices":[{"deviceId":"esp-AAAA","name":"Node A","online":true,"fwVersion":"older"}]}' > "$tmp/status-old.json"
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" STUB_STATUS="$tmp/status-old.json" run_ota --version vtest.4 esp8266 --wait 2
rc=$?
expect "v5: --wait exits 1 while a node still runs an older version" test "$rc" -eq 1
expect "v5: the not-updated verdict is printed" \
  grep -q 'NOT every online node runs vtest.4' "$tmp/out.txt"

# ── v6: a version the relay's charset refuses dies before building ──
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" run_ota --version 'bad version!' esp8266
rc=$?
expect "v6: refused charset exits non-zero" test "$rc" -ne 0
expect "v6: the refusal names the version rule" \
  grep -q 'characters or a length the relay does not accept' "$tmp/err.txt"
expect "v6: nothing was compiled or published" test ! -s "$tmp/stub.log"

# ── v7: a build without the ESP image magic dies before publishing ──
OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" STUB_BIN_MAGIC=00 run_ota --version vtest.5 esp8266
rc=$?
expect "v7: a non-image build dies" test "$rc" -eq 1
expect "v7: the refusal names the 0xE9 magic" \
  grep -q 'does not start with the ESP image magic 0xE9' "$tmp/err.txt"
expect "v7: nothing reached the relay" \
  bash -c "! grep -q 'POST' '$tmp/stub.log'"

# ═══════════════ task #206 (v1) pins — the core provisioning ═══════════════

ESP8266_URL="https://arduino.esp8266.com/stable/package_esp8266com_index.json"
ESP32_URL="https://espressif.github.io/arduino-esp32/package_esp32_index.json"

# ── c1: the missing esp8266 core installs itself (the #206 flow) ──
OTA_CONF_FILE="$tmp/conf-fqbn" run_ota esp8266 --version test1.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] \
   && printf '%s' "$out" | grep -q 'the esp8266:esp8266 core is not installed - installing it' \
   && printf '%s' "$out" | grep -q "installed esp8266:esp8266$" \
   && printf '%s' "$out" | grep -q 'Published.' \
   && grep -q "core update-index --additional-urls $ESP8266_URL" "$tmp/stub.log" \
   && grep -q "core install esp8266:esp8266 --additional-urls $ESP8266_URL" "$tmp/stub.log" \
   && [ "$(grep -nm1 'core install esp8266:esp8266' "$tmp/stub.log" | cut -d: -f1)" -lt "$(grep -nm1 '^compile ' "$tmp/stub.log" | cut -d: -f1)" ] \
   && grep -q 'curl.*api/firmware?chip=esp8266&version=test1.0.0' "$tmp/curl.log" \
   && grep -q 'esp8266:esp8266 1.0.0' "$tmp/cores.txt" \
   && grep -q 'compile --fqbn esp8266:esp8266:generic:eesz=1M' "$tmp/stub.log"; then
  echo "[PASS] missing esp8266 core: installed via the documented URL before the compile, publish followed"
else
  echo "[FAIL] missing esp8266 core: exit $rc, expected the self-install then compile then publish; output:"
  printf '%s\n' "$out"; echo "stub.log:"; cat "$tmp/stub.log" 2>/dev/null; echo "curl.log:"; cat "$tmp/curl.log" 2>/dev/null
  fail=1
fi

# ── c2: the core is already installed -> zero install churn ──
OTA_CONF_FILE="$tmp/conf-fqbn" OTA_CORES_INITIAL="esp8266:esp8266 3.1.2 esp8266" run_ota esp8266 --version test1.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] \
   && ! printf '%s' "$out" | grep -q 'installing it' \
   && ! grep -q 'core update-index' "$tmp/stub.log" \
   && ! grep -q 'core install' "$tmp/stub.log" \
   && grep -q '^compile ' "$tmp/stub.log" \
   && grep -q 'curl.*api/firmware?chip=esp8266' "$tmp/curl.log"; then
  echo "[PASS] installed core: no update-index/install churn, compile + publish as before"
else
  echo "[FAIL] installed core: exit $rc, expected NO install churn; output:"
  printf '%s\n' "$out"; echo "stub.log:"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── c3: all -> both cores, each with its own documented URL ──
OTA_CONF_FILE="$tmp/conf-fqbn" run_ota all --version test2.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] \
   && grep -q "core install esp8266:esp8266 --additional-urls $ESP8266_URL" "$tmp/stub.log" \
   && grep -q "core install esp32:esp32 --additional-urls $ESP32_URL" "$tmp/stub.log" \
   && grep -q 'compile --fqbn esp8266:esp8266:generic:eesz=1M' "$tmp/stub.log" \
   && grep -q 'compile --fqbn esp32:esp32:esp32' "$tmp/stub.log" \
   && grep -q 'curl.*chip=esp8266&version=test2.0.0' "$tmp/curl.log" \
   && grep -q 'curl.*chip=esp32&version=test2.0.0' "$tmp/curl.log"; then
  echo "[PASS] all: esp8266 and esp32 cores each installed from their own documented URL, both images published"
else
  echo "[FAIL] all: exit $rc, expected both cores provisioned and both images published; output:"
  printf '%s\n' "$out"; echo "stub.log:"; cat "$tmp/stub.log" 2>/dev/null; echo "curl.log:"; cat "$tmp/curl.log" 2>/dev/null
  fail=1
fi

# ── c4: a failed core install stops the run with the by-hand cmd ──
OTA_CONF_FILE="$tmp/conf-fqbn" STUB_INSTALL_EXIT=1 run_ota esp8266 --version test1.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q "by hand: arduino-cli core install esp8266:esp8266 --additional-urls $ESP8266_URL" \
   && ! grep -q '^compile ' "$tmp/stub.log" \
   && [ ! -s "$tmp/curl.log" ]; then
  echo "[PASS] failed install: exit 1 with the exact by-hand command, nothing compiled or published"
else
  echo "[FAIL] failed install: exit $rc, expected the by-hand command and no compile/publish; output:"
  printf '%s\n' "$out"; echo "stub.log:"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── c5: a failed index update stops before anything else ──
OTA_CONF_FILE="$tmp/conf-fqbn" STUB_UPDATE_EXIT=1 run_ota esp8266 --version test1.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q "updating the board index failed - by hand: arduino-cli core update-index --additional-urls $ESP8266_URL" \
   && ! grep -q 'core install' "$tmp/stub.log" \
   && ! grep -q '^compile ' "$tmp/stub.log" \
   && [ ! -s "$tmp/curl.log" ]; then
  echo "[PASS] failed index update: exit 1 with the by-hand command, no install/compile/publish"
else
  echo "[FAIL] failed index update: exit $rc; output:"
  printf '%s\n' "$out"; echo "stub.log:"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── c6: a real compile failure still fails (provisioning ≠ swallow) ──
OTA_CONF_FILE="$tmp/conf-fqbn" OTA_CORES_INITIAL="esp8266:esp8266 3.1.2" STUB_COMPILE_EXIT=1 run_ota esp8266 --version test1.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q 'FAILED: compiling for esp8266 failed' \
   && [ ! -s "$tmp/curl.log" ]; then
  echo "[PASS] compile failure: still dies with 'compiling for esp8266 failed', nothing published"
else
  echo "[FAIL] compile failure: exit $rc, expected the compile failure to survive; output:"
  printf '%s\n' "$out"
  fail=1
fi

# ── c7: install exits 0 but the core never shows in core list ──
OTA_CONF_FILE="$tmp/conf-fqbn" STUB_INSTALL_SILENT=1 run_ota esp8266 --version test1.0.0
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q "still does not show in 'arduino-cli core list'" \
   && printf '%s' "$out" | grep -q 'arduino-cli config dump' \
   && ! grep -q '^compile ' "$tmp/stub.log" \
   && [ ! -s "$tmp/curl.log" ]; then
  echo "[PASS] silent-but-missing install: exit 1 naming the core-list check and the data directory"
else
  echo "[FAIL] silent-but-missing install: exit $rc, expected the verification guard; output:"
  printf '%s\n' "$out"
  fail=1
fi

echo
if [ "$fail" -eq 0 ]; then
  echo "test_ota_deploy: ALL PASSED (composed: #160 v4 + #206 v1)"
else
  echo "test_ota_deploy: FAILURES ABOVE"
  exit 1
fi
