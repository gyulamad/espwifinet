<?php
// index.php — the dashboard (task #189 redesign). The operator's picture of
// the REGISTERED fleet: one card per device with its live status (online,
// WiFi SSID, signal strength) and a toggle for every leg the operator
// registered on the Settings page. Only registered legs are switchable —
// the toggle exists because the leg was declared, so no stray click can
// flip an undeclared pin.
//
// The toggle's visual confirmation (the other half of #189): clicking
// switches the button into a rolling loader and the answer the relay gives
// is the NODE's acknowledgement (gpio_ack -> the snapshot's pinStates), so
// the loader disappears exactly when the new state is physically on the
// wire. assets/app.js drives that; the plain form below is the no-JS
// fallback (POST + redirect, the ack shows up on the next page load).

require __DIR__ . '/app.php';
Auth::requireLogin();

$relay = relayClient();
$errors = [];
$notices = [];

// One switch action, shared by the AJAX branch and the form fallback (DRY).
// Returns ['ok', 'delivered'?, 'error'?] normalized from the relay's answer.
function switchLeg($relay, $deviceId, $pin, $state)
{
    if (!is_string($deviceId) || !preg_match('/^[A-Za-z0-9._-]{1,64}$/', $deviceId)) {
        return ['ok' => false, 'error' => 'invalid device id'];
    }
    if (!preg_match('/^\d{1,2}$/', (string)$pin) || (int)$pin > 33) {
        return ['ok' => false, 'error' => 'invalid pin'];
    }
    if ($state !== 'on' && $state !== 'off') {
        return ['ok' => false, 'error' => 'state must be on or off'];
    }
    $res = $relay->postJson('/api/gpio', ['deviceId' => $deviceId, 'pin' => (int)$pin, 'state' => $state]);
    if ($res['ok'] && isset($res['body']['ok'])) {
        return ['ok' => true, 'delivered' => (int)($res['body']['delivered'] ?? 0)];
    }
    $bodyErrors = is_array($res['body']['errors'] ?? null) ? $res['body']['errors'] : [];
    return ['ok' => false, 'error' => $bodyErrors[0] ?? ($res['body']['error'] ?? $res['error'] ?? 'The relay refused the switch.')];
}

// ── AJAX: the loader toggle talks to these two endpoints (same origin, CSP
// allows the external app.js to fetch them; the CSRF field rides in the
// form just like the no-JS path). ──
if (isset($_GET['ajax'])) {
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    $ajax = (string)$_GET['ajax'];
    if ($ajax === 'status') {
        $res = $relay->get('/api/status');
        echo json_encode(($res['ok'] && is_array($res['body'])) ? $res['body'] : ['error' => $res['error'] ?? 'relay unreachable']);
        exit;
    }
    if ($ajax === 'toggle' && ($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
        $posted = $_POST['csrf'] ?? '';
        if (!is_string($posted) || !hash_equals(Auth::csrfToken(), $posted)) {
            http_response_code(400);
            echo json_encode(['ok' => false, 'error' => 'invalid CSRF token']);
            exit;
        }
        echo json_encode(switchLeg($relay, $_POST['deviceId'] ?? '', $_POST['pin'] ?? '', $_POST['state'] ?? ''));
        exit;
    }
    http_response_code(404);
    echo json_encode(['error' => 'unknown ajax endpoint']);
    exit;
}

// ── no-JS fallback: the same action through a form POST, then redirect (PRG:
// a reload never re-toggles). ──
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
    requirePost();
    $result = switchLeg($relay, $_POST['deviceId'] ?? '', $_POST['pin'] ?? '', $_POST['state'] ?? '');
    if ($result['ok']) {
        $_SESSION['gpio_notice'] = 'Leg ' . (int)$_POST['pin'] . ' of ' . $_POST['deviceId'] . ' -> ' . strtoupper($_POST['state'])
            . ' (the node confirms it on its next report' . (($result['delivered'] ?? 0) === 0 ? '; it is offline right now and will catch up on reconnect' : '') . ').';
    } else {
        $_SESSION['gpio_errors'] = [$result['error']];
    }
    header('Location: index.php');
    exit;
}
if (isset($_SESSION['gpio_notice'])) {
    $notices[] = $_SESSION['gpio_notice'];
    unset($_SESSION['gpio_notice']);
}
if (isset($_SESSION['gpio_errors'])) {
    $errors = array_merge($errors, $_SESSION['gpio_errors']);
    unset($_SESSION['gpio_errors']);
}

$status = $relay->get('/api/status');
if (!$status['ok'] || !is_array($status['body'])) {
    $errors[] = $status['error'] ?? 'The relay did not answer.';
    $statusBody = null;
} else {
    $statusBody = $status['body'];
}

// #190: status-refresh.js joins app.js — the cards below are rebuilt from
// status_json.php on every poll; this server-rendered markup is the
// no-JavaScript snapshot and the initial paint.
Layout::header('Dashboard', 'dashboard', ['assets/app.js', 'assets/status-refresh.js']);
Layout::messages($errors, $notices);

echo '<div id="flash"></div>' . "\n"; // app.js's live notes land here (the server-rendered ones are above)

if ($statusBody === null) {
    echo '<section class="card"><p>Start the relay (nodejs/esp-relay) and reload.</p></section>' . "\n";
    Layout::footer();
    exit;
}

$devices = isset($statusBody['devices']) && is_array($statusBody['devices']) ? $statusBody['devices'] : [];
$total = count($devices);
$online = 0;
$registeredCount = 0;
foreach ($devices as $dev) {
    if (!empty($dev['online'])) {
        $online++;
    }
    if (!empty($dev['registered'])) {
        $registeredCount++;
    }
}

echo '<section class="card">' . "\n";
echo '<h1>Devices</h1>' . "\n";
echo '<p class="muted" id="fleet-summary">' . $online . ' of ' . $total . ' device(s) online, ' . $registeredCount . ' registered. A device is registered on the '
    . '<a href="devices.php">Devices</a> page; its switchable legs are registered on the <a href="settings.php">Settings</a> page — '
    . 'a toggle turns exactly the leg it is labelled with, and it spins until the node confirms the new state.</p>' . "\n";
echo '<p class="muted small live-note" id="status-live-note">This page refreshes itself in the background (needs JavaScript; without it, reload the page to update).</p>' . "\n";
echo '</section>' . "\n";

echo '<div class="device-grid">' . "\n";
foreach ($devices as $dev) {
    $isRegistered = !empty($dev['registered']);
    echo '<section class="card device-card' . (!empty($dev['online']) ? ' is-online' : ' is-offline') . '">' . "\n";
    echo '<div class="device-head">' . "\n";
    echo '<span class="pill ' . (!empty($dev['online']) ? 'on' : 'off') . '">' . (!empty($dev['online']) ? 'online' : 'offline') . '</span>' . "\n";
    echo '<h2>' . e($dev['name']) . '</h2>' . "\n";
    echo '</div>' . "\n";
    echo '<p class="muted small device-id">' . e($dev['deviceId']) . (!$isRegistered ? ' · not registered' : '') . '</p>' . "\n";
    echo '<p class="muted">WiFi: ' . e(($dev['ssid'] ?? null) !== null ? $dev['ssid'] : '—')
        . ' · Signal: ' . e(str_repeat('▂', max(0, min(4, (int)($dev['signalBars'] ?? 0)))))
        . ' ' . e(($dev['rssi'] ?? null) !== null ? $dev['rssi'] . ' dBm' : '') . '</p>' . "\n";

    $pins = isset($dev['pins']) && is_array($dev['pins']) ? $dev['pins'] : [];
    if ($isRegistered && count($pins) > 0) {
        foreach ($pins as $pin) {
            // what the node last ACKNOWLEDGED wins over what was last asked for:
            // the button never claims a state the node did not confirm
            $state = $dev['pinStates'][ (string)$pin ] ?? ($dev['pinDesired'][ (string)$pin ] ?? 'off');
            $state = ($state === 'on') ? 'on' : 'off';
            echo '<form method="post" action="index.php" class="pin-row">' . "\n";
            echo Auth::csrfField() . "\n";
            echo '<input type="hidden" name="deviceId" value="' . e($dev['deviceId']) . '">' . "\n";
            echo '<input type="hidden" name="pin" value="' . e($pin) . '">' . "\n";
            echo '<input type="hidden" name="state" value="' . e($state === 'on' ? 'off' : 'on') . '">' . "\n";
            echo '<button type="submit" class="toggle pin-toggle ' . ($state === 'on' ? 'is-on' : 'is-off') . '" data-online="' . (!empty($dev['online']) ? '1' : '0') . '">' . "\n";
            echo '<span class="toggle-knob"></span><span class="pin-name">GPIO ' . e($pin) . '</span>'
                . '<span class="toggle-label">' . ($state === 'on' ? 'ON' : 'OFF') . '</span>' . "\n";
            echo '</button>' . "\n";
            echo '</form>' . "\n";
        }
    } elseif ($isRegistered) {
        echo '<p class="muted small">No legs registered yet — add them on the <a href="settings.php">Settings</a> page.</p>' . "\n";
    } else {
        echo '<p class="muted small">Register this device on the <a href="devices.php">Devices</a> page to keep it here and to give it switchable legs.</p>' . "\n";
    }
    echo '</section>' . "\n";
}
if ($total === 0) {
    echo '<section class="card"><p>No device is registered or connected yet — flash the sketch (see Firmware) and power a node on.</p></section>' . "\n";
}
echo '</div>' . "\n";
Layout::footer();
