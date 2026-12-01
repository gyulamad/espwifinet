<?php
// install.php — the first-run installer of the PHP portal (task #277).
//
// The complement of install-dash.sh, exactly as the report drew the line:
//   install-dash.sh  puts the portal on the server (copies this folder into
//                    the web root with sane modes and ownership, makes sure
//                    PHP + curl exist, restarts apache2) - a shell job;
//   install.php      does the app-level setup - the relay address, the relay
//                    key and the first dashboard login ("admin user and
//                    credentials"), checked against the live relay and written
//                    into config.php by the portal's own safe-credentials flow
//                    - and then DISABLES ITSELF, so the admin can spin up the
//                    system.
//
// Its rules:
//   - the credentials wizard is NOT duplicated here: it is setup.php (task
//     #36), the page the portal has always opened when config.php was
//     missing. When setup is still pending this page hands the operator
//     straight to it (HTTP redirect), so there is exactly one form that
//     collects credentials, one CSRF/session surface, one validator. When a
//     valid config.php answers, setup.php locks itself out on its own (it
//     only ever runs before the first login exists).
//   - once the setup is complete (a valid config.php - no template values),
//     this installer disables itself: it deletes its own file, and when the
//     host refuses the unlink it drops install.lock next to itself and
//     refuses every later request through that gate. Either way it is inert
//     afterwards; the page says which way it went.
//   - this page lives INSIDE the portal folder (install-dash.sh copies it
//     with the other php files). Opened somewhere the portal files are not,
//     it does NOT fetch or extract anything - the old file-placement role is
//     the shell script's (or the manual copy's) - it says exactly that and
//     names the two ways to place the files.
//
// No config value is ever written by this page itself: config.php is the
// wizard's product (atomic temp-file + rename), this page only decides
// whether the wizard still needs to run and whether the installer may
// survive.

declare(strict_types=1);

error_reporting(E_ALL);
ini_set('display_errors', '0'); // problems render as honest pages, never raw PHP output

const ESP_INSTALL_LOCK = __DIR__ . '/install.lock';

header('Content-Type: text/html; charset=utf-8');
header('Cache-Control: no-store');
header('X-Content-Type-Options: nosniff');
header('Referrer-Policy: no-referrer');

/** The tiny standalone page shell (no portal layout: config.php may not exist yet). */
function esp_install_page(string $title, string $body, int $status = 200): void
{
    http_response_code($status);
    echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width,initial-scale=1">'
        . '<title>' . htmlspecialchars($title, ENT_QUOTES) . ' - espwifinet portal installer</title>'
        . '<style>body{font-family:system-ui,sans-serif;background:#1a1d21;color:#e8eaed;margin:0;padding:2rem}'
        . 'main{max-width:640px;margin:0 auto}h1{font-size:1.4rem}code,pre{background:#24282d;padding:.1rem .35rem;border-radius:4px}'
        . 'a{color:#7ab0ff}.ok{background:#203d20;border:1px solid #30a030;padding:.75rem;border-radius:4px;margin:1rem 0}'
        . '.warn{background:#3d3320;border:1px solid #a08030;padding:.75rem;border-radius:4px;margin:1rem 0;white-space:pre-wrap}</style>'
        . '</head><body><main><h1>' . htmlspecialchars($title, ENT_QUOTES) . '</h1>' . $body . '</main></body></html>';
}

/** The gate a refused unlink left behind: once it exists, the installer never runs again. */
function esp_install_locked(): bool
{
    return is_file(ESP_INSTALL_LOCK);
}

/** Disables the installer: self-delete, or the lock when the host refuses the unlink. Returns what happened. */
function esp_install_disable_self(): string
{
    if (@unlink(__FILE__)) {
        return 'deleted';
    }
    @touch(ESP_INSTALL_LOCK);
    @chmod(ESP_INSTALL_LOCK, 0644);
    return 'locked';
}

// ── the gate: a disabled installer stays disabled ──
if (esp_install_locked()) {
    esp_install_page('Already installed',
        '<div class="ok">The portal is installed and set up: this installer completed before and disabled itself'
        . ' (its file is gone or the install.lock next to it stands).</div>'
        . '<p>Open the dashboard: <a href="index.php">index.php</a>. The setup page only ever runs before the first'
        . ' login exists, and this installer never runs twice - delete install.php / install.lock by hand if you'
        . ' really want to start over.</p>', 404);
    exit;
}

// ── are the portal files even here? ──
// (#277) This page is installed BY install-dash.sh among the other php files.
// Alone in a web root it has nothing to set up and nothing it may fetch: the
// file placement is the shell script's job (or the manual copy), so the page
// names the two ways instead of pretending to install.
if (!is_file(__DIR__ . '/index.php') || !is_file(__DIR__ . '/setup.php')) {
    esp_install_page('Portal files not found',
        '<div class="warn">This installer sits INSIDE the portal folder and only does the app-level setup.'
        . ' Here there is no portal: index.php / setup.php are missing next to it, so there is nothing to set up'
        . ' and this page deliberately fetches nothing.</div>'
        . '<p>Put the portal files in place first:</p><pre>./install-dash.sh            # from the repository root:'
        . "\n" . '                            #   copies this folder to the web server (default /var/www/html/espdash),'
        . "\n" . '                            #   makes sure PHP + curl exist, hands the folder to the web user</pre>'
        . '<p>or copy the <code>php/espdash</code> folder to the web root by hand (INSTALL.md, section 2).'
        . ' Then open <code>install.php</code> in that folder again: it walks the relay address, the relay key'
        . ' and the first dashboard login, and disables itself afterwards.</p>');
    exit;
}

// ── what shape the install is in (the same check the wizard itself makes) ──
require_once __DIR__ . '/lib/SetupState.php';
[$state, $stateReasons] = dash_setup_state(__DIR__);

if ($state === 'ok') {
    // The setup is complete: the admin user, the relay keys and the rest of the
    // config are in place. The installer's whole job is done - it disables
    // itself now and says so.
    $how = esp_install_disable_self();
    $howLine = $how === 'deleted'
        ? 'This installer file deleted itself; the setup page locked itself out as well.'
        : 'This installer placed install.lock next to itself and refuses every later request through it'
        . ' (the server refused the self-deletion) - delete install.php and install.lock by hand if you want.';
    esp_install_page('Portal ready',
        '<div class="ok">The portal is set up: config.php holds the dashboard login and the relay keys, and the'
        . ' relay answered them.</div><p>' . $howLine . '</p>'
        . '<p>Spin it up: open the <a href="index.php">dashboard</a>. Upgrades go through'
        . ' <code>install-dash.sh</code> (it never touches an existing config.php).</p>');
    exit;
}

// ── the setup is still pending (missing or template config.php): the wizard runs ──
// One credentials form on this portal: the wizard's. The hand-off is a redirect,
// not a second copy of the form.
$target = 'setup.php' . ($state === 'template' ? '?state=template' : '');
header('Location: ' . $target, true, 302);
esp_install_page('Setup pending',
    '<p>The portal files are in place; the setup (relay address, relay key, first dashboard login) is still'
    . ' pending' . ($state === 'template' ? ': config.php exists but still carries template values -'
        . ' ' . htmlspecialchars(implode(' ', $stateReasons), ENT_QUOTES) : ' (no working config.php yet)') . '.</p>'
    . '<p><a href="' . htmlspecialchars($target, ENT_QUOTES) . '">Run the setup wizard</a> (setup.php).</p>'
    . '<p>This page sends you there and disables itself once the setup is complete.</p>', 302);
