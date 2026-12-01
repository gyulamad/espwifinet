# ESP Wifi Network (base project)

[![CI](https://github.com/gyulamad/espwifinet/actions/workflows/ci.yml/badge.svg)](https://github.com/gyulamad/espwifinet/actions/workflows/ci.yml)

Base architecture for switching GPIO legs on a fleet of ESP nodes from
one dashboard — the starting point for later home-automation
development (the Home automation project).

- **Relay** (`nodejs/esp-relay/`, Node.js on a Raspberry Pi): one raw TCP
  hub the nodes dial into (works behind WiFi extenders/NAT), one HTTP API
  for the PHP frontend, OTA firmware serving, per-device remote logs, and
  a UDP discovery responder so a node can find the relay again when its
  stored address stopped answering (task #160).
- **Frontend** (`php/espdash/`, PHP): an initial setup page that writes
  config.php on first run, login, a dashboard with one card per REGISTERED
  device — live status (online, WiFi SSID, signal strength) plus a toggle
  for every leg registered to that device, with a confirmation loader that
  spins until the NODE acknowledges the new state (task #189) —, a Devices
  page with every node's connection status + SSID + signal strength and
  one-click device registration/forget (a registered device is never
  forgotten: it stays visible while offline and across relay restarts),
  Logs, Settings (GPIO pin, reporting cadence, offline window, node log
  level, names, per-device PIN registration — only registered legs are
  switchable — plus the relay's read-only system summary), Firmware upload.
- **Node** (`arduino/ESP_node/`, Arduino sketch, one source tree for every
  supported ESP board — board.h carries the few board-specific
  bits): multi-network WiFi
  management that always (re)connects to the strongest known network
  (the WiFiMulti pattern), outbound relay connection with
  framed-JSON protocol, status reports (SSID, RSSI, heap, uptime), in-band
  remote logging with repeat suppression and a settings-driven level
  filter, OTA self-update, settings-driven GPIO plus a per-leg table that
  holds and switches every registered leg independently (task #189), auto
  relay discovery
  (the node finds the relay again when the router gave it a new address,
  task #160), and a cable-free first
  install: a node whose first WiFi connect has never happened opens
  its own `espnode-setup-xxxxxx` WiFi where a phone picks the networks; the
  flash store is the node's only credential list.
- **Scripts** (`install.sh`, `install-relay.sh`, `install-dash.sh`,
  `flash-node.sh`, `ota-deploy.sh`): the steps of INSTALL.md sections
  1-2-3-5 automated (task #159; the two dashboard installers are
  complements again since #277) — the one-command install for the common
  case (`install.sh`, #279: relay AND dashboard on the same machine, the
  two half-installers in order, stopping at the first failure), the
  Pi-side relay installer, the dashboard file-placement script
  (copies php/espdash into the web folder with sane modes, checks PHP +
  curl, hands the folder to the web user; an existing config.php is never
  touched, so a re-run is an update) and the dashboard folder's own
  first-run installer `install.php` (relay address, relay key, first
  dashboard login through the app's own setup flow, then it disables
  itself), the one wired node flash and the OTA release publisher (with
  `--wait` it reports the fleet's versions).
- **Tests** (`./run_tests.sh`): Node unit + e2e (real relay, simulated
  node), a discovery e2e (the real relay answers UDP probes; the firmware's
  real search code finds it over real sockets) + C++ logic tests against
  stub Arduino headers.

Design decisions worth knowing (each documented in the code):

- The wire protocol is `[4-byte BE length][JSON]` after a one-time
  `<deviceId>\t<apiKey>\n` auth line.
- Commands travel **down the node's own outbound connection**; nodes that
  were offline during a toggle catch up on reconnect because the relay
  re-sends the persisted desired state on every connect. Per-device leg
  registration (#189) rides the same idea: a registered leg's desired
  state is persisted per device+pin, and a reconnecting node receives one
  set_gpio per registered leg. The legacy single-leg toggle (settings pin,
  one state for every node) still works unchanged for fleets that never
  register legs.
- WiFi is a LIST, not a value: the node (re)connects to the strongest
  known network and roams only when the current link degrades, so a healthy
  link is never churned. The setup wizard and the settings page gather
  every value the install needs; the relay's ports/keys stay in
  config.js on purpose — they need a restart, so the page shows them
  read-only instead.
- When the relay's address changes (the router gave the Pi a new one),
  the node notices its stored address stopped answering and asks the
  network with a small UDP probe ("ESPNET1?" + a fresh nonce, UDP 8083).
  Only a machine that knows the fleet key can answer correctly (an
  HMAC, the key itself is never sent), and the node stores the address
  that answered, then restarts into it — the same mechanism the camera
  project (espcamsys2) ships. A healthy system never sends a packet.
- The node carries NO config file at all: the sketch has nothing to
  edit — the WiFi list AND the relay address + fleet key live in its flash
  store, written by the node's own setup page, so a flashed binary plus one
  phone visit is a complete install and the end user never touches source
  code. The store also carries a `provisioned` flag (the first successful
  WiFi connect happened) and a `setup-armed` flag (the dashboard's
  SETUP_MODE maintenance switch). The setup WiFi opens exactly while the
  first install is not complete or setup is armed, and NEVER on a
  provisioned node in an outage: a WiFi outage retries, it does not open a
  captive portal. A bounded window is idle-aware and reopens (task #160):
  it holds while a station is joined (nobody's form session dies under a
  countdown), it hands back only after sitting empty, and while SETUP_MODE
  is armed the windows repeat — until the form saves (which disarms) or the
  dashboard disarms, so a maintenance session can always be finished or
  cancelled without a reflash. The store is validated on every load; a
  damaged one reads as "no credentials" (which means the portal, not
  garbage on the wire).
- Every module keeps its decision logic in pure functions/classes and the
  IO in thin wrappers, which is what makes the relay unit-testable and the
  sketch desktop-testable without hardware.
- Security baseline: shared secrets for both hops (node→relay, PHP→relay,
  constant-time compared), session login with CSRF tokens and CSP for the
  dashboard, length caps on every wire buffer, HTML escaping via one
  helper, no shell exec anywhere. The node's setup page carries
  the same baseline: WPA2-gated AP, per-session CSRF token, strict bounded
  request parsing, security headers, and passwords are never echoed.

See **INSTALL.md** for setup (Pi, PHP, flashing, OTA, troubleshooting) and
**acronym.md** for every acronym the docs use.
