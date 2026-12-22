<?php
/**
 * Membership lists for the addon's own grid views (Pinned, Installed).
 *
 * Community Applications' own Pinned/Installed views are broken in the 2026.07
 * rewrite (they render the home screen instead of the list), so the modern grid
 * renders them itself. This endpoint returns the membership sets so the grid can
 * filter to them.
 *
 * READ-ONLY. Reads CA's pinned file, the user's Docker templates and Unraid's
 * own record of installed plugins; writes nothing. CA keys each pin as
 * "<image ref>&<SortName>" (e.g. "leppermesiah/belot:latest&Belot").
 */
header('Content-Type: application/json');

// An image reference the way Unraid's update-status file keys it: lowercase,
// no docker.io prefix, no digest, a tag (":latest" when none is written), and
// Docker Hub's official images under "library/". inject.js normalizes a card's
// image the same way (imageRef) before looking it up.
function gas_image_ref($r) {
    $r = strtolower(trim($r));
    $r = preg_replace('#^(index\.)?docker\.io/#', '', $r);
    $r = preg_replace('#@.*$#', '', $r);
    $slash = strrpos($r, '/');
    if (strpos(substr($r, $slash === false ? 0 : $slash + 1), ':') === false) $r .= ':latest';
    if (strpos($r, '/') === false) $r = 'library/' . $r;
    return $r;
}
// The version attribute of a .plg, read from its <PLUGIN> tag or the ENTITY
// it points at, the two ways plugin authors write it.
function gas_plg_version($f) {
    $x = @file_get_contents($f, false, null, 0, 8192);
    if ($x === false || !preg_match('#<PLUGIN[^>]*\bversion="([^"]+)"#is', $x, $m)) return '';
    $v = $m[1];
    if (preg_match('#^&(\w+);$#', $v, $e) && preg_match('#<!ENTITY\s+' . $e[1] . '\s+"([^"]*)"#', $x, $ev)) $v = $ev[1];
    return trim($v);
}

// pinned: CA's flash file, keyed "<image ref>&<SortName>"
$file = '/boot/config/plugins/community.applications/pinned_appsV2.json';
$pinned = [];
if (is_file($file)) {
    $raw = @file_get_contents($file);
    $d = @unserialize($raw);
    if ($d === false) $d = @json_decode($raw, true);
    if (is_array($d)) {
        foreach ($d as $k => $v) { if ($v !== false && $v !== null && $v !== '') $pinned[] = (string)$k; }
    }
}

// installed: image refs (repo, tag stripped) from the user's Docker
// templates, plus the template file each one was read from so the grid can
// turn the Installed marker into an Edit link to Unraid's own container
// editor (/Docker/UpdateContainer?xmlTemplate=edit:<template path>, the same
// target the Docker page's own Edit menu opens). Two containers off one image
// collapse to one key here, so the link opens whichever template was globbed
// last; that is the same last-wins the Installed set already lived with.
$installed = [];
$installedEdit = [];
// Updates waiting, by exact image: Unraid's own update check writes
// /var/lib/docker/unraid-update-status.json, keyed "<image>:<tag>" with
// "status" "false" when the registry has a newer digest than the local one
// (the Docker page's "update ready"). A card offers Update only when its own
// image AND tag are one of these: of the ten Nextcloud listings in the feed,
// only the one whose image is the container's gets it. Each key carries the
// names of the containers to update (inject.js runs Unraid's update task).
$dockerUpd = [];
$status = @json_decode((string)@file_get_contents('/var/lib/docker/unraid-update-status.json'), true);
if (!is_array($status)) $status = [];
foreach (glob('/boot/config/plugins/dockerMan/templates-user/*.xml') ?: [] as $x) {
    $c = @file_get_contents($x);
    if ($c !== false && preg_match('#<Repository>([^<]+)</Repository>#', $c, $m)) {
        $full = strtolower(trim($m[1]));
        if ($full !== '') {
            $repo = explode(':', $full)[0]; $installed[$repo] = true; $installedEdit[$repo] = $x;
            $ref = gas_image_ref($full);
            if (isset($status[$ref]['status']) && $status[$ref]['status'] === 'false'
                && preg_match('#<Name>([^<]+)</Name>#', $c, $nm)) $dockerUpd[$ref][] = trim($nm[1]);
        }
    }
}

// installed plugins: Unraid records every installed plugin as a file in
// /var/log/plugins named for the .plg itself, and CA's app feed names each
// plugin's template after that same .plg
// (/tmp/GitHub/AppFeed/plugins/modern.appstore.xml for modern.appstore.plg),
// so the filename is the key both sides share.
//
// CA's own checkInstalledPlugin() does not use it. It compares the feed's
// PluginURL against the installed file's, and the feed now publishes those as
// opaque ca.unraid.net/cdn blobs that no installed file carries: on a server
// with 46 plugins installed, CA reports 0 of the catalog's 308 plugins as
// installed. That is why every plugin here showed an Install button, including
// ones the server was already running.
//
// A .plg name is a single flat namespace: two plugins that share one cannot
// both be installed, so a name that matches is the app that occupies it.
$plugins = [];
$pluginsNorm = [];
$pluginTitles = [];
// Plugin updates waiting: Unraid's plugin check downloads each installed
// plugin's newest .plg to /tmp/plugins, and its Plugins page offers an update
// when that copy's version is newer than the installed one (by strcmp, as
// the Plugins page compares them). Keyed by the punctuation-stripped name, the
// value is the installed file's name for "plugin update <file>".
$pluginUpd = [];
foreach (glob('/var/log/plugins/*.plg') ?: [] as $p) {
    $b = strtolower(preg_replace('/\.plg$/i', '', basename($p)));
    if ($b === '') continue;
    $plugins[$b] = true;
    $tmp = '/tmp/plugins/' . basename($p);
    if (is_file($tmp)) {
        $vi = gas_plg_version($p); $vt = gas_plg_version($tmp);
        if ($vi !== '' && $vt !== '' && strcmp($vi, $vt) < 0) $pluginUpd[preg_replace('/[^a-z0-9]/', '', $b)] = basename($p);
    }
    // Punctuation-stripped, for the few feed templates that spell a name with
    // different separators than the .plg does: unassigned.devices.plus.xml
    // against unassigned.devices-plus.plg. Kept as its own list rather than
    // folded into the one above, so a loose form can never be mistaken for an
    // exact filename match.
    $n = preg_replace('/[^a-z0-9]/', '', $b);
    if ($n !== '') $pluginsNorm[$n] = true;
    // The plugin's own README title, which is the name CA's catalog lists it
    // under, for templates whose filename shares nothing with the .plg:
    // Nvidia-Drivers.xml against nvidia-driver.plg, systemButtons.xml against
    // dynamix.system.buttons.plg. Squid's own plugins title themselves "CA ...",
    // a prefix the catalog drops.
    $readme = @file_get_contents("/usr/local/emhttp/plugins/$b/README.md", false, null, 0, 300);
    if ($readme !== false) {
        $t = trim(preg_replace('/[#*_`]/', '', strtok($readme, "\n")));
        $t = preg_replace('/[^a-z0-9]/', '', strtolower(preg_replace('/^CA\s+/i', '', $t)));
        if (strlen($t) >= 4) $pluginTitles[$t] = true;
    }
}

echo json_encode([
    'pinned'        => $pinned,
    'installed'     => array_keys($installed),
    'installedEdit' => $installedEdit,
    'plugins'       => array_keys($plugins),
    'pluginsNorm'   => array_keys($pluginsNorm),
    'pluginTitles'  => array_keys($pluginTitles),
    'dockerUpd'     => (object)$dockerUpd,
    'pluginUpd'     => (object)$pluginUpd,
]);
