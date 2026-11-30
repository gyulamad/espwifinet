<?php
// espwifinet - one-file dashboard installer (task #252).
//
// The shell-free installation path that replaces install-dash.sh: upload
// THIS FILE ALONE into your web root (next to where the dashboard folder
// should live), open it in a browser, and it walks the whole install - pick
// the source (a GitHub branch/commit of this project or an uploaded zip),
// extract the PHP dashboard into a subfolder, then hand you to the
// dashboard's own initial setup page, which collects the relay address, the
// relay key and the first dashboard login and writes config.php itself
// (task #36). The installer deliberately does NOT duplicate that step: the
// credentials flow is the app's own setup.php, the installer only puts the
// files in place and points you at it.
//
// The installer never runs twice: a successful install deletes this file
// (or, when the host refuses the unlink, drops install.lock and the gate
// below refuses every later request). config.php in the destination folder
// is NEVER clobbered - an install onto a folder that already holds a
// configured dashboard refreshes the app files and leaves the login alone,
// and the done page says so.
//
// Because the install runs as the web server user (a plain web request),
// the destination folder is born owned by that user - setup.php can write
// config.php into it with no chown, the one step install-dash.sh needed
// root for.
//
// Requirements: PHP 8.0+ with the zip extension (ZipArchive) for the
// install itself, plus curl for the GitHub source route. The dashboard
// needs PHP 8.0+ with the curl extension on the same host (it shows a
// clean reminder page naming the missing pieces when the extension is
// absent).
declare(strict_types=1);

error_reporting(E_ALL);
ini_set('display_errors', '0'); // errors render through the honest error page, never raw

const ESP_INSTALLER_VERSION = '1';
const ESP_REPO = 'gyulamad/espwifinet';
const ESP_CODELOAD = 'https://codeload.github.com/' . ESP_REPO . '/zip/';
const ESP_DEFAULT_BRANCH = 'develop';
const ESP_DEFAULT_FOLDER = 'espdash';
const ESP_LOCK = __DIR__ . '/install.lock';

session_name('espdash_install');
session_start();

// --- tiny page scaffold ------------------------------------------------------

function page(string $title, string $body, int $status = 200) {
    http_response_code($status);
    header('Content-Type: text/html; charset=utf-8');
    header('Cache-Control: no-store');
    echo '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        . '<meta name="viewport" content="width=device-width,initial-scale=1">'
        . '<title>' . htmlspecialchars($title, ENT_QUOTES) . ' - espwifinet dashboard installer</title>'
        . '<style>body{font-family:system-ui,sans-serif;background:#1a1d21;color:#e8eaed;margin:0;padding:2rem}'
        . 'main{max-width:640px;margin:0 auto}h1{font-size:1.4rem}code,pre{background:#24282d;padding:.1rem .35rem;border-radius:4px}'
        . 'pre{padding:.75rem;overflow:auto}input,select{background:#24282d;color:#e8eaed;border:1px solid #444;border-radius:4px;padding:.45rem;width:100%;box-sizing:border-box}'
        . 'label{display:block;margin:1rem 0 .25rem}button{background:#2f6fdb;color:#fff;border:0;border-radius:4px;padding:.55rem 1.1rem;margin-top:1rem;cursor:pointer}'
        . 'a{color:#7ab0ff}.warn{background:#3d3320;border:1px solid #a08030;padding:.75rem;border-radius:4px;margin:1rem 0}'
        . '.err{background:#3d2020;border:1px solid #a03030;padding:.75rem;border-radius:4px;margin:1rem 0;white-space:pre-wrap}'
        . '.ok{background:#203d20;border:1px solid #30a030;padding:.75rem;border-radius:4px;margin:1rem 0}</style></head><body><main>'
        . '<h1>' . htmlspecialchars($title, ENT_QUOTES) . '</h1>' . $body . '</main></body></html>';
    exit;
}

/** The CSRF token of the install session; the step form carries it. */
function esp_csrf(): string {
    if (empty($_SESSION['espdash_install_csrf'])) {
        $_SESSION['espdash_install_csrf'] = bin2hex(random_bytes(16));
    }
    return (string)$_SESSION['espdash_install_csrf'];
}

function esp_csrf_ok(): bool {
    return is_string($_POST['csrf'] ?? null)
        && hash_equals((string)($_SESSION['espdash_install_csrf'] ?? ''), $_POST['csrf']);
}

function esp_csrf_field(): string {
    return '<input type="hidden" name="csrf" value="' . htmlspecialchars(esp_csrf(), ENT_QUOTES) . '">';
}

/** The first-run gate: a completed install (the lock a failed unlink left behind). */
function esp_already_installed(): bool {
    return is_file(ESP_LOCK);
}

/** Renders the gate page and exits - the "only works on the first run" contract. */
function esp_refuse_installed() {
    $left = is_file(__FILE__)
        ? '<p>This installer file (install.php) is still on the server - delete it, it can no longer run.</p>'
        : '';
    page('Already installed',
        '<div class="ok">The dashboard is already installed: the installer completed before and disabled itself.</div>'
        . $left
        . '<p>Open the dashboard: <a href="' . htmlspecialchars(ESP_DEFAULT_FOLDER, ENT_QUOTES) . '/index.php">the dashboard</a>. '
        . 'The relay still needs installing or updating? That is <code>install-relay.sh</code> (README, section 1). '
        . 'Replacing the dashboard files by hand is documented in the README, installation section.</p>');
}

/** The one error exit of the install: the details plus the restart link (the error contract). */
function esp_fail(string $details) {
    page('Install - error',
        '<div class="err"><strong>What went wrong:</strong>' . "\n" . htmlspecialchars($details, ENT_QUOTES) . '</div>'
        . '<form method="post">' . esp_csrf_field() . '<input type="hidden" name="step" value="restart">'
        . '<button type="submit">Restart the install process</button></form>');
}

// --- the gate ----------------------------------------------------------------

if (esp_already_installed()) esp_refuse_installed();

// --- restart: drop the in-progress state, back to step 1 ---------------------

if (($_POST['step'] ?? '') === 'restart') {
    if (!esp_csrf_ok()) esp_fail('The request lost its session (CSRF token mismatch). Reload the installer page and try again.');
    $_POST = [];
    $_GET = [];
}

// --- step: source (fetch + extract the dashboard) ----------------------------

if (($_POST['step'] ?? '') === 'source') {
    if (!esp_csrf_ok()) esp_fail('The form session expired (CSRF token mismatch). Restart the install process and try again.');

    // The destination subfolder, one level next to this file. The web server
    // user runs this request, so the folder it creates is born writable by
    // the web user - setup.php can write config.php into it without any
    // chown (the one step install-dash.sh needed root for).
    $folder = trim((string)($_POST['folder'] ?? ''));
    if ($folder === '') $folder = ESP_DEFAULT_FOLDER;
    if (preg_match('#^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$#', $folder) !== 1 || str_contains($folder, '..')) {
        esp_fail('The destination folder name contains characters this installer does not accept: "' . $folder . '". '
            . 'Use one plain folder name (letters, digits, dot, dash) - it is created next to install.php.');
    }

    $mode = $_POST['mode'] ?? '';
    $zipFile = null;
    $owned = false;
    try {
        if ($mode === 'github') {
            $ref = trim((string)($_POST['ref'] ?? ''));
            if ($ref === '') $ref = ESP_DEFAULT_BRANCH;
            if (preg_match('#^[A-Za-z0-9][A-Za-z0-9._/\\-]{0,99}$#', $ref) !== 1 || str_contains($ref, '..')) {
                esp_fail('The branch or commit reference contains characters this installer does not accept: "' . $ref . '".');
            }
            $url = ESP_CODELOAD . rawurlencode($ref);
            $zipFile = tempnam(sys_get_temp_dir(), 'espdash-install-');
            $owned = true;
            $ch = curl_init($url);
            curl_setopt_array($ch, [
                CURLOPT_RETURNTRANSFER => true,
                CURLOPT_FOLLOWLOCATION => true,
                CURLOPT_TIMEOUT => 120,
                CURLOPT_FAILONERROR => true,
            ]);
            $data = curl_exec($ch);
            $code = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
            if ($data === false || $code !== 200) {
                $err = curl_error($ch);
                curl_close($ch);
                esp_fail("Could not download the package from GitHub ($url) - HTTP $code" . ($err !== '' ? " ($err)" : '')
                    . ". The branch or commit reference probably does not exist, or this server has no outbound connectivity. "
                    . "Check the reference and restart.");
            }
            curl_close($ch);
            file_put_contents($zipFile, $data);
        } elseif ($mode === 'upload') {
            if (($_FILES['zip']['error'] ?? UPLOAD_ERR_NO_FILE) !== UPLOAD_ERR_OK) {
                esp_fail('The zip upload did not arrive (PHP upload error code ' . (string)($_FILES['zip']['error'] ?? -1) . ') '
                    . '- check the file size against the host upload limits and restart.');
            }
            $uploaded = $_FILES['zip']['tmp_name'];
            if (!is_string($uploaded) || !is_file($uploaded)) esp_fail('The uploaded file is missing on the server - restart and try again.');
            $zipFile = $uploaded;
        } else {
            esp_fail('Unknown source mode - restart the install process and pick GitHub or zip upload.');
        }

        // Everything below runs inside one try so ANY failure shows details + the restart link.
        try {
            if (!class_exists('ZipArchive')) {
                throw new RuntimeException('The PHP zip extension (ZipArchive) is not enabled on this host - enable it, '
                    . 'or install the dashboard by hand (the manual route in the README installation section).');
            }
            $zip = new ZipArchive();
            $err = $zip->open($zipFile, ZipArchive::CHECKCONS);
            if ($err !== true) {
                throw new RuntimeException('The package is not a readable zip archive (ZipArchive error ' . (string)$err . ').');
            }

            // The codeload shape wraps everything in one top-level directory
            // (espwifinet-develop/...); a self-made zip may be flat. Strip ONE
            // top-level directory when there is exactly one.
            $tops = [];
            for ($i = 0; $i < $zip->numFiles; $i++) {
                $name = (string)$zip->getNameIndex($i);
                if (preg_match('#^([^/]+)/#', $name, $m)) $tops[$m[1]] = true;
            }
            $strip = count($tops) === 1 && array_key_first($tops) !== '' ? array_key_first($tops) . '/' : '';

            // Where the dashboard lives inside the package: either the repo
            // shape (php/espdash/...) or a package of the dashboard itself
            // (index.php at the top after the strip).
            $hasSubtree = false;
            $hasFlat = false;
            for ($i = 0; $i < $zip->numFiles; $i++) {
                $name = (string)$zip->getNameIndex($i);
                if ($strip !== '' && str_starts_with($name, $strip)) $name = substr($name, strlen($strip));
                if (str_starts_with($name, 'php/espdash/')) $hasSubtree = true;
                if ($name === 'index.php' || str_starts_with($name, 'index.php/')) $hasFlat = true;
            }
            if ($hasSubtree) {
                $dashPrefix = 'php/espdash/';
            } elseif ($hasFlat) {
                $dashPrefix = '';
            } else {
                throw new RuntimeException('The package does not contain the dashboard: neither the repository shape '
                    . '(php/espdash/) nor a dashboard package (index.php at the top). Is this the right zip?');
            }

            $written = 0;
            $skipped = 0;
            $rootReal = realpath(__DIR__) . DIRECTORY_SEPARATOR;
            for ($i = 0; $i < $zip->numFiles; $i++) {
                $name = (string)$zip->getNameIndex($i);
                if ($strip !== '' && str_starts_with($name, $strip)) $name = substr($name, strlen($strip));
                if ($dashPrefix !== '') {
                    if (str_starts_with($name, $dashPrefix)) {
                        $name = substr($name, strlen($dashPrefix));
                    } else {
                        continue; // outside the dashboard subtree (flash-node.sh, nodejs/, tests/, ...) - not part of the web install
                    }
                }
                if ($name === '' || str_ends_with($name, '/')) continue;
                // Junk some zip writers carry; genuine dotfiles are package content and stay.
                if (str_contains($name, '__MACOSX') || str_contains($name, '.DS_Store') || str_starts_with($name, '.git/')) continue;
                $target = __DIR__ . '/' . $folder . '/' . $name;
                // The parent directory is created BEFORE the containment check:
                // realpath() answers false for a directory that does not exist
                // yet, and subdirectory entries (lib/...) must not read as an
                // escape just because their directory is new (the #249 lesson).
                if (!is_dir(dirname($target)) && !@mkdir(dirname($target), 0775, true)) {
                    throw new RuntimeException("Could not create the directory for '$name' - check the host file permissions.");
                }
                $realDir = realpath(dirname($target)) . DIRECTORY_SEPARATOR;
                if ($realDir === false || !str_starts_with($realDir, $rootReal)) {
                    throw new RuntimeException("The archive entry '$name' escapes the install folder (zip-slip) - the package is not trusted, install aborted.");
                }
                // The installer's own files and the dashboard's configuration
                // are never clobbered by an extraction.
                if (basename($name) === 'install.php' || basename($name) === 'install.lock') { $skipped++; continue; }
                if (basename($name) === 'config.php') { $skipped++; continue; }
                $stream = $zip->getStreamIndex($i);
                if ($stream === false) throw new RuntimeException("Could not read the archive entry '$name'.");
                $out = @fopen($target, 'wb');
                if ($out === false) throw new RuntimeException("Could not write '$name' into '$folder' - check the host's file permissions.");
                stream_copy_to_stream($stream, $out);
                fclose($out);
                fclose($stream);
                @chmod($target, 0644);
                $written++;
            }
            $zip->close();
            if ($written === 0) throw new RuntimeException('The archive held no extractable dashboard files - is this the right package?');

            $configExisted = is_file(__DIR__ . '/' . $folder . '/config.php');
            $selfDeleted = @unlink(__FILE__);
            if (!$selfDeleted) @file_put_contents(ESP_LOCK, 'install completed ' . date('c') . "\n");

            $next = $configExisted
                ? '<div class="warn">A config.php already existed in <code>' . htmlspecialchars($folder, ENT_QUOTES) . '/</code> and was KEPT - '
                . 'the dashboard is already configured, your login and relay settings are untouched.</div>'
                . '<p>Open <a href="' . htmlspecialchars($folder, ENT_QUOTES) . '/index.php">the dashboard</a> and sign in.</p>'
                : '<p><strong>Next step - the dashboard\'s own initial setup:</strong> open '
                . '<a href="' . htmlspecialchars($folder, ENT_QUOTES) . '/setup.php">the setup page</a> '
                . '(<code>' . htmlspecialchars($folder, ENT_QUOTES) . '/setup.php</code>). It walks the relay address, the relay key '
                . '(the <code>relayKey</code> from the relay\'s config.js - the default relay URL is <code>http://127.0.0.1:8080</code>) '
                . 'and the first dashboard login, and writes config.php itself. The page locks itself once the configuration exists.</p>';
            page('Install complete',
                '<div class="ok">The dashboard is installed: ' . (string)$written . ' file' . ($written === 1 ? '' : 's')
                . ' extracted into <code>' . htmlspecialchars($folder, ENT_QUOTES) . '/</code>'
                . ($skipped ? " ($skipped skipped: install.php, install.lock, config.php - never clobbered)" : '')
                . ', owned by the web server user (setup.php can write its config.php - no chown needed).</div>'
                . $next
                . ($selfDeleted
                    ? '<p>This installer (install.php) has deleted itself - it only worked on the first run.</p>'
                    : '<p>The host refused the self-deletion, so install.lock was written instead and the installer refuses to run again. '
                    . 'Delete install.php from the web root when you can.</p>')
                . '<p style="opacity:.7">The dashboard needs PHP 8.0+ with the curl extension on this host; '
                . 'without it the dashboard shows a reminder page naming the exact commands.</p>');
        } catch (Throwable $e) {
            esp_fail($e->getMessage());
        }
    } finally {
        if ($owned && is_string($zipFile) && is_file($zipFile)) @unlink($zipFile);
    }
}

// --- step: renders -----------------------------------------------------------

page('Install the espwifinet dashboard - step 1 of 1: source',
    '<p>This one-file installer fetches the PHP dashboard into a subfolder next to itself and hands you to the '
    . 'dashboard\'s own setup page. It only works on the FIRST run and disables itself afterwards. '
    . 'Drop install.php into your web root (for example <code>/var/www/html</code>).</p>'
    . '<form method="post" enctype="multipart/form-data">' . esp_csrf_field() . '<input type="hidden" name="step" value="source">'
    . '<label for="folder">Destination folder (created next to install.php)</label>'
    . '<input type="text" name="folder" id="folder" value="' . ESP_DEFAULT_FOLDER . '" autocomplete="off">'
    . '<label><input type="radio" name="mode" value="github" checked> Download a branch or commit of <code>' . ESP_REPO . '</code> from GitHub</label>'
    . '<label for="ref">Branch or commit reference</label>'
    . '<input type="text" name="ref" id="ref" value="' . ESP_DEFAULT_BRANCH . '" autocomplete="off">'
    . '<label><input type="radio" name="mode" value="upload"> Upload a zip (a build of this repository, or the dashboard folder zipped by itself)</label>'
    . '<label for="zip">The zip file</label>'
    . '<input type="file" name="zip" id="zip" accept=".zip,application/zip">'
    . '<button type="submit">Fetch and extract</button></form>');
