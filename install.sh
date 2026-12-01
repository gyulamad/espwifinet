#!/usr/bin/env bash
# install.sh — the ONE-COMMAND install for the common case (task #279): the
# nodejs relay AND the PHP dashboard on the SAME machine (the Pi). For two
# separate machines run the halves where they belong: ./install-relay.sh on
# the relay, ./install-dash.sh on the dashboard server.
#
# It runs the two half-installers in order and stops at the first failure,
# so each part keeps its own message, settings and exit code:
#   1. ./install-relay.sh   (INSTALL.md section 1: /opt copy, npm, two fresh
#                           keys printed once, systemd service, firewall)
#   2. ./install-dash.sh    (INSTALL.md section 2: the dashboard app files
#                           into the web folder with sane modes - the folder's
#                           own install.php is copied with the other php files
#                           and does the app-level setup, #277)
# After step 1 the relay keys are on screen; after step 2 the setup-page URL
# is. Flash the node with ./flash-node.sh (sections 3-4).
#
# Settings pass through to the half-installers untouched:
#   RELAY_DIR, SERVICE_USER, NO_SYSTEMD          (the relay half)
#   DASH_DIR, DASH_USER, NO_APT                  (the dashboard half)
# Containers and machines without systemd: NO_SYSTEMD=1 is set for you when
# systemctl is missing (the relay part would otherwise refuse to run).
#
# Exit code: 0 all good, 1 failed (the failing part's message is above).
set -u

cd "$(dirname "$0")" || exit 1

say() { echo "install: $*"; }

for part in install-relay.sh install-dash.sh; do
  [ -f "$part" ] || { echo "install: FAILED: $part not found - run this from the repository root" >&2; exit 1; }
done

if [ -z "${NO_SYSTEMD:-}" ] && ! command -v systemctl >/dev/null 2>&1; then
  export NO_SYSTEMD=1
  say "no systemctl on this machine - running the relay part with NO_SYSTEMD=1"
  say "  start the relay by hand afterwards: node ${RELAY_DIR:-/opt/espwifinet/esp-relay}/server.js"
fi

say "step 1/2: the relay (nodejs)"
./install-relay.sh || {
  echo "install: FAILED at the relay step (its message is above); the dashboard was not touched." >&2
  exit 1
}

say "step 2/2: the dashboard (php)"
./install-dash.sh || {
  echo "install: FAILED at the dashboard step (its message is above); the relay IS installed - see the keys above." >&2
  exit 1
}

echo
say "done - relay and dashboard are installed on this machine"
echo "  next: open the setup page (the URL install-dash.sh printed above),"
echo "  sign in with the first login you created there, and flash your node:"
echo "    ./flash-node.sh          (INSTALL.md sections 3-4: flash + setup WiFi + save)"
exit 0
