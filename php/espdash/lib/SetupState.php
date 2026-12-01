<?php
// lib/SetupState.php — the one read of "what shape the install is in"
// (task #277): the same dash_setup_state() both entry pages consult. The
// initial setup wizard (setup.php) refuses to re-run behind a valid config,
// and the first-run installer (install.php) disables itself once the setup
// is complete — neither may hold its own copy of that check, or the two
// entries could disagree about whether the portal still needs installing.

// Returns [state, reasons]: state is 'missing' (no config.php), 'template'
// (exists but still carries example/unsafe values) or 'ok'.
function dash_setup_state(string $dir): array
{
    $file = $dir . '/config.php';
    if (!file_exists($file)) {
        return ['missing', []];
    }
    $config = require $file;
    if (!is_array($config)) {
        return ['template', ['config.php does not return an array.']];
    }
    $reasons = [];
    if (!isset($config['relay_url'], $config['relay_key'], $config['users'], $config['session_name'])) {
        $reasons[] = 'config.php is missing one of the required keys (relay_url, relay_key, users, session_name).';
    }
    if (!is_array($config['users'] ?? null) || count($config['users']) === 0) {
        $reasons[] = 'no dashboard login exists yet.';
    } else {
        foreach ($config['users'] as $user => $hash) {
            if (!is_string($hash) || $hash === '' || strpos($hash, 'REPLACE-WITH') === 0) {
                $reasons[] = "the password hash for \"$user\" is still the template placeholder.";
            }
        }
    }
    if (isset($config['relay_key']) && (strpos((string)$config['relay_key'], 'CHANGE-ME') === 0)) {
        $reasons[] = 'relay_key still contains the example key.';
    }
    return (count($reasons) > 0) ? ['template', $reasons] : ['ok', []];
}
