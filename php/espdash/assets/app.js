// app.js — the dashboard's toggle behaviour (task #189).
//
// The redesigned PIN toggle: clicking sends the switch through the dashboard
// (same origin, same CSRF field as the no-JS form) and starts a rolling
// loader on the button's circle part. The loader stays until the relay's
// answer says the leg reached its new state — the relay only confirms what
// the NODE acknowledged, so "loader gone" means the switching physically
// happened, not just that the click was heard. A bounded wait keeps a dead
// node from spinning forever: on timeout the button reverts and a message
// explains what happened.
//
// Loaded with <script src="assets/app.js" defer> (CSP: script-src 'self',
// so no inline handlers anywhere).

(function () {
  'use strict';

  // How long the loader may wait for the node's acknowledgement. Nodes
  // report every statusIntervalMs (10 s by default); the ack for a live node
  // lands in well under a second, so 8 s covers slow radios and one lost
  // status without feeling stuck.
  var CONFIRM_TIMEOUT_MS = 8000;
  var POLL_EVERY_MS = 800;

  function postToggle(form) {
    var body = new FormData(form);
    body.set('ajax', 'toggle');
    return fetch(form.getAttribute('action'), { method: 'POST', body: body, credentials: 'same-origin' })
      .then(function (res) {
        return res.json().catch(function () { return { ok: false, error: 'unparseable answer' }; });
      });
  }

  function fetchStatus() {
    return fetch('index.php?ajax=status', { credentials: 'same-origin' })
      .then(function (res) { return res.json(); });
  }

  // Waits until the device's pinState reaches `state` (the node acked) or
  // the budget runs out. Resolves true when the ack was seen.
  function waitForAck(deviceId, pin, state, deadline) {
    return fetchStatus().then(function (status) {
      var row = (status.devices || []).find(function (d) { return d.deviceId === deviceId; });
      if (row && row.pinStates && String(row.pinStates[pin]) === state) return true;
      if (Date.now() >= deadline) return false;
      return new Promise(function (resolve) {
        setTimeout(function () { waitForAck(deviceId, pin, state, deadline).then(resolve); }, POLL_EVERY_MS);
      });
    });
  }

  function announce(kind, text) {
    var area = document.getElementById('flash');
    if (!area) return;
    var p = document.createElement('p');
    p.className = 'msg ' + kind;
    p.textContent = text;
    area.appendChild(p);
    // the note fades away with the next render; keep it bounded anyway
    setTimeout(function () { if (p.parentNode) p.parentNode.removeChild(p); }, 12000);
  }

  function setButtonState(btn, state) {
    btn.classList.remove('is-on', 'is-off', 'is-busy');
    btn.classList.add(state === 'on' ? 'is-on' : 'is-off');
    var label = btn.querySelector('.toggle-label');
    if (label) label.textContent = state === 'on' ? 'ON' : 'OFF';
    var hidden = btn.parentNode.querySelector('input[name="state"]');
    if (hidden) hidden.value = state === 'on' ? 'off' : 'on'; // the next click toggles back
  }

  function wireToggle(btn) {
    var form = btn.closest('form');
    if (!form || btn.dataset.wired) return;
    btn.dataset.wired = '1';
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (btn.classList.contains('is-busy')) return; // one switch at a time
      var desired = (form.querySelector('input[name="state"]') || {}).value === 'on' ? 'on' : 'off';
      var deviceId = (form.querySelector('input[name="deviceId"]') || {}).value || '';
      var pin = (form.querySelector('input[name="pin"]') || {}).value || '';
      var wasOnline = btn.dataset.online === '1';

      btn.classList.add('is-busy');
      btn.disabled = true;

      postToggle(form).then(function (answer) {
        if (!answer || !answer.ok) {
          btn.classList.remove('is-busy');
          btn.disabled = false;
          announce('err', (answer && answer.error) ? answer.error : 'The relay refused the switch.');
          return;
        }
        // The desired state is saved on the relay either way. An OFFLINE
        // device gets it on its next reconnect (the relay re-sends on
        // connect), so there is nothing to wait for here: show the new
        // state with the honest note instead of spinning for an ack that
        // cannot come.
        if (!wasOnline) {
          setButtonState(btn, desired);
          btn.disabled = false;
          announce('ok', 'Saved. ' + deviceId + ' is offline right now — the leg switches when the node reconnects.');
          return;
        }
        return waitForAck(deviceId, pin, desired, Date.now() + CONFIRM_TIMEOUT_MS).then(function (acked) {
          btn.disabled = false;
          btn.classList.remove('is-busy');
          if (acked) {
            setButtonState(btn, desired); // the relay confirmed the NEW state on the wire
          } else {
            announce('err', 'No confirmation from ' + deviceId + ' within ' +
              Math.round(CONFIRM_TIMEOUT_MS / 1000) + ' s — the leg may still switch when the node reports. The button shows the state the node last acknowledged.');
            // revert to whatever the node last acked (the button's old class)
            btn.classList.remove('is-on', 'is-off');
            btn.classList.add(desired === 'on' ? 'is-off' : 'is-on');
            var label = btn.querySelector('.toggle-label');
            if (label) label.textContent = desired === 'on' ? 'OFF' : 'ON';
            var hidden = btn.parentNode.querySelector('input[name="state"]');
            if (hidden) hidden.value = desired;
          }
        });
      }).catch(function () {
        btn.disabled = false;
        btn.classList.remove('is-busy');
        announce('err', 'The dashboard could not reach the relay.');
      });
    });
  }

  function wireAll() {
    document.querySelectorAll('button.pin-toggle').forEach(wireToggle);
  }

  // #190: the live-status poller (assets/status-refresh.js) re-renders the
  // cards when the fleet changes; it calls this so the freshly rendered
  // toggles get the same submit wiring as the server-rendered ones.
  window.espdashWireToggles = wireAll;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', wireAll);
  } else {
    wireAll();
  }
})();
