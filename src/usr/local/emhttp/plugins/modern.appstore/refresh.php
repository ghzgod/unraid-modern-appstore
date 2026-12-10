<?php
/**
 * Unraid Modern App Store: manual refresh trigger.
 *
 * Launches the fetcher in the background (with --manual so its time is
 * recorded) and returns JSON. Enforces a one-hour cooldown between MANUAL
 * refreshes (the scheduled scan is unaffected). Writes an immediate
 * progress.json so the bar appears at once. The fetcher's flock makes a
 * duplicate launch a harmless no-op.
 */
header('Content-Type: application/json');

const COOLDOWN = 3600;
$base = '/usr/local/emhttp/plugins/modern.appstore';
$php  = $base . '/fetch_stars.php';

require_once __DIR__ . '/config.php';

$now = time();
$lm  = @json_decode(@file_get_contents(gas_ram_dir() . '/last_manual.json'), true);
$last = (int)($lm['ts'] ?? 0);
if ($now - $last < COOLDOWN) {
    echo json_encode(['started' => false, 'cooldown' => true, 'next_allowed' => $last + COOLDOWN, 'last' => $last]);
    exit;
}

if (trim(@shell_exec("pgrep -f 'fetch_stars\\.php' 2>/dev/null") ?? '') !== '') {
    echo json_encode(['started' => false, 'running' => true]);
    exit;
}

@file_put_contents(gas_ram_dir() . '/progress.json', json_encode([
    'running' => true, 'done' => 0, 'total' => 0,
    'ok' => 0, 'not_modified' => 0, 'missing' => 0, 'errors' => 0, 'updated_at' => $now,
], JSON_UNESCAPED_SLASHES));

@exec('nohup php ' . escapeshellarg($php) . ' --manual 1 >/dev/null 2>&1 &');
echo json_encode(['started' => true, 'running' => true]);
