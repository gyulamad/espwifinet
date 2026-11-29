<?php
// html404_stub.php — mimics the ONLY answer a relay build without an endpoint
// gives: Express's default HTML 404 page. test_relay_client.php drives the
// real Relay.php against this to pin the named-layer error for the
// "relay service predates the registry endpoints" signature — the shape the
// #189 round-10 testing report hit ("The relay refused the request.").
http_response_code(404);
header('Content-Type: text/html; charset=utf-8');
echo '<!DOCTYPE html>' . "\n"
    . '<html lang="en">' . "\n"
    . '<head><meta charset="utf-8"><title>Error</title></head>' . "\n"
    . '<body><pre>Cannot POST ' . htmlspecialchars($_SERVER['REQUEST_URI'] ?? '', ENT_QUOTES) . '</pre></body>' . "\n"
    . '</html>' . "\n";
