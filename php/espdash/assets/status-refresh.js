// status-refresh.js — #190: the online status (and the rest of the live
// fleet data) updates itself in the background instead of waiting for a
// page reload. The dashboard (index.php, one card per device with its
// registered-leg toggles) and the fleet view (devices.php, the 14-column
// table with Register/Forget) poll status_json.php — a login-gated, no-store
// JSON projection of the relay's /api/status — every few seconds and rebuild
// their rows/cards from the answer, mirroring the server rendering column by
// column and cell by cell.
//
// CSP notes: the dashboard sends script-src 'self', so this file is loaded
// as an external asset (Layout::header's $scripts) and never builds markup
// from strings — every dynamic VALUE goes through textContent or a guarded
// setAttribute, which makes XSS structurally impossible here the way
// Layout's e() does in PHP (the fixtures in the test pin hostile names,
// SSIDs and ids).
//
// The PHP pages keep rendering everything server-side, so the view is
// complete without JavaScript; this script then takes over as the live
// view. The rendering below mirrors index.php / devices.php — when you
// change a cell, a card field or a form on the page, change it here too
// (tests/js/test_status_refresh.js pins the mirroring).
//
// app.js (task #189) keeps its own toggle-loader logic; after every rebuild
// this script calls window.espdashWireToggles (app.js exposes its wiring) so
// the freshly rendered toggles spin exactly like the server-rendered ones.
(function () {
  'use strict';

  var POLL_MS = 5000;
  var ID_RE = /^[A-Za-z0-9._-]{1,64}$/; // the same charset the server validates

  // ── which page is this? ──────────────────────────────────────────────────
  var fleetBody = document.getElementById('devices-body');   // devices.php
  var deviceGrid = document.querySelector('.device-grid');   // index.php
  var mode = fleetBody ? 'devices' : (deviceGrid ? 'dashboard' : null);
  if (!mode) return; // pages without a live view never poll at all

  var noteEl = document.getElementById('status-live-note');
  var summaryEl = document.getElementById('fleet-summary'); // dashboard only
  var timer = null;

  function setNote(text, isError) {
    if (!noteEl) return;
    noteEl.textContent = text;
    if (noteEl.classList) {
      if (isError) noteEl.classList.add('err');
      else noteEl.classList.remove('err');
    }
  }

  // ── formatting, mirroring the PHP helpers ────────────────────────────────
  function fmtUptime(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms < 0) return '—';
    var s = Math.floor(ms / 1000);
    var d = Math.floor(s / 86400);
    var h = Math.floor((s % 86400) / 3600);
    var m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + 'd ' + h + 'h';
    if (h > 0) return h + 'h ' + m + 'm';
    return m + 'm';
  }

  function fmtBytes(n) {
    if (typeof n !== 'number' || !isFinite(n) || n < 0) return '—';
    // number_format($n / 1024, 1) in PHP groups the thousands ('12,300.0 kB').
    var kb = (n / 1024).toFixed(1).split('.');
    var grouped = kb[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    return grouped + '.' + kb[1] + ' kB';
  }

  // PHP's `?? '—'` (null stays a dash, 0 stays 0) and `?? ''`.
  function orDash(v) { return (v === null || v === undefined) ? '—' : String(v); }
  function plain(v) { return (v === null || v === undefined) ? '' : String(v); }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function td(text) {
    var cell = document.createElement('td');
    cell.textContent = text;
    return cell;
  }

  function pill(cls, text) {
    return el('span', 'pill ' + cls, text);
  }

  // '▂▂▂ -67 dBm' — both pages: str_repeat('▂', clamp(bars, 0..4)), a space,
  // then the rssi with its unit (nothing at all when there is no reading).
  function signalText(bars, rssi) {
    var b = (typeof bars === 'number' && isFinite(bars)) ? Math.floor(bars) : 0;
    b = Math.max(0, Math.min(4, b));
    var txt = '\u2582'.repeat(b);
    txt += ' ';
    if (rssi !== null && rssi !== undefined) txt += rssi + ' dBm';
    return txt;
  }

  function gpioText(dev) {
    if (dev.gpioState === null || dev.gpioState === undefined) return '—';
    return 'pin ' + plain(dev.gpioPin) + ' = ' + dev.gpioState;
  }

  // The hidden "state" input always carries the OPPOSITE of what the button
  // shows, so the next click toggles back (index.php's form logic).
  function stateFor(dev, pin) {
    var s = (dev.pinStates && dev.pinStates[String(pin)]) ||
            (dev.pinDesired && dev.pinDesired[String(pin)]) || 'off';
    return s === 'on' ? 'on' : 'off';
  }

  function hiddenInput(name, value) {
    var input = document.createElement('input');
    input.setAttribute('type', 'hidden');
    input.setAttribute('name', name);
    input.setAttribute('value', value); // attribute assignment, never markup
    return input;
  }

  function safeId(deviceId) {
    return typeof deviceId === 'string' && ID_RE.test(deviceId) ? deviceId : null;
  }

  function csrfHidden(csrf) {
    return hiddenInput('csrf', typeof csrf === 'string' ? csrf : '');
  }

  function link(href, label) {
    var a = document.createElement('a');
    a.setAttribute('href', href); // constant page URLs only, never data
    a.textContent = label;
    return a;
  }

  // ── devices.php: the 14-column fleet row ─────────────────────────────────
  function fleetRow(dev, csrf) {
    var tr = document.createElement('tr');
    if (!dev.registered) tr.className = 'unregistered';
    var isRegistered = !!dev.registered;
    var pins = (dev.pins && dev.pins.length) ? dev.pins.map(String).join(', ') : null;

    tr.appendChild(td(plain(dev.name)));
    var statusCell = el('td', null, '');
    statusCell.appendChild(pill(dev.online ? 'on' : 'off', dev.online ? 'online' : 'offline'));
    tr.appendChild(statusCell);
    var regCell = el('td', null, '');
    regCell.appendChild(pill(isRegistered ? 'on' : 'off', isRegistered ? 'yes' : 'no'));
    tr.appendChild(regCell);
    tr.appendChild(td(pins || '—'));
    tr.appendChild(td(orDash(dev.ssid)));
    tr.appendChild(td(signalText(dev.signalBars, dev.rssi)));
    tr.appendChild(td(orDash(dev.ip)));
    tr.appendChild(td(orDash(dev.fwVersion)));
    tr.appendChild(td(fmtUptime(dev.uptimeMs)));
    tr.appendChild(td(fmtBytes(dev.heapFree)));
    tr.appendChild(td(gpioText(dev)));
    tr.appendChild(td(orDash(dev.connectCount)));
    tr.appendChild(td(orDash(dev.lastDisconnectReason)));

    // The action form: the poller rebuilds it with the session's CSRF token
    // from the feed (the server-rendered page carries the same token in the
    // same form). A device id outside the server's charset gets no form at
    // all — the server would refuse the POST anyway.
    var actionCell = el('td', null, '');
    var id = safeId(dev.deviceId);
    if (id !== null && typeof csrf === 'string') {
      var form = el('form', 'row-action');
      form.setAttribute('method', 'post');
      form.setAttribute('action', 'devices.php');
      form.appendChild(csrfHidden(csrf));
      form.appendChild(hiddenInput('deviceId', id));
      form.appendChild(hiddenInput('action', isRegistered ? 'forget' : 'register'));
      var btn = el('button', isRegistered ? 'btn-danger' : 'btn-secondary',
        isRegistered ? 'Forget' : 'Register');
      btn.setAttribute('type', 'submit');
      form.appendChild(btn);
      actionCell.appendChild(form);
    }
    tr.appendChild(actionCell);
    return tr;
  }

  // ── index.php: one card per device ───────────────────────────────────────
  function dashboardCard(dev, csrf) {
    var card = el('section', 'card device-card ' + (dev.online ? 'is-online' : 'is-offline'));
    var head = el('div', 'device-head');
    head.appendChild(pill(dev.online ? 'on' : 'off', dev.online ? 'online' : 'offline'));
    head.appendChild(el('h2', null, plain(dev.name)));
    card.appendChild(head);

    var idLine = el('p', 'muted small device-id', plain(dev.deviceId) + (dev.registered ? '' : ' · not registered'));
    card.appendChild(idLine);

    card.appendChild(el('p', 'muted', 'WiFi: ' + orDash(dev.ssid) + ' · Signal: ' + signalText(dev.signalBars, dev.rssi)));

    var isRegistered = !!dev.registered;
    var pins = (dev.pins && dev.pins.length) ? dev.pins : [];
    if (isRegistered && pins.length > 0) {
      var id = safeId(dev.deviceId);
      for (var i = 0; i < pins.length; i++) {
        var pin = Number(pins[i]);
        if (!isFinite(pin) || pin < 0 || pin > 33 || pin !== Math.floor(pin)) continue;
        var state = stateFor(dev, pin);
        if (id === null || typeof csrf !== 'string') continue;
        var form = el('form', 'pin-row');
        form.setAttribute('method', 'post');
        form.setAttribute('action', 'index.php');
        form.appendChild(csrfHidden(csrf));
        form.appendChild(hiddenInput('deviceId', id));
        form.appendChild(hiddenInput('pin', String(pin)));
        form.appendChild(hiddenInput('state', state === 'on' ? 'off' : 'on'));
        var btn = el('button', 'toggle pin-toggle ' + (state === 'on' ? 'is-on' : 'is-off'));
        btn.setAttribute('type', 'submit');
        btn.setAttribute('data-online', dev.online ? '1' : '0');
        btn.appendChild(el('span', 'toggle-knob'));
        btn.appendChild(el('span', 'pin-name', 'GPIO ' + pin));
        btn.appendChild(el('span', 'toggle-label', state === 'on' ? 'ON' : 'OFF'));
        form.appendChild(btn);
        card.appendChild(form);
      }
    } else if (isRegistered) {
      var noLegs = el('p', 'muted small', 'No legs registered yet — add them on the ');
      noLegs.appendChild(link('settings.php', 'Settings'));
      noLegs.appendChild(document.createTextNode(' page.'));
      card.appendChild(noLegs);
    } else {
      var registerNote = el('p', 'muted small', 'Register this device on the ');
      registerNote.appendChild(link('devices.php', 'Devices'));
      registerNote.appendChild(document.createTextNode(' page to keep it here and to give it switchable legs.'));
      card.appendChild(registerNote);
    }
    return card;
  }

  function emptyFleetRow() {
    var tr = document.createElement('tr');
    var cell = td('No node has connected yet, and none is registered.');
    cell.colSpan = 14;
    tr.appendChild(cell);
    return tr;
  }

  function emptyDashboardCard() {
    return el('section', 'card', 'No device is registered or connected yet — flash the sketch (see Firmware) and power a node on.');
  }

  // The dashboard's summary sentence, mirror of index.php's paragraph (the
  // links included).
  function updateSummary(body) {
    if (!summaryEl) return;
    while (summaryEl.firstChild) summaryEl.removeChild(summaryEl.firstChild);
    summaryEl.appendChild(document.createTextNode(body.online + ' of ' + body.total + ' device(s) online, ' +
      body.registered + ' registered. A device is registered on the '));
    summaryEl.appendChild(link('devices.php', 'Devices'));
    summaryEl.appendChild(document.createTextNode(' page; its switchable legs are registered on the '));
    summaryEl.appendChild(link('settings.php', 'Settings'));
    summaryEl.appendChild(document.createTextNode(' page — a toggle turns exactly the leg it is labelled with, and it spins until the node confirms the new state.'));
  }

  function render(body) {
    var devices = body.devices || [];
    if (mode === 'devices') {
      while (fleetBody.firstChild) fleetBody.removeChild(fleetBody.firstChild);
      if (!devices.length) {
        fleetBody.appendChild(emptyFleetRow());
      } else {
        for (var i = 0; i < devices.length; i++) fleetBody.appendChild(fleetRow(devices[i], body.csrf));
      }
    } else {
      while (deviceGrid.firstChild) deviceGrid.removeChild(deviceGrid.firstChild);
      if (!devices.length) {
        deviceGrid.appendChild(emptyDashboardCard());
      } else {
        for (var j = 0; j < devices.length; j++) deviceGrid.appendChild(dashboardCard(devices[j], body.csrf));
      }
      updateSummary(body);
      // The freshly rendered toggles need app.js's submit wiring again —
      // without it the next click would fall through to the plain form.
      if (typeof window.espdashWireToggles === 'function') window.espdashWireToggles();
    }
    setNote('Live · last update ' + new Date().toLocaleTimeString() + ' (every ' + Math.round(POLL_MS / 1000) + ' s)', false);
  }

  // ── the poll ─────────────────────────────────────────────────────────────
  function refresh() {
    fetch('status_json.php', { cache: 'no-store' })
      .then(function (res) {
        var ct = '';
        try { ct = res.headers.get('content-type') || ''; } catch (e) { ct = ''; }
        if (res.ok && ct.indexOf('application/json') !== -1) {
          return res.json().then(function (b) { return { kind: 'json', body: b }; });
        }
        // A login redirect (or any HTML answer) means the session ended.
        return { kind: 'session' };
      })
      .then(function (r) {
        if (!r) return;
        if (r.kind === 'session') {
          stop();
          setNote('Live refresh stopped — the session ended. Sign in again and reload to keep watching.', true);
          return;
        }
        if (r.body && r.body.ok) {
          render(r.body);
        } else {
          setNote('Live refresh: ' + ((r.body && r.body.error) ? r.body.error : 'the relay did not answer.') + ' Showing the last known state.', true);
        }
      })
      .catch(function (err) {
        setNote('Live refresh failed (' + (err && err.message ? err.message : 'network error') + '), retrying…', true);
      });
  }

  function start() {
    if (timer === null && typeof setInterval === 'function') {
      timer = setInterval(refresh, POLL_MS);
    }
  }

  function stop() {
    if (timer !== null && typeof clearInterval === 'function') {
      clearInterval(timer);
      timer = null;
    }
  }

  // Pause while the tab is hidden (no point polling a page nobody sees),
  // refresh immediately when it comes back.
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) stop();
    else { refresh(); start(); }
  });

  refresh();
  start();
})();
