#!/usr/bin/env node
// #190 — the dashboard's live-status script (assets/status-refresh.js) must
// keep the dashboard's per-device cards (index.php, task #189's grid), the
// Devices page's 14-column fleet table and their live-note lines honest
// while it polls status_json.php in the background.
//
// The script under test is the REAL file the dashboard serves (Layout's
// CSP keeps scripts in assets/), loaded whole into a minimal DOM stub —
// the same approach tests/js/test_setup_form.js uses for the setup form.
// The stub implements exactly the surface the script touches: ids, class
// lists, textContent, createElement/appendChild/removeChild/firstChild,
// a querySelector for '.toggle-label', document.hidden and the
// visibilitychange listener, plus fetch/setInterval/clearInterval fakes.
// Every dynamic value must travel through textContent, so the XSS check
// below pins the raw hostile string landing in .textContent (never markup).

'use strict';
const fs = require('fs');
const path = require('path');

const SRC = fs.readFileSync(
  path.join(__dirname, '..', '..', 'php', 'espdash', 'assets', 'status-refresh.js'),
  'utf8'
);

let failed = 0;
function check(cond, what) {
  if (cond) { console.log('ok - ' + what); }
  else { failed++; console.error('FAIL - ' + what); }
}

// ── minimal DOM stub ─────────────────────────────────────────────────────

class ClassList {
  constructor(el) { this._el = el; }
  contains(c) { return this._el.classes.has(c); }
  add(c) { this._el.classes.add(c); }
  remove(c) { this._el.classes.delete(c); }
}

class El {
  constructor(tag) {
    this.tag = String(tag).toLowerCase();
    this.id = '';
    this.classes = new Set();
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    this.value = '';
    this._text = '';
    this.colSpan = 0;
    this._classList = new ClassList(this);
  }
  get classList() { return this._classList; }
  get textContent() {
    let out = this._text;
    for (const ch of this.children) out += ch.textContent;
    return out;
  }
  set textContent(v) { this._text = String(v); }
  get className() { return Array.from(this.classes).join(' '); }
  set className(v) { this.classes = new Set(String(v).split(/\s+/).filter(Boolean)); }
  get firstChild() { return this.children[0] || null; }
  setAttribute(k, v) { this.attrs = this.attrs || {}; this.attrs[k] = String(v); }
  addEventListener(type, fn) {
    (this.listeners[type] = this.listeners[type] || []).push(fn);
  }
  appendChild(child) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  removeChild(child) {
    const i = this.children.indexOf(child);
    if (i >= 0) this.children.splice(i, 1);
    child.parentNode = null;
    return child;
  }
  matches(selector) {
    const rest = selector.trim();
    let t = rest, tag = null, ok = true;
    const tm = t.match(/^([a-zA-Z][\w-]*)/);
    if (tm) { tag = tm[0].toLowerCase(); t = t.slice(tm[0].length); }
    while (t.length) {
      const seg = t.match(/^[.#][\w-]+/);
      if (!seg) return false;
      if (seg[0][0] === '#') ok = ok && this.id === seg[0].slice(1);
      else ok = ok && this.classes.has(seg[0].slice(1));
      t = t.slice(seg[0].length);
    }
    if (tag && this.tag !== tag) return false;
    return ok;
  }
  querySelectorAll(selector) {
    const out = [];
    for (const ch of this.children) {
      if (ch.matches(selector)) out.push(ch);
      out.push(...ch.querySelectorAll(selector));
    }
    return out;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
}

// A page fixture: the elements a given dashboard page renders.
function dashboardDoc() {
  const root = new El('#document');
  const grid = new El('div'); grid.classes.add('device-grid');
  const summary = new El('p'); summary.id = 'fleet-summary';
  const note = new El('p'); note.id = 'status-live-note';
  for (const el of [summary, note, grid]) root.appendChild(el);
  return { root, grid, summary, note };
}

function devicesDoc() {
  const root = new El('#document');
  const tbody = new El('tbody'); tbody.id = 'devices-body';
  const note = new El('p'); note.id = 'status-live-note';
  root.appendChild(tbody);
  root.appendChild(note);
  return { root, tbody, note };
}

function emptyDoc() {
  const root = new El('#document');
  root.appendChild(new El('p'));
  return { root };
}

// ── harness around one script run ────────────────────────────────────────

function makeHarness(doc, responses) {
  // responses: an array of queue entries consumed per fetch; an entry is
  //   { json: payload }            → 200 + application/json
  //   { html: true }               → 200 + text/html (the session-expired answer)
  //   { reject: new Error('..') }  → network failure
  //   'throw'                      → fetch itself throws
  const queue = responses.slice();
  const calls = [];
  let intervals = [];
  let nextId = 1;
  function fakeFetch(url, opts) {
    calls.push({ url, opts });
    const entry = queue.length > 1 ? queue.shift() : queue[0];
    if (entry === 'throw') return Promise.reject(new Error('relay unreachable: ECONNREFUSED'));
    if (entry && entry.reject) return Promise.reject(entry.reject);
    if (entry && entry.html) {
      return Promise.resolve({ ok: true, headers: { get: () => 'text/html; charset=utf-8' }, json: () => Promise.reject(new Error('not json')) });
    }
    const body = (entry && entry.json) || {};
    return Promise.resolve({ ok: true, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body) });
  }
  // stage(): queue a one-shot answer for the NEXT fetch (inserted ahead of
  // the fallback tail the harness re-serves otherwise).
  function stage(entry) { queue.unshift(entry); }
  function fakeSetInterval(fn, ms) {
    const id = nextId++;
    intervals.push({ id, fn, ms });
    return id;
  }
  function fakeClearInterval(id) {
    // mutate in place: the harness exposes the same array reference
    const i = intervals.findIndex((t) => t.id === id);
    if (i >= 0) intervals.splice(i, 1);
  }
  const docStub = {
    hidden: false,
    listeners: {},
    getElementById(id2) { return doc.root.querySelectorAll('#' + id2)[0] || null; },
    querySelector(sel) { return doc.root.querySelectorAll(sel)[0] || null; },
    createElement(tag) { return new El(tag); },
    createTextNode(t) { const n = new El('#text'); n._text = String(t); return n; },
    addEventListener(type, fn) {
      (docStub.listeners[type] = docStub.listeners[type] || []).push(fn);
    },
  };
  function dispatchVisibility(hiddenNow) {
    docStub.hidden = hiddenNow;
    for (const fn of docStub.listeners.visibilitychange || []) fn();
  }
  const flush = () => new Promise((r) => setTimeout(r, 0));
  function run() {
    new Function('document', 'fetch', 'setInterval', 'clearInterval', 'window', SRC)(
      docStub, fakeFetch, fakeSetInterval, fakeClearInterval, windowStub
    );
  }
  const windowStub = { wired: 0, espdashWireToggles: function () { windowStub.wired++; } };
  return { doc, docStub, calls, intervals, flush, run, dispatchVisibility, stage, windowStub };
}

(async () => {
'use strict';

// ── fixtures ─────────────────────────────────────────────────────────────

function dev(name, online, extra = {}) {
  return Object.assign({
    deviceId: name.toLowerCase().replace(/[^a-z0-9._-]/g, '') || 'esp-0000',
    name, online,
    registered: false,
    pins: [],
    pinStates: {},
    pinDesired: {},
    ssid: online ? 'HomeNet' : null,
    rssi: online ? -52 : null,
    signalBars: online ? 3 : 0,
    ip: online ? '192.168.4.12' : null,
    fwVersion: '1.4.2',
    uptimeMs: 300000,
    heapFree: 20480,
    gpioPin: 5,
    gpioState: online ? 'on' : null,
    connectCount: 0,
    lastDisconnectReason: null,
  }, extra);
}

function feed(devs, extra = {}) {
  return Object.assign({
    ok: true,
    csrf: 'test-csrf-token',
    devices: devs,
    total: devs.length,
    online: devs.filter((d) => d.online).length,
    registered: devs.filter((d) => d.registered).length,
  }, extra);
}

const registeredOnline = dev('kitchen node', true, {
  registered: true, pins: [2, 5], pinStates: { 2: 'on' }, pinDesired: { 2: 'on', 5: 'off' },
});
const unregisteredOffline = dev('attic node', false);

// ── devices.php: the 14-column fleet table ───────────────────────────────

{
  const h = makeHarness(devicesDoc(), [{ json: feed([registeredOnline, unregisteredOffline]) }]);
  h.run();
  await h.flush();

  const rows = h.doc.tbody.children;
  check(rows.length === 2, 'fleet: both devices render as rows');
  check(rows[0].children.length === 14, 'fleet: a row has exactly the 14 columns');
  check(rows[0].children[0].textContent === 'kitchen node', 'fleet: node name cell');
  check(rows[0].children[1].children[0].classes.has('on') && rows[0].children[1].children[0].textContent === 'online',
    'fleet: online pill class + text');
  check(rows[0].children[2].children[0].textContent === 'yes' && rows[0].children[2].children[0].classes.has('on'),
    'fleet: registered pill says yes for a registered device');
  check(rows[0].children[3].textContent === '2, 5', 'fleet: registered PINs joined with ", "');
  check(rows[0].children[4].textContent === 'HomeNet', 'fleet: ssid cell');
  check(rows[0].children[5].textContent === '\u2582\u2582\u2582 -52 dBm', 'fleet: signal = clamped bars + unit');
  check(rows[0].children[6].textContent === '192.168.4.12', 'fleet: ip cell');
  check(rows[0].children[7].textContent === '1.4.2', 'fleet: firmware cell');
  check(rows[0].children[8].textContent === '5m', 'fleet: uptime formatting (300000 ms -> 5m)');
  check(rows[0].children[9].textContent === '20.0 kB', 'fleet: heap formatting');
  check(rows[0].children[10].textContent === 'pin 5 = on', 'fleet: GPIO as reported');
  check(rows[0].children[11].textContent === '0', 'fleet: connectCount 0 stays 0, never a dash');
  check(rows[0].children[12].textContent === '—', 'fleet: null drop reason renders the dash');
}

{
  const h = makeHarness(devicesDoc(), [{ json: feed([registeredOnline]) }]);
  h.run();
  await h.flush();
  const form = h.doc.tbody.children[0].children[13].children[0];
  check(form.tag === 'form' && form.attrs.action === 'devices.php', 'fleet: the action form targets devices.php');
  const csrf = form.children.find((c) => c.attrs && c.attrs.name === 'csrf');
  check(csrf && csrf.attrs.value === 'test-csrf-token', 'fleet: the csrf hidden input rides the rebuilt form');
  const idIn = form.children.find((c) => c.attrs && c.attrs.name === 'deviceId');
  const actIn = form.children.find((c) => c.attrs && c.attrs.name === 'action');
  const btn = form.children.find((c) => c.tag === 'button');
  check(idIn && idIn.attrs.value === 'kitchennode', 'fleet: deviceId hidden input carries the id');
  check(actIn && actIn.attrs.value === 'forget', 'fleet: a registered device gets action=forget');
  check(btn && btn.textContent === 'Forget' && btn.classes.has('btn-danger'), 'fleet: Forget button, danger styling');
  check(h.doc.note.textContent.indexOf('Live · last update') === 0, 'fleet: the live note announces the refresh');
  check(!h.doc.note.classList.contains('err'), 'fleet: the note is not an error after a good poll');
}

{
  const h = makeHarness(devicesDoc(), [{ json: feed([unregisteredOffline]) }]);
  h.run();
  await h.flush();
  const row = h.doc.tbody.children[0];
  check(row.classes.has('unregistered'), 'fleet: an unregistered device renders the unregistered row class');
  check(row.children[2].children[0].textContent === 'no', 'fleet: registered pill says no');
  check(row.children[3].textContent === '—', 'fleet: no pins renders the dash');
  check(row.children[1].children[0].textContent === 'offline', 'fleet: offline pill');
  const actIn = row.children[13].children[0].children.find((c) => c.attrs && c.attrs.name === 'action');
  check(actIn && actIn.attrs.value === 'register', 'fleet: an unregistered device gets action=register');
  const btn = row.children[13].children[0].children.find((c) => c.tag === 'button');
  check(btn && btn.textContent === 'Register' && btn.classes.has('btn-secondary'), 'fleet: Register button, secondary styling');
}

{
  const h = makeHarness(devicesDoc(), [{ json: feed([]) }]);
  h.run();
  await h.flush();
  const row = h.doc.tbody.children[0];
  check(row.children.length === 1 && row.children[0].colSpan === 14
    && row.children[0].textContent === 'No node has connected yet, and none is registered.',
    'fleet: the empty fleet renders one colspan-14 row');
}

{
  // null/0 discipline + clamped bars, mirrored from the PHP cells
  const zero = dev('zero', true, { signalBars: 99, rssi: null, connectCount: 0, heapFree: 12697600, uptimeMs: 90061000 });
  const h = makeHarness(devicesDoc(), [{ json: feed([zero]) }]);
  h.run();
  await h.flush();
  const row = h.doc.tbody.children[0];
  check(row.children[5].textContent === '\u2582\u2582\u2582\u2582 ', 'fleet: bars clamp at 4; no rssi keeps the trailing space');
  check(row.children[9].textContent === '12,400.0 kB', 'fleet: heap groups the thousands like number_format');
  check(row.children[8].textContent === '1d 1h', 'fleet: uptime d/h tier');
}

{
  // XSS discipline: hostile values land as text, never as markup
  const hostile = dev('<img src=x onerror=alert(1)>', true, {
    ssid: '<script>alert(2)</script>',
    ip: '"><svg onload=alert(3)>',
    lastDisconnectReason: '<b>dropped</b>',
  });
  const h = makeHarness(devicesDoc(), [{ json: feed([hostile]) }]);
  h.run();
  await h.flush();
  const row = h.doc.tbody.children[0];
  check(row.children[0].children.length === 0 && row.children[0].textContent === '<img src=x onerror=alert(1)>',
    'fleet: a hostile node name stays raw text inside the cell');
  check(row.children[4].textContent === '<script>alert(2)</script>', 'fleet: a hostile ssid stays raw text');
  check(row.children[6].textContent === '"><svg onload=alert(3)>', 'fleet: a hostile ip stays raw text');
  check(row.children[12].textContent === '<b>dropped</b>', 'fleet: a hostile drop reason stays raw text');
}

{
  // a device id outside the server's charset gets a row but NO form
  const bad = dev('bad id', true, { deviceId: 'esp/../../etc', registered: true, pins: [2] });
  const h = makeHarness(devicesDoc(), [{ json: feed([bad]) }]);
  h.run();
  await h.flush();
  const row = h.doc.tbody.children[0];
  check(row.children[13].children.length === 0, 'fleet: a hostile deviceId gets no action form');
  check(row.children[0].textContent === 'bad id', 'fleet: the hostile-id row still renders its name as text');
}

{
  const h = makeHarness(devicesDoc(), [
    { json: feed([registeredOnline]) },
    { json: { ok: false, error: 'The relay did not answer.' } },
  ]);
  h.run();
  await h.flush();
  const before = h.doc.tbody.children.length;
  h.intervals[0].fn(); // the next poll fails at the relay
  await h.flush();
  check(h.doc.tbody.children.length === before, 'fleet: a relay error keeps the last known table');
  check(h.doc.note.classList.contains('err'), 'fleet: the note turns red on a relay error');
  check(h.doc.note.textContent.indexOf('The relay did not answer.') !== -1, 'fleet: the note names the relay error');
  check(h.intervals.length === 1, 'fleet: the poll keeps running through relay errors');
}

{
  const h = makeHarness(devicesDoc(), [
    { json: feed([registeredOnline]) },
    'throw',
  ]);
  h.run();
  await h.flush();
  h.intervals[0].fn();
  await h.flush();
  check(h.doc.tbody.children.length === 1, 'fleet: a thrown fetch keeps the table');
  check(h.doc.note.textContent.indexOf('retrying') !== -1, 'fleet: a network failure says it retries');
  check(h.intervals.length === 1, 'fleet: the poll survives a thrown fetch');
}

{
  const h = makeHarness(devicesDoc(), [
    { json: feed([registeredOnline]) },
    { html: true },
  ]);
  h.run();
  await h.flush();
  h.intervals[0].fn(); // the session ended: the login redirect answers HTML
  await h.flush();
  check(h.intervals.length === 0, 'fleet: session expiry STOPS the poller (no zombie polling)');
  check(h.doc.note.textContent.indexOf('session ended') !== -1, 'fleet: the note says the session ended');
}

{
  const h = makeHarness(devicesDoc(), [
    { json: feed([registeredOnline]) },
    { json: feed([registeredOnline, unregisteredOffline]) },
  ]);
  h.run();
  await h.flush();
  check(h.doc.tbody.children.length === 1, 'fleet: first poll renders one row');
  h.docStub.hidden = true;
  h.dispatchVisibility(true);
  check(h.intervals.length === 0, 'fleet: a hidden tab pauses the poll');
  h.dispatchVisibility(false);
  check(h.intervals.length === 1, 'fleet: a visible tab resumes the poll');
  await h.flush();
  check(h.doc.tbody.children.length === 2, 'fleet: the resume fired an immediate refresh (the new node is there)');
}

// ── index.php: one card per device ───────────────────────────────────────

{
  const h = makeHarness(dashboardDoc(), [{ json: feed([registeredOnline, unregisteredOffline]) }]);
  h.run();
  await h.flush();
  const cards = h.doc.grid.children;
  check(cards.length === 2, 'dashboard: both devices render as cards');
  const card = cards[0];
  check(card.classes.has('device-card') && card.classes.has('is-online'), 'dashboard: the card carries the online class');
  const pill = card.children[0].children[0];
  check(pill.classes.has('on') && pill.textContent === 'online', 'dashboard: the head pill follows the device');
  check(card.children[0].children[1].textContent === 'kitchen node', 'dashboard: the card title is the device name');
  check(card.children[1].textContent === 'kitchennode', 'dashboard: the device-id line shows the id');
  check(card.children[2].textContent === 'WiFi: HomeNet · Signal: \u2582\u2582\u2582 -52 dBm',
    'dashboard: the WiFi/signal line mirrors the PHP paragraph');
  const forms = card.children.filter((c) => c.tag === 'form');
  check(forms.length === 2, 'dashboard: one toggle form per registered leg');
  const first = forms[0];
  const pin = first.children.find((c) => c.attrs && c.attrs.name === 'pin');
  const state = first.children.find((c) => c.attrs && c.attrs.name === 'state');
  const csrf = first.children.find((c) => c.attrs && c.attrs.name === 'csrf');
  const idIn = first.children.find((c) => c.attrs && c.attrs.name === 'deviceId');
  check(pin && pin.attrs.value === '2', 'dashboard: the toggle form targets the registered pin');
  check(csrf && csrf.attrs.value === 'test-csrf-token', 'dashboard: the csrf token rides the toggle form');
  check(idIn && idIn.attrs.value === 'kitchennode', 'dashboard: the toggle form carries the device id');
  // the ACKNOWLEDGED state wins: pinStates[2]=on over pinDesired[2]=on; the
  // hidden input carries the OPPOSITE so the next click toggles back
  check(state && state.attrs.value === 'off', 'dashboard: the hidden state input carries the opposite');
  const btn = first.children.find((c) => c.tag === 'button');
  check(btn.classes.has('is-on') && btn.attrs['data-online'] === '1', 'dashboard: the button shows the acked state + online flag');
  const label = btn.querySelector('.toggle-label');
  check(label && label.textContent === 'ON', 'dashboard: the toggle label says ON');
  check(btn.querySelector('.pin-name').textContent === 'GPIO 2', 'dashboard: the pin name mirrors the PHP label');
  // pin 5 has no ack yet: the DESIRED state (off) is what the button shows
  const second = forms[1];
  const state5 = second.children.find((c) => c.attrs && c.attrs.name === 'state');
  const btn5 = second.children.find((c) => c.tag === 'button');
  check(state5 && state5.attrs.value === 'on', 'dashboard: pinDesired fallback (5 -> off) hides the opposite (on)');
  check(btn5.classes.has('is-off'), 'dashboard: pin 5 shows the desired off state');
}

{
  const h = makeHarness(dashboardDoc(), [{ json: feed([registeredOnline, unregisteredOffline]) }]);
  h.run();
  await h.flush();
  check(h.windowStub.wired >= 1, 'dashboard: the rebuild calls app.js\'s toggle wiring hook');
  const summary = h.doc.summary.textContent;
  check(summary.indexOf('1 of 2 device(s) online, 1 registered.') === 0, 'dashboard: the summary line mirrors the PHP sentence');
  const links = h.doc.summary.querySelectorAll('a');
  check(links.length === 2 && links[0].attrs.href === 'devices.php' && links[1].attrs.href === 'settings.php',
    'dashboard: the summary keeps its two page links');
  const unregCard = h.doc.grid.children[1];
  check(unregCard.classes.has('is-offline'), 'dashboard: the offline card carries the offline class');
  check(unregCard.children[1].textContent === 'atticnode · not registered', 'dashboard: the unregistered card says so on the id line');
  const note = unregCard.children.find((c) => c.tag === 'p' && c.textContent.indexOf('Register this device') === 0);
  check(!!note && note.querySelectorAll('a').length === 1 && note.querySelectorAll('a')[0].attrs.href === 'devices.php',
    'dashboard: the register hint links the Devices page');
}

{
  const noLegs = dev('bare node', true, { registered: true, pins: [] });
  const h = makeHarness(dashboardDoc(), [{ json: feed([noLegs]) }]);
  h.run();
  await h.flush();
  const card = h.doc.grid.children[0];
  const note = card.children.find((c) => c.tag === 'p' && c.textContent.indexOf('No legs registered yet') === 0);
  check(!!note && note.querySelectorAll('a')[0].attrs.href === 'settings.php',
    'dashboard: a registered device without legs points at the Settings page');
}

{
  const h = makeHarness(dashboardDoc(), [{ json: feed([]) }]);
  h.run();
  await h.flush();
  const card = h.doc.grid.children[0];
  check(card.classes.has('card') && card.textContent === 'No device is registered or connected yet — flash the sketch (see Firmware) and power a node on.',
    'dashboard: the empty grid renders the PHP empty card');
  check(h.doc.summary.textContent.indexOf('0 of 0 device(s) online, 0 registered.') === 0,
    'dashboard: the empty summary mirrors the PHP counts');
}

{
  const hostile = dev('<svg onload=alert(9)>', true, { registered: true, pins: [2], pinStates: { 2: 'on' } });
  const h = makeHarness(dashboardDoc(), [{ json: feed([hostile]) }]);
  h.run();
  await h.flush();
  const card = h.doc.grid.children[0];
  check(card.children[0].children[1].children.length === 0
    && card.children[0].children[1].textContent === '<svg onload=alert(9)>',
    'dashboard: a hostile name stays raw text inside the h2');
}

{
  const h = makeHarness(dashboardDoc(), [
    { json: feed([registeredOnline]) },
    { json: { ok: false, error: 'relay unreachable' } },
  ]);
  h.run();
  await h.flush();
  h.intervals[0].fn();
  await h.flush();
  check(h.doc.grid.children.length === 1, 'dashboard: a relay error keeps the last known cards');
  check(h.doc.note.classList.contains('err'), 'dashboard: the note turns red');
  check(h.intervals.length === 1, 'dashboard: the poll keeps running through relay errors');
}

{
  const h = makeHarness(dashboardDoc(), [
    { json: feed([registeredOnline]) },
    { html: true },
  ]);
  h.run();
  await h.flush();
  h.intervals[0].fn();
  await h.flush();
  check(h.intervals.length === 0, 'dashboard: session expiry stops the poller');
}

// ── pages without a live view never poll ─────────────────────────────────

{
  const h = makeHarness(emptyDoc(), [{ json: feed([registeredOnline]) }]);
  h.run();
  await h.flush();
  check(h.calls.length === 0, 'a page with neither live view polls nothing');
  check(h.intervals.length === 0, 'a page with neither live view starts no timer');
}

// ── verdict ──────────────────────────────────────────────────────────────

if (failed === 0) {
  console.log('status-refresh script: ALL CHECKS PASSED (fleet table #190, dashboard cards #189+#190, XSS discipline)');
} else {
  console.error('status-refresh script: ' + failed + ' CHECK(S) FAILED');
  process.exit(1);
}
})();
