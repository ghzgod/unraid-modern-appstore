<?php
/**
 * Unraid Modern App Store: shared settings layer.
 *
 * This file is the single definition of the plugin's settings, their
 * validation rules, their defaults, and the cron line a save produces. Two
 * callers pull it in: the Unraid settings page (ModernAppStore.page) and the
 * Apps page's slide-in settings panel (settings.php). If each kept its own
 * copy of these rules the two could drift apart, one showing a value the
 * other does not agree is valid. Routing both through this file means there
 * is exactly one place that decides what a valid SCAN_DAYS or DEFAULT_SORT
 * is, and exactly one place that writes the cfg and cron files, so the two
 * surfaces can never disagree.
 *
 * Single source of truth on disk:
 * /boot/config/plugins/modern.appstore/modern.appstore.cfg
 */

// require_once keys its cache off the resolved include path, but the page and
// the endpoint each reach this file through a different base (one via
// $docroot, one via __DIR__), so nothing guarantees PHP treats those as the
// same file. Guard with function_exists as well, so a second load is a
// harmless no-op instead of a "cannot redeclare function" fatal.
if (!function_exists('gas_scan_days')) {

// Storage layout. Settings and the cron file live on the flash drive; nothing
// else may be written there at runtime. History that is costly to rebuild
// lives in the data dir (appdata). Rebuildable caches, locks and stamps live
// in RAM. Nothing here prints or sends headers, so CLI scripts can include it.
if (!defined('GAS_FLASH_DIR'))    define('GAS_FLASH_DIR', '/boot/config/plugins/modern.appstore');
if (!defined('GAS_RAM_DIR'))      define('GAS_RAM_DIR', '/tmp/modern.appstore');
if (!defined('GAS_DATA_DEFAULT')) define('GAS_DATA_DEFAULT', '/mnt/user/appdata/modern.appstore');

// The data dir a cfg asks for. Empty, or anything on the flash drive, falls
// back to the appdata default so history never lands on the flash.
function gas_data_dir(array $cfg) {
    $d = rtrim(trim((string)($cfg['DATA_DIR'] ?? ($cfg['datadir'] ?? ''))), '/');
    if ($d === '' || $d === GAS_FLASH_DIR || $d === '/boot' || strpos($d, '/boot/') === 0) {
        return GAS_DATA_DEFAULT;
    }
    return $d;
}

// True when the data dir can be used. A dir under /mnt/<x> is only created if
// /mnt/<x> is really mounted: creating it before the array is up hides every
// share, so an unmounted path returns false and nothing is made.
function gas_data_ready($dir) {
    if ($dir === '') return false;
    if (is_dir($dir)) return true;
    if (preg_match('#^/mnt/([^/]+)(/|$)#', $dir, $m)) {
        $mp = '/mnt/' . $m[1];
        $mounted = false;
        foreach ((array)@file('/proc/mounts', FILE_IGNORE_NEW_LINES) as $line) {
            $f = explode(' ', $line);
            if (isset($f[1]) && $f[1] === $mp) { $mounted = true; break; }
        }
        if (!$mounted) return false;
    }
    @mkdir($dir, 0755, true);
    return is_dir($dir);
}

// The RAM dir for caches, locks and stamps, created on demand.
function gas_ram_dir() {
    @mkdir(GAS_RAM_DIR, 0755, true);
    return GAS_RAM_DIR;
}

// Only the intervals the cron line below can express, so a hand-edited config
// cannot write a schedule that never fires. A string, because '6h', '12h' and
// 'off' sit alongside the day counts; the key keeps its old name so an existing
// config still reads.
function gas_scan_days($v) {
    $v = is_string($v) ? trim($v) : (string)(int)$v;
    return in_array($v, ['6h', '12h', '1', '2', '3', '7', 'off'], true) ? $v : '1';
}

// The grid's own SORT_OPTS list, mirrored here so a hand-edited config cannot
// name a sort order the grid does not have; anything unrecognised opens on
// Newest to the App Store instead.
function gas_default_sort($v) {
    $valid = ['name_asc', 'name_desc', 'downloads', 'new', 'updated', 'spotlight', 'trending',
              'newinstalls', 'popplugins', 'ghstars', 'ght1', 'ght7', 'ght30', 'ght365',
              'ghp1', 'ghp7', 'ghp30', 'ghp365', 'ghpall', 'ghrise'];
    return in_array($v, $valid, true) ? $v : 'new';
}

// Two to eight. Cards narrower than their 340px design scale down whole, so
// a high count gives small cards, five as the default so
// the type stays large. The grid still drops columns on a window too narrow
// to hold that many 340px cards, so a high number is safe on a laptop.
function gas_cards_per_row($v) {
    $v = (int)$v;
    return ($v >= 2 && $v <= 20) ? $v : 5;
}

// The card looks the grid can draw. The client owns the artwork; this list only
// stops a hand-edited config from naming a look it does not have, which would
// leave the grid with no styles at all instead of the Classic card.
function gas_card_theme($v) {
    // A3 (trading card, text on art) was retired; a saved A3 shows as A1.
    if ($v === 'A3') return 'A1';
    // SpaceinvaderOne V3 became V2 with its framed logos (CARD_LOGOS framed)
    if (preg_match('/^S3([ab]?)$/', (string)$v, $m)) return 'S2' . $m[1];
    $valid = ['classic', 'A1', 'B1a', 'B1b', 'B2a', 'B2b', 'C1', 'D1', 'E', 'G', 'S1', 'S2'];
    if (in_array($v, $valid, true)) return $v;
    // any other design with its status label moved to a shaded corner (a)
    // or a corner tab (b): classica, A1b, Ea...
    return preg_match('/^(classic|A1|C1|D1|E|G|S1|S2)[ab]$/', (string)$v) ? $v : 'classic';
}

// 'system' follows Unraid's own accent; otherwise a bare 6-digit hex (no #),
// lowercased so the same colour never reads as two different settings.
// The Theme Accent choices both settings surfaces offer, value => label, in
// order. 'system' is each theme's own default and 'custom' opens the color
// picker; the rest are saved as their hex, like a picked color.
function gas_accent_presets() {
    return ['system' => 'Default', 'ff8c2f' => 'Unraid Orange', '3fdc3f' => 'SpaceinvaderOne Green', '2de2e6' => 'Cyan', 'ff4fa3' => 'Pink',
            'b5e61d' => 'Lime', 'ffd429' => 'Gold', '8b5cf6' => 'Purple', 'ff3b4e' => 'Red', 'custom' => 'Custom'];
}

function gas_card_accent($v) {
    $v = is_string($v) ? strtolower(trim($v)) : '';
    return preg_match('/^[0-9a-f]{6}$/', $v) ? $v : 'system';
}

// The languages the grid can hide apps for, code => label. The detector in
// inject.js knows exactly these codes; the settings page and the Apps page's
// panel both read this list, so a language is added in one place and every
// surface offers it.
function gas_languages() {
    return [
        // English first (for Show only), then every language Unraid ships a
        // language pack for, alphabetical by label
        'en' => 'English',
        'ar' => 'Arabic',
        'bn' => 'Bengali',
        'ca' => 'Catalan',
        'zh' => 'Chinese',
        'hr' => 'Croatian',
        'cs' => 'Czech',
        'da' => 'Danish',
        'nl' => 'Dutch',
        'fr' => 'French',
        'de' => 'German',
        'el' => 'Greek',
        'hu' => 'Hungarian',
        'it' => 'Italian',
        'ja' => 'Japanese',
        'ko' => 'Korean',
        'lv' => 'Latvian',
        'no' => 'Norwegian',
        'pl' => 'Polish',
        'pt' => 'Portuguese',
        'ro' => 'Romanian',
        'ru' => 'Russian and Other Cyrillic',
        'es' => 'Spanish',
        'sv' => 'Swedish',
        'uk' => 'Ukrainian',
    ];
}

// Accepts the comma list the cfg stores or an array of codes (a checkbox
// group posts one) and returns the known codes only, in the list's own order,
// so the same choice never reads as two different settings.
function gas_hide_languages($v) {
    $codes = is_array($v) ? $v : explode(',', (string)$v);
    $codes = array_map(function ($c) { return strtolower(trim((string)$c)); }, $codes);
    return implode(',', array_values(array_intersect(array_keys(gas_languages()), $codes)));
}

// The side menu either wears the card theme or keeps its plain look
function gas_menu_style($v) {
    return ($v === 'off') ? 'off' : 'theme';
}

// The language filter either hides the chosen languages or shows only them
function gas_lang_mode($v) {
    return ($v === 'only') ? 'only' : 'hide';
}

function gas_write_cfg($path, $token, $service, $notifications, $datadir, $scanDays, $defaultSort, $cardsPerRow = 5, $hideIncompatible = 'no', $cardTheme = 'classic', $cardAccent = 'system', $cardMotion = 'on', $cardNames = 'theme', $hideLanguages = '', $titleSize = 'md', $cardLogos = 'theme', $langMode = 'hide', $menuStyle = 'theme', $cardButtons = 'tint') {
    $token   = str_replace(["\"", "\n", "\r"], "", $token);
    $datadir = rtrim(str_replace(["\"", "\n", "\r"], "", $datadir), '/');
    $datadir = gas_data_dir(['DATA_DIR' => $datadir]);
    $service = ($service === 'enabled') ? 'enabled' : 'disabled';
    $notifications = ($notifications === 'disabled') ? 'disabled' : 'enabled';
    $scanDays = gas_scan_days($scanDays);
    $defaultSort = gas_default_sort($defaultSort);
    $cardsPerRow = gas_cards_per_row($cardsPerRow);
    $hideIncompatible = ($hideIncompatible === 'yes' || $hideIncompatible === true || $hideIncompatible === '1') ? 'yes' : 'no';
    $cardTheme = gas_card_theme($cardTheme);
    $cardAccent = gas_card_accent($cardAccent);
    $cardMotion = ($cardMotion === 'off') ? 'off' : 'on';
    $cardNames = gas_card_names($cardNames);
    $hideLanguages = gas_hide_languages($hideLanguages);
    $titleSize = gas_title_size($titleSize);
    $cardLogos = gas_card_logos($cardLogos);
    $langMode = gas_lang_mode($langMode);
    $menuStyle = gas_menu_style($menuStyle);
    $cardButtons = gas_card_buttons($cardButtons);
    $out = "TOKEN=\"$token\"\nSERVICE=\"$service\"\nNOTIFICATIONS=\"$notifications\"\nDATA_DIR=\"$datadir\"\nSCAN_DAYS=\"$scanDays\"\nDEFAULT_SORT=\"$defaultSort\"\nCARDS_PER_ROW=\"$cardsPerRow\"\nHIDE_INCOMPATIBLE=\"$hideIncompatible\"\nCARD_THEME=\"$cardTheme\"\nCARD_ACCENT=\"$cardAccent\"\nCARD_MOTION=\"$cardMotion\"\nCARD_NAMES=\"$cardNames\"\nHIDE_LANGUAGES=\"$hideLanguages\"\nTITLE_SIZE=\"$titleSize\"\nCARD_LOGOS=\"$cardLogos\"\nLANG_MODE=\"$langMode\"\nMENU_STYLE=\"$menuStyle\"\nCARD_BUTTONS=\"$cardButtons\"\n";
    file_put_contents($path, $out);
    @chmod($path, 0600);
    gas_data_ready($datadir);
}

// How app names are cased on the cards: the theme's own style, exactly as
// the author wrote them, or forced upper, title or lower case
function gas_card_names($v) {
    return in_array($v, ['theme', 'author', 'upper', 'title', 'lower'], true) ? $v : 'theme';
}

// How app logos show on the card themes: each theme's own treatment (neon
// tubes, round plates, frames) or the logo exactly as the author made it
// (framed: the real logo on the SpaceinvaderOne themes, ringed in the accent)
function gas_card_logos($v) {
    return ($v === 'plain' || $v === 'framed') ? $v : 'theme';
}

// The Classic card's colored buttons: the Official badge's tint (bright text
// and border on a faint fill of the same color, the default) or a solid fill
function gas_card_buttons($v) {
    return ($v === 'solid') ? 'solid' : 'tint';
}

// How large app names are drawn on every card design: 'md' keeps each
// design's own size, a number is that size in px (inject.js CT_TSIZES)
function gas_title_sizes() {
    return ['12', '13', '14', '15', '16', '17', '18', '20', '22', '24', '26', '28', '30', '32', '36'];
}
function gas_title_size($v) {
    $v = (string)$v;
    return in_array($v, gas_title_sizes(), true) ? $v : 'md';
}

function gas_write_cron($path, $scanDays = '1') {
    $php = "php /usr/local/emhttp/plugins/modern.appstore/fetch_stars.php";
    $scanDays = gas_scan_days($scanDays);
    // A full scan on the chosen interval, plus an hourly check that pulls only
    // NEWLY published app-store repos (it bypasses the manual-refresh cooldown).
    // 'off' drops the full-scan line but keeps the hourly one, so new apps
    // still get a count. The trending orders are differences between two full
    // scans, so the interval is also the finest trending window that can hold
    // any data: on a three-day schedule the "today" window compares a star
    // count against itself and every app reads as zero.
    if ($scanDays === '6h')       $full = "0 */6 * * *";
    elseif ($scanDays === '12h')  $full = "0 4,16 * * *";
    elseif ($scanDays === 'off')  $full = null;
    elseif ($scanDays === '1')    $full = "0 4 * * *";
    else                          $full = "0 4 */$scanDays * *";
    $lines = ($full === null ? "" : "$full $php >/dev/null 2>&1\n")
           . "23 * * * * $php --new-only 1 >/dev/null 2>&1\n";
    file_put_contents($path, $lines);
    @exec("/usr/local/sbin/update_cron 2>/dev/null");
}

// Reads the cfg file and applies the exact same defaults the settings page
// has always used when the file is missing, empty, or only partially
// written, so a fresh install and a hand-edited config both land on values
// the rest of the plugin, and every caller of this function, can trust.
/**
 * A token rendered the way every other web app renders a saved secret: its
 * kind, then dots, then the last four characters. That is enough for someone
 * to recognise WHICH token is saved without the value ever being useful.
 *
 * The prefix is kept because it is the part that identifies the token type
 * (ghp_ for classic, github_pat_ for fine-grained) and is not secret. The
 * run of dots is a fixed length rather than the token's real one, so the
 * mask does not quietly publish how long the secret is.
 */
function gas_mask_token($token) {
    $token = trim((string)$token);
    if ($token === '') return '';
    $prefix = '';
    // the LAST underscore in the opening stretch, not the first: a classic
    // token prefixes with ghp_ (one underscore) but a fine-grained one with
    // github_pat_ (two), and splitting on the first would call that github_
    // and hide the part that actually names the type.
    $us = strrpos(substr($token, 0, 13), '_');
    if ($us !== false) {
        $prefix = substr($token, 0, $us + 1);
        $token  = substr($token, $us + 1);
    }
    // too short to reveal a tail from without giving away most of it
    if (strlen($token) < 8) return $prefix . str_repeat("\u{2022}", 8);
    return $prefix . str_repeat("\u{2022}", 12) . substr($token, -4);
}

function gas_read_cfg($path) {
    $cfg = is_file($path) ? @parse_ini_file($path) : [];
    if (!is_array($cfg)) $cfg = [];
    // A cfg with no CARDS_PER_ROW line lands on the default.
    $cardsPerRow = gas_cards_per_row($cfg['CARDS_PER_ROW'] ?? 5);
    return [
        'token'         => $cfg['TOKEN'] ?? '',
        'service'       => $cfg['SERVICE'] ?? 'enabled',
        'notifications' => (($cfg['NOTIFICATIONS'] ?? 'enabled') === 'disabled') ? 'disabled' : 'enabled',
        'datadir'       => gas_data_dir($cfg),
        'scandays'      => gas_scan_days($cfg['SCAN_DAYS'] ?? '1'),
        'defaultsort'   => gas_default_sort($cfg['DEFAULT_SORT'] ?? 'new'),
        'cardsperrow'   => (string)$cardsPerRow,
        'hideincompatible' => (($cfg['HIDE_INCOMPATIBLE'] ?? 'no') === 'yes') ? 'yes' : 'no',
        'cardtheme'     => gas_card_theme($cfg['CARD_THEME'] ?? 'classic'),
        'cardaccent'    => gas_card_accent($cfg['CARD_ACCENT'] ?? 'system'),
        // the themed cards' hover lift, medal spin, sheen and title scroll
        'cardmotion'    => (($cfg['CARD_MOTION'] ?? 'on') === 'off') ? 'off' : 'on',
        'cardnames'     => gas_card_names($cfg['CARD_NAMES'] ?? 'theme'),
        // comma list of language codes whose apps the grid hides; empty = none
        'hidelanguages' => gas_hide_languages($cfg['HIDE_LANGUAGES'] ?? ''),
        'langmode'      => gas_lang_mode($cfg['LANG_MODE'] ?? 'hide'),
        'menustyle'     => gas_menu_style($cfg['MENU_STYLE'] ?? 'theme'),
        'cardbuttons'   => gas_card_buttons($cfg['CARD_BUTTONS'] ?? 'tint'),
        'titlesize'     => gas_title_size($cfg['TITLE_SIZE'] ?? 'md'),
        // a server left on the retired V3 theme keeps its framed logos
        'cardlogos'     => gas_card_logos($cfg['CARD_LOGOS'] ?? (preg_match('/^S3/', $cfg['CARD_THEME'] ?? '') ? 'framed' : 'theme')),
    ];
}

}
