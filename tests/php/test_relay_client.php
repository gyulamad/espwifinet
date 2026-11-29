<?php
// test_relay_client.php — #189 v2: drives the REAL Relay.php class against
// the REAL relay process, plus an HTML-404 stub that mimics a relay build
// predating an endpoint. This is the dashboard-side half of the "every /api
// refusal stays JSON" contract: whatever the relay answers (200 JSON, 400
// {errors:[...]}, 401, an unknown route, or a non-JSON HTML 404 from a stale
// relay service), Relay::request must hand the pages a message that names
// the layer — status, shape, and the body's own banner — instead of letting
// them render a blind "The relay refused the request." (the #189 round-10
// testing report).
//
// Needs: php with curl, and node with the relay's dependencies. Skips with a
// note when either is missing, like every other gate in run_tests.sh.

if (!extension_loaded('curl')) {
    echo "relay client e2e skipped (php has no curl extension)\n";
    exit(0);
}

$relayDir = __DIR__ . '/../../nodejs/esp-relay';
if (!is_dir($relayDir . '/node_modules/express')) {
    echo "relay client e2e skipped (relay dependencies not installed: npm ci in nodejs/esp-relay)\n";
    exit(0);
}

require $relayDir . '/../../php/espdash/lib/Relay.php';

// ── the tiny harness ──
$failures = [];
function check(bool $cond, string $what): void
{
    global $failures;
    if ($cond) {
        echo "  ok: $what\n";
    } else {
        $failures[] = $what;
        echo "  FAIL: $what\n";
    }
}

$scratch = sys_get_temp_dir() . '/relay-client-test-' . getmypid();
if (is_dir($scratch)) {
    rmTree($scratch);
}
mkdir($scratch . '/data', 0777, true);
mkdir($scratch . '/logs', 0777, true);
mkdir($scratch . '/firmware', 0777, true);

function rmTree(string $dir): void
{
    foreach (scandir($dir) ?: [] as $entry) {
        if ($entry === '.' || $entry === '..') {
            continue;
        }
        $path = $dir . '/' . $entry;
        is_dir($path) ? rmTree($path) : unlink($path);
    }
    rmdir($dir);
}

// Boots a process with stdout+stderr in a scratch log; returns [proc, logFile].
function boot(array $cmd, array $env, string $logFile, ?string $cwd = null)
{
    $proc = proc_open($cmd, [
        0 => ['pipe', 'r'],
        1 => ['file', $logFile, 'w'],
        2 => ['file', $logFile, 'a'],
    ], $pipes, $cwd, $env);
    if ($proc === false) {
        fwrite(STDERR, "could not boot: " . implode(' ', $cmd) . "\n");
        exit(1);
    }
    return [$proc, $logFile];
}

// Waits for $pattern in the log (with a deadline) and returns the match.
function waitInLog(string $logFile, string $pattern, float $deadline): ?string
{
    while (microtime(true) < $deadline) {
        $text = @file_get_contents($logFile);
        if (is_string($text) && preg_match($pattern, $text, $m)) {
            return $m[1] ?? $m[0];
        }
        usleep(100000);
    }
    return null;
}

$deadline = microtime(true) + 20;

// ── 1. the real relay ──
$logFile = $scratch . '/relay.log';
[$relayProc, $relayLogFile] = boot([
    'node', 'server.js',
], [
    'PATH' => getenv('PATH') ?: '/usr/local/bin:/usr/bin:/bin',
    'PORT' => '0',
    'NODE_PORT' => '0',
    'RELAY_KEY' => 'php-e2e-relay-key',
    'NODE_KEY' => 'php-e2e-node-key',
    'DATA_DIR' => $scratch . '/data',
    'LOG_DIR' => $scratch . '/logs',
    'FIRMWARE_DIR' => $scratch . '/firmware',
    'HOME' => getenv('HOME') ?: '/tmp',
], $logFile, $relayDir);

$httpPort = waitInLog($logFile, '/\[relay\] http api on :(\d+)/', $deadline);
if ($httpPort === null) {
    echo "relay client e2e FAILED: relay did not report its http port\n";
    echo file_get_contents($logFile) . "\n";
    proc_terminate($relayProc);
    proc_close($relayProc);
    rmTree($scratch);
    exit(1);
}
$base = 'http://127.0.0.1:' . $httpPort;
echo "relay client e2e: relay on :$httpPort\n";

$relay = new Relay($base, 'php-e2e-relay-key');

echo "# status answers JSON and the client parses it\n";
$res = $relay->get('/api/status');
check($res['ok'] === true, "GET /api/status ok (status " . ($res['status'] ?? '?') . ")");
check(is_array($res['body'] ?? null) && array_key_exists('devices', $res['body']), 'status body decoded with devices');

echo "# register works and the registry round-trips\n";
$res = $relay->postJson('/api/devices/register', ['deviceId' => 'php-e2e-node']);
check($res['ok'] === true && ($res['body']['ok'] ?? null) === true, 'POST /api/devices/register ok');
check(isset($res['body']['registry']['devices']['php-e2e-node']['registeredAt']), 'registry carries the registered device');
$res = $relay->postJson('/api/devices/forget', ['deviceId' => 'php-e2e-node']);
check($res['ok'] === true && !isset($res['body']['registry']['devices']['php-e2e-node']), 'forget removes it again');

echo "# business failures carry the relay's own first error\n";
$res = $relay->postJson('/api/devices/register', ['deviceId' => 'bad id']);
check($res['ok'] === false, 'a 400 business failure is not ok');
check(strpos((string) ($res['error'] ?? ''), 'the relay answered HTTP 400: ') === 0, 'error names the HTTP layer');
check(strpos((string) ($res['error'] ?? ''), 'deviceId must be') !== false, 'error carries the relay\'s own errors[0]');

echo "# a wrong key names the auth layer\n";
$intruder = new Relay($base, 'not-the-key');
$res = $intruder->postJson('/api/devices/register', ['deviceId' => 'php-e2e-node']);
check($res['ok'] === false && ($res['status'] ?? 0) === 401, 'wrong key answered 401');
check(strpos((string) ($res['error'] ?? ''), 'unauthorized') !== false, 'error carries the unauthorized detail');

echo "# an unknown /api route is a JSON 404 and the client names it\n";
$res = $relay->postJson('/api/not/an/endpoint', ['deviceId' => 'php-e2e-node']);
check($res['ok'] === false && ($res['status'] ?? 0) === 404, 'unknown route answered 404');
check(strpos((string) ($res['error'] ?? ''), 'no such relay endpoint: POST /api/not/an/endpoint') !== false, 'error carries the relay\'s 404 detail');

proc_terminate($relayProc);
proc_close($relayProc);

// ── 2. the pre-registry signature: an HTML 404 for the register POST ──
$stubLog = $scratch . '/stub.log';
[$stubProc, $stubLogFile] = boot([
    PHP_BINARY, '-S', '127.0.0.1:0', __DIR__ . '/html404_stub.php',
], [
    'PATH' => getenv('PATH') ?: '/usr/local/bin:/usr/bin:/bin',
    'HOME' => getenv('HOME') ?: '/tmp',
], $stubLog);
$stubPort = waitInLog($stubLog, '/Development Server \(http:\/\/127\.0\.0\.1:(\d+)\)/', $deadline);
if ($stubPort === null) {
    echo "relay client e2e FAILED: the html-404 stub did not report its port\n";
    echo file_get_contents($stubLogFile) . "\n";
    proc_terminate($stubProc);
    proc_close($stubProc);
    rmTree($scratch);
    exit(1);
}

echo "# the stale-relay signature: HTML 404 becomes a named error, not a blind refusal\n";
$stale = new Relay('http://127.0.0.1:' . $stubPort, 'php-e2e-relay-key');
$res = $stale->postJson('/api/devices/register', ['deviceId' => 'php-e2e-node']);
check($res['ok'] === false && ($res['status'] ?? 0) === 404, 'the HTML 404 is not ok');
check(strpos((string) ($res['error'] ?? ''), 'HTTP 404 with a non-JSON text/html body') !== false, 'error names status AND content type');
check(strpos((string) ($res['error'] ?? ''), 'Cannot POST /api/devices/register') !== false, 'error carries the body banner');

proc_terminate($stubProc);
proc_close($stubProc);
rmTree($scratch);

if (count($failures) > 0) {
    echo "\n" . count($failures) . " relay client e2e check(s) FAILED\n";
    exit(1);
}
echo "\nrelay client e2e: ALL CHECKS PASSED\n";
