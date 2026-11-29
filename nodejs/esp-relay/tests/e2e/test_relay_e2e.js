'use strict';

// test_relay_e2e.js — starts the real server.js on scratch ports/dirs and
// drives it like the production actors do: a simulated node (it reports the
// esp8266 chip name on the wire) over raw
// TCP (same wire protocol as arduino/ESP_node) and the PHP frontend's
// HTTP calls with the shared relay key.
//
// Run: node tests/e2e/test_relay_e2e.js  (needs `npm install` for express)

const { spawn } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..', '..');
const RELAY_KEY = 'e2e-relay-key';
const NODE_KEY = 'e2e-node-key';

// ── test scaffolding ──
let server = null;
let tmpDir = null;
const failures = [];

function startRelayOn(dataDirOverride) {
  tmpDir = dataDirOverride || fs.mkdtempSync(path.join(os.tmpdir(), 'espwifinet-e2e-'));
  server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: '0', // ephemeral ports; the real ones are read from the startup log
      NODE_PORT: '0',
      RELAY_KEY,
      NODE_KEY,
      DATA_DIR: path.join(tmpDir, 'data'),
      LOG_DIR: path.join(tmpDir, 'logs'),
      FIRMWARE_DIR: path.join(tmpDir, 'firmware'),
      OFFLINE_AFTER_MS: '1500',
      DISCOVERY_PORT: '0', // task #160's responder has its own e2e (test_discovery_e2e.js)
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stderr.on('data', (d) => process.stderr.write(`[relay-err] ${d}`));
  return new Promise((resolve, reject) => {
    let out = '';
    let nodePort = null;
    let httpPort = null;
    const onData = (d) => {
      out += d.toString();
      const mNode = out.match(/\[relay\] node TCP server on :(\d+)/);
      const mHttp = out.match(/\[relay\] http api on :(\d+)/);
      if (mNode) nodePort = Number(mNode[1]);
      if (mHttp) httpPort = Number(mHttp[1]);
      if (nodePort && httpPort) {
        server.stdout.off('data', onData);
        resolve({ nodePort, httpPort });
      }
    };
    server.stdout.on('data', onData);
    server.on('exit', (code) => reject(new Error(`relay exited early (code ${code}): ${out}`)));
    setTimeout(() => reject(new Error(`relay did not report ports: ${out}`)), 10000).unref();
  });
}

function stopRelay() {
  if (server) server.kill('SIGTERM');
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Kills the relay but keeps its data dir on disk (the restart-persistence
// step starts a fresh relay on it).
function stopRelayKeep() {
  if (server) server.kill('SIGTERM');
  server = null;
}

async function api(httpPort, method, urlPath, body, headers = {}) {
  const isJson = body !== undefined && !Buffer.isBuffer(body);
  const res = await fetch(`http://127.0.0.1:${httpPort}${urlPath}`, {
    method,
    headers: {
      'X-API-Key': RELAY_KEY,
      ...(isJson ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : (Buffer.isBuffer(body) ? body : JSON.stringify(body)),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* binary/plain endpoints */ }
  return { status: res.status, json, text };
}

// A minimal node over TCP (esp8266 chip name on the wire): authenticates,
// answers pings, and records
// everything the relay sends — the same behaviour the Arduino sketch implements.
class FakeNode {
  constructor(nodePort, deviceId, apiKey = NODE_KEY) {
    this.deviceId = deviceId;
    this.apiKey = apiKey;
    this.received = [];
    this.buffer = Buffer.alloc(0);
    this.socket = new net.Socket();
    this.socket.connect(nodePort, '127.0.0.1');
    this.connected = new Promise((resolve, reject) => {
      this.socket.once('connect', resolve);
      this.socket.once('error', reject);
    });
    this.socket.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      for (;;) {
        if (this.buffer.length < 4) break;
        const len = this.buffer.readUInt32BE(0);
        if (this.buffer.length < 4 + len) break;
        const payload = this.buffer.slice(4, 4 + len);
        this.buffer = this.buffer.slice(4 + len);
        this.received.push(JSON.parse(payload.toString('utf8')));
      }
    });
  }

  auth() {
    this.socket.write(`${this.deviceId}\t${this.apiKey}\n`);
  }

  send(obj) {
    const json = Buffer.from(JSON.stringify(obj), 'utf8');
    const head = Buffer.alloc(4);
    head.writeUInt32BE(json.length, 0);
    this.socket.write(Buffer.concat([head, json]));
  }

  waitFor(pred, ms = 4000, desc = 'message') {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        const found = this.received.find(pred);
        if (found) {
          clearInterval(poll);
          resolve(found);
        } else if (Date.now() - start > ms) {
          clearInterval(poll);
          reject(new Error(`timeout waiting for ${desc}; got ${JSON.stringify(this.received)}`));
        }
      }, 25);
    });
  }

  close() {
    this.socket.destroy();
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function step(name, fn) {
  try {
    await fn();
    console.log(`PASS e2e: ${name}`);
  } catch (e) {
    failures.push(name);
    console.error(`FAIL e2e: ${name}: ${e && e.stack ? e.stack : e}`);
  }
}

// A plausible ESP image for the esp8266 image set (0xE9 magic + filler).
const IMAGE = Buffer.concat([Buffer.from([0xe9]), Buffer.alloc(100, 0x5a)]);

async function main() {
  let { nodePort, httpPort } = await startRelayOn();

  await step('http api rejects missing relay key', async () => {
    const res = await fetch(`http://127.0.0.1:${httpPort}/api/status`);
    assert.strictEqual(res.status, 401);
  });

  await step('http api rejects wrong relay key', async () => {
    const res = await fetch(`http://127.0.0.1:${httpPort}/api/status`, { headers: { 'X-API-Key': 'nope' } });
    assert.strictEqual(res.status, 401);
  });

  // #189 v2: every /api refusal is JSON with the documented {errors:[...]}
  // shape. The pre-v2 relay answered an unknown route with Express's HTML
  // "Cannot POST ..." page and a 401 with a singular {error} body — both
  // invisible to the dashboard's error chain, which rendered them as a blind
  // "The relay refused the request." (the round-10 testing report).
  await step('every /api refusal stays JSON: unknown route, malformed body, wrong key', async () => {
    const unknown = await fetch(`http://127.0.0.1:${httpPort}/api/not/an/endpoint`, {
      method: 'POST',
      headers: { 'X-API-Key': RELAY_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'node-1' }),
    });
    assert.strictEqual(unknown.status, 404);
    assert.match(unknown.headers.get('content-type') || '', /^application\/json/);
    const unknownJson = await unknown.json();
    assert.ok(Array.isArray(unknownJson.errors));
    assert.ok(unknownJson.errors[0].includes('no such relay endpoint: POST /api/not/an/endpoint'));

    const malformed = await fetch(`http://127.0.0.1:${httpPort}/api/devices/register`, {
      method: 'POST',
      headers: { 'X-API-Key': RELAY_KEY, 'Content-Type': 'application/json' },
      body: '{not-json',
    });
    assert.strictEqual(malformed.status, 400);
    assert.match(malformed.headers.get('content-type') || '', /^application\/json/);
    const malformedJson = await malformed.json();
    assert.ok(Array.isArray(malformedJson.errors));
    // the parser's wording differs across node versions ("Unexpected token…"
    // / "Expected property name…") — pin the layer, not the version
    assert.ok(malformedJson.errors[0].includes('JSON'));

    const denied = await fetch(`http://127.0.0.1:${httpPort}/api/devices/register`, {
      method: 'POST',
      headers: { 'X-API-Key': 'nope', 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'node-1' }),
    });
    assert.strictEqual(denied.status, 401);
    assert.match(denied.headers.get('content-type') || '', /^application\/json/);
    const deniedJson = await denied.json();
    assert.ok(Array.isArray(deniedJson.errors));
    assert.ok(deniedJson.errors[0].includes('unauthorized'));
  });

  await step('status starts empty with gpio off', async () => {
    const { json } = await api(httpPort, 'GET', '/api/status');
    assert.strictEqual(json.desiredGpio, 'off');
    assert.strictEqual(json.gpioPin, 5); // default settings
    assert.deepStrictEqual(json.devices, []);
  });

  await step('node with wrong api key is dropped', async () => {
    const node = new FakeNode(nodePort, 'node-bad', 'wrong-key');
    await node.connected;
    node.auth();
    await sleep(300);
    const { json } = await api(httpPort, 'GET', '/api/status');
    assert.deepStrictEqual(json.devices, []);
    node.close();
  });

  await step('node auth + hello/status land in /api/status with ssid and signal', async () => {
    const node = new FakeNode(nodePort, 'node-1');
    await node.connected;
    node.auth();
    const settings = await node.waitFor((m) => m.type === 'settings', 4000, 'initial settings');
    assert.strictEqual(settings.gpioPin, 5);
    const gpioInit = await node.waitFor((m) => m.type === 'set_gpio', 4000, 'initial gpio');
    assert.strictEqual(gpioInit.state, 'off');

    node.send({ type: 'hello', fw: '1.0.0', chip: 'esp8266' });
    node.send({ type: 'status', ssid: 'HomeNet', rssi: -58, heapFree: 20000, uptimeMs: 5000, gpioPin: 5, gpioState: 'off' });

    await sleep(300);
    const { json } = await api(httpPort, 'GET', '/api/status');
    assert.strictEqual(json.devices.length, 1);
    const dev = json.devices[0];
    assert.strictEqual(dev.deviceId, 'node-1');
    assert.strictEqual(dev.online, true);
    assert.strictEqual(dev.fwVersion, '1.0.0');
    assert.strictEqual(dev.ssid, 'HomeNet');
    assert.strictEqual(dev.rssi, -58);
    assert.strictEqual(dev.signalBars, 3);
    node.close();
    await sleep(300);
  });

  await step('toggle delivers set_gpio to the online node and ack updates state', async () => {
    const node = new FakeNode(nodePort, 'node-2');
    await node.connected;
    node.auth();
    await node.waitFor((m) => m.type === 'settings');

    const { json: toggled } = await api(httpPort, 'GET', '/api/status').then(() => api(httpPort, 'POST', '/api/gpio', { state: 'on' }));
    assert.strictEqual(toggled.ok, true);
    assert.strictEqual(toggled.delivered, 1);

    const gpio = await node.waitFor((m) => m.type === 'set_gpio' && m.state === 'on', 4000, 'set_gpio on');
    assert.strictEqual(gpio.pin, 5);
    assert.strictEqual(gpio.activeHigh, true);

    node.send({ type: 'gpio_ack', state: 'on', pin: 5 });
    await sleep(200);
    const { json } = await api(httpPort, 'GET', '/api/status');
    const dev = json.devices.find((x) => x.deviceId === 'node-2');
    assert.strictEqual(dev.gpioState, 'on');
    assert.strictEqual(json.desiredGpio, 'on');
    node.close();
  });

  await step('reconnecting node receives the current desired gpio and settings', async () => {
    const node = new FakeNode(nodePort, 'node-3');
    await node.connected;
    node.auth();
    const gpio = await node.waitFor((m) => m.type === 'set_gpio', 4000, 'catch-up gpio');
    assert.strictEqual(gpio.state, 'on'); // left on by the previous step
    node.close();
  });

  await step('settings save pushes new gpio pin to online nodes', async () => {
    const node = new FakeNode(nodePort, 'node-4');
    await node.connected;
    node.auth();
    await node.waitFor((m) => m.type === 'settings');

    const { json: saved } = await api(httpPort, 'POST', '/api/settings', { gpioPin: 14, names: { 'node-4': 'Garden pump' } });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.settings.gpioPin, 14);

    const settings = await node.waitFor((m) => m.type === 'settings' && m.gpioPin === 14, 4000, 'new pin');
    assert.strictEqual(settings.gpioPin, 14);

    const { json } = await api(httpPort, 'GET', '/api/status');
    assert.strictEqual(json.devices.find((x) => x.deviceId === 'node-4').name, 'Garden pump');

    const { json: bad } = await api(httpPort, 'POST', '/api/settings', { gpioPin: 99 });
    assert.strictEqual(bad.status || 200, 200); // shape check below
    assert.ok(bad.errors.some((e) => e.includes('gpioPin')));
    node.close();
  });

  await step('settings push carries the log level; /api/config summarizes the system', async () => {
    const node = new FakeNode(nodePort, 'node-loglevel');
    await node.connected;
    node.auth();
    await node.waitFor((m) => m.type === 'settings');

    const { json: saved } = await api(httpPort, 'POST', '/api/settings', { minLogLevel: 'warn' });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(saved.settings.minLogLevel, 'warn');

    // the node hears the new floor with the settings message (#36)
    const pushed = await node.waitFor((m) => m.type === 'settings' && m.minLogLevel === 'warn', 4000, 'min log level');
    assert.strictEqual(pushed.minLogLevel, 'warn');

    // system summary without secrets: only isSet booleans, plus what is
    // editable live vs what needs a relay restart
    const { json: cfg } = await api(httpPort, 'GET', '/api/config');
    assert.strictEqual(typeof cfg.nodePort, 'number');
    assert.strictEqual(typeof cfg.httpPort, 'number');
    assert.strictEqual(cfg.nodeKeySet, true);
    assert.strictEqual(cfg.relayKeySet, true);
    assert.ok(cfg.editableLive.includes('offlineAfterMs'));
    assert.ok(cfg.needsRestart.includes('config.js'));
    node.close();
  });

  await step('logs from the node reach the per-device log file and the logs api', async () => {
    const node = new FakeNode(nodePort, 'node-5');
    await node.connected;
    node.auth();
    await node.waitFor((m) => m.type === 'settings');
    node.send({ type: 'log', level: 'warn', msg: 'wifi reconnect 3' });
    await sleep(300);
    const { json } = await api(httpPort, 'GET', '/api/logs?device=node-5');
    assert.ok(json.entries.some((e) => e.msg === 'wifi reconnect 3' && e.level === 'warn'));
    // connect/disconnect lines belong to the node's log; the relay's own log
    // records settings saves
    const { json: nodeLog } = await api(httpPort, 'GET', '/api/logs?device=node-5&lines=100');
    assert.ok(nodeLog.entries.some((e) => e.msg.includes('connected from')));
    const { json: rel } = await api(httpPort, 'GET', '/api/logs?device=relay');
    assert.ok(rel.entries.some((e) => e.msg.includes('settings saved')));
    node.close();
  });

  // ── task #189: registered devices, registered pins, per-pin toggles ──
  await step('device registration: validation, persistence, forget', async () => {
    // an invalid id is refused
    const bad = await api(httpPort, 'POST', '/api/devices/register', { deviceId: 'bad id' });
    assert.strictEqual(bad.status, 400);

    const reg = await api(httpPort, 'POST', '/api/devices/register', { deviceId: 'node-reg' });
    assert.strictEqual(reg.json.ok, true);
    assert.ok(reg.json.registry.devices['node-reg']);

    // idempotent: a second register keeps the first registration date
    const again = await api(httpPort, 'POST', '/api/devices/register', { deviceId: 'node-reg' });
    assert.deepStrictEqual(
      again.json.registry.devices['node-reg'],
      reg.json.registry.devices['node-reg'],
    );

    // forgetting an unregistered device is a 400, forgetting a registered one works
    const notThere = await api(httpPort, 'POST', '/api/devices/forget', { deviceId: 'node-ghost' });
    assert.strictEqual(notThere.status, 400);
    const gone = await api(httpPort, 'POST', '/api/devices/forget', { deviceId: 'node-reg' });
    assert.strictEqual(gone.json.ok, true);
    assert.ok(!gone.json.registry.devices['node-reg']);
    await api(httpPort, 'POST', '/api/devices/register', { deviceId: 'node-reg' }); // re-register for the next steps
  });

  await step('pin registration: only registered devices, only sane pins', async () => {
    const orphan = await api(httpPort, 'POST', '/api/pins/register', { deviceId: 'node-1', pin: 5 });
    assert.strictEqual(orphan.status, 400); // never seen in this test's registry
    assert.ok(orphan.json.errors[0].includes('not registered'));

    const badPin = await api(httpPort, 'POST', '/api/pins/register', { deviceId: 'node-reg', pin: 99 });
    assert.strictEqual(badPin.status, 400);

    const ok = await api(httpPort, 'POST', '/api/pins/register', { deviceId: 'node-reg', pin: 12 });
    assert.strictEqual(ok.json.ok, true);
    assert.deepStrictEqual(ok.json.registry.pins['node-reg'], [12]);
    const second = await api(httpPort, 'POST', '/api/pins/register', { deviceId: 'node-reg', pin: 5 });
    assert.deepStrictEqual(second.json.registry.pins['node-reg'], [5, 12]);
    // idempotent
    const again = await api(httpPort, 'POST', '/api/pins/register', { deviceId: 'node-reg', pin: 5 });
    assert.deepStrictEqual(again.json.registry.pins['node-reg'], [5, 12]);
  });

  await step('registered node connect: per-pin catch-up replaces the legacy global push', async () => {
    const node = new FakeNode(nodePort, 'node-reg');
    await node.connected;
    node.auth();
    await node.waitFor((m) => m.type === 'settings');
    // both registered legs arrive with their desired state (default off)
    const pin12 = await node.waitFor((m) => m.type === 'set_gpio' && m.pin === 12, 4000, 'catch-up pin 12');
    assert.strictEqual(pin12.state, 'off');
    const pin5 = await node.waitFor((m) => m.type === 'set_gpio' && m.pin === 5, 4000, 'catch-up pin 5');
    assert.strictEqual(pin5.state, 'off');
    // no legacy stateless set_gpio: a registered device's legs are exactly its registered pins
    await sleep(400);
    assert.ok(!node.received.some((m) => m.type === 'set_gpio' && m.pin === undefined));

    // per-pin toggle: the command goes to THIS node, for THIS pin
    const { json: toggled } = await api(httpPort, 'POST', '/api/gpio', { deviceId: 'node-reg', pin: 12, state: 'on' });
    assert.strictEqual(toggled.ok, true);
    assert.strictEqual(toggled.delivered, 1);
    const cmd = await node.waitFor((m) => m.type === 'set_gpio' && m.pin === 12 && m.state === 'on', 4000, 'per-pin on');
    assert.strictEqual(cmd.activeHigh, true);

    // the loader's signal: the node's ack lands in the snapshot's pinStates
    node.send({ type: 'gpio_ack', state: 'on', pin: 12 });
    await sleep(300);
    const { json } = await api(httpPort, 'GET', '/api/status');
    const row = json.devices.find((x) => x.deviceId === 'node-reg');
    assert.strictEqual(row.registered, true);
    assert.deepStrictEqual(row.pins, [5, 12]);
    assert.deepStrictEqual(row.pinStates['12'], 'on');
    assert.deepStrictEqual(row.pinDesired['12'], 'on');

    // toggling an unregistered leg is refused even for a registered device
    const badLeg = await api(httpPort, 'POST', '/api/gpio', { deviceId: 'node-reg', pin: 13, state: 'on' });
    assert.strictEqual(badLeg.status, 400);
    // toggling a pin of an unregistered device is refused
    const badDev = await api(httpPort, 'POST', '/api/gpio', { deviceId: 'node-1', pin: 5, state: 'on' });
    assert.strictEqual(badDev.status, 400);

    // forget one leg: it vanishes from the registry and the desired-state file
    const forget = await api(httpPort, 'POST', '/api/pins/forget', { deviceId: 'node-reg', pin: 5 });
    assert.strictEqual(forget.json.ok, true);
    assert.deepStrictEqual(forget.json.registry.pins['node-reg'], [12]);
    const afterForget = await api(httpPort, 'GET', '/api/status');
    assert.deepStrictEqual(afterForget.json.devices.find((x) => x.deviceId === 'node-reg').pins, [12]);

    // forget the device: its last leg cascades with it
    const forgetDev = await api(httpPort, 'POST', '/api/devices/forget', { deviceId: 'node-reg' });
    assert.strictEqual(forgetDev.json.ok, true);
    assert.ok(!forgetDev.json.registry.pins['node-reg']);
    const emptyRow = await api(httpPort, 'GET', '/api/status');
    const rowGone = emptyRow.json.devices.find((x) => x.deviceId === 'node-reg');
    assert.ok(!rowGone || rowGone.registered === false);
    node.close();
  });

  await step('a registered device never vanishes from the board while the relay runs', async () => {
    // registered, never connected in this run: the snapshot still carries it
    await api(httpPort, 'POST', '/api/devices/register', { deviceId: 'node-offline' });
    await api(httpPort, 'POST', '/api/pins/register', { deviceId: 'node-offline', pin: 14 });
    const { json } = await api(httpPort, 'GET', '/api/status');
    const row = json.devices.find((x) => x.deviceId === 'node-offline');
    assert.ok(row, 'a registered device must show up before its first connect');
    assert.strictEqual(row.registered, true);
    assert.strictEqual(row.online, false);
    assert.deepStrictEqual(row.pins, [14]);
  });

  await step('firmware upload stores image; version + bin endpoints serve it', async () => {
    const { json: bad } = await api(httpPort, 'POST', '/api/firmware?version=1.0.1', Buffer.alloc(32, 1), { 'Content-Type': 'application/octet-stream' });
    assert.strictEqual(bad.errors.length, 1); // missing 0xE9

    const { json: ok } = await api(httpPort, 'POST', '/api/firmware?version=1.0.1', IMAGE, { 'Content-Type': 'application/octet-stream' });
    assert.strictEqual(ok.ok, true);
    assert.strictEqual(ok.version, '1.0.1');

    const vres = await fetch(`http://127.0.0.1:${httpPort}/firmware/version`);
    const vtext = await vres.text();
    assert.strictEqual(vtext, '1.0.1\n' + ok.md5 + '\n');

    const bres = await fetch(`http://127.0.0.1:${httpPort}/firmware/node.bin`);
    const buf = Buffer.from(await bres.arrayBuffer());
    assert.strictEqual(buf.length, IMAGE.length);
    assert.strictEqual(buf[0], 0xe9);
  });

  await step('the settings-driven offline window marks a silent node offline', async () => {
    // #36: the window the sweep uses comes from the settings page once a
    // save happened — shorten it here through the API and watch it apply.
    // #191: the old 30000 floor, the old ceiling and the 3x rule are gone —
    // only the positive-integer type check remains, so the refusals these
    // steps used to pin now legitimately succeed; the refused inputs are the
    // non-positive/non-integer ones.
    const zero = await api(httpPort, 'POST', '/api/settings', { offlineAfterMs: 0 });
    assert.strictEqual(zero.status, 400); // 0 is not a positive integer
    assert.ok(zero.json.errors.some((e) => e.includes('positive integer')));
    const fractional = await api(httpPort, 'POST', '/api/settings', { offlineAfterMs: 4.5 });
    assert.strictEqual(fractional.status, 400);
    assert.ok(fractional.json.errors.some((e) => e.includes('positive integer')));
    const belowOld3x = await api(httpPort, 'POST', '/api/settings', { statusIntervalMs: 60000, offlineAfterMs: 60000 });
    assert.strictEqual(belowOld3x.status, 200); // the 3x rule is gone (#191)
    assert.strictEqual(belowOld3x.json.settings.offlineAfterMs, 60000);

    // The old floor is now savable: a 1500 window rides the env-seeded
    // OFFLINE_AFTER_MS and shortens the sweep (it re-schedules from the
    // current window every round), so the silent node is caught in seconds.
    const { json: win } = await api(httpPort, 'POST', '/api/settings', { statusIntervalMs: 1000, offlineAfterMs: 1500 });
    assert.strictEqual(win.ok, true);
    assert.strictEqual(win.settings.offlineAfterMs, 1500);
    assert.strictEqual(win.settings.statusIntervalMs, 1000);

    const node = new FakeNode(nodePort, 'node-silent');
    await node.connected;
    node.auth();
    await node.waitFor((m) => m.type === 'settings');
    await sleep(4000); // 1500 window + 1500 sweep period (clamped >= 250ms) + margin
    const { json } = await api(httpPort, 'GET', '/api/status');
    const dev = json.devices.find((x) => x.deviceId === 'node-silent');
    assert.strictEqual(dev.online, false);
    node.close();
  });

  await step('healthz reports fleet counts', async () => {
    const res = await fetch(`http://127.0.0.1:${httpPort}/healthz`);
    const json = await res.json();
    assert.strictEqual(json.ok, true);
    assert.ok(json.nodes >= 5);
  });

  await step('a registered device survives a relay restart (the whole point of #189)', async () => {
    // the registry lives in data/registry.json: kill the relay, start a
    // fresh one on the SAME data dir — the in-memory fleet dies with the
    // process, the registration must not.
    stopRelayKeep();
    ({ nodePort, httpPort } = await startRelayOn(tmpDir));
    const { json } = await api(httpPort, 'GET', '/api/status');
    const row = json.devices.find((x) => x.deviceId === 'node-offline');
    assert.ok(row, 'registered device must survive the restart');
    assert.strictEqual(row.registered, true);
    assert.strictEqual(row.online, false);
    assert.deepStrictEqual(row.pins, [14]);
    const reconnected = await api(httpPort, 'GET', '/healthz');
    assert.strictEqual(reconnected.json.ok, true);
  });

  stopRelay();
  if (failures.length > 0) {
    console.error(`\n${failures.length} e2e steps FAILED`);
    process.exit(1);
  }
  console.log('\ne2e: all steps passed');
}

main().catch((e) => {
  console.error(e);
  stopRelay();
  process.exit(1);
});
