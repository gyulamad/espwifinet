# ESP Wifi Network — base project

A small, extensible base for switching GPIOs on ESP boards from a
dashboard:

```
 browser ──► PHP dashboard (Apache/PHP on the Pi)
                │  HTTP + X-API-Key (shared secret)
                ▼
            Node.js relay (the Raspberry Pi)          firmware .bin
                ▲                        ▲                │
   outbound TCP │                        │ HTTP GET       │ upload via dashboard
   (auth line + │                        │ /firmware/*    ▼
   framed JSON) │                 ESP nodes     ◄── OTA self-update
                └────── ESP nodes ────────┘
        (behind WiFi extenders / NAT routers: no inbound port needed)
```

Each ESP node keeps **one outbound TCP connection** to the relay. That is
the key architectural decision (the push connection):
the node dials the relay, so nodes work unchanged behind WiFi extenders and
NAT routers, and the same established connection carries the relay's
commands back down (GPIO toggle, settings, OTA trigger).

Directory layout:

| path | what it is |
| --- | --- |
| `nodejs/esp-relay/` | the relay: raw TCP hub for nodes + HTTP API for the dashboard |
| `php/espdash/` | the PHP frontend: login, dashboard (one toggle), devices, logs, settings, firmware |
| `arduino/ESP_node/` | the node sketch: connection, status reporting, remote logging, OTA, GPIO |
| `tests/` | unit + e2e (Node) and logic (C++) tests; `./run_tests.sh` runs everything |

---

## 0. The scripts at a glance (automated install)

Every manual walk-through below has an automation: the shell scripts run
from the repository root; the dashboard's app-level setup runs from the
browser (install.php inside the dashboard folder, #277). The two are
complements: the shell script places the files, the web page sets them up.

| automation | automates | what it does |
| --- | --- | --- |
| `./install.sh` | sections 1-2 | **the one-command install for the common case (#279)**: relay AND dashboard on the SAME machine (the Pi) — runs `install-relay.sh`, then `install-dash.sh`, stops at the first failure (each part's message and exit code kept); machines without systemd are handled (`NO_SYSTEMD=1` is set for you) |
| `./install-relay.sh` | section 1 | copies the relay code into /opt/espwifinet/esp-relay, generates config.js with two fresh keys (printed once), installs and starts the systemd service, health-checks it, opens the firewall ports |
| `./install-dash.sh` | section 2, steps 1-2 | makes sure PHP + the curl extension exist (apt when missing), copies `php/espdash` into the web folder with sane modes, hands the folder to the web server user (the setup writes `config.php` into it), prints the first-run installer's URL — an existing `config.php` is never touched, so a re-run is an update |
| `install.php` (web, inside the dashboard folder) | section 2, step 3 | the portal's first-run installer: it walks the relay address, the relay key and the first dashboard login (checked against the live relay), writes `config.php` through the app's own setup flow and disables itself (self-delete, or an `install.lock` gate when the host refuses the unlink). `install-dash.sh` copies it with the other php files; it fetches nothing — the file placement is the script's job (#277) |
| `./flash-node.sh [--board esp8266\|esp32] [--port P] [--erase]` | section 3 | detects the node's serial port, compiles the sketch and uploads it; `--erase` factory-resets the node first |
| `./ota-deploy.sh [esp8266\|esp32\|all] [--version V] [--wait SECS]` | section 5, steps 1-2 | compiles, verifies the image, publishes it to the relay's firmware API; `--wait` polls until every online node runs the release |

A re-run never destroys settings: an existing relay `config.js` and an
existing dashboard `config.php` are left untouched, so a re-run is an
update.

**Branch note:** the scripts and this automation live on the **develop**
branch. Check out develop — or select develop in GitHub's branch picker —
before looking for them; the repository's default branch can lag behind
develop and does not carry them yet.

---

## 1. Install the relay (Raspberry Pi)

**This section, step by step, is automated by `./install-relay.sh`** (task
#159): run it from the repository root and it copies the relay into /opt,
runs `npm install`, generates config.js with two strong keys (printed once),
installs and starts the systemd service, health-checks it and opens the
firewall ports. The section below is what it does - read it to know what you
are running, or follow it by hand.

Requires Node.js ≥ 18 (`node --version`) on the Pi.

```bash
# on the Pi - start from the code itself (this section assumes your user
# is in the sudo group; `id -un` shows the name used below):
git clone https://github.com/gyulamad/espwifinet
cd espwifinet

# copy the relay into /opt and hand it to YOUR user: the relay process
# runs as your user and WRITES there (settings.json, its log files) - a
# root-owned tree is what made `npm install` fail with EACCES.
sudo mkdir -p /opt/espwifinet
sudo cp -r nodejs/esp-relay /opt/espwifinet/
sudo chown -R "$USER:" /opt/espwifinet/esp-relay
cd /opt/espwifinet/esp-relay

npm install --omit=dev

# 1) create your config
cp example.config.js config.js
nano config.js        # set relayKey and nodeKey!

# generate strong keys (run twice, one per key):
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"

# 2) try it in the foreground first
node server.js
# -> [relay] node TCP server on :7777
# -> [relay] http api on :8080
# -> [relay] discovery listening on UDP :8083
#    (health check: curl http://127.0.0.1:8080/healthz)
#
# discovery (UDP 8083) lets a node find the relay again when the router
# gave the Pi a new address (task #160). If your firewall blocks it, open
# it once:  sudo ufw allow 8083/udp   (discoveryPort: 0 in config.js = off)
```

Then make it a service that survives reboots
(`/etc/systemd/system/esp-relay.service`):

```ini
[Unit]
Description=ESP Wifi Network relay
After=network-online.target

[Service]
WorkingDirectory=/opt/espwifinet/esp-relay
ExecStart=/usr/bin/node server.js
Restart=always
User=<your login user>   # <- from `id -un`, NOT root: the relay writes its settings and logs here

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now esp-relay
```

Data written by the relay (all inside the relay folder, add to your backups):

- `data/settings.json` — GPIO pin, active level, status interval, offline
  window, node log level, node names (all editable on the settings page)
- `data/state.json` — the dashboard toggle's desired state
- `logs/<device>.log` — one JSON-lines file per node + `relay.log`
- `firmware/` — the currently served OTA image + version + md5

## 2. Install the PHP dashboard

On the same machine as the relay you do not run any of this by hand:
`./install.sh` (section 0) runs this section's script for you, right after
section 1.

**This section is automated by two complements (#277)**: `install-dash.sh`
puts the portal files on the server, and the dashboard folder's own
`install.php` does the app-level setup. Run the script from the repository
root — it makes sure PHP ≥ 8 with the `curl` extension exist (via apt when
missing and NO_APT is not set), copies `php/espdash` into the web folder
(default `/var/www/html/espdash`) with files 644 / folders 755 regardless
of the umask, hands the FOLDER to the web server user because the setup
writes `config.php` into it, never touches an existing `config.php`, and
prints the installer's URL. Then open
`http://<pi-ip>/espdash/install.php`: it walks the relay address, the
relay key and the first dashboard login (checked against the live relay
before anything is saved) through the app's own setup flow, and disables
itself once the setup is complete — the file deletes itself, or a host
that refuses the deletion gets an `install.lock` the installer then
refuses through. The manual route below is the fallback when you would
rather not use the script.

Requires PHP ≥ 8 with the `curl` extension. On Debian/Raspberry Pi OS:

```bash
sudo apt install php php-curl     # the PHP web module + the curl extension
sudo systemctl restart apache2    # loads the extension into the web server
```

Without the extension the dashboard shows a clean reminder page with these
same commands instead of a fatal error.

```bash
sudo cp -r php/espdash /var/www/html/espdash
# the setup page writes config.php INTO this folder (temp file + rename),
# so the WEB SERVER user needs write access to the folder itself - a
# root-owned folder makes setup.php fail with "could not create a
# temporary file":
sudo chown www-data:www-data /var/www/html/espdash
```

**Updating the dashboard** (a released update of the app files): re-run
`install-dash.sh` — it copies the app files EXCEPT `config.php` (the same
skip list as before), so your login and settings stay. The relay has its
own update path: re-run `install-relay.sh`.

Then open `http://<pi-ip>/espdash/setup.php` — the **initial setup page**, the safe-credentials bootstrap. It asks for the
relay URL, the relay key (checked against the live relay before anything is
saved) and the first dashboard login, and writes `config.php` for you. The
page refuses unsafe values (short passwords, the example `CHANGE-ME` keys)
and locks itself once a valid `config.php` exists — it only ever runs before
the first login exists.

Prefer doing it by hand instead of the setup page? Run the copy through
sudo — the folder belongs to the web server user (see the chown above), so
your own login cannot write into it:

```bash
cd /var/www/html/espdash
sudo cp config.example.php config.php
sudo chown www-data:www-data config.php && sudo chmod 640 config.php
sudo nano config.php
#   relay_url : http://127.0.0.1:8080 (the relay you installed above)
#   relay_key : the SAME key as relayKey in the relay's config.js
#   users     : generate a password hash and paste it:
php -r "echo password_hash('YourSecretPassword', PASSWORD_DEFAULT);"
```

The chown/chmod pair matches what the setup page writes: `config.php` ends
up owned by `www-data` — readable by the web server, hidden from the other
logins on the Pi.

Open `http://<pi-ip>/espdash/`, sign in, and you are done. The dashboard is
used over plain HTTP on a home LAN; put it behind TLS (or an SSH tunnel)
before exposing it anywhere beyond that.

## 3. Flash a node

**The compile + upload (and the optional factory-reset erase) are automated
by `./flash-node.sh`** (task #159): `./flash-node.sh [--board esp32]
[--port /dev/ttyUSB0] [--erase]` compiles the sketch with arduino-cli and
uploads it, then prints what to do next. The section below is what it does.

**Flash size.** The default ESP8266 build (NodeMCU 1.0) assumes a 4MB chip and
keeps the node's settings sector 4MB into the flash. Many clone modules carry
**1MB or 2MB** — on those the setup page's save fails with "the flash write did
not persist". `flash-node.sh` reads the chip (`esptool flash-id`, so it needs
`pip install esptool`) and builds the matching layout of the core's *generic*
board for you (1MB → `esp8266:esp8266:generic:eesz=1M`); 4MB and bigger keep the
NodeMCU default. Set `FQBN_ESP8266` yourself to override. By hand, check the
chip with `esptool --port /dev/ttyUSB0 flash-id` (esptool v3 or older:
`esptool.py … flash_id`) and pick the matching "Flash Size" in the IDE's
Tools menu with the *Generic ESP8266 Module* board.

In the Arduino IDE (or arduino-cli):

1. Install the **core for your board** (Boards Manager URL:
   `https://arduino.esp8266.com/stable/package_esp8266com_index.json`).
2. Open `arduino/ESP_node/ESP_node.ino` — ONE sketch for every supported
   ESP board: each board's core defines its own board macro and
   `board.h` picks the includes, the chip id, the watchdog feed and the GPIO
   ceiling from it. No per-board code to maintain.
3. There is NOTHING to edit: the sketch carries no config
   file. The node's WiFi network(s) AND its relay address + fleet key are
   entered on the node's own setup page after the flash (section 4) and
   stored in the node's flash; the device id derives from the chip id.
4. Board "NodeMCU 1.0 (ESP-12E module)" (or your board), Upload.
5. Open the Serial Monitor (115200) — the node logs its boot, WiFi join and
   relay connection there, and every log line also appears on the
   dashboard's Logs page.

**The first flash goes over a cable; every later update goes over the
air.** An OTA update replaces the sketch the node is already running, so a
node needs exactly ONE wired upload — this one — to receive its first
image; from then on the dashboard's Firmware page updates it together with
the rest of the fleet (section 5). To upload without opening the IDE, from
the repository root (the port is `/dev/ttyUSB0` on Linux, `COM3`-style on
Windows — take yours from the IDE's port list):

ESP8266 boards (NodeMCU, Wemos):

```bash
arduino-cli compile --fqbn esp8266:esp8266:nodemcuv2 \
    --output-dir ./build arduino/ESP_node
arduino-cli upload  --fqbn esp8266:esp8266:nodemcuv2 \
    -p /dev/ttyUSB0 --input-dir ./build arduino/ESP_node
```

ESP32 boards (WROOM32 and friends):

```bash
arduino-cli compile --fqbn esp32:esp32:esp32 \
    --output-dir ./build arduino/ESP_node
arduino-cli upload  --fqbn esp32:esp32:esp32 \
    -p /dev/ttyUSB0 --input-dir ./build arduino/ESP_node
```

Both commands handle the board's flash layout themselves (a bare
`write_flash` of the app binary is not enough on a blank ESP32 — bootloader
and partition table have to land too), which is why uploads should go
through the IDE or arduino-cli. The compiled image is the same one the
dashboard serves for OTA (section 5), so what you flash by cable and what
the fleet pulls over the air stay identical — including the version: the
script bakes this tree's `git describe` into the image (`-DFW_VERSION`,
task #160), so a cable-flashed node and an OTA image of one tree report the
same version and the node never OTA-re-flashes identical code. (The manual
`arduino-cli` commands above leave the sketch's fallback version in place;
such a node takes a staged release exactly once.)

**Start a node over (erase the flash):** the flash store survives ordinary
reflashes BY DESIGN — that is what keeps a working node working across
updates, so the IDE's normal Upload never clears it. To return a node to
factory state (credentials you can no longer fix from the dashboard, a
store you suspect is corrupted, or a node moving to a new site):

```bash
esptool --port /dev/ttyUSB0 erase-flash   # esptool v3 or older: esptool.py --port /dev/ttyUSB0 erase_flash
```

then upload the sketch again (the commands above) — the node boots blank,
its setup WiFi opens and serves until the form saves. In the Arduino IDE
the same happens in one pass: Tools → Erase Flash → **"All Flash
Contents"**, then Upload. What erase clears: the WiFi list, the relay
address + fleet key and both life-cycle flags (`provisioned`,
`setup-armed`) — the node forgets everything and introduces itself as a
fresh `espnode-setup-…` network. What it does not touch: the dashboard's
history for that device — the device id derives from the chip id, so the
node comes back under the same name with its logs intact.

**Multi-wifi:** the node knows a LIST of networks and always
(re)connects to the strongest one it can see — the WiFiMulti pattern. On
the setup page, "Add another network" adds a row per network (different
floors, rooms or extenders); every row has its own Remove button. The
node's flash sector holds up to 30 networks — the form refuses row 31 with
that reason, never dropping a row silently:

On every boot (and whenever the link drops) the node scans, picks the
strongest KNOWN network and connects. While online it re-evaluates only
when the signal degrades below -75 dBm, and only hands over when another
known network beats the current one by at least 8 dB — a healthy link is
never churned. The tuning knobs (`WIFI_WEAK_RSSI_DBM`, `WIFI_ROAM_MARGIN_DB`,
...) sit at the top of `wifi.h`.

The node needs no port forwarding: it dials the relay itself. Behind an
extender/NAT router it behaves identically — if the link goes half-open,
the node detects the silence and reconnects on its own.

**If the relay's address changes** (the router gave the Pi a new one), the
node does not stay lost: while its connection is down it asks the network
"where is the relay?" with a small UDP probe (to the stored address, then
a broadcast, then a sweep of the subnet — UDP 8083, the relay's
`discoveryPort`). Only the real relay answers (it proves it knows the
fleet's nodeKey without ever sending it), the node stores the address it
answered from and restarts into it. Nothing to reconfigure by hand; the
relay's log page shows each search. Set `discoveryPort: 0` in config.js to
switch the responder off.

**GPIO choice:** the dashboard's Settings page defines the pin the big
On/Off toggle drives on every node. Default is GPIO 5 (D1 on NodeMCU/Wemos).
Avoid 0/1/2/3/15 (boot/serial strap pins) unless you know the wiring — the
settings page warns about them.

## 4. First install over the air (no cables)

The node carries no config file at all: its flash store is the only
credential and relay-configuration source, and the node knows WHERE it is
in its life. The
setup WiFi opens exactly when the first install is not complete — never
again on a mere outage.

| When the setup WiFi opens | |
| --- | --- |
| The node has NEVER joined a stored network (`provisioned` flag unset in flash): factory state, or credentials saved but never connected with | immediately after boot, and it serves until the form is saved — however long that takes |
| SETUP_MODE armed from the dashboard (the maintenance switch below) | immediately after boot, regardless of the provisioned flag; the window **holds while a phone/laptop is joined** (task #160) and **windows repeat** until the form saves or SETUP_MODE is disarmed — no reflash and no boot-time sprint needed |
| A provisioned node (first install complete) that lost its WiFi | NEVER — it retries with the normal scan/connect flow; no captive portal reappears where anyone nearby could join it |

Every bounded window is idle-aware (task #160): the countdown measures the
time the setup WiFi sat EMPTY, not the time since it opened. A joined
station is somebody mid-setup — their session holds the window open; when
the setup WiFi is empty again for a full window, the node hands back to its
normal flow (and, while SETUP_MODE is armed, reopens the window about a
minute later).

How the first install goes:

1. Power the node. Its setup WiFi appears as **`espnode-setup-`** plus the
   last 3 bytes of the chip id in lowercase hex, e.g. `espnode-setup-d4e5f6`
   — unique per board, so several bare nodes never collide.
2. Join it from a phone. The WPA2 password is **`espnode1234`** unless the
   build overrides it (`ESPNET_SETUP_AP_PASSWORD` as a -D build flag). The
   phone's captive-portal popup opens the setup page by itself; otherwise
   browse to **http://192.168.4.1/**.
3. Fill one row per network: name, password — or tick "open network" for a
   network without one (the "Add another network" button adds rows, each
   with its own Remove button). A blank password field on a row whose
   network is already stored keeps that password. The node always joins the
   STRONGEST of the saved networks, so list every floor/extender the node
   may sit on. Every password box has a **Show** button next to it (task
   #171): tap it to see what you typed while proofreading — tap again to
   hide.
4. Fill the **Relay** section: the nodeKey comes FIRST (so you can use the
   autofill), then the Pi's IP or hostname, then the port (blank
   means 7777). The key box has the same
   **Show** button — the nodeKey is a long hash nobody can proofread blind.
   Type the nodeKey and click out of the box: while the relay address field
   is still empty, the node looks for the relay on the network (a short UDP
   discovery probe — the same mechanism the background search uses) and
   fills the address in for you. The search only works while the node is
   joined to a WiFi network — a node in maintenance setup is; a factory
   node is not on any network yet and says so, so type the address there.
   The key is used only to verify the relay's signed answer; it is never
   sent in the probe. The node cannot do its job without the relay
   fields, so the save refuses to store
   half a configuration: the WiFi list and the relay settings are written
   together or not at all. The key is never shown back — a blank field
   keeps the stored one.
5. **Save and restart** — the page refuses anything incomplete without
   storing half of it (all-or-nothing), writes the list to the node's flash
   and restarts the node. The setup WiFi disappears; the node joins the
   strongest saved network and dials the relay as usual.

Details worth knowing:

- The setup page is served by the node itself (a captive DNS + a small HTTP
  server behind the WPA2 gate), with the same hardening the dashboard pages
  carry: a per-session CSRF token on the POST, strict request parsing with
  size caps, security headers, HTML-escaped output, and passwords are never
  echoed back into the page.
- **If a save ever answers "Could not write … to flash (…)"**, the reason in
  parentheses names the exact stage (task #171) and the serial monitor
  (115200, section 3 shows the command) carries the same line — send that
  line to the task board when asking for help. "the flash write did not
  persist" means the board refused the write: on an ESP32 that has been the
  build's ESP32 core version — the node's whole EEPROM space is one
  4096-byte NVS blob, and cores older than arduino-esp32 2.0.0 (the 1.0.x
  line, ESP-IDF 3.x) cap NVS blobs at 1984 bytes, so every save fails;
  `flash-node.sh` refuses to compile for esp32 on such a core. The ESP8266
  stores the same space in a real flash sector and has no such limit.
- The flash store is the ONLY credential source. The store also carries two flags: `provisioned` (set the
  moment the node's first WiFi connect succeeds, so a power cut right after
  cannot resurrect the setup WiFi) and `setup-armed` (cleared by the setup
  form's save). To start a node over from scratch, erase the flash —
  section 3, "Start a node over (erase the flash)" walks both ways (esptool
  or the IDE's "Erase Flash: All") and says what is cleared and what is
  kept. Reflashing the sketch alone does NOT clear the store, which is what
  keeps a working node working across updates.
- **Re-entering setup deliberately (SETUP_MODE):** the dashboard's
  Settings page has a "WiFi setup re-entry" maintenance switch. While it is
  ON, every node that (re)boots opens its setup WiFi instead of connecting;
  the setup form's save clears the armed flag on that node. Since task #160
  the armed session cannot strand a node any more: the window holds while
  your phone/laptop stays joined, and if the window hands back it REOPENS
  about a minute later — so take your time, the form will not vanish under
  you. Switching SETUP_MODE OFF on the dashboard disarms the nodes that
  never saved: the command reaches a node between two windows (when it is
  connected to the relay again), and it then stops reopening the setup
  WiFi. The switch is fleet-wide by design (the relay's settings are one
  set), so treat it as a wrench, not a switch you leave on — but a stuck
  session is now fixed by turning it OFF, not by a reflash.
- The setup WiFi never opens while the node is connected and healthy, and
  never on a provisioned node in a WiFi outage. The setup WiFi's own password is public (it ships in
  the repository) — the gate keeps drive-by neighbours out, and the page
  can only write the WiFi list, nothing else.

## 5. OTA firmware updates

**Steps 1-2 of this section are automated by `./ota-deploy.sh`** (task
#159): copy `ota.example.conf` to `ota.conf`, fill in the relay's URL and
API key once, then `./ota-deploy.sh [esp8266|esp32|all] [--version V]
[--wait SECS]` compiles the sketch, checks the image magic, publishes to the
relay's firmware API and (with `--wait`) reports every node's version until
the online fleet runs the release. **A missing board core installs itself**
(task #206): `esp8266:esp8266` / `esp32:esp32` are third-party platforms the
default arduino-cli index does not know, so the script runs
`arduino-cli core update-index` + `core install` with the boards manager URL
from this document when `core list` lacks one, and stops with the by-hand
commands only if that install fails. The section below is what it does, by
hand.

**The firmware endpoints answer on both relay listeners** (task #282). The
node's OTA client fetches `http://<relay>:<port>/firmware/version` from the
same port its stored setup uses for the push connection (7777 by default),
while the endpoints are served by the HTTP API (8080) — so with the
documented install the version check used to die on the raw TCP listener
(`ota: version check failed, retry in 300 s` forever, the #278 log line).
The relay now recognises a firmware HTTP request arriving on the node port
and serves it from the same Express app; every other line on that port
keeps the node protocol unchanged. No node or configuration change is
needed — already-flashed nodes pick up OTA on their next check.

**The published version rides inside the image (task #160).** A node checks
the relay about once a minute and compares the SERVED version against what
its own image reports (`FW_VERSION`). The deploy script therefore compiles
with `-DFW_VERSION=<version>` — a BARE TOKEN, no quotes (task #241: each
arduino-cli release wraps or unwraps a build property differently, so a
quoted value survives one shell layer and reaches the compiler as stray
backslashes around the macro on the next) — so an image reports exactly the
version it was deployed under: every node takes each published release
exactly once and then stops. An image compiled WITHOUT that flag always
reports the sketch's inline fallback (`2.0.0`), never matches, and every
node behind the relay re-flashes + restarts about once a minute, forever —
the node never comes online, and each cycle overwrites whatever newer
firmware it ran with the staged image. If your fleet shows that loop (a node
"keeps rebooting" since an update), publish any image with the current
`ota-deploy.sh` — every looping node takes it in one cycle and stays.

OTA replaces the sketch a node is ALREADY running, so it never serves as
the first install: flash a node's first image over a cable (section 3,
including the arduino-cli upload commands), and let this section take over
from the first release on.

1. Export/compile the sketch as a binary, e.g. with arduino-cli — the
   version you will publish MUST ride in the image (see above), so the
   manual command carries the same flag the script does (a bare token, no
   quotes; the sketch turns the token into the string):
   ```bash
   arduino-cli compile --fqbn esp8266:esp8266:nodemcuv2 \
       --build-property "compiler.cpp.extra_flags=-DFW_VERSION=1.0.1" \
       --output-dir ./build arduino/ESP_node
   # -> ./build/ESP_node.ino.bin

   For a node on the other supported board: install its **core** (Boards
   Manager URL `https://espressif.github.io/arduino-esp32/package_esp32_index.json`),
   pick your exact board instead, and compile the SAME sketch folder:

   arduino-cli compile --fqbn esp32:esp32:esp32 \
       --output-dir ./build arduino/ESP_node
   # -> ./build/ESP_node.ino.bin (that board's image)

   GPIO legs are board-dependent: the ceilings and the excluded flash/strap
   pins live in `board.h`, and the guard there refuses a pushed pin the
   connected board cannot drive and keeps its current leg, so a pushed
   setting can never brick the node. The settings page repeats the safe
   range for the fleet.
   ```
   Without the `-DFW_VERSION` flag the image reports the sketch's fallback
   and every node re-flashes it once a minute (the boot loop above) — the
   sketch's inline default is only for IDE builds, there is nothing to bump.
2. Dashboard → Firmware → set the version, upload the `.bin`. The version
   you set here must be the SAME string the image was built with
   (`-DFW_VERSION`), or the fleet's first check flashes it all over again.
   **Flash sizes.** The relay keeps ONE image per chip type (`esp8266`,
   `esp32`), and an ESP8266 node refuses an update whose image was built for a
   larger flash than its chip has (the core's updater: "new Flash config
   wasn't fit"; the node keeps running its current firmware). So the esp8266
   image you publish must be built for the layout of the nodes that should
   take it: `FQBN_ESP8266` in `ota.conf` (e.g. `esp8266:esp8266:generic:eesz=1M`
   for a 1MB fleet). **A fleet that mixes 1MB and 4MB ESP8266 chips is not
   served by one image yet** — flash such nodes by cable (`flash-node.sh`
   picks each chip's layout) and keep OTA to nodes of one flash size.
3. Nodes check the relay once a minute; when the served version differs
   from theirs they download, flash, log every step and reboot. Because the
   image carries the published version, each node takes a release exactly
   once and reports it afterwards. Watch the Devices page's Firmware column
   (and the Logs page) as the fleet updates.

## 6. First bring-up walkthrough

1. Power a node → it appears on the Dashboard/Devices page within seconds
   (status: online, SSID, signal strength, firmware version, heap).
2. Click the big toggle → `gpio on` in the relay log, the node's log shows
   `gpio on on pin 5`, and the measured state arrives as an ack.
3. Settings → set the GPIO pin, the status cadence, the offline window, the
   node log level or names → saved and pushed to every online node
   immediately (offline nodes get it on their next reconnect). The settings
   page also shows the relay's read-only system summary (ports, key status,
   staged OTA image) — those are startup values from `config.js` on the Pi.
4. Logs → pick a node or the relay → the last 200 entries, newest first.

## 7. Troubleshooting

| Symptom | Where to look |
| --- | --- |
| Node never appears | relay log (`Logs → relay`): "rejected connection" = the node's stored fleet key (typed on its setup page) does not match the relay's `nodeKey` in `config.js`; "replacing stale/conflict" = two boards share one `DEVICE_ID`. |
| Node shown offline but LEDs on | it is connected but silent — check WiFi strength on the Devices page; the relay closes half-open links automatically. |
| Toggle shows "delivered to 0" | no node online right now — offline nodes catch up the moment they reconnect (desired state is persisted). |
| OTA never updates | Firmware page shows what the relay serves; node logs show each check. A refused upload means the file is not an ESP image (missing 0xE9 header). |
| A node keeps rebooting since an update (never stays online; the serial log shows an OTA flash + restart about every minute) | pre-#160-v4 deploys published images that report the sketch's fallback version instead of the served one, so the node re-flashed the staged image at every check — see the version contract in section 5. Recover without touching the node: deploy any image with the current `ota-deploy.sh` (the esp8266 core must be installed for it — see task #206 if `ota-deploy` says the platform is missing); every looping node takes it in one cycle. |
| A settings save answers with old bounds ("must be an integer between 2000 and 600000") | the relay or the dashboard on your host predates task #191 — re-run `install-relay.sh` to update the relay; the dashboard: replace its app files by hand (the manual route in section 2) or re-run `install-dash.sh` — it keeps an existing `config.php`. A node can also serve stale-looking values while it is stuck in the OTA loop above, because each cycle overwrites it with the staged image. |
| Dashboard shows "relay unreachable" | the relay service is not running or `relay_url`/`relay_key` in `config.php` do not match the relay's `config.js`. |
| `setup.php` says "could not create a temporary file" | the web server cannot write the `espdash` folder — `sudo chown www-data:www-data /var/www/html/espdash` (`www-data` is the Debian/Raspberry Pi OS default; `ps aux | grep php-fpm` shows yours), then reload the page. The page detects this itself and shows the same fix before you fill the form. |
| The `espnode-setup-…` WiFi does not appear | the node is provisioned (it has completed a first successful WiFi connect, flag stored in flash) and SETUP_MODE is not armed — a provisioned node never auto-opens the setup WiFi. To re-enter setup deliberately: Settings page → "WiFi setup re-entry" ON, power-cycle the node, then join the setup WiFi when it appears (with SETUP_MODE armed the window repeats about every minute until you save or the switch goes OFF — task #160). The serial monitor shows the boot decision. |
| Node joined nothing after a save | wrong password or hidden network. After a save the node goes straight to joining the saved network(s); if it has not connected once after about a minute it opens its setup WiFi again for a minute at a time, so rejoin `espnode-setup-…` from your phone and fix the row (a blank password field keeps the stored one). The window holds while your phone stays joined (task #160). Once a node has connected successfully it no longer does this: arm SETUP_MODE on the dashboard and power-cycle it instead. The save disarms the node again. To start over completely, erase the flash (section 3, "Start a node over (erase the flash)"). |
| The setup WiFi vanished while I was typing (portal died mid-form) | pre-#160 firmware closed every bounded window on a 60 s clock even with a phone joined; the phone then fell back to its home WiFi and a provisioned node never reopened the portal (the "only a reflash helps" trap). Update the node (OTA or a reflash once) — from then on a joined phone holds the window open and, while SETUP_MODE is armed, the window reopens about every minute until saved or disarmed. Until the node runs the new firmware, power-cycle it and join quickly, then stay joined. |
| The serial log says reset reason `Brownout`, or the node restarts when its WiFi starts | the board's power is too weak for the radio: use a short, good USB cable and a port or charger that can deliver at least 500 mA (not an unpowered hub or a thin cable), and avoid powering it from a pin header with a long wire. No setting in the firmware can compensate for it. |
| The setup page hangs after "Save and restart" | open the Serial Monitor (115200) BEFORE pressing save and watch the `[setup]` lines: `connection accepted` → `POST /save` → `save: both flash stores written` → `reply 200 sent` → `setup: saved - restarting now`. The last line that appears is where it stopped. After the restart the first `boot:` lines print the reset reason: `Exception`, `Hardware Watchdog` or `Software Watchdog` (instead of a software restart) means the node crashed during the save. While the setup WiFi is up an `alive:` line prints every few seconds (phones joined, open connections, free heap, lowest free stack). Passwords and keys are never printed. |
| The save answers "Could not write … to flash (…)" | the reason in parentheses names the failing stage and the serial monitor carries the same `[setup]` line. On an ESP32, "the flash write did not persist" with every save failing has been the ESP32 core version: the node's EEPROM space is one 4096-byte NVS blob and cores older than arduino-esp32 2.0.0 cap NVS blobs at 1984 bytes — `flash-node.sh` refuses that build; upgrade the core (`arduino-cli core update-index && arduino-cli core install esp32:esp32`) and flash again. The ESP8266 stores the blob in a real flash sector and has no such limit — but on an ESP8266 with a **1MB or 2MB chip flashed with the 4MB NodeMCU layout** every save fails the same way (the settings sector lies beyond the chip): check `esptool --port /dev/ttyUSB0 flash-id` and re-flash with `./flash-node.sh` (it builds the chip's own layout; section 3, "Flash size"). |
| `cp config.example.php config.php` says "Permission denied" | the `espdash` folder belongs to the web server user, so your own login cannot write there — run the manual copy through sudo as shown in section 2 (or use the setup page, which writes the file as the web server user). |

## 8. Running the tests

```bash
./run_tests.sh
```

- **Node unit tests** — relay decision logic (protocol framing, settings
  validation incl. the offline window and log level, device snapshots, log
  files, firmware rules).
- **Node e2e test** — starts the real relay on scratch ports, connects a
  simulated node over raw TCP (the same bytes the sketch sends) and walks
  the whole feature set: auth, status with SSID/RSSI, toggle delivery + ack,
  settings push (now incl. the log level), the `/api/config` system
  summary, logs, firmware upload/version/download, and the settings-driven
  offline window (a silent node flips to offline inside the saved window).
- **C++ logic tests** — the sketch's net/wifi/log/OTA modules compiled
  against a stub Arduino environment (g++): JSON readers, framing parity
  with the relay, message dispatch (incl. the pushed log level), repeat
  suppression, the log-level queue filter, strongest-network picking and
  the scan → connect → roam cycle. The radio/flash paths still need real
  hardware.
