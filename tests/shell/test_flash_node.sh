#!/usr/bin/env bash
# test_flash_node.sh — drives the REAL flash-node.sh with a stub arduino-cli
# (task #165): the plugged-in NodeMCU 1.0's row in `arduino-cli board list`
# reads type UNKNOWN with no FQBN at all, and the old column parser answered
# "no board found" to exactly that table while the node sat on /dev/ttyUSB0.
#   scenario 1: the tester's exact board list (tab-separated, Unknown type)
#               -> the port /dev/ttyUSB0 must be detected (the script then
#               stops on the missing device file in CI, which is the expected
#               boundary here — the point is it no longer says "no board");
#   scenario 2: the same table space-aligned (the other real rendering)
#               -> detected too;
#   scenario 3: a board list with NO serial port -> "no board" and nothing
#               may be compiled or uploaded;
#   scenario 4: --port given -> the full flow runs: compile with the esp8266
#               FQBN, upload to the given port, "flashed." printed;
#   scenario 5: --board esp32 -> the compile rides the ESP32 FQBN.
#   scenario 6: --board esp32 on the 1.0.x ESP32 core (task #171) -> refused:
#               that core's NVS caps blobs at 1984 bytes, below the node's
#               4096-byte EEPROM blob, so every save would fail; nothing may
#               be compiled;
#   scenario 6b: the gate parses the REAL 'arduino-cli core list' output shape
#               (task #285: the platform id is ONE field, 'esp32:esp32 1.0.6' -
#               the shape #206 pinned for ota-deploy.sh): the refusal fires on
#               a realistic two-platform core list, and the old '
#               $1 == "esp32"' parse left it dead on every real machine;
#   scenario 7: --board esp32 on a 2.x+ core -> the flow runs.
#   --erase (task #173): the esptool binary/command spelling follows the
#   installed esptool, so no deprecation warning is ever provoked:
#   scenario 8:  esptool v5 -> `esptool ... erase-flash` (no .py, no underscore);
#   scenario 9:  py-only install, bundled v3 version line -> `esptool.py ... erase_flash`;
#   scenario 10: the v4 boundary -> erase-flash;
#   scenario 11: unparseable version line -> erase_flash (widest-compatible);
#   scenario 12: no esptool at all -> refused with the pip hint, nothing compiled.
#   verified upload (task #174): the esp8266 core's upload wrapper prints
#   esptool's fatal error and still exits 0:
#   scenario 13: fatal on every attempt (esp8266 wording) -> FAILS, never "flashed.";
#   scenario 14: the same with the v4+/esp32 wording;
#   scenario 15: fatal once, then a clean upload -> retried and flashed;
#   scenario 16: arduino-cli's own non-zero exit -> dies at once, no retry.
#   flash layout follows the chip (follow-up of #173/#174): a 1MB chip cannot hold the
#   4MB NodeMCU layout's settings sector, every setup-page save failed:
#   scenario 17: 1MB chip (esptool v5) -> built as generic:eesz=1M, both the
#                compile and the upload ride it;
#   scenario 18: 2MB chip on a py-only v3 install -> eesz=2M, `esptool.py ... flash_id`;
#   scenario 19: 4MB chip -> the NodeMCU default stays;
#   scenario 20: no esptool -> default layout WITH a warning naming the override;
#   scenario 21: unreadable / unknown size -> default layout with a warning;
#   scenario 22: FQBN_ESP8266 set by the caller wins, the chip is never asked;
#   scenario 23: --board esp32 never asks esptool for a flash size;
#   scenario 24: UPLOAD_ATTEMPTS overrides the default of 5.
#   python parse noise stays scoped (#173 round 2): the esp8266 core's bundled
#   elf2bin.py is python, python 3.12+ parses its legacy escapes with a
#   SyntaxWarning, so the script runs every toolchain call with
#   PYTHONWARNINGS=ignore::SyntaxWarning — the stubs record the env they
#   received, so the assertion is on the real wiring:
#   scenario 25: compile AND upload carry the scoped suppression, nothing else;
#   scenario 26: an --erase flow scopes every esptool call (version, flash id,
#                erase) plus compile and upload;
#   scenario 27: the mechanism itself on the REAL python of this machine —
#                the env silences exactly the SyntaxWarning class (skips
#                cleanly on hosts whose python does not emit it).
#   argv scope for the core's recipes (#173 round 3): the esp8266 core 3.1.2
#   runs python through its own stub `python3` tool (on Linux a 4-line script
#   that execs `/usr/bin/env python3`) and its recipes pass -I, which implies
#   -E: every PYTHON* env var is dropped, so the env scope above cannot reach
#   the interpreter parsing the core's source. flash-node.sh therefore
#   prepends a shim directory to PATH for the compile and upload, so the
#   stub's `env python3` lookup finds a wrapper re-execing python with
#   -W ignore::SyntaxWarning in front of the recipe's own args:
#   scenario 28: the stub arduino-cli runs the recipe-shaped `python3 -I`
#                probe on BOTH compile and upload — the probe's python must
#                receive -W BEFORE the recipe's -I, with the env scope still
#                riding (the pre-v3 script leaves -W out — negative control);
#   scenario 29: the mechanism on the REAL python of this machine — an
#                explicit -W silences the SyntaxWarning class even under -I
#                (in both flag orders), while the env alone does not (skips
#                cleanly on hosts whose python does not emit it).
#   the version the image reports (#160): the node's OTA check compares the
#   relay's served version against the image's OWN FW_VERSION, so a cable
#   flash must bake this tree's version (-DFW_VERSION) the same way an
#   ota-deploy of the same tree does — an unversioned image behind a relay
#   with a staged release re-flashes and restarts about once a minute,
#   forever:
#   scenario 30: a git checkout -> the compile carries
#                -DFW_VERSION=<git describe> (a bare token, #241; the real
#                git, the same mechanism scenario 27/29 use for the real python);
#   scenario 31: not a git checkout -> no flag, the sketch's fallback
#                stands, and the script says so instead of failing.

set -u

command -v bash >/dev/null 2>&1 || { echo "SKIP: bash not available"; exit 0; }

repo="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
fail=0

cleanup() {
  chmod -R u+rwX "$tmp" 2>/dev/null
  rm -rf "$tmp"
}
trap cleanup EXIT

# an isolated repository root: flash-node.sh cd's to its own directory, so a
# copy of the script plus a dummy sketch keep the real tree untouched
mkdir -p "$tmp/node/arduino/ESP_node"
cp "$repo/flash-node.sh" "$tmp/node/flash-node.sh"
printf 'void setup() {}\nvoid loop() {}\n' > "$tmp/node/arduino/ESP_node/ESP_node.ino"

# the stub arduino-cli: board list answers from $STUB_BOARD_LIST, compile
# produces the binary the script checks for, every call lands in $STUB_LOG
mkdir -p "$tmp/bin"
cat > "$tmp/bin/arduino-cli" <<'STUB'
#!/usr/bin/env bash
cmd="$1"; shift
case "$cmd" in
  board)
    case "$STUB_BOARD_LIST" in
      unknown-tabs)
        printf 'Port\tProtocol\tType\tBoard Name\tFQBN\tCore\n'
        printf '/dev/ttyUSB0\tserial\tSerial Port (USB)\tUnknown\t\t\n'
        ;;
      unknown-spaces)
        printf 'Port         Protocol Type              Board Name FQBN Core\n'
        printf '/dev/ttyUSB0 serial   Serial Port (USB) Unknown\n'
        ;;
      empty)
        printf 'Port\tProtocol\tType\tBoard Name\tFQBN\tCore\n'
        ;;
    esac ;;
  compile)
    echo "compile $*" >> "$STUB_LOG"
    # #173 v2: record the env the script handed us, so the suite can assert
    # the scoped PYTHONWARNINGS wiring without grepping the script's source
    [ -n "${STUB_ENV:-}" ] && printf '%s\n' "${PYTHONWARNINGS:-}" >> "$STUB_ENV"
    # #173 v3: the esp8266 core's recipe runs python through its stub tool
    # with -I on the recipe line; emulate exactly that PATH lookup when the
    # suite asks for the probe
    [ -n "${STUB_PY_PROBE:-}" ] && STUB_PY_TAG=compile python3 -I "$STUB_PY_PROBE"
    mkdir -p build && : > build/ESP_node.ino.bin ;;
  upload)
    echo "upload $*" >> "$STUB_LOG"
    [ -n "${STUB_ENV:-}" ] && printf '%s\n' "${PYTHONWARNINGS:-}" >> "$STUB_ENV"
    [ -n "${STUB_PY_PROBE:-}" ] && STUB_PY_TAG=upload python3 -I "$STUB_PY_PROBE"
    n=$(( $(cat "$STUB_COUNT" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB_COUNT"
    # task #174: the esp8266 core's upload.py prints the fatal and exits 0
    case "${STUB_UPLOAD:-ok}" in
      fatal-esp8266) echo 'A fatal esptool.py error occurred: Invalid head of packet (0x46)' >&2 ;;
      fatal-esp32)   echo 'A fatal error occurred: Failed to connect to ESP32' >&2 ;;
      fatal-once)    [ "$n" -eq 1 ] && echo 'A fatal esptool.py error occurred: Invalid head of packet (0x46)' >&2 ;;
      fail)          echo 'Error during upload: uploading error' >&2; exit 1 ;;
    esac ;;
  core)
    # task #171: flash-node.sh checks the installed esp32 core's version
    printf '%s\n' "${STUB_CORE_LIST:-}" ;;
esac
exit 0
STUB
chmod +x "$tmp/bin/arduino-cli"

# esptool stubs (task #173): the version line comes from $STUB_ESPTOOL_VERSION,
# every other call is logged verbatim under the name it was invoked by
mkdir -p "$tmp/bin-modern" "$tmp/bin-py" "$tmp/sysbin"
cat > "$tmp/bin-modern/esptool" <<'STUB'
#!/usr/bin/env bash
[ -n "${STUB_ENV:-}" ] && printf '%s\n' "${PYTHONWARNINGS:-}" >> "$STUB_ENV"
if [ "${1:-}" = version ]; then printf '%s\n' "${STUB_ESPTOOL_VERSION:-}"; exit 0; fi
echo "$(basename "$0") $*" >> "$STUB_LOG"
case "${3:-}" in
  flash-id|flash_id)
    [ -n "${STUB_FLASH_SIZE:-}" ] && printf 'Manufacturer: 68\nDevice: 4014\nDetected flash size: %s\n' "$STUB_FLASH_SIZE"
    exit 0 ;;
esac
STUB
chmod +x "$tmp/bin-modern/esptool"
cp "$tmp/bin-modern/esptool" "$tmp/bin-modern/esptool.py"
cp "$tmp/bin-modern/esptool" "$tmp/bin-py/esptool.py"

# a python3 stub (task #173 round 3): the esp8266 core's own "python3" tool
# twin — on Linux the real one is a 4-line script that execs `/usr/bin/env
# python3`, so the recipes' interpreter is a PATH lookup. The stub logs the
# warning env and the argv it received whenever $STUB_PY_LOG is set, so the
# suite asserts the shim's -W landed in front of the recipe's own flags.
cat > "$tmp/bin/python3" <<'STUB'
#!/usr/bin/env bash
[ -n "${STUB_PY_LOG:-}" ] && printf 'CALL=%s\nPYW=%s\nARGV=%s\n' "${STUB_PY_TAG:-?}" "${PYTHONWARNINGS:-UNSET}" "$*" >> "$STUB_PY_LOG"
exit 0
STUB
chmod +x "$tmp/bin/python3"

# a PATH of its own: the host's real esptool (or any other) must never leak
# into a scenario - the suite tests the stubs, not the host toolchain
for t in env bash sed grep awk tee wc tr head cat mktemp rm sleep dirname basename mkdir chmod; do
  src="$(command -v "$t" 2>/dev/null)" && ln -sf "$src" "$tmp/sysbin/$t"
done
HERMETIC_BASE="$tmp/bin:$tmp/sysbin"

run_flash() { # <board-list-fixture|-> [extra args...]
  local fixture="$1"; shift
  : > "$tmp/stub.log"; : > "$tmp/env.log"; rm -f "$tmp/upload.count"
  STUB_BOARD_LIST="$fixture" STUB_LOG="$tmp/stub.log" STUB_ENV="$tmp/env.log" STUB_CORE_LIST="${STUB_CORE_LIST:-}" \
    STUB_COUNT="$tmp/upload.count" UPLOAD_RETRY_DELAY=0 \
    PATH="${STUB_BIN_PATH:-$HERMETIC_BASE}" bash "$tmp/node/flash-node.sh" "$@" > "$tmp/out.txt" 2> "$tmp/err.txt"
}

# ── scenario 1: the tester's exact Unknown-type table (tabs) ──
run_flash unknown-tabs
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if printf '%s' "$out" | grep -q 'serial port /dev/ttyUSB0 does not exist' \
   && ! printf '%s' "$out" | grep -q 'no USB serial port'; then
  echo "[PASS] unknown-type board (tabs): /dev/ttyUSB0 detected from the board list"
else
  echo "[FAIL] unknown-type board (tabs): the plugged-in node was not detected; output:"
  printf '%s\n' "$out"
  fail=1
fi
[ -s "$tmp/stub.log" ] && { echo "[FAIL] unknown-type board (tabs): compile/upload ran despite the missing device"; cat "$tmp/stub.log"; fail=1; }

# ── scenario 2: the same table, space-aligned ──
run_flash unknown-spaces
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if printf '%s' "$out" | grep -q 'serial port /dev/ttyUSB0 does not exist' \
   && ! printf '%s' "$out" | grep -q 'no USB serial port'; then
  echo "[PASS] unknown-type board (spaces): /dev/ttyUSB0 detected regardless of the column alignment"
else
  echo "[FAIL] unknown-type board (spaces): the plugged-in node was not detected; output:"
  printf '%s\n' "$out"
  fail=1
fi

# ── scenario 3: board list without any serial port ──
run_flash empty
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if printf '%s' "$out" | grep -q 'no USB serial port in arduino-cli board list' \
   && [ ! -s "$tmp/stub.log" ]; then
  echo "[PASS] no serial port: refuses with the plug-it-in hint and compiles nothing"
else
  echo "[FAIL] no serial port: expected the no-board refusal and no compile/upload; output:"
  printf '%s\n' "$out"
  cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── scenario 4: --port given -> the full compile+upload flow ──
# /dev/null exists everywhere, so the script's own existence check passes.
run_flash unknown-tabs --port /dev/null
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] \
   && grep -q 'compile --fqbn esp8266:esp8266:nodemcuv2 --output-dir ./build arduino/ESP_node' "$tmp/stub.log" \
   && grep -q 'upload --fqbn esp8266:esp8266:nodemcuv2 -p /dev/null --input-dir ./build arduino/ESP_node' "$tmp/stub.log" \
   && printf '%s' "$out" | grep -q 'flashed.'; then
  echo "[PASS] --port flow: compiled for esp8266:esp8266:nodemcuv2, uploaded to the given port"
else
  echo "[FAIL] --port flow: exit $rc, stub log:"; cat "$tmp/stub.log" 2>/dev/null; printf '%s\n' "$out"
  fail=1
fi

# ── scenario 5: --board esp32 rides the ESP32 FQBN ──
run_flash unknown-tabs --board esp32 --port /dev/null
rc=$?
if [ "$rc" -eq 0 ] && grep -q 'compile --fqbn esp32:esp32:esp32' "$tmp/stub.log"; then
  echo "[PASS] --board esp32: compiled for esp32:esp32:esp32"
else
  echo "[FAIL] --board esp32: exit $rc, stub log:"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── scenario 6: --board esp32 on the 1.0.x core is refused (task #171) ──
# task #285: the stub serves the REAL 'arduino-cli core list' shape - the
# platform id is ONE field ('esp32:esp32 1.0.6', the shape #206 pinned). The
# old stubs here served 'esp32 1.0.6', the plausible shorthand the old parse
# happened to match - the exact stub-vs-tool-reality gap the Good-to-knows
# records; on the real machine the old parse never matched at all.
STUB_CORE_LIST="esp32:esp32 1.0.6" run_flash unknown-tabs --board esp32 --port /dev/null
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q "cannot hold the node's 4096-byte EEPROM blob" \
   && printf '%s' "$out" | grep -q "('1.0.6')" \
   && ! printf '%s' "$out" | grep -q 'flashed.' \
   && [ ! -s "$tmp/stub.log" ]; then
  echo "[PASS] esp32 core 1.0.x: refused with the NVS 1984-byte blob explanation, nothing compiled"
else
  echo "[FAIL] esp32 core 1.0.x: exit $rc, expected the core refusal and no compile; output:"
  printf '%s\n' "$out"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── scenario 6b: the gate reads the REAL one-field shape on a two-platform board (task #285) ──
# A realistic core list carries every installed platform, each line 'id version' with the
# FULLY QUALIFIED id; the esp32 gate must key on 'esp32:esp32' and refuse the 1.0.x line
# beside it. On the pre-#285 parse this scenario does NOT refuse (the old awk looked for
# a bare 'esp32' first field that the real tool never prints) - the negative control
# runs the old script against this same stub, see the task report.
STUB_CORE_LIST="esp8266:esp8266 3.1.2
esp32:esp32 1.0.6" run_flash unknown-tabs --board esp32 --port /dev/null
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] \
   && printf '%s' "$out" | grep -q "cannot hold the node's 4096-byte EEPROM blob" \
   && printf '%s' "$out" | grep -q "('1.0.6')" \
   && [ ! -s "$tmp/stub.log" ]; then
  echo "[PASS] esp32 gate: the real two-platform core list shape drives the 1.0.x refusal"
else
  echo "[FAIL] esp32 gate: exit $rc, expected the refusal from the real two-platform shape; output:"
  printf '%s\n' "$out"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── scenario 7: --board esp32 on a 2.x core runs the flow ──
# task #285: the stub serves the REAL one-field shape here too.
STUB_CORE_LIST="esp32:esp32 2.0.17" run_flash unknown-tabs --board esp32 --port /dev/null
rc=$?
if [ "$rc" -eq 0 ] && grep -q 'compile --fqbn esp32:esp32:esp32' "$tmp/stub.log"; then
  echo "[PASS] esp32 core 2.x: compiled without the gate firing"
else
  echo "[FAIL] esp32 core 2.x: exit $rc, stub log:"; cat "$tmp/stub.log" 2>/dev/null
  fail=1
fi

# ── scenarios 8-12: --erase picks the tool and command spelling (task #173) ──
erase_case() { # <label> <bin-dir> <version line> <expected first stub-log line>
  local label="$1" bindir="$2" ver="$3" want="$4" first
  FQBN_ESP8266=esp8266:esp8266:nodemcuv2 STUB_BIN_PATH="$bindir:$HERMETIC_BASE" STUB_ESPTOOL_VERSION="$ver" \
    run_flash unknown-tabs --port /dev/null --erase
  rc=$?
  first="$(sed -n 1p "$tmp/stub.log")"
  if [ "$rc" -eq 0 ] && [ "$first" = "$want" ] \
     && [ "$(grep -c '^esptool' "$tmp/stub.log")" -eq 1 ] \
     && grep -q '^compile ' "$tmp/stub.log" && grep -q '^upload ' "$tmp/stub.log"; then
    echo "[PASS] --erase $label: '$want', then compile + upload"
  else
    echo "[FAIL] --erase $label: exit $rc, expected first call '$want'; stub log:"
    cat "$tmp/stub.log"; cat "$tmp/err.txt"
    fail=1
  fi
}
erase_case "esptool v5" "$tmp/bin-modern" "esptool v5.4.0" "esptool --port /dev/null erase-flash"
erase_case "py-only install, bundled v3" "$tmp/bin-py" "esptool.py v3.0" "esptool.py --port /dev/null erase_flash"
erase_case "v4 boundary" "$tmp/bin-modern" "esptool.py v4.0" "esptool --port /dev/null erase-flash"
erase_case "unparseable version line" "$tmp/bin-modern" "no idea what this is" "esptool --port /dev/null erase_flash"

STUB_BIN_PATH="$HERMETIC_BASE" run_flash unknown-tabs --port /dev/null --erase
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 1 ] && printf '%s' "$out" | grep -q -- '--erase needs esptool (pip install esptool)' \
   && [ ! -s "$tmp/stub.log" ]; then
  echo "[PASS] --erase without esptool: refused with the pip hint, nothing compiled"
else
  echo "[FAIL] --erase without esptool: exit $rc; output:"; printf '%s\n' "$out"; cat "$tmp/stub.log"
  fail=1
fi

# ── scenarios 13-16: the upload is verified, not trusted (task #174) ──
upload_case() { # <label> <STUB_UPLOAD> <expected rc> <expected upload count> <must match> <board args...>
  local label="$1" mode="$2" wantrc="$3" wantn="$4" must="$5"; shift 5
  STUB_UPLOAD="$mode" run_flash unknown-tabs --port /dev/null "$@"
  rc=$?
  local out n ok=1
  out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
  n="$(grep -c '^upload ' "$tmp/stub.log")"
  [ "$rc" -eq "$wantrc" ] || ok=0
  [ "$n" -eq "$wantn" ] || ok=0
  printf '%s' "$out" | grep -q -- "$must" || ok=0
  if [ "$wantrc" -ne 0 ]; then
    printf '%s' "$out" | grep -q 'flashed. next:' && ok=0
  else
    printf '%s' "$out" | grep -q 'flashed. next:' || ok=0
  fi
  if [ "$ok" -eq 1 ]; then
    echo "[PASS] $label: exit $rc after $n upload attempt(s)"
  else
    echo "[FAIL] $label: exit $rc (want $wantrc), $n attempt(s) (want $wantn), expected '$must'; output:"
    printf '%s\n' "$out"
    fail=1
  fi
}
upload_case "swallowed esptool fatal (esp8266 wording) on every attempt" fatal-esp8266 1 5 'upload did NOT stick'
upload_case "swallowed esptool fatal (esp32 wording) on every attempt" fatal-esp32 1 5 'upload did NOT stick' --board esp32
upload_case "fatal once, then a clean upload: retried and flashed" fatal-once 0 2 'retrying'
upload_case "arduino-cli's own failure: dies at once, no retry" fail 1 1 'upload failed'

# ── scenarios 17-23: the flash layout follows the chip (follow-up of #173/#174) ──
layout_case() { # <label> <bin-dir> <version> <flash size> <expected fqbn> <expected flash-id call|-> [extra args...]
  local label="$1" bindir="$2" ver="$3" size="$4" want="$5" idcall="$6"; shift 6
  STUB_BIN_PATH="$bindir:$HERMETIC_BASE" STUB_ESPTOOL_VERSION="$ver" STUB_FLASH_SIZE="$size" \
    run_flash unknown-tabs --port /dev/null "$@"
  rc=$?
  local ok=1
  [ "$rc" -eq 0 ] || ok=0
  grep -q "^compile --fqbn $want --output-dir" "$tmp/stub.log" || ok=0
  grep -q "^upload --fqbn $want -p /dev/null" "$tmp/stub.log" || ok=0
  if [ "$idcall" != "-" ]; then grep -qx "$idcall" "$tmp/stub.log" || ok=0; fi
  if [ "$ok" -eq 1 ]; then
    echo "[PASS] $label: built as $want"
  else
    echo "[FAIL] $label: exit $rc, expected $want (flash-id call: $idcall); stub log:"
    cat "$tmp/stub.log"; cat "$tmp/out.txt" "$tmp/err.txt"
    fail=1
  fi
}
layout_case "1MB chip, esptool v5" "$tmp/bin-modern" "esptool v5.4.0" 1MB \
  "esp8266:esp8266:generic:eesz=1M" "esptool --port /dev/null flash-id"
layout_case "2MB chip, py-only v3" "$tmp/bin-py" "esptool.py v3.0" 2MB \
  "esp8266:esp8266:generic:eesz=2M" "esptool.py --port /dev/null flash_id"
layout_case "4MB chip keeps the NodeMCU default" "$tmp/bin-modern" "esptool v5.4.0" 4MB \
  "esp8266:esp8266:nodemcuv2" "esptool --port /dev/null flash-id"

STUB_BIN_PATH="$HERMETIC_BASE" run_flash unknown-tabs --port /dev/null
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] && grep -q '^compile --fqbn esp8266:esp8266:nodemcuv2 ' "$tmp/stub.log" \
   && printf '%s' "$out" | grep -q 'could not read the chip.s flash size' \
   && printf '%s' "$out" | grep -q 'FQBN_ESP8266=esp8266:esp8266:generic:eesz=1M'; then
  echo "[PASS] no esptool: default layout, with the warning that names the 1MB override"
else
  echo "[FAIL] no esptool: exit $rc; output:"; printf '%s\n' "$out"; cat "$tmp/stub.log"
  fail=1
fi

STUB_BIN_PATH="$tmp/bin-modern:$HERMETIC_BASE" STUB_ESPTOOL_VERSION="esptool v5.4.0" STUB_FLASH_SIZE="" \
  run_flash unknown-tabs --port /dev/null
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] && grep -q '^compile --fqbn esp8266:esp8266:nodemcuv2 ' "$tmp/stub.log" \
   && printf '%s' "$out" | grep -q 'could not read the chip.s flash size'; then
  echo "[PASS] unreadable flash size: default layout with the warning"
else
  echo "[FAIL] unreadable flash size: exit $rc; output:"; printf '%s\n' "$out"; cat "$tmp/stub.log"
  fail=1
fi
STUB_BIN_PATH="$tmp/bin-modern:$HERMETIC_BASE" STUB_ESPTOOL_VERSION="esptool v5.4.0" STUB_FLASH_SIZE="3MB" \
  run_flash unknown-tabs --port /dev/null
rc=$?
out="$(cat "$tmp/out.txt" "$tmp/err.txt")"
if [ "$rc" -eq 0 ] && grep -q '^compile --fqbn esp8266:esp8266:nodemcuv2 ' "$tmp/stub.log" \
   && printf '%s' "$out" | grep -q "flash size '3MB' is not one this script knows"; then
  echo "[PASS] unknown flash size: default layout with the warning"
else
  echo "[FAIL] unknown flash size: exit $rc; output:"; printf '%s\n' "$out"; cat "$tmp/stub.log"
  fail=1
fi

FQBN_ESP8266="esp8266:esp8266:d1_mini" STUB_BIN_PATH="$tmp/bin-modern:$HERMETIC_BASE" \
  STUB_ESPTOOL_VERSION="esptool v5.4.0" STUB_FLASH_SIZE="1MB" \
  run_flash unknown-tabs --port /dev/null
rc=$?
if [ "$rc" -eq 0 ] && grep -q '^compile --fqbn esp8266:esp8266:d1_mini ' "$tmp/stub.log" \
   && ! grep -q 'flash.id' "$tmp/stub.log"; then
  echo "[PASS] FQBN_ESP8266 set by the caller wins: the chip is never asked"
else
  echo "[FAIL] explicit FQBN: exit $rc; stub log:"; cat "$tmp/stub.log"
  fail=1
fi

STUB_BIN_PATH="$tmp/bin-modern:$HERMETIC_BASE" STUB_ESPTOOL_VERSION="esptool v5.4.0" STUB_FLASH_SIZE="1MB" \
  run_flash unknown-tabs --port /dev/null --board esp32
rc=$?
if [ "$rc" -eq 0 ] && grep -q '^compile --fqbn esp32:esp32:esp32 ' "$tmp/stub.log" \
   && ! grep -q '^esptool' "$tmp/stub.log"; then
  echo "[PASS] --board esp32: esptool is never asked for a flash size"
else
  echo "[FAIL] esp32 layout: exit $rc; stub log:"; cat "$tmp/stub.log"
  fail=1
fi

# ── scenario 24: UPLOAD_ATTEMPTS overrides the default of 5 ──
UPLOAD_ATTEMPTS=2 upload_case "UPLOAD_ATTEMPTS=2 caps the retries" fatal-esp8266 1 2 'upload did NOT stick'

# ── scenarios 25-27: the core's python parse noise stays scoped (#173 v2) ──

# scenario 25: the plain --port flow — compile AND upload carry the scoped
# suppression, and NOTHING else records an unscoped line
run_flash unknown-tabs --port /dev/null
rc=$?
n_lines="$(grep -c . "$tmp/env.log")"
unscoped="$(grep -cv 'ignore::SyntaxWarning' "$tmp/env.log")"
if [ "$rc" -eq 0 ] && [ "$n_lines" -eq 2 ] && [ "$unscoped" -eq 0 ]; then
  echo "[PASS] scoped SyntaxWarning suppression rides exactly compile and upload"
else
  echo "[FAIL] scoped SyntaxWarning suppression: $n_lines env lines, $unscoped unscoped (exit $rc); env log:"
  cat "$tmp/env.log"; fail=1
fi

# scenario 26: an --erase flow WITH chip detection (no explicit FQBN) — every
# esptool call (version x2 for the command spellings, flash id, erase) is
# scoped too, so no esptool/python warning can leak into the log
STUB_BIN_PATH="$tmp/bin-modern:$HERMETIC_BASE" \
  STUB_ESPTOOL_VERSION="esptool v5.4.0" STUB_FLASH_SIZE="1MB" \
  run_flash unknown-tabs --port /dev/null --erase
rc=$?
n_lines="$(grep -c . "$tmp/env.log")"
unscoped="$(grep -cv 'ignore::SyntaxWarning' "$tmp/env.log")"
if [ "$rc" -eq 0 ] && [ "$n_lines" -ge 5 ] && [ "$unscoped" -eq 0 ]; then
  echo "[PASS] --erase flow: all $n_lines toolchain calls (esptool version/flash-id/erase + compile + upload) carry the scoped suppression"
else
  echo "[FAIL] --erase flow env scoping: $n_lines env lines, $unscoped unscoped (exit $rc); env log:"
  cat "$tmp/env.log"; cat "$tmp/stub.log"; fail=1
fi

# scenario 27: the mechanism itself, against the REAL python of this machine:
# a legacy escape sequence warns at parse time (python 3.12+: SyntaxWarning —
# exactly what the tester's esp8266 core 3.1.2 elf2bin.py printed) and the
# scoped env silences exactly that class. Skips cleanly when this host's
# python does not emit the class (older pythons warn as DeprecationWarning,
# a different class the script deliberately does not touch).
if command -v python3 >/dev/null 2>&1; then
  cat > "$tmp/escape_demo.py" <<'PYEOF'
import re
words = re.split('\s+', line)
PYEOF
  plain="$(python3 "$tmp/escape_demo.py" 2>&1 >/dev/null)"
  if printf '%s' "$plain" | grep -q 'SyntaxWarning'; then
    scoped="$(PYTHONWARNINGS='ignore::SyntaxWarning' python3 "$tmp/escape_demo.py" 2>&1 >/dev/null)"
    if printf '%s' "$scoped" | grep -q 'SyntaxWarning'; then
      echo "[FAIL] real python: the scoped env did NOT silence the SyntaxWarning"; printf '%s\n' "$scoped"; fail=1
    else
      echo "[PASS] real python: PYTHONWARNINGS=ignore::SyntaxWarning silences the parse-time SyntaxWarning class"
    fi
  else
    echo "[PASS] real python: this host's python does not emit SyntaxWarning for legacy escapes - wiring pinned by the stub scenarios"
  fi
else
  echo "[PASS] real python: python3 not available - wiring pinned by the stub scenarios"
fi

# ── scenarios 28-29: the argv scope reaches the recipes' python (#173 v3) ──

# scenario 28: the stub arduino-cli runs the recipe-shaped `python3 -I <probe>`
# on BOTH compile and upload (the esp8266 core 3.1.2 recipe shape: python
# comes from a PATH lookup through the core's stub tool, with -I on the
# recipe line). The python3 stub logs the env and argv it received: the
# shim's -W must sit IN FRONT of the recipe's own -I, with the env scope
# still riding — the whole chain, asserted on the wiring, not the source.
cat > "$tmp/py_probe.py" <<'PYEOF'
import re
words = re.split('\s+', line)
PYEOF
STUB_PY_LOG="$tmp/py.log" STUB_PY_PROBE="$tmp/py_probe.py" \
  run_flash unknown-tabs --port /dev/null
rc=$?
py_ok=1
[ "$rc" -eq 0 ] || py_ok=0
[ "$(sed -n 1p "$tmp/py.log" 2>/dev/null)" = "CALL=compile" ] || py_ok=0
[ "$(sed -n 2p "$tmp/py.log" 2>/dev/null)" = "PYW=ignore::SyntaxWarning" ] || py_ok=0
printf '%s' "$(sed -n 3p "$tmp/py.log" 2>/dev/null)" | grep -q '^ARGV=-W ignore::SyntaxWarning -I ' || py_ok=0
[ "$(sed -n 4p "$tmp/py.log" 2>/dev/null)" = "CALL=upload" ] || py_ok=0
[ "$(sed -n 5p "$tmp/py.log" 2>/dev/null)" = "PYW=ignore::SyntaxWarning" ] || py_ok=0
printf '%s' "$(sed -n 6p "$tmp/py.log" 2>/dev/null)" | grep -q '^ARGV=-W ignore::SyntaxWarning -I ' || py_ok=0
if [ "$py_ok" -eq 1 ]; then
  echo "[PASS] the recipes' python gets -W in front of the recipe's -I on compile and upload, env scope still riding"
else
  echo "[FAIL] the recipes' python probe did not receive the shim's -W before -I (exit $rc); python log:"
  cat "$tmp/py.log" 2>/dev/null; cat "$tmp/stub.log"; fail=1
fi

# scenario 29: the mechanism on the REAL python of this machine. The recipe's
# -I drops every PYTHON* env var (its whole point), so the env scope alone
# cannot reach the interpreter — an explicit -W argv option does, in both
# flag orders. Skips cleanly when this host's python does not emit the class
# (older pythons warn as DeprecationWarning, a different class the script
# deliberately does not touch).
if command -v python3 >/dev/null 2>&1; then
  plain="$(python3 "$tmp/escape_demo.py" 2>&1 >/dev/null)"
  if printf '%s' "$plain" | grep -q 'SyntaxWarning'; then
    env_under_I="$(PYTHONWARNINGS='ignore::SyntaxWarning' python3 -I "$tmp/escape_demo.py" 2>&1 >/dev/null)"
    argv_w_first="$(python3 -W ignore::SyntaxWarning -I "$tmp/escape_demo.py" 2>&1 >/dev/null)"
    argv_w_last="$(python3 -I -W ignore::SyntaxWarning "$tmp/escape_demo.py" 2>&1 >/dev/null)"
    if printf '%s' "$env_under_I" | grep -q 'SyntaxWarning'; then
      echo "[PASS] real python: -I drops the scoped env (the recipe shape keeps the warning — the v3 argv layer is what reaches it)"
    else
      echo "[PASS] real python: -I no longer drops the env on this interpreter — the argv layer rides along harmlessly"
    fi
    if printf '%s' "$argv_w_first" | grep -q 'SyntaxWarning' \
       || printf '%s' "$argv_w_last" | grep -q 'SyntaxWarning'; then
      echo "[FAIL] real python: an explicit -W argv option did NOT silence the SyntaxWarning under -I"; fail=1
    else
      echo "[PASS] real python: -W ignore::SyntaxWarning rides the argv and silences the class under -I (both flag orders)"
    fi
  else
    echo "[PASS] real python: this host's python does not emit SyntaxWarning for legacy escapes - wiring pinned by the stub scenarios"
  fi
else
  echo "[PASS] real python: python3 not available - wiring pinned by the stub scenarios"
fi

# ── scenario 30: a git checkout bakes its version into the compile (#160) ──
# the isolated repo copy becomes a real git checkout; the compile argv must
# carry -DFW_VERSION=<git describe> (a bare token, #241) — the same string an
# ota-deploy of this tree would publish, so a cable-flashed node never
# re-flashes over the air
# for identical code. The real git rides the PATH for this scenario only.
mkdir -p "$tmp/bin-git"
src="$(command -v git 2>/dev/null)" && ln -sf "$src" "$tmp/bin-git/git"
if [ -n "${src:-}" ]; then
  git -C "$tmp/node" init -q >/dev/null 2>&1
  git -C "$tmp/node" add -A >/dev/null 2>&1
  git -C "$tmp/node" -c user.email=test@invalid -c user.name=test commit -q -m "test copy" >/dev/null 2>&1
  ver="$(git -C "$tmp/node" describe --always 2>/dev/null)"
  STUB_BIN_PATH="$tmp/bin-git:$HERMETIC_BASE" run_flash unknown-tabs --port /dev/null
  if [ -n "$ver" ] \
     && grep -Fq -- "-DFW_VERSION=$ver" "$tmp/stub.log" \
     && grep -q "image version: $ver" "$tmp/out.txt"; then
    echo "[PASS] git checkout: the compile bakes this tree's version (-DFW_VERSION=$ver)"
  else
    echo "[FAIL] git checkout: the compile did not bake the tree's version ('$ver'); compile log:"
    cat "$tmp/stub.log" 2>/dev/null; fail=1
  fi
else
  echo "[PASS] git checkout: git not available on this host - the version bake is pinned by test_ota_deploy.sh"
fi

# ── scenario 31: not a git checkout -> honest fallback, no flag (#160) ──
# a fresh copy without .git (and, like every other scenario, no git on the
# hermetic PATH): the compile carries NO -DFW_VERSION and the script says the
# sketch's fallback stands instead of failing — the flash itself is valid.
mkdir -p "$tmp/node-nogit/arduino/ESP_node"
cp "$repo/flash-node.sh" "$tmp/node-nogit/flash-node.sh"
printf 'void setup() {}\nvoid loop() {}\n' > "$tmp/node-nogit/arduino/ESP_node/ESP_node.ino"
: > "$tmp/stub.log"
STUB_BOARD_LIST=unknown-tabs STUB_LOG="$tmp/stub.log" STUB_ENV="$tmp/env.log" \
  STUB_COUNT="$tmp/upload.count" UPLOAD_RETRY_DELAY=0 \
  PATH="$HERMETIC_BASE" bash "$tmp/node-nogit/flash-node.sh" --port /dev/null > "$tmp/out.txt" 2> "$tmp/err.txt"
if ! grep -q 'DFW_VERSION' "$tmp/stub.log" \
   && grep -q 'not a git checkout - the image reports the sketch.s fallback version' "$tmp/out.txt"; then
  echo "[PASS] not a git checkout: no version flag, the fallback is announced, the flash proceeds"
else
  echo "[FAIL] not a git checkout: expected no DFW_VERSION flag plus the fallback note; log:"
  cat "$tmp/stub.log" "$tmp/out.txt" "$tmp/err.txt" 2>/dev/null; fail=1
fi

if [ "$fail" -eq 0 ]; then
  echo "flash-node.sh port detection: ALL PASSED"
else
  echo "flash-node.sh port detection: FAILED"
fi
exit "$fail"
