<?php
// devices.php — the full fleet view (task #189): connection status with SSID
// and signal strength, firmware, uptime, heap and GPIO, plus REGISTRATION:
// a device connected once can be registered with one click, which means the
// system never forgets it — it stays on this table and on the dashboard even
// when it is offline, or unseen since the last relay restart (the registry
// is persisted on the relay). A Forget button removes a registration again;
// the device simply returns to "seen while online" behaviour. Registered
// legs (PINs) are managed per device on the Settings page.

require __DIR__ . '/app.php';
Auth::requireLogin();

$relay = relayClient();
$errors = [];
$notices = [];

// Register / Forget: POST forms below, PRG so a reload never re-applies.
if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST') {
    requirePost();
    $action = ($_POST['action'] ?? '') === 'forget' ? 'forget' : 'register';
    $deviceId = is_string($_POST['deviceId'] ?? null) ? $_POST['deviceId'] : '';
    if (preg_match('/^[A-Za-z0-9._-]{1,64}$/', $deviceId)) {
        $res = $relay->postJson('/api/devices/' . $action, ['deviceId' => $deviceId]);
        if ($res['ok'] && isset($res['body']['ok'])) {
            $_SESSION['devices_notice'] = $action === 'register'
                ? e($deviceId) . ' registered — it now stays on the board even while offline.'
                : e($deviceId) . ' forgotten — its registered legs (and their switches) went with it.';
        } else {
            $bodyErrors = is_array($res['body']['errors'] ?? null) ? $res['body']['errors'] : [];
            $msg = $bodyErrors[0] ?? ($res['error'] ?? 'The relay refused the request.');
            // #189 v2: HTTP 404 on this POST is the signature of a relay
            // service that predates the registry endpoints (the dashboard was
            // updated, the relay was not) — name the operational fix too.
            if (($res['status'] ?? 0) === 404) {
                $msg .= ' — the running relay does not have this endpoint; update nodejs/esp-relay on the relay machine and restart the relay service';
            }
            $_SESSION['devices_errors'] = [$msg];
        }
    } else {
        $_SESSION['devices_errors'] = ['invalid device id'];
    }
    header('Location: devices.php');
    exit;
}
if (isset($_SESSION['devices_notice'])) {
    $notices[] = $_SESSION['devices_notice'];
    unset($_SESSION['devices_notice']);
}
if (isset($_SESSION['devices_errors'])) {
    $errors = array_merge($errors, $_SESSION['devices_errors']);
    unset($_SESSION['devices_errors']);
}

$res = $relay->get('/api/status');
if ($res['ok'] && is_array($res['body'])) {
    $body = $res['body'];
} else {
    $errors[] = $res['error'] ?? 'The relay did not answer.';
    $body = null;
}

// #190: assets/status-refresh.js rebuilds the table body from
// status_json.php on every poll; this server-rendered markup is the
// no-JavaScript snapshot and the initial paint.
Layout::header('Devices', 'devices', ['assets/status-refresh.js']);
Layout::messages($errors, $notices);
if ($body === null) {
    Layout::footer();
    exit;
}

$devices = isset($body['devices']) && is_array($body['devices']) ? $body['devices'] : [];

function fmtUptime($ms)
{
    if (!is_numeric($ms) || $ms < 0) {
        return '—';
    }
    $s = (int)($ms / 1000);
    $d = intdiv($s, 86400);
    $h = intdiv($s % 86400, 3600);
    $m = intdiv($s % 3600, 60);
    if ($d > 0) {
        return $d . 'd ' . $h . 'h';
    }
    if ($h > 0) {
        return $h . 'h ' . $m . 'm';
    }
    return $m . 'm';
}

function fmtBytes($n)
{
    if (!is_numeric($n) || $n < 0) {
        return '—';
    }
    return number_format($n / 1024, 1) . ' kB';
}

echo '<section class="card">' . "\n";
echo '<h1>Nodes</h1>' . "\n";
echo '<p class="muted small live-note" id="status-live-note">This table refreshes itself in the background (needs JavaScript; without it, reload the page to update).</p>' . "\n";
echo '<p class="muted">Registered devices stay here while offline or unseen (persisted on the relay); unregistered ones show only while the relay has seen them this run. Switchable legs per device live on the <a href="settings.php">Settings</a> page.</p>' . "\n";
echo '<div class="table-scroll"><table>' . "\n";
echo '<thead><tr><th>Node</th><th>Status</th><th>Registered</th><th>Registered PINs</th><th>WiFi (SSID)</th><th>Signal</th><th>IP</th><th>Firmware</th><th>Uptime</th><th>Free heap</th><th>GPIO as reported</th><th>Connects</th><th>Last drop reason</th><th>Action</th></tr></thead>' . "\n";
// #190: the id is the hook assets/status-refresh.js rebuilds on every poll.
echo '<tbody id="devices-body">' . "\n";
foreach ($devices as $dev) {
    $bars = max(0, min(4, (int)($dev['signalBars'] ?? 0)));
    $isRegistered = !empty($dev['registered']);
    $pins = isset($dev['pins']) && is_array($dev['pins']) ? $dev['pins'] : [];
    echo '<tr' . ($isRegistered ? '' : ' class="unregistered"') . '>';
    echo '<td>' . e($dev['name']) . '</td>';
    echo '<td><span class="pill ' . (!empty($dev['online']) ? 'on' : 'off') . '">' . (!empty($dev['online']) ? 'online' : 'offline') . '</span></td>';
    echo '<td>' . ($isRegistered ? '<span class="pill on">yes</span>' : '<span class="pill off">no</span>') . '</td>';
    echo '<td>' . (count($pins) > 0 ? e(implode(', ', $pins)) : '—') . '</td>';
    echo '<td>' . e($dev['ssid'] ?? '—') . '</td>';
    echo '<td>' . e(str_repeat('▂', $bars)) . ' ' . e(($dev['rssi'] ?? null) !== null ? $dev['rssi'] . ' dBm' : '') . '</td>';
    echo '<td>' . e($dev['ip'] ?? '—') . '</td>';
    echo '<td>' . e($dev['fwVersion'] ?? '—') . '</td>';
    echo '<td>' . e(fmtUptime($dev['uptimeMs'] ?? null)) . '</td>';
    echo '<td>' . e(fmtBytes($dev['heapFree'] ?? null)) . '</td>';
    echo '<td>' . e(($dev['gpioState'] ?? null) !== null ? 'pin ' . $dev['gpioPin'] . ' = ' . $dev['gpioState'] : '—') . '</td>';
    echo '<td>' . e($dev['connectCount'] ?? '—') . '</td>';
    echo '<td>' . e($dev['lastDisconnectReason'] ?? '—') . '</td>';
    echo '<td>';
    echo '<form method="post" action="devices.php" class="row-action">';
    echo Auth::csrfField();
    echo '<input type="hidden" name="deviceId" value="' . e($dev['deviceId']) . '">';
    echo '<input type="hidden" name="action" value="' . ($isRegistered ? 'forget' : 'register') . '">';
    echo '<button type="submit" class="' . ($isRegistered ? 'btn-danger' : 'btn-secondary') . '">' . ($isRegistered ? 'Forget' : 'Register') . '</button>';
    echo '</form>';
    echo '</td>';
    echo '</tr>' . "\n";
}
if (count($devices) === 0) {
    echo '<tr><td colspan="14">No node has connected yet, and none is registered.</td></tr>' . "\n";
}
echo '</tbody></table></div>' . "\n";
echo '</section>' . "\n";
Layout::footer();
