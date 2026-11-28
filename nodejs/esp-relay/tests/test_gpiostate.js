'use strict';

// test_gpiostate.js — the desired switch states: the legacy global toggle
// plus the per-device per-pin states (#189). The file IO is injected, so the
// mutation/merge rules are tested without touching a real filesystem.

const assert = require('assert');
const g = require('../lib/gpiostate');

// A tiny in-memory stand-in for state.json.
function makeIo(initial) {
  const files = new Map();
  if (initial !== undefined) files.set('/tmp/state.json', JSON.stringify(initial));
  return {
    read: (file) => (files.has(file) ? JSON.parse(files.get(file)) : null),
    write: (file, text) => files.set(file, text),
    files,
  };
}

function run() {
  // ── legacy global state (behaviour unchanged by #189) ──
  const io1 = makeIo();
  assert.deepStrictEqual(g.loadGpioState('/tmp/state.json', io1.read), 'off'); // safe default
  assert.strictEqual(g.saveGpioState('/tmp/state.json', 'on', io1.read, io1.write).ok, true);
  assert.deepStrictEqual(g.loadGpioState('/tmp/state.json', io1.read), 'on');
  assert.strictEqual(g.saveGpioState('/tmp/state.json', 'maybe', io1.read, io1.write).ok, false);
  assert.strictEqual(g.isGpioStateValid('on') && g.isGpioStateValid('off'), true);
  assert.strictEqual(g.isGpioStateValid('maybe'), false);

  // the legacy save preserves per-pin states that share the file
  const io2 = makeIo({ gpioState: 'off', pinStates: { 'esp-1': { '5': 'on' } } });
  assert.strictEqual(g.saveGpioState('/tmp/state.json', 'on', io2.read, io2.write).ok, true);
  assert.deepStrictEqual(JSON.parse(io2.files.get('/tmp/state.json')).pinStates['esp-1']['5'], 'on');
  assert.deepStrictEqual(JSON.parse(io2.files.get('/tmp/state.json')).gpioState, 'on');

  // ── per-pin desired states ──
  const io3 = makeIo();
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io3.read), {}); // fresh install
  assert.deepStrictEqual(g.desiredPinStateFor({}, 'esp-1', 5), 'off'); // safe default
  assert.deepStrictEqual(g.desiredPinStateFor({ 'esp-1': { '5': 'on' } }, 'esp-1', 5), 'on');
  assert.deepStrictEqual(g.desiredPinStateFor({ 'esp-1': { '5': 'on' } }, 'esp-2', 5), 'off');
  assert.deepStrictEqual(g.desiredPinStateFor({ 'esp-1': { '9': 'garbage' } }, 'esp-1', 9), 'off');

  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'esp-1', 5, 'on', io3.read, io3.write).ok, true);
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io3.read), { 'esp-1': { '5': 'on' } });
  // a second pin, another device: the merge keeps both
  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'esp-1', 12, 'off', io3.read, io3.write).ok, true);
  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'esp-2', 5, 'on', io3.read, io3.write).ok, true);
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io3.read), {
    'esp-1': { '5': 'on', '12': 'off' },
    'esp-2': { '5': 'on' },
  });
  // the legacy key survives a per-pin save on a file that had one
  const io4 = makeIo({ gpioState: 'on' });
  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'esp-1', 5, 'off', io4.read, io4.write).ok, true);
  assert.deepStrictEqual(JSON.parse(io4.files.get('/tmp/state.json')).gpioState, 'on');

  // strict inputs
  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'bad id', 5, 'on', io3.read, io3.write).ok, false);
  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'esp-1', 99, 'on', io3.read, io3.write).ok, false);
  assert.strictEqual(g.applyDesiredPinState('/tmp/state.json', 'esp-1', 5, 'maybe', io3.read, io3.write).ok, false);

  // ── cleanup when a device or leg is forgotten ──
  assert.strictEqual(g.dropDesiredPinState('/tmp/state.json', 'esp-1', 5, io3.read, io3.write).ok, true);
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io3.read), { 'esp-1': { '12': 'off' }, 'esp-2': { '5': 'on' } });
  assert.strictEqual(g.dropDesiredPinState('/tmp/state.json', 'esp-1', undefined, io3.read, io3.write).ok, true);
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io3.read), { 'esp-2': { '5': 'on' } });
  // idempotent: dropping what is already gone is fine
  assert.strictEqual(g.dropDesiredPinState('/tmp/state.json', 'esp-1', undefined, io3.read, io3.write).ok, true);
  assert.strictEqual(g.dropDesiredPinState('/tmp/state.json', 'esp-2', 7, io3.read, io3.write).ok, true);
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io3.read), { 'esp-2': { '5': 'on' } });

  // a legacy file (no pinStates key at all) loads as empty
  const io5 = makeIo({ gpioState: 'on' });
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io5.read), {});
  // hostile shapes in a hand-edited file are dropped, not trusted
  const io6 = makeIo({ pinStates: { 'esp-1': 'no', 'esp-2': { '5': 'on', '9': 'junk', 'x': 'on' }, 'bad id': { '5': 'on' } } });
  assert.deepStrictEqual(g.loadPinStates('/tmp/state.json', io6.read), { 'esp-2': { '5': 'on' } });
}

module.exports = { run };
