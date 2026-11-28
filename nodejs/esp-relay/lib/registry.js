'use strict';

// registry.js — the operator's persistent picture of the fleet (task #189):
// which devices are REGISTERED (never forgotten, shown on the dashboard even
// when offline or unseen since the last relay restart) and which GPIO legs
// (PINs) are registered per device. Only registered PINs are switchable from
// the dashboard: the toggle exists because the operator declared the leg on
// the Settings page, so a random pin can never be flipped by a stray click.
//
// Shape (stored as data/registry.json):
//   {
//     devices: { "<deviceId>": { "registeredAt": 1730000000000 } },
//     pins:    { "<deviceId>": [5, 12] }
//   }
//
// Everything that decides is a pure function here (unit tested); the file IO
// lives in RegistryStore (thin), the same split settings.js uses.

const { writeFileAtomic } = require('./util');

// A pin number is accepted across the whole range the fleet's boards can
// drive (the ESP8266 tops out at 16, the ESP32 at 33): which legs make
// SENSE is the operator's call — the same rule settings.isGpioPinAllowed
// applies to the global leg. Each NODE still refuses a leg its board cannot
// drive (board.h's gpioPinAllowed) and says so via its gpio_ack.
const PIN_MIN = 0;
const PIN_MAX = 33;

// Boot/serial strap pins (same list the settings page warns about) plus the
// ESP8266's special wake pin 16: registering them WORKS, but the dashboard
// shows the warning next to the save so an unbootable node is a decision,
// not a surprise. Kept here (not imported from settings.js) so this module
// stays dependency-free; the two lists must stay in sync and the tests
// assert that they do.
const RISKY_PINS = [0, 1, 2, 3, 15, 16];

function isPinAllowed(pin) {
  return Number.isInteger(pin) && pin >= PIN_MIN && pin <= PIN_MAX;
}

function isDeviceIdValid(deviceId) {
  return typeof deviceId === 'string'
    && deviceId.length >= 1
    && deviceId.length <= 64
    && /^[A-Za-z0-9._-]+$/.test(deviceId);
}

// Validates one registry object (also what a hand-edited registry.json must
// pass). Unknown keys are dropped; pin lists are de-duplicated and sorted so
// the stored file and every snapshot stay diffable.
function validateRegistry(input) {
  const errors = [];
  const value = { devices: {}, pins: {} };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, errors: ['registry must be an object'] };
  }
  if (input.devices !== undefined) {
    if (input.devices === null || typeof input.devices !== 'object' || Array.isArray(input.devices)) {
      errors.push('devices must be an object of deviceId -> registration');
    } else {
      for (const [id, entry] of Object.entries(input.devices)) {
        if (!isDeviceIdValid(id)) {
          errors.push(`devices: invalid device id "${id}"`);
          continue;
        }
        const registeredAt = entry && typeof entry === 'object' ? Number(entry.registeredAt) : NaN;
        if (!Number.isFinite(registeredAt) || registeredAt < 0) {
          errors.push(`devices: "${id}" needs a numeric registeredAt`);
          continue;
        }
        value.devices[id] = { registeredAt: Math.round(registeredAt) };
      }
    }
  }
  if (input.pins !== undefined) {
    if (input.pins === null || typeof input.pins !== 'object' || Array.isArray(input.pins)) {
      errors.push('pins must be an object of deviceId -> pin list');
    } else {
      for (const [id, pins] of Object.entries(input.pins)) {
        if (!isDeviceIdValid(id)) {
          errors.push(`pins: invalid device id "${id}"`);
          continue;
        }
        if (!Array.isArray(pins)) {
          errors.push(`pins: "${id}" needs an array of pin numbers`);
          continue;
        }
        const seen = new Set();
        const list = [];
        for (const pin of pins) {
          if (!isPinAllowed(pin)) {
            errors.push(`pins: "${id}" pin must be an integer between ${PIN_MIN} and ${PIN_MAX}`);
            continue;
          }
          if (!seen.has(pin)) {
            seen.add(pin);
            list.push(pin);
          }
        }
        if (list.length > 0) value.pins[id] = list.sort((a, b) => a - b);
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value };
}

// Registers a device (idempotent: registering twice keeps the FIRST date, so
// a re-register can never refresh or hide the original registration).
function registerDevice(registry, deviceId, now) {
  if (!isDeviceIdValid(deviceId)) {
    return { ok: false, errors: [`invalid device id "${deviceId}"`] };
  }
  const value = {
    devices: { ...registry.devices, [deviceId]: registry.devices[deviceId] || { registeredAt: Math.round(now) } },
    pins: { ...registry.pins },
  };
  return { ok: true, value };
}

// Forgets a device AND its registered pins (a forgotten device's legs must
// not stay switchable — the toggles disappear with the device).
function forgetDevice(registry, deviceId) {
  if (!isDeviceIdValid(deviceId) || !registry.devices[deviceId]) {
    return { ok: false, errors: [`device "${deviceId}" is not registered`] };
  }
  const devices = { ...registry.devices };
  const pins = { ...registry.pins };
  delete devices[deviceId];
  delete pins[deviceId];
  return { ok: true, value: { devices, pins } };
}

// Registers one GPIO leg for one registered device (idempotent; the list
// stays sorted). Warnings accompany the boot/strap pins, mirroring the
// settings page's global-leg warnings.
function registerPin(registry, deviceId, pin) {
  if (!isDeviceIdValid(deviceId) || !registry.devices[deviceId]) {
    return { ok: false, errors: [`device "${deviceId}" is not registered — register it on the Devices page first`] };
  }
  if (!isPinAllowed(pin)) {
    return { ok: false, errors: [`pin must be an integer between ${PIN_MIN} and ${PIN_MAX}`] };
  }
  const current = registry.pins[deviceId] || [];
  if (current.includes(pin)) {
    return { ok: true, value: { ...registry, pins: { ...registry.pins, [deviceId]: current } }, warnings: [] };
  }
  const warnings = [];
  if (RISKY_PINS.includes(pin)) warnings.push(`GPIO ${pin} is a boot/serial strap pin — the node may fail to boot with it wired`);
  if (pin === 16) warnings.push('GPIO 16 is a special (wake) pin — avoid it for relays');
  const value = { ...registry, pins: { ...registry.pins, [deviceId]: [...current, pin].sort((a, b) => a - b) } };
  return { ok: true, value, warnings };
}

// Removes one registered leg; the device itself stays registered.
function forgetPin(registry, deviceId, pin) {
  if (!isDeviceIdValid(deviceId) || !registry.devices[deviceId]) {
    return { ok: false, errors: [`device "${deviceId}" is not registered`] };
  }
  const current = registry.pins[deviceId] || [];
  if (!current.includes(pin)) {
    return { ok: false, errors: [`pin ${pin} is not registered for "${deviceId}"`] };
  }
  const list = current.filter((p) => p !== pin);
  const pins = { ...registry.pins };
  if (list.length > 0) pins[deviceId] = list;
  else delete pins[deviceId];
  return { ok: true, value: { ...registry, pins } };
}

// Loads the registry from disk (or an empty one when missing); a corrupt or
// invalid file falls back to EMPTY WITH A WARNING — the same discipline as
// settings.js, but for the registry an empty result must be loud, because a
// silently-forgotten fleet looks like a broken dashboard.
function loadRegistry(file, readJsonFileFn) {
  let stored = null;
  try {
    stored = readJsonFileFn(file, null);
  } catch (e) {
    return { registry: { devices: {}, pins: {} }, warnings: [`registry file ${file} could not be read (${e.message}) — no devices are registered`], existed: false };
  }
  if (stored === null) return { registry: { devices: {}, pins: {} }, warnings: [], existed: false };
  const result = validateRegistry(stored);
  if (!result.ok) {
    return { registry: { devices: {}, pins: {} }, warnings: [`registry file ${file} was invalid (${result.errors.join('; ')}) — no devices are registered`], existed: true };
  }
  return { registry: result.value, warnings: [], existed: true };
}

// Thin IO wrapper: everything above is pure, this is the only side effect.
class RegistryStore {
  constructor(file, readJsonFileFn) {
    this.file = file;
    const { registry, warnings, existed } = loadRegistry(file, readJsonFileFn);
    this.registry = registry;
    this.warnings = warnings;
    this.existed = existed;
  }

  // Runs one pure mutation, stores the result and returns it.
  #commit(result, writeFileAtomicFn) {
    if (!result.ok) return result;
    try {
      writeFileAtomicFn(this.file, JSON.stringify(result.value, null, 2));
    } catch (e) {
      return { ok: false, errors: [`could not write registry: ${e.message}`] };
    }
    this.registry = result.value;
    return result;
  }

  registerDevice(deviceId, now, writeFileAtomicFn = writeFileAtomic) {
    return this.#commit(registerDevice(this.registry, deviceId, now), writeFileAtomicFn);
  }

  forgetDevice(deviceId, writeFileAtomicFn = writeFileAtomic) {
    return this.#commit(forgetDevice(this.registry, deviceId), writeFileAtomicFn);
  }

  registerPin(deviceId, pin, writeFileAtomicFn = writeFileAtomic) {
    return this.#commit(registerPin(this.registry, deviceId, pin), writeFileAtomicFn);
  }

  forgetPin(deviceId, pin, writeFileAtomicFn = writeFileAtomic) {
    return this.#commit(forgetPin(this.registry, deviceId, pin), writeFileAtomicFn);
  }

  isRegistered(deviceId) {
    return Boolean(this.registry.devices[deviceId]);
  }

  pinsFor(deviceId) {
    return this.registry.pins[deviceId] || [];
  }

  // A snapshot-friendly copy: the caller may hold this across async work, so
  // it must not alias the live registry.
  get() {
    return {
      devices: Object.fromEntries(Object.entries(this.registry.devices).map(([id, v]) => [id, { ...v }])),
      pins: Object.fromEntries(Object.entries(this.registry.pins).map(([id, list]) => [id, [...list]])),
    };
  }
}

module.exports = {
  PIN_MIN,
  PIN_MAX,
  RISKY_PINS,
  isPinAllowed,
  isDeviceIdValid,
  validateRegistry,
  registerDevice,
  forgetDevice,
  registerPin,
  forgetPin,
  loadRegistry,
  RegistryStore,
};
