'use strict';

// test_devices.js — device record handling and the snapshot the dashboard sees.

const assert = require('assert');
const d = require('../lib/devices');

function run() {
  // connection classification rules
  assert.strictEqual(d.isConnectionConflict(500), true); // still talking: two senders
  assert.strictEqual(d.isConnectionConflict(5000), false); // silent: a reconnect

  // hello + status application
  const now = 1000;
  const dev = d.createDeviceInfo('node-1', now);
  assert.strictEqual(dev.online, true);
  d.applyHelloMessage(dev, {
    type: 'hello', fw: '1.0.0', chip: 'esp8266', ssid: 'home', rssi: -60,
    heapFree: 20480, uptimeMs: 1234, gpioPin: 5, gpioState: 'off',
  });
  assert.strictEqual(dev.fwVersion, '1.0.0');
  assert.strictEqual(dev.chip, 'esp8266');
  assert.strictEqual(dev.ssid, 'home');
  assert.strictEqual(dev.rssi, -60);
  assert.strictEqual(dev.gpioPin, 5);

  // status update overwrites fields it carries, keeps the rest
  d.applyStatusMessage(dev, { type: 'status', rssi: -70, uptimeMs: 5000 });
  assert.strictEqual(dev.rssi, -70);
  assert.strictEqual(dev.ssid, 'home');
  assert.strictEqual(dev.fwVersion, '1.0.0');

  // hostile/nonsense fields are ignored, not stored
  d.applyStatusMessage(dev, { type: 'status', rssi: 'drop', ssid: 'x'.repeat(99), gpioState: 'maybe', gpioPin: 99 });
  assert.strictEqual(dev.rssi, -70);
  assert.strictEqual(dev.ssid, 'home');
  assert.strictEqual(dev.gpioState, 'off');
  assert.strictEqual(dev.gpioPin, 5);

  // rssi bars
  assert.strictEqual(d.rssiToBars(-50), 4);
  assert.strictEqual(d.rssiToBars(-55), 4);
  assert.strictEqual(d.rssiToBars(-60), 3);
  assert.strictEqual(d.rssiToBars(-66), 3);
  assert.strictEqual(d.rssiToBars(-75), 2);
  assert.strictEqual(d.rssiToBars(-85), 1);
  assert.strictEqual(d.rssiToBars(-95), 0);
  assert.strictEqual(d.rssiToBars(null), 0);

  // snapshot: online vs offline, sorted by id, friendly names
  const fleet = new Map();
  const b = d.createDeviceInfo('b-node', now);
  b.ssid = 'net';
  b.rssi = -50;
  b.lastSeen = now - 1000; // fresh
  const a = d.createDeviceInfo('a-node', now);
  a.lastSeen = now - 60000; // stale
  fleet.set('b-node', b);
  fleet.set('a-node', a);
  const snap = d.buildSnapshot(fleet, (id) => (id === 'a-node' ? 'Alpha' : id), now + 1000, 45000);
  assert.strictEqual(snap.length, 2);
  assert.strictEqual(snap[0].deviceId, 'a-node'); // sorted
  assert.strictEqual(snap[0].name, 'Alpha');
  assert.strictEqual(snap[0].online, false);
  assert.strictEqual(snap[0].lastSeenAgoMs, 61000);
  assert.strictEqual(snap[1].online, true);
  assert.strictEqual(snap[1].signalBars, 4);
  assert.strictEqual(snap[1].lastSeenAgoMs, 0);

  // ── per-pin acknowledgements (#189) ──
  const c = d.createDeviceInfo('c-node', now);
  d.applyGpioAck(c, { type: 'gpio_ack', state: 'on', pin: 12 });
  assert.deepStrictEqual(c.pinStates, { '12': 'on' });
  assert.strictEqual(c.gpioState, 'on'); // legacy view rides along
  assert.strictEqual(c.gpioPin, 12);
  d.applyGpioAck(c, { type: 'gpio_ack', state: 'off', pin: 5 });
  assert.deepStrictEqual(c.pinStates, { '12': 'on', '5': 'off' }); // per-pin map grows
  d.applyGpioAck(c, { type: 'gpio_ack', state: 'on', pin: 12 });
  assert.deepStrictEqual(c.pinStates, { '12': 'on', '5': 'off' }); // idempotent overwrite
  // hostile acks change nothing
  d.applyGpioAck(c, { type: 'gpio_ack', state: 'maybe', pin: 7 });
  d.applyGpioAck(c, { type: 'gpio_ack', state: 'on', pin: 999 });
  d.applyGpioAck(c, { type: 'gpio_ack', state: 'on' }); // no pin: legacy single-pin view only
  assert.deepStrictEqual(c.pinStates, { '12': 'on', '5': 'off' });
  assert.strictEqual(c.gpioState, 'on'); // the stateless-pin ack updates the legacy view
  assert.strictEqual(c.gpioPin, 12); // ...but leaves the last known pin alone? no: no pin → untouched

  // ── snapshot merge with the registry (#189) ──
  const fleet2 = new Map();
  const registered = {
    registeredIds: new Set(['live', 'ghost']),
    devicesById: new Map([['live', { registeredAt: 500 }], ['ghost', { registeredAt: 600 }]]),
    pinsByDevice: { live: [5, 12], ghost: [4] },
    desiredPinStates: { live: { '5': 'on', '12': 'off' }, ghost: { '4': 'on' } },
  };
  const live = d.createDeviceInfo('live', now);
  live.ssid = 'net';
  live.rssi = -50;
  live.lastSeen = now - 1000;
  d.applyGpioAck(live, { type: 'gpio_ack', state: 'on', pin: 5 });
  fleet2.set('live', live);
  const snap2 = d.buildSnapshot(fleet2, (id) => id, now + 1000, 45000, registered);
  assert.strictEqual(snap2.length, 2);
  assert.strictEqual(snap2[0].deviceId, 'ghost');
  // the ghost: registered, never seen this boot — visible but offline
  assert.strictEqual(snap2[0].registered, true);
  assert.strictEqual(snap2[0].online, false);
  assert.strictEqual(snap2[0].lastSeenAgoMs, null);
  assert.deepStrictEqual(snap2[0].pins, [4]);
  assert.deepStrictEqual(snap2[0].pinStates, {}); // nothing achieved yet
  assert.deepStrictEqual(snap2[0].pinDesired, { '4': 'on' });
  assert.strictEqual(snap2[0].registeredAt, 600);
  assert.strictEqual(snap2[0].ssid, null); // no radio facts invented
  // the live row: annotated with its registered legs and achieved states
  assert.strictEqual(snap2[1].deviceId, 'live');
  assert.strictEqual(snap2[1].registered, true);
  assert.strictEqual(snap2[1].online, true);
  assert.deepStrictEqual(snap2[1].pins, [5, 12]);
  assert.deepStrictEqual(snap2[1].pinStates, { '5': 'on' }); // only acked pins show
  assert.deepStrictEqual(snap2[1].pinDesired, { '5': 'on', '12': 'off' });
  assert.strictEqual(snap2[1].registeredAt, 500);
  // no registry argument: the snapshot keeps the pre-#189 shape (compat)
  const snap3 = d.buildSnapshot(fleet2, (id) => id, now + 1000, 45000);
  assert.strictEqual(snap3.length, 1);
  assert.strictEqual(snap3[0].registered, false);
  assert.deepStrictEqual(snap3[0].pins, []);
  assert.deepStrictEqual(snap3[0].pinDesired, {});

  // ── #278: the dead-link grace for the sweep's socket destroy ──
  // Defaults (#191 settings defaults: 1 s reports / 3 s window, 15 s pings):
  // two ping rounds win over three windows.
  assert.strictEqual(d.deadLinkGraceMs(3000, 15000), 30000);
  // A long window stretches the grace to three windows (the pre-#191 seed
  // window 45000 with 15 s pings: 135 s, three windows).
  assert.strictEqual(d.deadLinkGraceMs(45000, 15000), 135000);
  // Exactly three windows when that is more than two ping rounds.
  assert.strictEqual(d.deadLinkGraceMs(9000, 1000), 27000);
  // Exactly two ping rounds when that is more than three windows (the e2e
  // shape: window 1000, ping 1000 -> 3000).
  assert.strictEqual(d.deadLinkGraceMs(1000, 1000), 3000);
  // Non-finite / non-positive inputs fall back to the other side of the max
  // (a config.js predating pingIntervalMs must not poison the grace).
  assert.strictEqual(d.deadLinkGraceMs(3000, undefined), 9000);
  assert.strictEqual(d.deadLinkGraceMs(undefined, 15000), 30000);
  assert.strictEqual(d.deadLinkGraceMs(0, -5), 0);
}

module.exports = { run };
