#!/usr/bin/env bash
# test_ota_deploy.sh — drives the REAL ota-deploy.sh with stub arduino-cli /
# curl / git (task #160). The 2026-11-29 boot-loop report: a node behind a
# relay with a staged release re-flashed and restarted about once a minute,
# forever — it never came online. The mechanism: the node's OTA check
# compares the relay's served version against the one its OWN image reports;
# the deploy compiled the image WITHOUT the published version (-DFW_VERSION),
# so the image always answered the sketch's fallback ("2.0.0"), the compare
# never matched, and every check flashed + restarted again. The pins:
#   scenario 1: THE regression pin — the compile argv carries
#               -DFW_VERSION="<published version>" and the publish URL the
#               same string (fails on the pre-fix script: negative control);
#   scenario 2: `all` bakes the version into BOTH chip builds and publishes
#               both with it;
#   scenario 3: a dirty tree (stub git describes abc1234-dirty) deploys
#               abc1234-dirty.t<epoch>, warns, and the version reaches BOTH
#               the compile and the publish;
#   scenario 4: --wait exits 0 when every online node reports the published
#               version;
#   scenario 5: --wait exits 1 while an online node still runs an older one;
#   scenario 6: a version with characters the relay refuses dies BEFORE the
#               build (exit 1, nothing compiled, nothing published);
#   scenario 7: a build without the ESP image magic 0xE9 dies before the
#               publish (the local catch, exit 1).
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

# the conf the script refuses to run without; the relay host is fake - curl
# is a stub, nothing ever leaves this process
cat > "$tmp/repo/ota.conf" <<'CONF'
RELAY_URL="http://relay.test"
RELAY_KEY="test-key-123"
CONF

# stub arduino-cli: the compile lands in $STUB_LOG and produces a bin whose
# first byte honours $STUB_BIN_MAGIC (default the real image magic 0xE9)
mkdir -p "$tmp/bin"
cat > "$tmp/bin/arduino-cli" <<'STUB'
#!/usr/bin/env bash
cmd="$1"; shift
case "$cmd" in
  compile)
    echo "compile $*" >> "$STUB_LOG"
    out=""; prev=""
    for a in "$@"; do
      [ "$prev" = "--output-dir" ] && out="$a"
      prev="$a"
    done
    mkdir -p "$out"
    if [ "${STUB_BIN_MAGIC:-e9}" = "e9" ]; then
      printf '\xe9\xab\xcd\xef' > "$out/ESP_node.ino.bin"
    else
      printf '\x00\x00\x00\x00' > "$out/ESP_node.ino.bin"
    fi ;;
esac
exit 0
STUB
chmod +x "$tmp/bin/arduino-cli"

# stub curl: the publish POST and the status GET both land in $STUB_LOG with
# the exact URL; the reply body goes to the -o file, the emulated -w code to
# stdout (the script captures everything on stdout as the http code)
cat > "$tmp/bin/curl" <<'STUB'
#!/usr/bin/env bash
url=""; out=""; prev=""
for a in "$@"; do
  [ "$prev" = "-o" ] && out="$a"
  case "$a" in
    http://*|https://*) url="$a" ;;
  esac
  prev="$a"
done
case "$url" in
  */api/firmware*) echo "POST $url" >> "$STUB_LOG"; printf '{"ok":true}' > "$out"; echo 200 ;;
  */api/status)    echo "GET $url" >> "$STUB_LOG"; cat "${STUB_STATUS:-/dev/null}" > "$out"; echo 200 ;;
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
for t in env bash date od wc tr head cat mktemp rm sleep dirname basename mkdir chmod node column grep; do
  src="$(command -v "$t" 2>/dev/null)" && ln -sf "$src" "$tmp/sysbin/$t"
done
HERMETIC_BASE="$tmp/bin:$tmp/sysbin"

run_deploy() { # [args...]
  : > "$tmp/stub.log"
  STUB_LOG="$tmp/stub.log" OTA_CONF="$tmp/repo/ota.conf" OTA_POLL_SECONDS=1 \
    PATH="$HERMETIC_BASE" bash "$tmp/repo/ota-deploy.sh" "$@" > "$tmp/out.txt" 2> "$tmp/err.txt"
}

expect() { # <label> <condition...>
  local label="$1"; shift
  if "$@"; then
    echo "[PASS] $label"
  else
    echo "[FAIL] $label"
    cat "$tmp/out.txt" "$tmp/err.txt" "$tmp/stub.log" 2>/dev/null
    fail=1
  fi
}

# ── scenario 1: the regression pin (#160) ──
run_deploy --version vtest.1 esp8266
rc=$?
expect "v1 pin: exit 0 on a one-chip deploy" test "$rc" -eq 0
expect "v1 pin: the compile bakes the published version (the boot-loop fix)" \
  grep -Fq 'compile --fqbn esp8266:esp8266:nodemcuv2 --build-property compiler.cpp.extra_flags=-DFW_VERSION=\"vtest.1\" --output-dir' "$tmp/stub.log"
expect "v1 pin: the publish URL carries the same version" \
  grep -Fq 'POST http://relay.test/api/firmware?chip=esp8266&version=vtest.1' "$tmp/stub.log"

# ── scenario 2: `all` bakes and publishes both chips ──
run_deploy --version vtest.2 all
rc=$?
expect "v2: exit 0 for both chips" test "$rc" -eq 0
n="$(grep -Fc -- '-DFW_VERSION=\"vtest.2\"' "$tmp/stub.log")"
expect "v2: both chip builds bake the version" test "$n" -eq 2
n="$(grep -Ec 'POST http://relay.test/api/firmware\?chip=.*&version=vtest.2' "$tmp/stub.log")"
expect "v2: both publish URLs carry it" test "$n" -eq 2

# ── scenario 3: a dirty tree deploys a .t-suffixed dev build, warned ──
STUB_GIT_DESCRIBE="abc1234-dirty" run_deploy esp8266
rc=$?
expect "v3: exit 0 on the dev build" test "$rc" -eq 0
expect "v3: the dev-build warning is printed" \
  grep -q 'WARNING: uncommitted changes' "$tmp/out.txt"
expect "v3: the suffixed version reaches the compile" \
  grep -Eq -- '-DFW_VERSION=\\"abc1234-dirty\.t[0-9]+\\"' "$tmp/stub.log"
expect "v3: the suffixed version reaches the publish URL" \
  grep -Eq 'POST http://relay.test/api/firmware\?chip=esp8266&version=abc1234-dirty\.t[0-9]+' "$tmp/stub.log"

# ── scenario 4: --wait succeeds when every online node runs the release ──
printf '{"devices":[{"deviceId":"esp-AAAA","name":"Node A","online":true,"fwVersion":"vtest.3"}]}' > "$tmp/status-ok.json"
STUB_STATUS="$tmp/status-ok.json" run_deploy --version vtest.3 esp8266 --wait 3
rc=$?
expect "v4: --wait exits 0 when the fleet reports the version" test "$rc" -eq 0
expect "v4: the verdict line names the version" \
  grep -q 'All online nodes run vtest.3' "$tmp/out.txt"

# ── scenario 5: --wait fails while an online node still runs an older one ──
printf '{"devices":[{"deviceId":"esp-AAAA","name":"Node A","online":true,"fwVersion":"older"}]}' > "$tmp/status-old.json"
STUB_STATUS="$tmp/status-old.json" run_deploy --version vtest.4 esp8266 --wait 2
rc=$?
expect "v5: --wait exits 1 while a node still runs an older version" test "$rc" -eq 1
expect "v5: the not-updated verdict is printed" \
  grep -q 'NOT every online node runs vtest.4' "$tmp/out.txt"

# ── scenario 6: a version the relay's charset refuses dies before building ──
run_deploy --version 'bad version!' esp8266
rc=$?
expect "v6: refused charset exits non-zero" test "$rc" -ne 0
expect "v6: the refusal names the version rule" \
  grep -q 'characters or a length the relay does not accept' "$tmp/err.txt"
expect "v6: nothing was compiled or published" test ! -s "$tmp/stub.log"

# ── scenario 7: a build without the ESP image magic dies before publishing ──
STUB_BIN_MAGIC=00 run_deploy --version vtest.5 esp8266
rc=$?
expect "v7: a non-image build dies" test "$rc" -eq 1
expect "v7: the refusal names the 0xE9 magic" \
  grep -q 'does not start with the ESP image magic 0xE9' "$tmp/err.txt"
expect "v7: nothing reached the relay" \
  bash -c "! grep -q 'POST' '$tmp/stub.log'"

echo
if [ "$fail" -eq 0 ]; then
  echo "test_ota_deploy: ALL PASSED"
else
  echo "test_ota_deploy: FAILURES ABOVE"
  exit 1
fi
