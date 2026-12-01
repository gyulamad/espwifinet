'use strict';

// server.js — the ESP Wifi Network relay, run on the Raspberry Pi.
//
// Two listeners, one process:
//   - a raw TCP server (config.nodePort): every ESP node opens ONE
//     outbound connection here, authenticates with "<deviceId>\t<apiKey>\n"
//     and then exchanges [4-byte BE length][JSON] messages. Outbound-only is
//     what lets nodes sit behind WiFi extenders and NAT routers: the node
//     dials us, so no router configuration is needed, and the same
//     connection carries our commands back to the node (set_gpio), which is
//     impossible to do from outside a NAT.
//   - an Express HTTP API (config.port) for the PHP frontend, authenticated
//     with the shared relayKey via X-API-Key. The PHP app is the only HTTP
//     client that matters (the operator's browser talks to PHP, not to us).
//
// Decision logic lives in lib/ as pure functions (unit tested under
// tests/node/); this file wires it to net/Express/fs — the split is what
// makes the relay testable.

const net = require('net');
const dgram = require('dgram');
const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

// config.js is the operator's file (gitignored). For a fresh checkout/zip it
// may not exist yet: fall back to example.config.js with a loud warning so
// the test suite still runs; production installs copy example.config.js.
const baseConfig = (() => {
  try {
    return require('./config');
  } catch (e) {
    if (e.code !== 'MODULE_NOT_FOUND' || !String(e.message).includes('./config')) throw e;
    console.warn('[config] config.js not found — using example.config.js (CHANGE-ME keys); copy example.config.js to config.js and edit it');
    return require('./example.config.js');
  }
})();
const protocol = require('./lib/protocol');
const devices = require('./lib/devices');
const { deadLinkGraceMs } = require('./lib/devices');
const discovery = require('./lib/discovery');
const registry = require('./lib/registry');
const { SettingsStore } = require('./lib/settings');
const { LogWriter } = require('./lib/logwriter');
const { Throttle } = require('./lib/throttle');
const gpiostate = require('./lib/gpiostate');
const firmware = require('./lib/firmware');
const { envOr, errorMessage, readJsonFile, writeFileAtomic, ensureDir, truncate } = require('./lib/util');

// ── Config: config.js is the baseline, env vars override (PORT, NODE_PORT,
// RELAY_KEY, NODE_KEY) so tests can run two relays side by side. ──
const PORT = Number(envOr(process.env, 'PORT', baseConfig.port));
const NODE_PORT = Number(envOr(process.env, 'NODE_PORT', baseConfig.nodePort));
const RELAY_KEY = envOr(process.env, 'RELAY_KEY', baseConfig.relayKey);
const NODE_KEY = envOr(process.env, 'NODE_KEY', baseConfig.nodeKey);
const DATA_DIR = envOr(process.env, 'DATA_DIR', path.join(__dirname, 'data'));
const LOG_DIR = envOr(process.env, 'LOG_DIR', path.join(__dirname, 'logs'));
const FIRMWARE_DIR = envOr(process.env, 'FIRMWARE_DIR', path.join(__dirname, 'firmware'));

// How long a node may stay silent (no status/pong) before the dashboard
// shows it offline. #191: the seed value (config.js/env) has no enforced
// ratio to the status interval any more — the settings page is the single
// place the window is governed, defaults are 1s reports / 3s window.
const OFFLINE_AFTER_MS = Number(envOr(process.env, 'OFFLINE_AFTER_MS', baseConfig.offlineAfterMs));

// ── Discovery (task #160): how a node finds us again when the address it
// has stored stops answering (the router gave the Pi a new one). The node
// asks the network with a small UDP probe; this answers it, proving it knows
// nodeKey without ever sending the key (lib/discovery.js). Optional:
// discoveryPort 0 switches it off. It must equal the firmware's
// ESPNET_DISCOVERY_PORT, and the Pi's firewall has to let UDP in on it.
const discoveryCfg = discovery.resolveDiscoveryPort(envOr(process.env, 'DISCOVERY_PORT', baseConfig.discoveryPort));
for (const w of discoveryCfg.warnings) console.warn(`[config] ${w}`);

const app = express();
// Baseline security headers first, so every response carries them.
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'DENY');
  next();
});
app.use(express.json({ limit: '64kb' }));
app.use(express.raw({ limit: 2 * 1024 * 1024, type: 'application/octet-stream' }));

// Every /api route requires the shared relay key. Compared in constant time
// with a length guard first so the secret's length is not leaked by timing.
function requireRelayKey(req, res, next) {
  const keyBuf = Buffer.from(req.get('X-API-Key') || '');
  const refBuf = Buffer.from(RELAY_KEY);
  if (keyBuf.length !== refBuf.length || !crypto.timingSafeEqual(keyBuf, refBuf)) {
    // #189 v2: the documented failure shape is 4xx + {errors:[...]} — the old
    // singular {error} body was invisible to the dashboard's error chain and
    // rendered as a blind "The relay refused the request." there.
    res.status(401).json({ errors: ['unauthorized — the X-API-Key header must carry the shared relay key'] });
    return;
  }
  next();
}
app.use('/api', requireRelayKey);

ensureDir(DATA_DIR);
ensureDir(LOG_DIR);
ensureDir(FIRMWARE_DIR);

const settingsStore = new SettingsStore(path.join(DATA_DIR, 'settings.json'), readJsonFile);
for (const w of settingsStore.warnings) console.warn(`[settings] ${w}`);

// The persistent fleet registry (#189): registered devices and their
// registered GPIO legs survive relay restarts; the in-memory fleet map
// below does not, and the snapshot merge is what keeps a registered node
// visible while it is offline.
const registryStore = new registry.RegistryStore(path.join(DATA_DIR, 'registry.json'), readJsonFile);
for (const w of registryStore.warnings) console.warn(`[registry] ${w}`);

const logs = new LogWriter(LOG_DIR);
const logsWarning = (msg) => logs.append({ level: 'warn', device: 'relay', msg });
const logsError = (msg) => logs.append({ level: 'error', device: 'relay', msg });

// ── Fleet state (memory) + persisted desired state (disk) ──
const connected = new Map(); // deviceId -> net.Socket of the live connection
const fleet = new Map(); // deviceId -> device info record (survives disconnects)
// #278: sockets the liveness sweep itself destroyed. The close event of a
// deliberate destroy fires asynchronously and must not re-label the drop
// ('socket closed') over the reason the sweep had just written ('silent').
const sweepDestroyed = new WeakSet();
const GPIO_STATE_FILE = path.join(DATA_DIR, 'state.json');
let desiredGpio = gpiostate.loadGpioState(GPIO_STATE_FILE, readJsonFile);

function deviceRecord(deviceId) {
  let dev = fleet.get(deviceId);
  if (!dev) {
    dev = devices.createDeviceInfo(deviceId, Date.now());
    fleet.set(deviceId, dev);
  }
  return dev;
}

function markSeen(deviceId, socket) {
  const dev = fleet.get(deviceId);
  if (!dev) return;
  dev.lastSeen = Date.now();
  // #278: a record the sweep marked offline recovers the moment the SAME
  // live connection speaks again. A stall past the presence window is not a
  // disconnect — but only the auth handler used to set this flag back, so a
  // node that stalled and resumed without redialing stayed offline forever
  // until its next reconnect.
  if (!dev.online && connected.get(deviceId) === socket) {
    dev.online = true;
    logs.append({ level: 'info', device: deviceId, msg: 'back online: the same connection resumed' });
  }
}

// Sends one message object to a node's connection. Returns false when the
// socket is gone or the message could not be encoded (never throws into the
// caller's loop).
function sendToNode(deviceId, obj) {
  const sock = connected.get(deviceId);
  if (!sock || sock.destroyed) return false;
  const buf = protocol.encodeMessage(obj);
  if (!buf) {
    logsError(`could not encode message for ${deviceId} (type ${obj && obj.type})`);
    return false;
  }
  sock.write(buf);
  return true;
}

// The settings payload every node needs right after auth (and whenever the
// settings page saves): the GPIO pin, the active level, its status cadence
// and the lowest log level the node queues (#36 — all of it settings-page
// editable now).
function settingsMessage() {
  const s = settingsStore.get();
  return {
    type: 'settings',
    gpioPin: s.gpioPin,
    gpioActiveHigh: s.gpioActiveHigh,
    statusIntervalMs: s.statusIntervalMs,
    minLogLevel: s.minLogLevel,
    setupMode: s.setupMode, // #135 v2: the SETUP_MODE maintenance switch
  };
}

// The desired GPIO state travels as its own message: nodes apply it on hello
// (so a node that missed a toggle while offline catches up) and on every save.
function gpioMessage() {
  const s = settingsStore.get();
  return { type: 'set_gpio', state: desiredGpio, pin: s.gpioPin, activeHigh: s.gpioActiveHigh };
}

// Pushes settings + desired GPIO to one node (used on connect and on save).
// A device with registered legs (#189) gets ONE set_gpio per registered pin
// (its persisted desired state, default 'off') instead of the legacy global
// message — its legs are exactly the ones the operator registered, nothing
// else. Devices without registered pins keep the legacy behaviour unchanged.
function pushConfig(deviceId) {
  sendToNode(deviceId, settingsMessage());
  const pins = registryStore.pinsFor(deviceId);
  if (pins.length > 0) {
    const s = settingsStore.get();
    const pinStates = gpiostate.loadPinStates(GPIO_STATE_FILE, readJsonFile);
    for (const pin of pins) {
      sendToNode(deviceId, {
        type: 'set_gpio',
        state: gpiostate.desiredPinStateFor(pinStates, deviceId, pin),
        pin,
        activeHigh: s.gpioActiveHigh,
      });
    }
  } else {
    sendToNode(deviceId, gpioMessage());
  }
}

// ── Node TCP server ──
const nodeServer = net.createServer((socket) => {
  socket.setNoDelay(true);
  let authed = false;
  let deviceId = null;
  let buffer = Buffer.alloc(0);

  socket.on('error', () => { /* ECONNRESET etc. — the close handler cleans up */ });

  socket.on('close', () => {
    if (!authed) return; // never authed: nothing registered
    // Only clean up if this socket is still the registered one: when a node
    // reconnects we destroy the old socket first, and the old socket's close
    // event must not kick out the new connection (it fires asynchronously).
    if (connected.get(deviceId) !== socket) return;
    connected.delete(deviceId);
    const dev = fleet.get(deviceId);
    if (dev) {
      dev.online = false;
      // #278: a socket the sweep itself destroyed is a 'silent' drop — the
      // close event of the deliberate destroy used to overwrite the reason
      // the sweep had just written, so every sweep kill surfaced to the
      // operator as the generic 'socket closed'.
      dev.lastDisconnectReason = sweepDestroyed.has(socket) ? 'silent' : 'socket closed';
    }
    logs.append({ level: 'info', device: deviceId, msg: 'disconnected' });
  });

  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);

    if (!authed) {
      // ── Phase 1: the one-line auth handshake ──
      const lineEnd = protocol.findAuthLineEnd(buffer);
      if (lineEnd === -1) {
        if (protocol.isAuthLineTooLong(buffer.length)) {
          logsWarning('dropped connection: auth line too long');
          socket.destroy();
        }
        return; // wait for the rest of the line
      }

      // ── #282: an HTTP request for a firmware endpoint landed on the node
      // port. ota.h fetches http://<relay>:<port>/firmware/version from the
      // SAME port the push connection uses — ota.begin() gets the node TCP
      // port, the only one the flashed setup stores — while the endpoints
      // are served by the HTTP API listener, so with the documented install
      // the version check died here as 'bad auth line' and the node never
      // took an update. Hand the whole socket to the HTTP server instead:
      // unshift puts the consumed bytes back so the HTTP parser reads the
      // stream from byte 0, emitting 'connection' makes it own the socket,
      // and this handler stops listening, so the node protocol never sees
      // the connection again. Such a line can never be a valid auth line
      // (no tab, and device ids cannot contain spaces — isFirmwareHttpRequest).
      if (protocol.isFirmwareHttpRequest(buffer.slice(0, lineEnd))) {
        socket.removeListener('data', onData);
        socket.unshift(buffer);
        httpServer.emit('connection', socket);
        socket.resume();
        return;
      }

      const parsed = protocol.parseAuthLine(buffer.slice(0, lineEnd));
      buffer = buffer.slice(lineEnd + 1);
      if (!parsed || !protocol.isDeviceIdValid(parsed.deviceId) || parsed.apiKey !== NODE_KEY) {
        logsWarning('rejected connection: bad auth line or unknown key');
        socket.destroy();
        return;
      }
      deviceId = parsed.deviceId;
      authed = true;

      // Two senders on one id: decide which connection is the real board and
      // keep exactly one. The rules are in devices.js (unit tested); see the
      // header there for 'conflict' vs 'stale'.
      const previous = connected.get(deviceId);
      if (previous && !previous.destroyed) {
        const dev = fleet.get(deviceId);
        const silentMs = dev ? Date.now() - dev.lastSeen : 0;
        const kind = devices.isConnectionConflict(silentMs) ? 'conflict' : 'stale';
        logs.append({
          level: kind === 'conflict' ? 'warn' : 'info',
          device: deviceId,
          msg: `replacing ${kind} previous connection`,
        });
        if (kind === 'conflict') logsWarning(`two live senders claim device id ${deviceId} — check for a duplicated id in the sketch config`);
        previous.destroy();
      }

      connected.set(deviceId, socket);
      const dev = deviceRecord(deviceId);
      dev.online = true;
      dev.connectedAt = Date.now();
      dev.connectCount += 1;
      dev.lastSeen = Date.now();
      dev.ip = socket.remoteAddress || null;
      logs.append({ level: 'info', device: deviceId, msg: `connected from ${dev.ip}` });

      // Everything a (re)connecting node must know, in order: its settings,
      // then the current desired GPIO state.
      pushConfig(deviceId);
      return;
    }

    // ── Phase 2: authenticated — drain length-prefixed messages ──
    let drained;
    try {
      drained = protocol.drainMessages(buffer);
    } catch (e) {
      logs.append({ level: 'warn', device: deviceId, msg: `protocol error: ${errorMessage(e)}` });
      socket.destroy();
      return;
    }
    buffer = drained.rest;
    for (const payload of drained.messages) {
      const msg = protocol.classifyMessage(payload);
      if (!msg) {
        const dev = fleet.get(deviceId);
        if (dev) dev.droppedMessages += 1;
        logs.append({ level: 'warn', device: deviceId, msg: 'dropped malformed/unknown message' });
        continue;
      }
      handleNodeMessage(deviceId, msg);
      markSeen(deviceId, socket);
    }
    // Bound the leftover buffer: a node streaming garbage without length
    // prefixes would otherwise grow it forever.
    if (buffer.length > protocol.MAX_MESSAGE_BYTES) {
      logs.append({ level: 'warn', device: deviceId, msg: 'unbuffered partial message overflow' });
      socket.destroy();
    }
  };
  socket.on('data', onData);

  function handleNodeMessage(id, msg) {
    const dev = fleet.get(id) || deviceRecord(id);
    switch (msg.type) {
      case 'hello':
        devices.applyHelloMessage(dev, msg);
        logs.append({ level: 'info', device: id, msg: `hello: fw=${dev.fwVersion} chip=${dev.chip}` });
        break;
      case 'status':
        devices.applyStatusMessage(dev, msg);
        break;
      case 'log': {
        const level = msg.level === 'error' || msg.level === 'warn' ? msg.level : 'info';
        logs.append({ level, device: id, msg: truncate(String(msg.msg || ''), 160) });
        break;
      }
      case 'gpio_ack':
        // The node confirmed a leg's achieved state (#189): the per-pin map
        // is what the dashboard's toggle loader waits for, and the single-pin
        // legacy view rides along for the old API consumers.
        devices.applyGpioAck(dev, msg);
        break;
      case 'pong':
        break; // markSeen already covered it
      default:
        break; // classifyMessage only lets known types through
    }
  }
});

// ── Liveness sweep: flip records to offline when a node stopped speaking ──
// The window is settings-driven since #36. #191 removed the old 30000 floor:
// any positive-integer window the settings page accepts is now honored (the
// validator in lib/settings.js is the single source of that rule), so a
// sub-second/short presence window works too. Until the operator saves
// settings for the first time, config.js/env seeds it (that is also how the
// e2e suite shortens the window with OFFLINE_AFTER_MS).
function offlineAfterMs() {
  if (!settingsStore.existed) return OFFLINE_AFTER_MS;
  const s = settingsStore.get();
  return Number.isInteger(s.offlineAfterMs) && s.offlineAfterMs >= 1 ? s.offlineAfterMs : OFFLINE_AFTER_MS;
}

function sweepOnce() {
  const now = Date.now();
  const windowMs = offlineAfterMs();
  // #278: the presence window and the destroy decision are TWO contracts.
  // The window flips the DASHBOARD record offline (the node is not provably
  // present). Destroying the TCP socket is the dead-link cleanup, and it
  // used to ride the window itself: with the #191 settings defaults (1 s
  // status reports / 3 s window) any transient stall slightly longer than
  // the window got a LIVE link destroyed and the node redialed — the
  // reported churn (a weak-signal node reconnected 9 times in ~4 minutes,
  // "socket closed" every time; its roam scans stall the reporting exactly
  // this way). A stalled-but-alive link now survives the dead-link grace
  // (devices.deadLinkGraceMs: at least two ping rounds, three windows) and
  // recovers the moment it speaks again (markSeen); a genuinely dead link
  // still dies at the grace, as before, just a bit later.
  const graceMs = deadLinkGraceMs(windowMs, PING_INTERVAL_MS);
  for (const dev of fleet.values()) {
    const silentMs = now - dev.lastSeen;
    if (dev.online && silentMs >= windowMs) {
      dev.online = false;
      dev.lastDisconnectReason = 'silent';
      logs.append({ level: 'warn', device: dev.deviceId, msg: 'marked offline: no messages' });
    }
    // The destroy check sits OUTSIDE the online guard: once the record is
    // offline the device must still be revisited every sweep, so a link
    // that stays silent through the grace is destroyed even though its
    // offline flip already happened rounds ago.
    const sock = connected.get(dev.deviceId);
    if (sock && !sock.destroyed && silentMs >= graceMs) {
      sweepDestroyed.add(sock);
      sock.destroy(); // force the node to redial a dead link
      logs.append({ level: 'warn', device: dev.deviceId, msg: `destroyed silent link after ${silentMs} ms (grace ${graceMs} ms)` });
    }
  }
}

// #191: the sweep re-schedules itself from the CURRENT window every round
// (a static setInterval could only learn the window known at boot): a short
// presence window is swept at least as often as the window itself, so the
// "more often" presence the settings promise actually applies live. Clamped
// to [250ms, 15000ms] so a tiny window cannot spin the sweep into a busy
// loop and a long one keeps the pre-#191 15s cadence.
function scheduleSweep() {
  setTimeout(() => {
    try {
      sweepOnce();
    } finally {
      scheduleSweep();
    }
  }, Math.max(250, Math.min(offlineAfterMs(), 15000)));
}
scheduleSweep();

// Ping nodes that are connected but quiet, so half-open TCP links (typical
// behind NAT routers that dropped the mapping) surface as reconnections
// instead of zombie "online" rows.
// #278: the interval is env-overridable (PING_INTERVAL_MS, >= 250 ms) so the
// e2e suite can shorten the dead-link grace with it — the grace is
// "at least two ping rounds". A non-finite / tiny value falls back to the
// 15 s default (an operator config.js predating the key must not turn the
// pinger into a busy loop).
const PING_INTERVAL_MS = (() => {
  const n = Number(envOr(process.env, 'PING_INTERVAL_MS', baseConfig.pingIntervalMs));
  return Number.isFinite(n) && n >= 250 ? n : 15000;
})();
setInterval(() => {
  const now = Date.now();
  for (const [id, sock] of connected.entries()) {
    if (sock.destroyed) continue;
    const dev = fleet.get(id);
    if (dev && now - dev.lastSeen > PING_INTERVAL_MS) sendToNode(id, { type: 'ping' });
  }
}, PING_INTERVAL_MS);

// ── Discovery responder (UDP, task #160) ──
// A node whose stored relay address stops answering (the router gave the Pi
// another address) asks the network "where is the relay?" with a tiny UDP
// probe — to a broadcast address and to the other addresses of its subnet,
// which is the only thing that reaches a relay from behind a NAT router —
// and this answers it, proving it knows nodeKey without ever sending it (see
// lib/discovery.js for the protocol). The node then stores the address it
// was answered from and restarts into it. Entirely optional: if the port is
// taken or the socket fails, the relay carries on and nodes simply keep
// their stored address.
const discoveryAnswerGap = new Throttle(100);          // at most ~10 answers a second to one address
const discoveryLogGap = new Throttle(60 * 60 * 1000);  // a searching node asks often: log it once an hour

function startDiscoveryResponder() {
  if (discoveryCfg.port === 0) {
    console.log('[relay] discovery is off (discoveryPort = 0)');
    return;
  }
  if (!NODE_KEY) {
    logsWarning('discovery responder not started: nodeKey is empty, so no node could check an answer');
    return;
  }
  const socket = dgram.createSocket('udp4');
  socket.on('error', (err) => {
    logsWarning(`discovery responder stopped: ${errorMessage(err)} — nodes keep using the relay address they have stored`);
    try { socket.close(); } catch (e) { /* already closed */ }
  });
  socket.on('message', (msg, rinfo) => {
    try {
      const nonce = discovery.parseProbe(msg);
      if (!nonce) return; // not a probe: stay silent
      const now = Date.now();
      if (!discoveryAnswerGap.check(rinfo.address, now).allow) return;
      const reply = discovery.buildReply(nonce, NODE_KEY);
      if (!reply) return;
      socket.send(reply, rinfo.port, rinfo.address, () => { /* a lost answer is just a lost UDP datagram */ });
      const t = discoveryLogGap.check(rinfo.address, now);
      if (t.allow) {
        logs.append({
          level: 'info',
          device: 'relay',
          msg: `a node at ${rinfo.address} asked where the relay is${t.suppressed > 0 ? ` (+${t.suppressed} more since)` : ''}`,
        });
      }
    } catch (err) {
      logsError(`discovery probe failed: ${errorMessage(err)}`); // never let a datagram stop the relay
    }
  });
  socket.bind(discoveryCfg.port, () => console.log(`[relay] discovery listening on UDP :${discoveryCfg.port}`));
}
startDiscoveryResponder();

// ── HTTP API for the PHP frontend ──
// (the middleware and the key check above already cover every /api route;
// the duplicated block that used to sit here was dead code — #36 tidy-up)

// GET /api/status — everything the dashboard needs in one call.
app.get('/api/status', (req, res) => {
  const s = settingsStore.get();
  res.json({
    now: Date.now(),
    desiredGpio,
    gpioPin: s.gpioPin,
    gpioActiveHigh: s.gpioActiveHigh,
    offlineAfterMs: offlineAfterMs(),
    devices: devices.buildSnapshot(fleet, (id) => settingsStore.nameFor(id), Date.now(), offlineAfterMs(), registeredInfo()),
  });
});

// The registry's snapshot-facing view (#189), assembled once per call so the
// merge never aliases the live store: registeredIds/pinsByDevice feed the
// row annotation, devicesById carries the registration dates, and the
// desired per-pin states ride in from the persisted gpio state file.
function registeredInfo() {
  const reg = registryStore.get();
  return {
    registeredIds: new Set(Object.keys(reg.devices)),
    devicesById: new Map(Object.entries(reg.devices)),
    pinsByDevice: reg.pins,
    desiredPinStates: gpiostate.loadPinStates(GPIO_STATE_FILE, readJsonFile),
  };
}

// ── Device / PIN registration (#189) ──
// Registered devices survive relay restarts and stay on the dashboard while
// offline; their registered legs are the ONLY ones the dashboard can toggle.
// Each endpoint validates strictly and returns the (fresh) registration.

app.post('/api/devices/register', (req, res) => {
  const deviceId = req.body && req.body.deviceId;
  if (!registry.isDeviceIdValid(deviceId)) {
    res.status(400).json({ errors: ['deviceId must be 1-64 characters of A-Za-z0-9._-'] });
    return;
  }
  const result = registryStore.registerDevice(deviceId, Date.now());
  if (!result.ok) {
    res.status(400).json({ errors: result.errors });
    return;
  }
  logs.append({ level: 'info', device: deviceId, msg: 'device registered (never forgotten until the operator forgets it)' });
  res.json({ ok: true, registry: registryStore.get() });
});

app.post('/api/devices/forget', (req, res) => {
  const deviceId = req.body && req.body.deviceId;
  if (!registry.isDeviceIdValid(deviceId)) {
    res.status(400).json({ errors: ['deviceId must be 1-64 characters of A-Za-z0-9._-'] });
    return;
  }
  const result = registryStore.forgetDevice(deviceId);
  if (!result.ok) {
    res.status(400).json({ errors: result.errors });
    return;
  }
  // The forgotten device's desired leg states leave the state file too.
  gpiostate.dropDesiredPinState(GPIO_STATE_FILE, deviceId, undefined, readJsonFile, writeFileAtomic);
  logs.append({ level: 'info', device: deviceId, msg: 'device forgotten by the operator (reconnects show it unregistered)' });
  res.json({ ok: true, registry: registryStore.get() });
});

app.post('/api/pins/register', (req, res) => {
  const deviceId = req.body && req.body.deviceId;
  const pin = req.body && req.body.pin;
  if (!registry.isDeviceIdValid(deviceId)) {
    res.status(400).json({ errors: ['deviceId must be 1-64 characters of A-Za-z0-9._-'] });
    return;
  }
  if (!registry.isPinAllowed(pin)) {
    res.status(400).json({ errors: [`pin must be an integer between ${registry.PIN_MIN} and ${registry.PIN_MAX}`] });
    return;
  }
  const result = registryStore.registerPin(deviceId, pin);
  if (!result.ok) {
    res.status(400).json({ errors: result.errors });
    return;
  }
  for (const w of result.warnings || []) logsWarning(`pin ${pin} registered on ${deviceId} with warning: ${w}`);
  logs.append({ level: 'info', device: deviceId, msg: `pin ${pin} registered — the dashboard may now toggle it` });
  // A live node learns its new leg immediately (the push is idempotent).
  if (connected.has(deviceId)) sendToNode(deviceId, {
    type: 'set_gpio',
    state: gpiostate.desiredPinStateFor(gpiostate.loadPinStates(GPIO_STATE_FILE, readJsonFile), deviceId, pin),
    pin,
    activeHigh: settingsStore.get().gpioActiveHigh,
  });
  res.json({ ok: true, registry: registryStore.get(), warnings: result.warnings || [] });
});

app.post('/api/pins/forget', (req, res) => {
  const deviceId = req.body && req.body.deviceId;
  const pin = req.body && req.body.pin;
  if (!registry.isDeviceIdValid(deviceId)) {
    res.status(400).json({ errors: ['deviceId must be 1-64 characters of A-Za-z0-9._-'] });
    return;
  }
  if (!registry.isPinAllowed(pin)) {
    res.status(400).json({ errors: [`pin must be an integer between ${registry.PIN_MIN} and ${registry.PIN_MAX}`] });
    return;
  }
  const result = registryStore.forgetPin(deviceId, pin);
  if (!result.ok) {
    res.status(400).json({ errors: result.errors });
    return;
  }
  gpiostate.dropDesiredPinState(GPIO_STATE_FILE, deviceId, pin, readJsonFile, writeFileAtomic);
  logs.append({ level: 'info', device: deviceId, msg: `pin ${pin} forgotten — the dashboard no longer toggles it` });
  res.json({ ok: true, registry: registryStore.get() });
});

// POST /api/gpio — two forms (task #189 kept the old one working):
//   { state: "on" | "off" }                       legacy global toggle: the
//        settings-defined leg on EVERY node, exactly as before #189;
//   { deviceId, pin, state: "on" | "off" }        per-pin toggle: ONE
//        registered leg of ONE registered device. The desired state is
//        persisted per device+pin, the online node gets it at once, an
//        offline one on its next reconnect, and the node's gpio_ack (which
//        lands in the snapshot's pinStates) is what tells the dashboard the
//        switching physically happened.
app.post('/api/gpio', (req, res) => {
  const body = req.body || {};
  const state = body.state;
  if (!gpiostate.isGpioStateValid(state)) {
    res.status(400).json({ error: `state must be one of: ${gpiostate.GPIO_STATES.join(', ')}` });
    return;
  }

  const perPin = body.deviceId !== undefined || body.pin !== undefined;
  if (perPin) {
    const deviceId = body.deviceId;
    const pin = body.pin;
    if (!registry.isDeviceIdValid(deviceId) || !registryStore.isRegistered(deviceId)) {
      res.status(400).json({ error: 'unknown or unregistered deviceId — register the device first' });
      return;
    }
    if (!Number.isInteger(pin) || pin < registry.PIN_MIN || pin > registry.PIN_MAX) {
      res.status(400).json({ error: `pin must be an integer between ${registry.PIN_MIN} and ${registry.PIN_MAX}` });
      return;
    }
    if (!registryStore.pinsFor(deviceId).includes(pin)) {
      res.status(400).json({ error: `pin ${pin} is not registered for ${deviceId} — register it on the Settings page first` });
      return;
    }
    const savedPin = gpiostate.applyDesiredPinState(GPIO_STATE_FILE, deviceId, pin, state, readJsonFile, writeFileAtomic);
    if (!savedPin.ok) {
      logsError(`could not persist pin state: ${savedPin.errors.join('; ')}`);
    }
    const delivered = sendToNode(deviceId, {
      type: 'set_gpio',
      state,
      pin,
      activeHigh: settingsStore.get().gpioActiveHigh,
    }) ? 1 : 0;
    logs.append({ level: 'info', device: deviceId, msg: `gpio pin ${pin} -> ${state} (delivered to ${delivered} node(s))` });
    res.json({ ok: true, state, deviceId, pin, delivered });
    return;
  }

  // legacy global path (unchanged behaviour for single-pin fleets)
  desiredGpio = state;
  const saved = gpiostate.saveGpioState(GPIO_STATE_FILE, state, readJsonFile);
  if (!saved.ok) {
    logsError(`could not persist gpio state: ${saved.errors.join('; ')}`);
  }
  // Broadcast to every live node now; offline ones get it on reconnect.
  let delivered = 0;
  for (const id of connected.keys()) {
    if (sendToNode(id, gpioMessage())) delivered += 1;
  }
  logs.append({ level: 'info', device: 'relay', msg: `gpio -> ${state} (delivered to ${delivered} node(s))` });
  res.json({ ok: true, state, delivered });
});

// GET /api/settings, POST /api/settings — the settings page.
app.get('/api/settings', (req, res) => {
  res.json({ settings: settingsStore.get() });
});

app.post('/api/settings', (req, res) => {
  const result = settingsStore.save(req.body);
  if (!result.ok) {
    res.status(400).json({ errors: result.errors });
    return;
  }
  for (const w of result.warnings || []) logsWarning(`settings saved with warning: ${w}`);
  logs.append({ level: 'info', device: 'relay', msg: 'settings saved' });
  // Re-push the new config to every live node immediately.
  for (const id of connected.keys()) pushConfig(id);
  res.json({ ok: true, settings: result.value, warnings: result.warnings || [] });
});

// GET /api/config — the settings page's SYSTEM summary (#36): every relay
// value that used to live only in config.js, shown without ever sending a
// secret (only "is it set" booleans). Ports and keys
// are startup settings read from config.js/env on the Pi: editing them
// needs a relay restart, so they are displayed read-only instead of edited.
app.get('/api/config', (req, res) => {
  const s = settingsStore.get();
  res.json({
    now: Date.now(),
    httpPort: PORT,
    nodePort: NODE_PORT,
    discoveryPort: discoveryCfg.port,
    nodeKeySet: NODE_KEY.length > 0 && !NODE_KEY.startsWith('CHANGE-ME'),
    relayKeySet: RELAY_KEY.length > 0 && !RELAY_KEY.startsWith('CHANGE-ME'),
    firmware: firmware.currentFirmware(FIRMWARE_DIR),
    offlineAfterMs: s.offlineAfterMs,
    statusIntervalMs: s.statusIntervalMs,
    minLogLevel: s.minLogLevel,
    editableLive: ['gpioPin', 'gpioActiveHigh', 'statusIntervalMs', 'offlineAfterMs', 'minLogLevel', 'setupMode', 'names'],
    needsRestart: 'ports and keys are read from config.js on the Pi at startup — edit them there and restart the relay',
  });
});

// GET /api/logs?device=<id>&lines=<n> — the logs page.
app.get('/api/logs', (req, res) => {
  const deviceId = String(req.query.device || 'relay');
  const lines = Math.min(Math.max(Number(req.query.lines) || 200, 1), 1000);
  if (deviceId !== 'relay' && !protocol.isDeviceIdValid(deviceId)) {
    res.status(400).json({ error: 'invalid device id' });
    return;
  }
  res.json({ device: deviceId, entries: logs.tail(deviceId, lines) });
});

// GET /api/logs/devices — for the logs page's device selector.
app.get('/api/logs/devices', (req, res) => {
  res.json({ devices: logs.listDevices() });
});

// GET /api/firmware — what the OTA page shows, per board (#131): the two
// chips' image sets live side by side. `current` keeps meaning the esp8266
// set so an existing dashboard/API consumer reads the same shape as before.
app.get('/api/firmware', (req, res) => {
  res.json({
    esp8266: firmware.currentFirmware(FIRMWARE_DIR, 'esp8266'),
    esp32: firmware.currentFirmware(FIRMWARE_DIR, 'esp32'),
    current: firmware.currentFirmware(FIRMWARE_DIR, 'esp8266'),
  });
});

// POST /api/firmware — the OTA page's upload. The PHP client sends the raw
// image as application/octet-stream with ?version=1.2.3 (multipart would add
// a dependency for no benefit between two servers).
app.post('/api/firmware', (req, res) => {
  if (!req.body || !Buffer.isBuffer(req.body) || req.body.length === 0) {
    res.status(400).json({ errors: ['empty body — send the raw .bin as application/octet-stream'] });
    return;
  }
  const chip = String(req.query.chip || 'esp8266');
  const result = firmware.storeFirmware(FIRMWARE_DIR, req.body, String(req.query.version || ''), writeFileAtomic, chip);
  if (!result.ok) {
    res.status(400).json({ errors: result.errors });
    return;
  }
  logs.append({ level: 'info', device: 'relay', msg: `firmware ${result.version} stored for ${chip} (${result.size} bytes, md5 ${result.md5})` });
  res.json({ ok: true, chip, ...result });
});

// Node-facing OTA endpoints (the node already knows the relay's
// address:port from its flash store's relay configuration, task #140):
//   GET /firmware/version?chip=<chip> -> "<version>\n<md5>\n"
//   GET /firmware/node.bin            (the esp8266 image)
//   GET /firmware/node-esp32.bin      (the esp32 image)
// The chip-less URLs keep answering the esp8266 set so the nodes deployed
// before the per-board split keep updating unchanged; an ESP32 node asks
// with its chip (board.h's ESPNET_CHIP_NAME rides in the query) and
// downloads its own image path (board.h's ESPNET_FIRMWARE_PATH).
// These are unauthenticated but read-only and useless without network access
// to the relay.
app.get('/firmware/version', (req, res) => {
  const chip = String(req.query.chip || 'esp8266');
  if (!firmware.isKnownChip(chip)) {
    res.status(404).type('text/plain').send('unknown chip\n');
    return;
  }
  res.type('text/plain').send(firmware.versionReply(FIRMWARE_DIR, chip));
});
app.get('/firmware/node.bin', (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(FIRMWARE_DIR, firmware.imageFileName('esp8266')), (err) => {
    if (err && !res.headersSent) res.status(404).end('no firmware uploaded');
  });
});
app.get('/firmware/node-esp32.bin', (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.sendFile(path.join(FIRMWARE_DIR, firmware.imageFileName('esp32')), (err) => {
    if (err && !res.headersSent) res.status(404).end('no firmware uploaded');
  });
});

// Basic health endpoint for systemd / monitoring.
app.get('/healthz', (req, res) => {
  res.json({ ok: true, nodes: fleet.size, connected: connected.size, desiredGpio });
});

// #189 v2: an unmatched /api route is a JSON 404 with the documented
// {errors:[...]} shape — never Express's HTML "Cannot POST ..." page. That
// HTML page is exactly what turned "the relay service predates the registry
// endpoints" into an unparseable answer (and then a blind generic refusal)
// on the dashboard, so it must not exist on /api. /healthz and /firmware
// keep their plain answers for their non-JSON clients.
app.use('/api', (req, res) => {
  res.status(404).json({ errors: [`no such relay endpoint: ${req.method} ${req.originalUrl}`] });
});

// JSON error handler last: API callers always get JSON, never an HTML stack.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  logsError(`http error: ${errorMessage(err)}`);
  if (res.headersSent) { next(err); return; }
  const status = Number(err && err.status) || 500;
  // The documented business-failure shape ({errors:[...]}) so a client can
  // render errors[0] the same way it renders a route's own 400s; a 5xx keeps
  // its detail out of the wire (it is in the relay log right above) instead
  // of leaking paths or stack fragments.
  res.status(status).json({ errors: [status >= 500 ? 'internal relay error (details in the relay log)' : errorMessage(err)] });
});

nodeServer.listen(NODE_PORT, () => {
  console.log(`[relay] node TCP server on :${nodeServer.address().port}`);
});
const httpServer = app.listen(PORT, () => {
  console.log(`[relay] http api on :${httpServer.address().port}`);
  for (const w of settingsStore.warnings) console.warn(`[settings] ${w}`);
});
