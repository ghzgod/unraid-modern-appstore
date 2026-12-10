<?php
/**
 * Unraid Modern App Store: the running scan's progress, for the top bar.
 * fetch_stars.php, refresh.php and cancel.php write it to the RAM dir
 * (/tmp/modern.appstore), outside the plugin's own folder, so it is served
 * from here rather than as a static file.
 */
require_once __DIR__ . '/config.php';
header('Content-Type: application/json');
header('Cache-Control: no-store');
$p = @file_get_contents(GAS_RAM_DIR . '/progress.json');
echo ($p !== false && $p !== '') ? $p : '{"running":false}';
