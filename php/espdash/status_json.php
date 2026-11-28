<?php
// status_json.php — the live-data feed behind the dashboard's background
// refresh (#190): a thin JSON projection of the relay's /api/status for
// assets/status-refresh.js, which polls it and re-renders the dashboard's
// device cards and the Devices page's fleet table without a page reload.
// Login-gated like every page; GET only, changes no state, so no CSRF check
// is needed on the request itself. Cache-Control: no-store keeps every poll
// honest (a cached answer would freeze the online status it exists to
// refresh).
//
// The projection carries exactly the fields the two pages render — nothing
// more, because it is polled every few seconds — plus the CSRF token: the
// poller rebuilds the Register/Forget and pin-toggle FORMS along with the
// rows, and those forms need the same session token the server-rendered
// page already prints into its forms. Same origin, same session, same trust
// domain — this exposes nothing the page does not already carry.

require __DIR__ . '/app.php';
Auth::requireLogin();

header('Content-Type: application/json; charset=utf-8');
header('Cache-Control: no-store');

if (($_SERVER['REQUEST_METHOD'] ?? '') !== 'GET') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'GET only']);
    exit;
}

$relay = relayClient();
$res = $relay->get('/api/status');
if (!$res['ok'] || !is_array($res['body'])) {
    echo json_encode(['ok' => false, 'error' => $res['error'] ?? 'The relay did not answer.']);
    exit;
}

$body = $res['body'];
$devices = isset($body['devices']) && is_array($body['devices']) ? $body['devices'] : [];

// Project only the fields the two pages render: the payload is polled every
// few seconds, and the dashboard keeps exactly one data surface (this file)
// between the relay and the browser for the live refresh (app.js's
// toggle-acknowledgement polling keeps its own index.php?ajax=status
// endpoint — that one waits for a pinState mid-toggle and is not a page
// renderer).
$online = 0;
$registered = 0;
$out = ['ok' => true, 'csrf' => Auth::csrfToken(), 'devices' => []];
foreach ($devices as $dev) {
    if (!empty($dev['online'])) {
        $online++;
    }
    if (!empty($dev['registered'])) {
        $registered++;
    }
    $out['devices'][] = [
        'deviceId' => $dev['deviceId'] ?? '',
        'name' => $dev['name'] ?? '',
        'online' => !empty($dev['online']),
        'registered' => !empty($dev['registered']),
        'pins' => isset($dev['pins']) && is_array($dev['pins']) ? array_values($dev['pins']) : [],
        'pinStates' => isset($dev['pinStates']) && is_array($dev['pinStates']) ? $dev['pinStates'] : [],
        'pinDesired' => isset($dev['pinDesired']) && is_array($dev['pinDesired']) ? $dev['pinDesired'] : [],
        'ssid' => $dev['ssid'] ?? null,
        'rssi' => $dev['rssi'] ?? null,
        'signalBars' => $dev['signalBars'] ?? 0,
        'ip' => $dev['ip'] ?? null,
        'fwVersion' => $dev['fwVersion'] ?? null,
        'uptimeMs' => $dev['uptimeMs'] ?? null,
        'heapFree' => $dev['heapFree'] ?? null,
        'gpioPin' => $dev['gpioPin'] ?? null,
        'gpioState' => $dev['gpioState'] ?? null,
        'connectCount' => $dev['connectCount'] ?? null,
        'lastDisconnectReason' => $dev['lastDisconnectReason'] ?? null,
    ];
}
$out['total'] = count($devices);
$out['online'] = $online;
$out['registered'] = $registered;
echo json_encode($out);
