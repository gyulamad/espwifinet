'use strict';

// devices.js — the relay's picture of the fleet: who is connected, what they
// told us about themselves, and how the dashboard's snapshot is built from it.
//
// A node is ONLINE when it has a live TCP connection AND it has spoken within
// offlineAfterMs (its status messages come every statusIntervalMs; a node that
// went silent without closing the socket — weak WiFi, half-open NAT mapping —
// must not be shown as online forever). Two connections claiming the same
// deviceId are resolved the same way every time: the newer one wins, the
// older one is classified 'stale' (silent past the live window: the same board
// reconnecting) or 'conflict' (still talking: two boards share one id — both
// are closed and the id must be fixed by the operator).

const LIVE_WINDOW_MS = 2000;

// True when `silentMs` (how long since the older connection last delivered a
// message) still looks like a second live sender rather than a stale leftover.
function isConnectionConflict(silentMs, liveWindowMs = LIVE_WINDOW_MS) {
  return silentMs < liveWindowMs;
}

// The per-device record the relay keeps in memory. `now` and everything the
// node sent arrive as plain values so this stays unit-testable.
function createDeviceInfo(deviceId, now) {
  return {
    deviceId,
    online: true,
    connectedAt: now,
    lastSeen: now,
    // what the node reported (all optional until hello/status arrive)
    fwVersion: null,
    chip: null,
    ip: null,
    ssid: null,
    rssi: null,
    heapFree: null,
    uptimeMs: null,
    resetReason: null,
    gpioPin: null,      // pin the node says it is actually driving
    gpioState: null,    // 'on' | 'off' as the node last acknowledged
    pinStates: {},      // per-pin 'on'|'off' as the node last acknowledged (#189: registered legs)
    // relay-side bookkeeping
    connectCount: 0,
    lastDisconnectReason: null,
    droppedMessages: 0,
  };
}

// Applies a status message's fields onto the device record. Unknown/absent
// fields are left unchanged; nothing here trusts types beyond a String()/
// Number() coercion with bounds.
function applyStatusMessage(dev, msg) {
  if (typeof msg.ssid === 'string' && msg.ssid.length <= 32) dev.ssid = msg.ssid;
  if (Number.isFinite(msg.rssi) && msg.rssi >= -100 && msg.rssi <= 0) dev.rssi = Math.round(msg.rssi);
  if (Number.isFinite(msg.heapFree) && msg.heapFree >= 0) dev.heapFree = Math.round(msg.heapFree);
  if (Number.isFinite(msg.uptimeMs) && msg.uptimeMs >= 0) dev.uptimeMs = Math.round(msg.uptimeMs);
  // Pin the node says it is actually driving: the ESP8266 tops out at 16,
  // the ESP32 at 33 (#131) — a value past the board's own ceiling never
  // arrives because board.h's guard refused it on the node already.
  if (Number.isInteger(msg.gpioPin) && msg.gpioPin >= 0 && msg.gpioPin <= 33) dev.gpioPin = msg.gpioPin;
  if (msg.gpioState === 'on' || msg.gpioState === 'off') dev.gpioState = msg.gpioState;
}

// Applies hello's fields (firmware identity, reported once after connect and
// after every OTA reboot).
function applyHelloMessage(dev, msg) {
  if (typeof msg.fw === 'string' && msg.fw.length <= 32) dev.fwVersion = msg.fw;
  if (typeof msg.chip === 'string' && msg.chip.length <= 32) dev.chip = msg.chip;
  applyStatusMessage(dev, msg);
}

// Applies a per-pin acknowledgement onto the device record (#189): the node
// confirms one leg's achieved state after a set_gpio — the dashboard's
// loader stays up until THIS says the new state is really on the wire.
// Unknown/malformed values leave the record untouched.
function applyGpioAck(dev, msg) {
  const state = msg.state === 'on' ? 'on' : msg.state === 'off' ? 'off' : null;
  if (!state) return;
  if (Number.isInteger(msg.pin) && msg.pin >= 0 && msg.pin <= 33) {
    dev.pinStates = { ...dev.pinStates, [String(msg.pin)]: state };
  }
  // the single-pin view rides along (legacy /api/gpio consumers read it)
  dev.gpioState = state;
  if (Number.isInteger(msg.pin) && msg.pin >= 0 && msg.pin <= 33) dev.gpioPin = msg.pin;
}

// RSSI -> the 0-4 bar count the status page shows next to the signal.
// (dBm bands: the usual consumer mapping, good enough for a dashboard.)
function rssiToBars(rssi) {
  if (!Number.isFinite(rssi)) return 0;
  if (rssi >= -55) return 4;
  if (rssi >= -67) return 3;
  if (rssi >= -78) return 2;
  if (rssi >= -88) return 1;
  return 0;
}

// #278: how long the relay waits before DESTROYING a still-registered but
// silent socket. The presence window (offlineAfterMs) is the dashboard's
// contract — the snapshot flips the row offline there. Destroying the TCP
// socket is a different decision: it exists to force a node to redial a
// dead link, and it used to ride the window itself — with the #191 settings
// defaults (1 s status reports / 3 s window) any transient stall longer
// than the window (a weak-signal roam scan's channel hops, a TCP
// retransmission stall at -85 dBm, the OTA flash's blocking seconds) got a
// live link destroyed and the node redialed: the reported "Connects: 9 ...
// socket closed" churn. The grace gives a stalled link at least two full
// ping rounds (the relay pings quiet nodes; an alive-but-stalled node
// answers and its silence clock resets) before the relay gives up on it,
// and never less than three presence windows. Pure and unit-tested.
function deadLinkGraceMs(offlineWindowMs, pingIntervalMs) {
  const w = Number.isInteger(offlineWindowMs) && offlineWindowMs > 0 ? offlineWindowMs : 0;
  const p = Number.isFinite(pingIntervalMs) && pingIntervalMs > 0 ? pingIntervalMs : 0;
  return Math.max(w * 3, p * 2);
}

// Builds the array the /api/status endpoint returns: one row per known
// device, offline ones included (the operator should see that a node exists
// but is down, not just an empty table). Rows are sorted by device id for a
// stable, diffable order; `nameFor` resolves friendly names from settings.
//
// `registered` (optional, task #189) merges the persistent registry in:
//   { pinsByDevice: { id: [pins] }, registeredIds: Set(id) }
// Registered devices the relay has not seen since this boot (or at all —
// the registry survives restarts, the fleet map does not) get a synthetic
// offline row, so "registered means never forgotten" holds across restarts.
// Every row is annotated: registered: bool, pins: the device's registered
// legs, pinStates: what the node last acknowledged per pin, pinDesired:
// what the operator last asked for per pin.
function buildSnapshot(devicesMap, nameFor, now, offlineAfterMs, registered = null) {
  const registeredIds = registered ? registered.registeredIds : new Set();
  const rows = [];
  const pushRow = (dev, fromRegistry) => {
    const online = fromRegistry ? false : dev.online && (now - dev.lastSeen) < offlineAfterMs;
    const pins = registered ? (registered.pinsByDevice[dev.deviceId] || []) : [];
    const pinStates = fromRegistry ? {} : (dev.pinStates || {});
    const regEntry = registered ? registered.devicesById.get(dev.deviceId) : null;
    rows.push({
      deviceId: dev.deviceId,
      name: nameFor(dev.deviceId),
      online,
      lastSeenAgoMs: online ? 0 : (fromRegistry ? null : Math.max(0, now - dev.lastSeen)),
      registered: registeredIds.has(dev.deviceId),
      pins,
      pinStates: Object.fromEntries(pins.filter((p) => String(p) in pinStates).map((p) => [String(p), pinStates[String(p)]])),
      pinDesired: registered ? (registered.desiredPinStates[dev.deviceId] || {}) : {},
      connectedAt: fromRegistry ? null : dev.connectedAt,
      fwVersion: fromRegistry ? null : dev.fwVersion,
      chip: fromRegistry ? null : dev.chip,
      ip: fromRegistry ? null : dev.ip,
      ssid: fromRegistry ? null : dev.ssid,
      rssi: fromRegistry ? null : dev.rssi,
      signalBars: fromRegistry ? 0 : rssiToBars(dev.rssi),
      heapFree: fromRegistry ? null : dev.heapFree,
      uptimeMs: fromRegistry ? null : dev.uptimeMs,
      resetReason: fromRegistry ? null : dev.resetReason,
      gpioPin: fromRegistry ? null : dev.gpioPin,
      gpioState: fromRegistry ? null : dev.gpioState,
      connectCount: fromRegistry ? 0 : dev.connectCount,
      lastDisconnectReason: fromRegistry ? null : dev.lastDisconnectReason,
      registeredAt: regEntry ? regEntry.registeredAt : null,
    });
  };
  for (const dev of devicesMap.values()) {
    pushRow(dev, false);
  }
  if (registered) {
    for (const [deviceId, entry] of registered.devicesById) {
      if (!devicesMap.has(deviceId)) {
        pushRow({ deviceId, registeredAt: entry.registeredAt }, true);
      }
    }
  }
  rows.sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  return rows;
}

module.exports = {
  LIVE_WINDOW_MS,
  isConnectionConflict,
  createDeviceInfo,
  applyStatusMessage,
  applyHelloMessage,
  applyGpioAck,
  rssiToBars,
  deadLinkGraceMs,
  buildSnapshot,
};
