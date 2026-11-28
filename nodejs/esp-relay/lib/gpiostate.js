'use strict';

// gpiostate.js — the dashboard's desired switch states and the rules for
// changing them. Two layers live here (task #189 added the second):
//   - the legacy global desired state ("on"/"off" for the settings-defined
//     GPIO leg on every node) — kept unchanged so the existing API and
//     single-pin fleets behave exactly as before,
//   - the per-device per-pin desired state: the dashboard toggles a
//     REGISTERED leg of ONE device, and the desired state is persisted per
//     deviceId+pin, so a node that was offline during a toggle gets the
//     current state the moment it reconnects — the dashboard never has to
//     remember which nodes were reachable.
//
// The relay does not track per-node "which toggle command did you already
// get" queues: it simply re-sends the full desired state on every reconnect
// and on every save. Each message is small and idempotent (the node sets
// the pin to the given level), which is far simpler and cannot desync.

const { writeFileAtomic } = require('./util');

// Only these two strings are ever a valid desired state — anything else from
// the HTTP API is a 400, not a guess.
const GPIO_STATES = ['on', 'off'];
const DEFAULT_GPIO_STATE = 'off';

function isGpioStateValid(state) {
  return GPIO_STATES.includes(state);
}

// Persists and returns the new state, or { ok:false, errors }. Any per-pin
// desired states already in the file are preserved (the legacy global
// toggle and the per-pin toggles share one file, #189).
function saveGpioState(file, state, readJsonFileFn, writeFileAtomicFn = writeFileAtomic) {
  if (!isGpioStateValid(state)) {
    return { ok: false, errors: [`state must be one of: ${GPIO_STATES.join(', ')}`] };
  }
  try {
    const stored = readJsonFileFn(file, null);
    writeFileAtomicFn(file, JSON.stringify({ gpioState: state, ...(stored && typeof stored === 'object' && !Array.isArray(stored) && stored.pinStates ? { pinStates: stored.pinStates } : {}) }, null, 2));
  } catch (e) {
    return { ok: false, errors: [`could not write state: ${e.message}`] };
  }
  return { ok: true, value: state };
}

// Loads the persisted desired state (default 'off' for a fresh install, so a
// rebuilt Pi never powers the relay pins on by surprise).
function loadGpioState(file, readJsonFileFn) {
  const stored = readJsonFileFn(file, null);
  if (!stored || !isGpioStateValid(stored.gpioState)) return DEFAULT_GPIO_STATE;
  return stored.gpioState;
}

// ── per-device per-pin desired states (#189) ──
// Shape inside state.json: pinStates: { "<deviceId>": { "<pin>": "on" } }.
// Everything that decides is pure; the file mutation goes through
// applyDesiredPinState so the write stays atomic and the legacy key is
// always preserved.

// The desired pin states currently stored (empty object on a fresh install
// or a legacy file — an unregistered leg simply defaults to 'off').
function loadPinStates(file, readJsonFileFn) {
  const stored = readJsonFileFn(file, null);
  if (!stored || typeof stored !== 'object' || Array.isArray(stored) || !stored.pinStates
      || typeof stored.pinStates !== 'object' || Array.isArray(stored.pinStates)) return {};
  const out = {};
  for (const [deviceId, pins] of Object.entries(stored.pinStates)) {
    if (!/^[A-Za-z0-9._-]{1,64}$/.test(deviceId)) continue; // never trust a hand-edited key
    if (!pins || typeof pins !== 'object' || Array.isArray(pins)) continue;
    const valid = {};
    for (const [pin, state] of Object.entries(pins)) {
      if (isGpioStateValid(state) && /^\d+$/.test(pin)) valid[pin] = state;
    }
    if (Object.keys(valid).length > 0) out[deviceId] = valid;
  }
  return out;
}

// The desired state of one device's pin — 'off' unless it was toggled before
// (safe default: a rebuilt Pi never powers a leg on by surprise).
function desiredPinStateFor(pinStates, deviceId, pin) {
  const pins = pinStates[deviceId];
  if (!pins) return DEFAULT_GPIO_STATE;
  const state = pins[String(pin)];
  return isGpioStateValid(state) ? state : DEFAULT_GPIO_STATE;
}

// Persists one pin's desired state (merging into what the file holds, so a
// legacy global toggle and other pins' states survive untouched).
function applyDesiredPinState(file, deviceId, pin, state, readJsonFileFn, writeFileAtomicFn = writeFileAtomic) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(deviceId)) {
    return { ok: false, errors: ['invalid device id'] };
  }
  if (!Number.isInteger(pin) || pin < 0 || pin > 33) {
    return { ok: false, errors: ['invalid pin'] };
  }
  if (!isGpioStateValid(state)) {
    return { ok: false, errors: [`state must be one of: ${GPIO_STATES.join(', ')}`] };
  }
  try {
    const stored = readJsonFileFn(file, null);
    const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    const pinStates = { ...(loadPinStates(file, readJsonFileFn)) };
    pinStates[deviceId] = { ...pinStates[deviceId], [String(pin)]: state };
    writeFileAtomicFn(file, JSON.stringify({ ...base, pinStates }, null, 2));
  } catch (e) {
    return { ok: false, errors: [`could not write state: ${e.message}`] };
  }
  return { ok: true };
}

// Drops one device's (or one pin's) desired state — used when a device or a
// leg is forgotten, so the file never keeps states for things the operator
// removed. Missing entries are fine (idempotent cleanup).
function dropDesiredPinState(file, deviceId, pin, readJsonFileFn, writeFileAtomicFn = writeFileAtomic) {
  try {
    const stored = readJsonFileFn(file, null);
    const base = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    const pinStates = { ...(loadPinStates(file, readJsonFileFn)) };
    if (pin === undefined) {
      delete pinStates[deviceId];
    } else if (pinStates[deviceId]) {
      const pins = { ...pinStates[deviceId] };
      delete pins[String(pin)];
      if (Object.keys(pins).length > 0) pinStates[deviceId] = pins;
      else delete pinStates[deviceId];
    }
    writeFileAtomicFn(file, JSON.stringify({ ...base, pinStates }, null, 2));
  } catch (e) {
    return { ok: false, errors: [`could not write state: ${e.message}`] };
  }
  return { ok: true };
}

module.exports = {
  GPIO_STATES,
  DEFAULT_GPIO_STATE,
  isGpioStateValid,
  saveGpioState,
  loadGpioState,
  loadPinStates,
  desiredPinStateFor,
  applyDesiredPinState,
  dropDesiredPinState,
};
