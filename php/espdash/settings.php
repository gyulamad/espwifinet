<?php
// settings.php — everything the operator configures, in one place (#36): the
// switch output (GPIO pin, active level), node reporting (status cadence,
// lowest queued log level), the offline window (was hard-coded in the
// relay's config.js) and the per-node friendly names. Saving posts the whole
// settings object to the relay, which validates it again, stores it and
// pushes it to every online node immediately. The relay's STARTUP values
// (ports, keys — config.js on the Pi) are shown read-only via /api/config:
// editing them needs a restart, so they live on the Pi.

require __DIR__ . '/app.php';
Auth::requireLogin();

$relay = relayClient();
$errors = [];
$notices = [];

// Load current settings for the form (kept even on a failed save, so the
// operator sees exactly what the relay holds).
$get = $relay->get('/api/settings');
$settings = ($get['ok'] && is_array($get['body']['settings'] ?? null)) ? $get['body']['settings'] : null;
if ($settings === null) {
    $errors[] = $get['error'] ?? 'Could not load the settings — is the relay running?';
}

// System summary (never contains secrets — only "is it set" booleans).
$cfgGet = $relay->get('/api/config');
$system = ($cfgGet['ok'] && is_array($cfgGet['body'] ?? null)) ? $cfgGet['body'] : null;
if ($system === null) {
    // the relay may predate #36; the page still works with the editable fields
    $system = null;
}

if (($_SERVER['REQUEST_METHOD'] ?? '') === 'POST' && $settings !== null) {
    requirePost();

    // ── #189: the PIN registration actions (separate small forms below) ──
    $pinAction = $_POST['action'] ?? '';
    if ($pinAction === 'pin_register' || $pinAction === 'pin_forget') {
        $deviceId = is_string($_POST['deviceId'] ?? null) ? $_POST['deviceId'] : '';
        $pin = $_POST['pin'] ?? '';
        if (!preg_match('/^[A-Za-z0-9._-]{1,64}$/', $deviceId)) {
            $_SESSION['pins_errors'] = ['invalid device id'];
        } elseif (!preg_match('/^\d{1,2}$/', (string)$pin) || (int)$pin > 33) {
            $_SESSION['pins_errors'] = ['invalid pin — an integer between 0 and 33'];
        } else {
            $res = $relay->postJson('/api/pins/' . ($pinAction === 'pin_register' ? 'register' : 'forget'), [
                'deviceId' => $deviceId, 'pin' => (int)$pin,
            ]);
            if ($res['ok'] && isset($res['body']['ok'])) {
                $_SESSION['pins_notice'] = $pinAction === 'pin_register'
                    ? 'GPIO ' . (int)$pin . ' registered on ' . $deviceId . ' — the dashboard may now toggle it.'
                    : 'GPIO ' . (int)$pin . ' removed from ' . $deviceId . ' — the dashboard no longer toggles it.';
                $warnings = is_array($res['body']['warnings'] ?? null) ? $res['body']['warnings'] : [];
                if (count($warnings) > 0) {
                    $_SESSION['pins_warnings'] = $warnings;
                }
            } else {
                $bodyErrors = is_array($res['body']['errors'] ?? null) ? $res['body']['errors'] : [];
                $_SESSION['pins_errors'] = [$bodyErrors[0] ?? ($res['error'] ?? 'The relay refused the request.')];
            }
        }
        header('Location: settings.php#pins');
        exit;
    }

    $save = [
        'gpioPin' => $_POST['gpioPin'] ?? '',
        'gpioActiveHigh' => isset($_POST['gpioActiveHigh']),
        'statusIntervalMs' => (int)($_POST['statusIntervalMs'] ?? 10000),
        'offlineAfterMs' => (int)($_POST['offlineAfterMs'] ?? 45000),
        'minLogLevel' => (string)($_POST['minLogLevel'] ?? 'info'),
        'setupMode' => isset($_POST['setupMode']),
        'names' => [],
    ];

    // names arrive as names[<deviceId>] fields; only strings survive.
    $postedNames = $_POST['names'] ?? [];
    if (is_array($postedNames)) {
        foreach ($postedNames as $id => $name) {
            if (is_string($id) && is_string($name) && $name !== '') {
                $save['names'][$id] = $name;
            }
        }
    }

    $res = $relay->postJson('/api/settings', $save);
    if ($res['ok'] && isset($res['body']['ok'])) {
        $settings = $res['body']['settings'];
        foreach (($res['body']['warnings'] ?? []) as $w) {
            $notices[] = 'Saved, with warning: ' . $w;
        }
        if (empty($notices)) {
            $notices[] = 'Settings saved and pushed to all online nodes.';
        }
    } else {
        $bodyErrors = is_array($res['body']['errors'] ?? null) ? $res['body']['errors'] : [];
        $errors = array_merge($errors, $bodyErrors);
        if (empty($errors)) {
            $errors[] = $res['error'] ?? 'The relay refused the settings.';
        }
    }
}

Layout::header('Settings', 'settings');
Layout::messages($errors, $notices);

// The #189 PIN-registration flash messages (separate forms, separate session
// keys, so they never mix with the big settings save).
$pinsErrors = isset($_SESSION['pins_errors']) && is_array($_SESSION['pins_errors']) ? $_SESSION['pins_errors'] : [];
$pinsNotices = isset($_SESSION['pins_notice']) ? [$_SESSION['pins_notice']] : [];
if (isset($_SESSION['pins_warnings']) && is_array($_SESSION['pins_warnings'])) {
    foreach ($_SESSION['pins_warnings'] as $w) {
        $pinsNotices[] = 'Saved, with warning: ' . $w;
    }
}
unset($_SESSION['pins_errors'], $_SESSION['pins_notice'], $_SESSION['pins_warnings']);
Layout::messages($pinsErrors, $pinsNotices);

if ($settings === null) {
    Layout::footer();
    exit;
}

$knownIds = [];
$status = $relay->get('/api/status');
if ($status['ok'] && is_array($status['body']['devices'] ?? null)) {
    foreach ($status['body']['devices'] as $dev) {
        if (isset($dev['deviceId'])) {
            $knownIds[$dev['deviceId']] = $dev;
        }
    }
}
// Names for devices the relay knows plus devices already named in settings.
$allIds = array_unique(array_merge(array_keys($knownIds), array_keys($settings['names'] ?? [])));
sort($allIds);

echo '<section class="card narrow">' . "\n";
echo '<h1>Settings</h1>' . "\n";
echo '<form method="post" action="settings.php">' . "\n";
echo Auth::csrfField() . "\n";
echo '<fieldset>' . "\n";
echo '<legend>Switch output</legend>' . "\n";
echo '<label>GPIO pin (0–33) — the leg every node switches <input name="gpioPin" value="' . e($settings['gpioPin'] ?? 5) . '" inputmode="numeric" pattern="[0-9]{1,2}" required></label>' . "\n";
echo '<p class="muted">Range 0–33 covers every supported board (#131); each board drives its own subset - the ceilings and the excluded flash/strap pins live in board.h. A node whose board cannot drive the pushed pin keeps its current leg and reports it back.</p>' . "\n";
echo '<label class="check"><input type="checkbox" name="gpioActiveHigh"' . (!empty($settings['gpioActiveHigh']) ? ' checked' : '') . '> active-HIGH (ON = 3.3 V). Untick for active-LOW relay boards.</label>' . "\n";
echo '</fieldset>' . "\n";
echo '<fieldset>' . "\n";
echo '<legend>Node reporting and presence</legend>' . "\n";
echo '<label>Status interval, ms (2000–600000) — how often nodes report WiFi/heap <input name="statusIntervalMs" value="' . e($settings['statusIntervalMs'] ?? 10000) . '" inputmode="numeric" pattern="[0-9]{4,6}" required></label>' . "\n";
echo '<label>Offline window, ms (30000–3600000, at least 3x the status interval) — silence before a node counts as offline <input name="offlineAfterMs" value="' . e($settings['offlineAfterMs'] ?? 45000) . '" inputmode="numeric" pattern="[0-9]{5,7}" required></label>' . "\n";
echo '<label>Lowest log level nodes queue for the relay <select name="minLogLevel">';
foreach (['info', 'warn', 'error'] as $lvl) {
    echo '<option value="' . $lvl . '"' . (($settings['minLogLevel'] ?? 'info') === $lvl ? ' selected' : '') . '>' . $lvl . '</option>';
}
echo '</select></label>' . "\n";
echo '<p class="muted">info queues everything, warn drops info lines, error queues errors only. The node\'s serial output always shows every line. Changes are pushed to online nodes on save.</p>' . "\n";
echo '<label class="check"><input type="checkbox" name="setupMode"' . (!empty($settings['setupMode']) ? ' checked' : '') . '> WiFi setup re-entry (SETUP_MODE, maintenance): while ON, every node that (re)boots opens its own setup WiFi instead of connecting. Power-cycle the ONE node you want to re-provision, save its WiFi from the phone, then turn this OFF.</label>' . "\n";
echo '</fieldset>' . "\n";
echo '<fieldset>' . "\n";
echo '<legend>Node names</legend>' . "\n";
foreach ($allIds as $id) {
    echo '<label>' . e($id) . ' <input name="names[' . e($id) . ']" value="' . e($settings['names'][$id] ?? '') . '" maxlength="40"></label>' . "\n";
}
if (count($allIds) === 0) {
    echo '<p class="muted">No nodes known yet — names can be added once a node has connected.</p>' . "\n";
}
echo '</fieldset>' . "\n";
echo '<button type="submit">Save settings</button>' . "\n";
echo '</form>' . "\n";
echo '</section>' . "\n";

// ── Registered device PINs (#189) ──
// The switchable legs per registered device: a grouped list (one group per
// registered device) with a Forget button on every leg, plus the Register
// PIN form (which pin on which device). Only legs registered HERE can be
// toggled on the dashboard — that is what makes the dashboard's switches
// safe, and a forgotten leg loses its toggle with it.
$registeredDevices = [];
if ($status['ok'] && is_array($status['body']['devices'] ?? null)) {
    foreach ($status['body']['devices'] as $dev) {
        if (!empty($dev['registered'])) {
            $registeredDevices[] = $dev;
        }
    }
}
echo '<section class="card narrow" id="pins">' . "\n";
echo '<h2>Registered device PINs</h2>' . "\n";
echo '<p class="muted">Which GPIO leg of which device the dashboard may switch. Register a leg per device below; the node drives it and confirms every switch back to the dashboard.</p>' . "\n";
if (count($registeredDevices) > 0) {
    echo '<form method="post" action="settings.php" class="inline-form">' . "\n";
    echo Auth::csrfField() . "\n";
    echo '<input type="hidden" name="action" value="pin_register">' . "\n";
    echo '<label>Device <select name="deviceId">';
    foreach ($registeredDevices as $dev) {
        echo '<option value="' . e($dev['deviceId']) . '">' . e($dev['name']) . '</option>';
    }
    echo '</select></label>' . "\n";
    echo '<label>GPIO pin (0–33) <input name="pin" inputmode="numeric" pattern="[0-9]{1,2}" required></label>' . "\n";
    echo '<button type="submit">Register PIN</button>' . "\n";
    echo '</form>' . "\n";
    echo '<div class="pin-groups">' . "\n";
    foreach ($registeredDevices as $dev) {
        $pins = isset($dev['pins']) && is_array($dev['pins']) ? $dev['pins'] : [];
        echo '<div class="pin-group">' . "\n";
        echo '<h3>' . e($dev['name']) . ' <span class="muted small">(' . e($dev['deviceId']) . ')</span></h3>' . "\n";
        if (count($pins) > 0) {
            echo '<ul class="pin-list">' . "\n";
            foreach ($pins as $pin) {
                echo '<li><span class="pin-chip">GPIO ' . e($pin) . '</span>';
                echo '<form method="post" action="settings.php" class="row-action">';
                echo Auth::csrfField();
                echo '<input type="hidden" name="action" value="pin_forget">';
                echo '<input type="hidden" name="deviceId" value="' . e($dev['deviceId']) . '">';
                echo '<input type="hidden" name="pin" value="' . e($pin) . '">';
                echo '<button type="submit" class="btn-danger">Forget</button>';
                echo '</form>';
                echo '</li>' . "\n";
            }
            echo '</ul>' . "\n";
        } else {
            echo '<p class="muted small">No legs registered — this device has no switches yet.</p>' . "\n";
        }
        echo '</div>' . "\n";
    }
    echo '</div>' . "\n";
} else {
    echo '<p class="muted">No devices registered yet — register one on the <a href="devices.php">Devices</a> page first; its legs are registered here afterwards.</p>' . "\n";
}
echo '</section>' . "\n";
if ($system !== null) {
    echo '<section class="card narrow">' . "\n";
    echo '<h2>Relay system (read-only)</h2>' . "\n";
    echo '<p class="muted">Startup values — edit them in config.js on the Pi and restart the relay there. Nothing secret is shown, only whether each key is set.</p>' . "\n";
    echo '<ul>' . "\n";
    echo '<li>HTTP API port: <code>' . e($system['httpPort'] ?? '?') . '</code></li>' . "\n";
    echo '<li>Node TCP port (RELAY_PORT in the sketch): <code>' . e($system['nodePort'] ?? '?') . '</code></li>' . "\n";
    echo '<li>relayKey set: <code>' . (!empty($system['relayKeySet']) ? 'yes' : 'NO — still the template value') . '</code></li>' . "\n";
    echo '<li>nodeKey set: <code>' . (!empty($system['nodeKeySet']) ? 'yes' : 'NO — still the template value') . '</code></li>' . "\n";
    $fw = $system['firmware'] ?? null;
    echo '<li>Staged OTA firmware: <code>' . e(is_array($fw) && isset($fw['version']) ? $fw['version'] : 'none uploaded') . '</code></li>' . "\n";
    echo '</ul>' . "\n";
    if (isset($system['needsRestart'])) {
        echo '<p class="muted">' . e($system['needsRestart']) . '</p>' . "\n";
    }
    echo '</section>' . "\n";
}
Layout::footer();
