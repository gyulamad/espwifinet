'use strict';

// test_registry.js — the persistent fleet registry (#189): which devices are
// registered and which GPIO legs each device has. Pure validation and the
// mutation rules (idempotency, forgetting cascades, risky-pin warnings),
// plus the store's load/save/round-trip behaviour with an in-memory file.

const assert = require('assert');
const r = require('../lib/registry');

// The settings page warns about the same strap pins for its global leg —
// the two lists must stay in sync or the pages will contradict each other.
const settings = require('../lib/settings');

function run() {
  // ── validation ──
  assert.strictEqual(r.isDeviceIdValid('esp-1A2B3C'), true);
  assert.strictEqual(r.isDeviceIdValid('node_x-9.y'), true);
  assert.strictEqual(r.isDeviceIdValid(''), false);
  assert.strictEqual(r.isDeviceIdValid('a'.repeat(65)), false);
  assert.strictEqual(r.isDeviceIdValid('bad id'), false);
  assert.strictEqual(r.isDeviceIdValid(null), false);
  assert.strictEqual(r.isPinAllowed(0), true);
  assert.strictEqual(r.isPinAllowed(33), true);
  assert.strictEqual(r.isPinAllowed(-1), false);
  assert.strictEqual(r.isPinAllowed(34), false);
  assert.strictEqual(r.isPinAllowed(5.5), false);
  assert.strictEqual(r.isPinAllowed('5'), false);

  const empty = { devices: {}, pins: {} };

  // ── device registration ──
  const reg1 = r.registerDevice(empty, 'esp-AAAAAA', 1000);
  assert.strictEqual(reg1.ok, true);
  assert.deepStrictEqual(reg1.value.devices['esp-AAAAAA'], { registeredAt: 1000 });

  // idempotent: the FIRST registration date survives a re-register
  const reg2 = r.registerDevice(reg1.value, 'esp-AAAAAA', 9999);
  assert.strictEqual(reg2.ok, true);
  assert.deepStrictEqual(reg2.value.devices['esp-AAAAAA'], { registeredAt: 1000 });

  // invalid ids are refused
  assert.strictEqual(r.registerDevice(empty, 'bad id', 1000).ok, false);

  // ── pin registration ──
  const pin1 = r.registerPin(reg2.value, 'esp-AAAAAA', 12);
  assert.strictEqual(pin1.ok, true);
  assert.deepStrictEqual(pin1.value.pins['esp-AAAAAA'], [12]);
  const pin2 = r.registerPin(pin1.value, 'esp-AAAAAA', 5);
  assert.deepStrictEqual(pin2.value.pins['esp-AAAAAA'], [5, 12]); // sorted
  const pin3 = r.registerPin(pin2.value, 'esp-AAAAAA', 12);
  assert.deepStrictEqual(pin3.value.pins['esp-AAAAAA'], [5, 12]); // idempotent
  assert.deepStrictEqual(pin3.warnings, []);

  // unregistered device: no pins can ride on it
  const orphan = r.registerPin(empty, 'esp-NOPE', 5);
  assert.strictEqual(orphan.ok, false);
  assert.ok(orphan.errors[0].includes('not registered'));

  // out-of-range pin
  assert.strictEqual(r.registerPin(reg1.value, 'esp-AAAAAA', 99).ok, false);

  // risky pins register but carry the same warnings the settings page gives
  const strap = r.registerPin(reg1.value, 'esp-AAAAAA', 0);
  assert.strictEqual(strap.ok, true);
  assert.ok(strap.warnings.some((w) => w.includes('strap')));
  const wake = r.registerPin(reg1.value, 'esp-AAAAAA', 16);
  assert.strictEqual(wake.ok, true);
  assert.ok(wake.warnings.some((w) => w.includes('wake')));

  // the risky list stays in sync with settings.RISKY_GPIO_PINS (+16)
  assert.deepStrictEqual(r.RISKY_PINS, [...settings.RISKY_GPIO_PINS, 16].sort((a, b) => a - b));

  // ── forgetting ──
  const forgotPin = r.forgetPin(pin3.value, 'esp-AAAAAA', 5);
  assert.strictEqual(forgotPin.ok, true);
  assert.deepStrictEqual(forgotPin.value.pins['esp-AAAAAA'], [12]);
  assert.strictEqual(r.forgetPin(forgotPin.value, 'esp-AAAAAA', 5).ok, false); // already gone
  assert.strictEqual(r.forgetPin(empty, 'esp-NOPE', 5).ok, false);

  const forgotDevice = r.forgetDevice(forgotPin.value, 'esp-AAAAAA');
  assert.strictEqual(forgotDevice.ok, true);
  assert.deepStrictEqual(forgotDevice.value, empty); // pins cascade with the device
  assert.strictEqual(r.forgetDevice(forgotDevice.value, 'esp-AAAAAA').ok, false);

  // ── validateRegistry: hand-edited files pass the same rules ──
  const good = r.validateRegistry({
    devices: { 'esp-1': { registeredAt: 5 }, 'esp-2': { registeredAt: 6.6 } },
    pins: { 'esp-1': [12, 5, 12], 'esp-2': [] },
  });
  assert.strictEqual(good.ok, true);
  assert.deepStrictEqual(good.value, {
    devices: { 'esp-1': { registeredAt: 5 }, 'esp-2': { registeredAt: 7 } },
    pins: { 'esp-1': [5, 12] }, // deduped, sorted, empty lists dropped
  });

  const bad = r.validateRegistry({ devices: { 'bad id': { registeredAt: 1 } }, pins: { 'esp-1': [999] } });
  assert.strictEqual(bad.ok, false);
  assert.strictEqual(bad.errors.length, 2);

  assert.strictEqual(r.validateRegistry(null).ok, false);
  assert.strictEqual(r.validateRegistry({ devices: 'no' }).ok, false);
  assert.strictEqual(r.validateRegistry({ pins: 'no' }).ok, false);
  assert.strictEqual(r.validateRegistry({ devices: { 'esp-1': {} } }).ok, false); // no registeredAt

  // ── the store: file IO, corruption fallback, round trip ──
  const files = new Map();
  const readJson = (file) => (files.has(file) ? JSON.parse(files.get(file)) : null);
  const writeJson = (file, text) => files.set(file, text);

  const store = new r.RegistryStore('/tmp/registry.json', readJson);
  assert.strictEqual(store.existed, false);
  assert.strictEqual(store.isRegistered('esp-AAAAAA'), false);

  const saved = store.registerDevice('esp-AAAAAA', 1000, writeJson);
  assert.strictEqual(saved.ok, true);
  const savedPin = store.registerPin('esp-AAAAAA', 12, writeJson);
  assert.strictEqual(savedPin.ok, true);

  // a fresh store over the same file sees the same registry (restart)
  const reopened = new r.RegistryStore('/tmp/registry.json', readJson);
  assert.strictEqual(reopened.existed, true);
  assert.strictEqual(reopened.isRegistered('esp-AAAAAA'), true);
  assert.deepStrictEqual(reopened.pinsFor('esp-AAAAAA'), [12]);

  // write failures surface as { ok:false } instead of throwing
  const brokenStore = new r.RegistryStore('/tmp/broken.json', readJson);
  const writeFail = brokenStore.registerDevice('esp-B', 1, () => { throw new Error('disk full'); });
  assert.strictEqual(writeFail.ok, false);
  assert.ok(writeFail.errors[0].includes('disk full'));

  // a corrupt file falls back to empty WITH a warning, never a crash
  const corrupt = new r.RegistryStore('/tmp/corrupt.json', () => { throw new Error('EISDIR'); });
  assert.strictEqual(corrupt.isRegistered('esp-AAAAAA'), false);
  assert.ok(corrupt.warnings.some((w) => w.includes('could not be read')));
  const invalid = new r.RegistryStore('/tmp/invalid.json', () => ({ devices: 'nope' }));
  assert.ok(invalid.warnings.some((w) => w.includes('was invalid')));

  // get() returns a copy — mutating it must not touch the live store
  const copy = reopened.get();
  copy.devices['esp-HACK'] = { registeredAt: 1 };
  copy.pins['esp-AAAAAA'].push(33);
  assert.strictEqual(reopened.isRegistered('esp-HACK'), false);
  assert.deepStrictEqual(reopened.pinsFor('esp-AAAAAA'), [12]);
}

module.exports = { run };
