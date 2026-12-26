/*
 * Front-end for Unraid Modern App Store.
 *
 * Community Applications' 2026.07 rewrite made its client-side sort unreliable:
 * applying any sort collapses the All-Apps view to a ~36-app subset and orders
 * only those, and its results-per-page setting no longer reflects the view. So
 * this addon stops depending on CA's display/sort pipeline and renders its OWN
 * grid instead:
 *
 *   - applist.php hands us every displayable app (name/icon/category/stars/
 *     trends/date-added/downloads) for the whole ~3600-app catalog.
 *   - We sort that full list client-side (name / downloads / newest / GitHub
 *     stars / trending), paginate it, and paint a ★ badge on each tile.
 *   - Clicking a tile calls CA's own showSidebarApp(path,name), which opens the
 *     real Info + Install drawer. We never reimplement install, and never write
 *     to or modify anything CA owns.
 *
 * Everything is wrapped so a failure is a silent no-op that never breaks CA.
 */
(function () {
  'use strict';
  try {
    if (location.pathname.indexOf('/Apps') !== 0) return;
    // tells the loader's failsafe that this script is alive, so it leaves the
    // pre-paint class (which hides CA's own grid) in place
    window.__asgaAlive = 1;
    var PREFIX = '/plugins/modern.appstore/';

    var APPS = [];
    var topStars = 0, topPulls = 0; // the feed's highest counts: App Facts' full bar
    var view = { sort: 'new', q: '', cat: '', catLabel: 'All Apps', special: '', page: 1, perPage: 96 };
    // the configured opening sort, overwritten once applist.php answers with the
    // server's real value; 'new' is only what's used before that response lands
    // or if the config on disk can't be read
    var defaultSort = 'new';
    // the configured cards per row, from applist.php, overwritten again the
    // moment a settings save answers with a new one
    var cardsPerRow = 5, savedCols = 5;
    var hideIncompatible = false;
    // language codes (see gas_languages in config.php) whose apps the grid
    // hides; empty by default
    var hideLangs = new Set();
    var langMode = 'hide';   // 'hide' the chosen languages, or show 'only' them
    // maintainer name (lowercased) -> { apps, stars }, built from APPS on
    // first use and dropped whenever APPS or a star count changes
    var REP = null;
    // initSort() must run exactly once per page load (see its own comment); this
    // is the guard, since loadApps() itself refires several times after start()
    var sortInited = false;
    var polling = false, wasRunning = false;
    var pageItemsNow = [];        // apps the grid is currently showing
    // bumped by render() on every repaint, so an in-flight fillMissingDates()
    // left over from a page the user has since paged away from knows to stop
    // touching tiles that no longer belong to the page it started on
    var renderGen = 0;
    var scanAsked = {};           // path -> 1, so a page is only auto-scanned once
    var scanInFlight = false, scanPending = false, scanTimer = null;
    var pinnedSet = null, installedSet = null;
    // Docker-installed image ref (tag stripped) -> the user template it was
    // read from, so an installed container's card offers Edit (a link into
    // Unraid's own container editor) instead of an inert Installed marker.
    // From pinned.php; empty for plugins, which have no container to edit.
    var installedEdit = null;
    // Updates Unraid has found and not yet applied (pinned.php): container
    // names keyed by exact image:tag, and plugin files keyed by stripped name.
    var dockerUpd = {}, pluginUpd = {};
    // Installed plugins, keyed by the .plg filename they occupy, plus the
    // punctuation-stripped form of the same name for the handful of feed
    // templates spelled with different separators. Both come from
    // pinned.php; see the comment there for why CA's own answer cannot be
    // used and why the filename is the key.
    var installedPlugins = null, installedPluginsNorm = null, installedPluginTitles = null;
    // how many days of the plugin's own star-history snapshots this install
    // has. The year trending windows are built from this now, since GitHub
    // restricted the endpoints that used to backfill a year-ago baseline
    var historyDays = 0;
    // CA's docker availability, as applist.php reports it. Docker being down
    // does NOT empty the store: CA still lists everything and still installs
    // plugins, it only blocks docker installs and says why. The modern view is
    // a re-skin of CA's own catalog, so it behaves identically.
    var docker = { running: true, reason: 0, warn: false };
    var DOCKER_MSG = {
      1: 'Docker Service Not Enabled',
      2: 'Docker system failed to start',
      3: 'Array not started'
    };
    // CA's app catalog lives in /tmp, so it is gone after every boot until CA's
    // own page has re-downloaded the feed. Our grid loads first, and used to
    // paint "No apps to show" and stay that way until a manual reload.
    var feedReady = true, feedWaits = 0;
    var stamps = { feed: 0, scan: 0 };   // unix times: CA feed sync, last star scan
    var FEED_POLL_MS = 3000, FEED_MAX_WAITS = 100;   // give up after ~5 minutes
    // CA's Pinned/Installed views are broken in the 2026.07 rewrite (they render
    // the home screen), so the modern grid renders those itself (view.special).
    // The few views we can't yet rebuild from our data are handed back to CA.
    // 'repos' used to live in this list too: CA's own repo search, which the
    // drawer's All Apps button ran, landed here and forced the fallback. Now
    // that wireRepoClick() drops a maintainer:NAME qualifier into the search
    // box and lets the existing search path filter to that maintainer, CA
    // never needs to take that view over, so it is not one of the views left
    // to hand back.
    var caSpecial = false, caCat = '';
    var CA_SPECIAL = /^(previous_apps|prev_docker|prev_plugins|action_centre)$/;
    function stripTag(ri) { return (ri || '').toLowerCase().split(':')[0]; }
    // Whether this server already has the app. The two kinds of app answer it
    // from different records, and neither is CA's: a Docker app matches on the
    // image its user template names, a plugin on the .plg filename it occupies
    // in /var/log/plugins. A plugin's own image ref is the cdn-wrapped .plg
    // URL, so it can never match a Docker image and every plugin in the store
    // used to show an Install button, the maintainer's own installed ones
    // included.
    function isInstalled(a) {
      if (!a) return false;
      if (a.ty === 'plugin') {
        if (!a.pk || !installedPlugins) return false;
        if (installedPlugins.has(a.pk)) return true;
        var n = a.pk.replace(/[^a-z0-9]/g, '');
        if (n && installedPluginsNorm && installedPluginsNorm.has(n)) return true;
        var t = String(a.n || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        return t.length >= 4 && !!installedPluginTitles && installedPluginTitles.has(t);
      }
      return !!(a.ri && installedSet && installedSet.has(stripTag(a.ri)));
    }
    // An image reference keyed the way Unraid's update-status file keys it;
    // the same rules as gas_image_ref() in pinned.php.
    function imageRef(r) {
      r = String(r || '').toLowerCase().trim().replace(/^(index\.)?docker\.io\//, '').replace(/@.*$/, '');
      if (r.slice(r.lastIndexOf('/') + 1).indexOf(':') < 0) r += ':latest';
      if (r.indexOf('/') < 0) r = 'library/' + r;
      return r;
    }
    // The update waiting for an installed app, or null. A container matches
    // only on its exact image and tag, so the other listings of the same app
    // (another publisher's image, another tag) never offer it.
    function appUpdate(a) {
      if (!a || !isInstalled(a)) return null;
      if (a.ty === 'plugin') {
        var f = pluginUpd[String(a.pk || '').toLowerCase().replace(/[^a-z0-9]/g, '')];
        return f ? { kind: 'plugin', target: f } : null;
      }
      var names = a.ri && dockerUpd[imageRef(a.ri)];
      return names && names.length ? { kind: 'docker', target: names.join('*') } : null;
    }
    // The user template of an installed Docker container, for the Edit link.
    // Only Docker apps have one: a plugin's "installed" record is a .plg name,
    // not a container template, so it keeps the plain Installed marker.
    function installedTemplate(a) {
      if (!a || a.ty === 'plugin' || !a.ri || !installedEdit) return '';
      return installedEdit[stripTag(a.ri)] || '';
    }
    // Template path of the app whose drawer is open. The drawer is CA's and CA
    // never tells us which app it just painted, so the path we handed
    // showSidebarApp is kept here for fixDrawerDetails() to look the app back
    // up with. Every open goes through openSidebar() so this cannot go stale.
    var openPath = '';
    // Image ref -> registry push time, filled by lastupdate.php. 0 means asked
    // and nothing was there, which is remembered too so re-opening a drawer
    // never refires a request that already came back empty.
    var regDates = {};

    // One lane for every lookup this file makes in the background (registry
    // dates, ghcr pull counts, arrival dates, icon tones, star scans).
    //
    // The webGUI is served over HTTP/1.1, where a browser opens at most six
    // sockets to one host, and CA's drawer request is a plain POST to that
    // same host. Each render used to start its own four-wide date queue and
    // never stop it, so turning a few pages left dozens of lastupdate.php and
    // ghcrdl.php calls (up to 8s each) holding all six sockets. CA's
    // getPopupDescription then sat in the browser's own queue behind them
    // until the drawer's 30s failsafe said it had not loaded.
    //
    // So: at most BG_LANES of these run at once, a job whose app has left the
    // page is dropped before it starts, the same URL is never asked twice at
    // once, and while a drawer is loading the lane stops and aborts what it
    // has in flight so the drawer gets a free socket. Aborted jobs go back to
    // the front of the queue; the server caches every answer, so the repeat
    // is cheap. bgFetch resolves with the parsed JSON, null on any failure,
    // or BG_DROPPED when the job was skipped as stale.
    var BG_LANES = 3;
    var BG_DROPPED = {};
    var bgQueue = [], bgLive = [], bgByKey = {}, bgPaused = false;
    // A job marked first goes ahead of every lookup already waiting, and may
    // open one lane more than the rest: the icon colors change how every card
    // looks, and a page of registry lookups used to keep them waiting.
    function bgFetch(url, init, stale, first) {
      var key = (init && init.body) ? null : url;
      if (key && bgByKey[key]) return bgByKey[key].promise;
      var job = { url: url, init: init || {}, stale: stale, key: key, first: !!first };
      job.promise = new Promise(function (res) { job.resolve = res; });
      if (key) bgByKey[key] = job;
      if (job.first) bgAhead(job); else bgQueue.push(job);
      bgPump();
      return job.promise;
    }
    // To the front of the queue, behind the jobs marked first
    function bgAhead(job) {
      var i = 0;
      while (i < bgQueue.length && bgQueue[i].first) i++;
      bgQueue.splice(i, 0, job);
    }
    function bgSettle(job, value) {
      if (job.key) delete bgByKey[job.key];
      job.resolve(value);
    }
    function bgPump() {
      while (!bgPaused && bgQueue.length && bgLive.length < BG_LANES + (bgQueue[0].first ? 1 : 0)) {
        var job = bgQueue.shift();
        if (job.stale && job.stale()) { bgSettle(job, BG_DROPPED); continue; }
        bgStart(job);
      }
    }
    function bgStart(job) {
      // Each attempt is its own token, so the rejection of an attempt that
      // bgHold aborted (which lands a tick later) is told apart from the
      // answer to the retry that replaced it.
      var attempt = { ctl: (typeof AbortController === 'function') ? new AbortController() : null };
      job.attempt = attempt;
      bgLive.push(job);
      var init = {};
      for (var k in job.init) init[k] = job.init[k];
      if (attempt.ctl) init.signal = attempt.ctl.signal;
      var finish = function (value) {
        if (job.attempt !== attempt) return;   // aborted and requeued by bgHold
        job.attempt = null;
        var i = bgLive.indexOf(job);
        if (i >= 0) bgLive.splice(i, 1);
        bgSettle(job, value);
        bgPump();
      };
      fetch(job.url, init)
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(finish, function () { finish(null); });
    }
    // On while a drawer is loading, off once it has landed or failed.
    function bgHold(on) {
      bgPaused = on;
      if (!on) { bgPump(); return; }
      for (var i = bgLive.length - 1; i >= 0; i--) {
        var job = bgLive[i], attempt = job.attempt;
        if (!attempt || !attempt.ctl) continue;
        job.attempt = null;
        attempt.ctl.abort();
        bgLive.splice(i, 1);
        bgAhead(job);
      }
    }

    function loadViews(cb) {
      fetch(PREFIX + 'pinned.php?_=' + Date.now())
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          pinnedSet = new Set((j && j.pinned) || []);
          installedSet = new Set((j && j.installed) || []);
          installedEdit = (j && j.installedEdit) || {};
          dockerUpd = (j && j.dockerUpd) || {};
          pluginUpd = (j && j.pluginUpd) || {};
          installedPlugins = new Set((j && j.plugins) || []);
          installedPluginsNorm = new Set((j && j.pluginsNorm) || []);
          installedPluginTitles = new Set((j && j.pluginTitles) || []);
          cb && cb();
        })
        .catch(function () {
          pinnedSet = pinnedSet || new Set();
          installedSet = installedSet || new Set();
          installedEdit = installedEdit || {};
          installedPlugins = installedPlugins || new Set();
          installedPluginsNorm = installedPluginsNorm || new Set();
          installedPluginTitles = installedPluginTitles || new Set();
          cb && cb();
        });
    }

    // Every trending sort ranks by GitHub stars; they differ only in the window.
    // Day/week/month/year all come from the plugin's own daily star snapshots
    // in star_history now: GitHub restricted the stargazers-listing endpoints
    // to admins and collaborators in July 2026, so there is no longer any way
    // to backfill a year-ago baseline for a fresh install. The year windows
    // (t365) just take as long to fill in as any other window would, 365 days
    // of the plugin's own recorded history.
    // All time is the repo's whole life: every star it has ever gained, and for
    // the percentage variant the lifetime rate, since dividing by the star count
    // at a repo's birth would be dividing by zero.
    // Trending sorts also FILTER to apps that actually moved in that window, so
    // the view is a real "what's hot" list, not the whole catalog with a few
    // movers on top and everything else in feed order.
    // GitHub's own 16x16 mark, inlined so it draws in currentColor and follows
    // the menu header's muted text on the dark and light themes alike.
    var GH_MARK = '<svg class="asga-gh-mark" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z"/></svg>';
    // Unraid's own mark (the nine bars from its logo), inlined the same way so
    // it too draws in currentColor and reads correctly on both themes.
    var UN_MARK = '<svg class="asga-un-mark" viewBox="0 0 133.52 76.97" aria-hidden="true"><path d="M0 19.24h6.54v38.49H0zM15.87 45.84h6.54v23.78h-6.54zM31.74 62.27h6.55v14.73h-6.55zM47.62 45.84h6.54v23.78h-6.54zM63.49 19.24h6.51v38.49h-6.51zM79.36 7.35h6.54v23.79h-6.54zM95.23 0h6.54v14.7h-6.54zM111.1 7.35h6.55v23.79h-6.55zM127 19.24h6.52v38.49H127z"/></svg>';
    // The card date footer's two icons (Change: icon + age, full date moved to
    // the tooltip). Same currentColor pattern as GH_MARK/UN_MARK above, so both
    // follow the theme rather than carrying a fixed color of their own.
    var CAL_ICON = '<svg class="asga-ficon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
    // A clock face, not the curved-arrow-and-clock "history" glyph this used to
    // be. That one is the same mark every UI uses for refresh or undo, so on a
    // card it read as a button you could press rather than a fact about the
    // app. The pair now says what each half is: a calendar for the date the
    // app arrived, a clock for how long since it last changed.
    var CLOCK_ICON = '<svg class="asga-ficon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5.2l3.4 2"/></svg>';
    // A shield for the 114 apps whose container is given elevated privileges
    // on the host. CA carries a moderator comment on only 273 templates in
    // total, so most of these say nothing about it anywhere the reader would
    // see.
    // The two marks that share a row with the maintainer's avatar are cropped
    // to their own artwork rather than left floating in a 24 unit box. The
    // avatar is an image and fills its element edge to edge; a tag drawn from
    // x=3 to x=21 does not, so its ink began 2.05px right of the avatar
    // directly above it and measured 12.3px wide against the avatar's 16.41.
    // The boxes had always agreed; it was the drawings inside them that did
    // not line up. Each viewBox below is the glyph's painted extent, geometry
    // plus the one unit the 2px stroke adds on each side, squared so nothing
    // stretches, and taken from getBBox() rather than worked out by hand.
    //
    // Several of these glyphs are also not centered in their own viewBox: a tag's ink
    // runs y=3 to y=20 and a docker whale's y=5 to y=20, so their centers land
    // at 11.5 and 12.5 against a box whose center is 12. Box-centering the
    // element then still leaves the drawing half a unit off, which measured
    // 0.69px high on the category line beside its text. The correction is the
    // viewBox's own min-y rather than edits to the path data, since it moves
    // the whole drawing by an exact amount and cannot introduce an arithmetic
    // slip across a dozen coordinates. Verified with getBBox() afterwards:
    // every icon's ink center reads 12.
    // The footer's star and download figures used to be literal text glyphs
    // (a ★ and a ⤓), which render at the font's own size and sit on the text
    // baseline, so they could never match the two fixed 12px SVG date icons
    // above. Built the same way, and carrying the same asga-ficon class, so
    // all four footer icons are one size and one shape.
    var STAR_ICON = '<svg class="asga-ficon" viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z"/></svg>';
    var DL_ICON = '<svg class="asga-ficon" viewBox="0 -0.5 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/></svg>';
    // The card header used to spell "Docker" or "Plugin" out as a text pill on
    // its own line; these two replace it with an icon that shares the name's
    // line instead, so the header buys that line back. Carries asga-ficon like
    // the four icons above, plus asga-ficon-lg, since it needs to read at 16px
    // here rather than the 12px a footer glyph gets away with beside its text.
    // Docker's own brand blue, which is why it is allowed to sit alongside this
    // card's own palette: it names a real external mark, not a second hue.
    var DOCKER_ICON = '<svg class="asga-ficon asga-ficon-lg asga-kind-docker" viewBox="0 0.5 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="This is a Docker application"><title>This is a Docker application</title><path d="M4 12h17a1 1 0 0 1 1 1 7 7 0 0 1-7 7H9a7 7 0 0 1-7-7v-1z"/><path d="M6 12V9h3v3M10 12V9h3v3M14 12V9h3v3M10 8V5h3v3"/></svg>';
    // Violet, and deliberately not the #ff8c2f accent: the accent means
    // interactive everywhere else on this card, and this icon states a fact
    // about the app rather than offering to do anything.
    var PLUGIN_ICON = '<svg class="asga-ficon asga-ficon-lg asga-kind-plugin" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="This is a plugin application"><title>This is a plugin application</title><path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-6 6 6 6 0 0 1-6-6V8z"/><path d="M12 17v5"/></svg>';
    // The maintainer's own picture goes beside their name; this stands in for
    // the 511 of CA's 1182 maintainers who have published none.
    var PERSON_ICON  = '<svg class="asga-bicon asga-bicon-line" viewBox="3.3 3.6 17.4 17.4" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="3.4"/><path d="M5 20a7 7 0 0 1 14 0"/></svg>';
    // A tag rather than the folder Project wears: the two sit on the same card
    // and a category is a label attached to the app, not a place its files live.
    var TAG_ICON     = '<svg class="asga-bicon asga-bicon-line" viewBox="2 1.5 20 20" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12.5V5a2 2 0 0 1 2-2h7.5L21 11.5 12.5 20z"/><circle cx="7.6" cy="7.6" r="1.4"/></svg>';
    // Exclamation-in-a-circle for the About panel's "Report an issue" header
    // button (see makeDrawer's headerAction and ensureAboutPanel below). No
    // asga-ficon class: that class forces its own 12px/16px sizing, and this
    // one needs to stay the 14px it's built at, sitting in the same 28px box
    // the close button uses.
    var ISSUE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 8v5"/><path d="M12 16.5v.01"/></svg>';
    // A circular arrow is the mark every interface uses for "look again",
    // which is what this button does. Deliberately not the download tray the
    // toolbar uses to say "an update is waiting": those are two different
    // statements, one an offer to check and the other news of a result.
    // Built to the same 14px/28px shape as ISSUE_ICON just above, so the two
    // sit as a matched pair in the About panel's header cluster.
    // a box with an arrow leaving it: go to another page
    // Info glyph for the settings header button that swaps the drawer to About and help
    var INFO_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><path d="M12 7.5v.01"/></svg>';
    var OPEN_PAGE_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 4h6v6"/><path d="M20 4l-9 9"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
    var UPDATE_CHECK_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20.5 12a8.5 8.5 0 1 1-2.49-6.01"/><path d="M20.5 4.2v4.8h-4.8"/></svg>';
    // /issues/new/choose rather than /issues/new, so GitHub offers this
    // repo's own issue templates instead of a blank form. No query string:
    // nothing about the server this loads on (version, hostname, IP) belongs
    // riding along in a link a user clicks from their own box.
    var ISSUE_URL = 'https://github.com/ghzgod/unraid-modern-appstore/issues/new/choose';
    // Three tiers, top to bottom. The two name orders are global, belonging to
    // neither data source, so they carry no group heading and sit above every
    // section. Everything else is grouped by the source its numbers actually
    // come from (Unraid's own feed, or GitHub), and that source is named once,
    // in the heading, so no label underneath repeats it.
    var SORT_OPTS = [
      { g: '', v: 'name_asc',  label: 'Name (A-Z)', cmp: function (a, b) { return a.sn < b.sn ? -1 : a.sn > b.sn ? 1 : 0; } },
      { g: '', v: 'name_desc', label: 'Name (Z-A)', cmp: function (a, b) { return a.sn < b.sn ? 1 : a.sn > b.sn ? -1 : 0; } },
      { g: 'Unraid', m: 'un', v: 'downloads', label: 'Most Downloaded', cmp: numDesc('dl') },
      { g: 'Unraid', m: 'un', v: 'new',       label: 'Recently Added',  cmp: numDesc('fs') },
      { g: 'Unraid', m: 'un', v: 'updated',   label: 'Recently Updated', cmp: numDesc('lu'), hint: 'Latest app update first; apps with no update date in the feed sort last' },
      // These four mirror Community Applications' own homepage sections
      // (appOfDay() and mySort() in its include/exec.php and include/helpers.php),
      // so the numbers behind them come straight from CA's own feed, never from
      // GitHub. The thresholds each one filters on are CA's own, and since this
      // menu is the only place they show up, they are spelled out in the hints.
      { g: 'Unraid', m: 'un', v: 'spotlight',   label: 'Spotlight',            cmp: numDesc('rd'), filter: hasSpotlight,             hint: 'Apps recommended by the Unraid team, most recently featured first' },
      { g: 'Unraid', m: 'un', v: 'trending',    label: 'Trending',         cmp: numDesc('td'), filter: caTrend('td', 3, 10000, false),  hint: 'Up and coming apps: the biggest week-on-week jump in install rate, over apps with 3+ weeks of data and 10,000+ installs' },
      { g: 'Unraid', m: 'un', v: 'newinstalls', label: 'New Installs',     cmp: numDesc('dt'), filter: caTrend('dt', 6, 100000, true),  hint: 'The highest percentage of new installs this week, over apps with 6+ weeks of data and 100,000+ installs' },
      { g: 'Unraid', m: 'un', v: 'popplugins',  label: 'Popular Plugins', cmp: numDesc('dl'), filter: isCountedPlugin,          hint: 'Plugins only, ranked by Unraid downloads; plugins with no download count are left out' },
      { g: 'GitHub', m: 'gh', v: 'ghstars', label: 'Most Stars',              cmp: numDesc('s') },
      { g: 'GitHub', m: 'gh', v: 'ght1',    label: 'Daily Stars',        cmp: numDesc('t1'),   filter: hasTrend('t1'),   hint: 'Most stars added in the past 24 hours, whatever the size of the repo' },
      { g: 'GitHub', m: 'gh', v: 'ght7',    label: 'Weekly Stars',    cmp: numDesc('t7'),   filter: hasTrend('t7'),   hint: 'Most stars added in the past 7 days, whatever the size of the repo' },
      { g: 'GitHub', m: 'gh', v: 'ght30',   label: 'Monthly Stars',   cmp: numDesc('t30'),  filter: hasTrend('t30'),  hint: 'Most stars added in the past 30 days, whatever the size of the repo' },
      { g: 'GitHub', m: 'gh', v: 'ght365',  label: 'Yearly Stars',    cmp: numDesc('t365'), filter: hasTrend('t365'), hint: 'Most stars added in the past year, whatever the size of the repo' },
      { g: 'GitHub', m: 'gh', v: 'ghp1',    label: 'Daily Growth',      cmp: pctDesc('t1'),   filter: hasPct('t1'),   hint: 'Biggest growth in the past 24 hours measured against the stars a repo already had, so a small project can beat a large one' },
      { g: 'GitHub', m: 'gh', v: 'ghp7',    label: 'Weekly Growth',  cmp: pctDesc('t7'),   filter: hasPct('t7'),   hint: 'Biggest growth in the past 7 days measured against the stars a repo already had, so a small project can beat a large one' },
      { g: 'GitHub', m: 'gh', v: 'ghp30',   label: 'Monthly Growth', cmp: pctDesc('t30'),  filter: hasPct('t30'),  hint: 'Biggest growth in the past 30 days measured against the stars a repo already had, so a small project can beat a large one' },
      { g: 'GitHub', m: 'gh', v: 'ghp365',  label: 'Yearly Growth',  cmp: pctDesc('t365'), filter: hasPct('t365'), hint: 'Biggest growth in the past year measured against the stars a repo already had, so a small project can beat a large one' },
      { g: 'GitHub', m: 'gh', v: 'ghpall',  label: 'Total Growth',   cmp: rateDesc,        filter: hasRate,        hint: 'Lifetime growth rate: stars per year since the repo was created' },
      { g: 'GitHub', m: 'gh', v: 'ghrise',  label: 'Rising', cmp: riseDesc, filter: hasRise, hint: 'Repos gaining stars faster in the past 7 days than their own pace over the 23 days before, so a project speeding up now outranks a large one coasting on size. Needs at least 50 stars in the past 7 days' }
    ];
    function optFor(v) { for (var i = 0; i < SORT_OPTS.length; i++) if (SORT_OPTS[i].v === v) return SORT_OPTS[i]; return SORT_OPTS[0]; }
    // numeric descending; null/undefined sinks to the bottom
    function numDesc(k) { return function (a, b) { var x = a[k], y = b[k]; if (x == null) x = -Infinity; if (y == null) y = -Infinity; return y - x; }; }
    // relative growth: window delta / stars at window start, 10-star floor so
    // tiny repos (2->4 = +100%) don't dominate. Mirrors the old server logic.
    function pct(a, k) { var d = a[k]; if (d == null || a.s == null) return -Infinity; var base = a.s - d; if (base < 10) return -Infinity; return d / base; }
    function pctDesc(k) { return function (a, b) { return pct(b, k) - pct(a, k); }; }
    // Acceleration: the last 7 days' daily pace over the pace of the 23 days
    // before it. The prior pace is floored at 1 star/day, since a repo with no
    // earlier gain would otherwise divide by zero and every newcomer would tie
    // at infinity.
    function rise(a) {
      if (a.t7 == null || a.t30 == null || a.t7 < 50) return -Infinity;
      var prior = Math.max(0, a.t30 - a.t7) / 23;
      return (a.t7 / 7) / Math.max(1, prior);
    }
    function riseDesc(a, b) { return rise(b) - rise(a); }
    // All-time rate: total stars over the repo's age in years. A repo has zero
    // stars at birth, so the percentage form used by the other windows would
    // divide by zero; the lifetime average is the meaningful all-time ranking.
    // The 3-month age floor stops a repo published last week from posting an
    // extrapolated rate in the tens of thousands.
    var YEAR_MS = 365.25 * 24 * 3600 * 1000;
    function rate(a) {
      if (a.s == null || a.s < 10 || !a.ca) return -Infinity;
      var yrs = (Date.now() - a.ca * 1000) / YEAR_MS;
      return a.s / Math.max(0.25, yrs);
    }
    function rateDesc(a, b) { return rate(b) - rate(a); }
    // trending filters: only apps that actually gained stars in the window
    function hasTrend(k) { return function (a) { return a[k] != null && a[k] > 0; }; }
    function hasPct(k) { return function (a) { return pct(a, k) > 0; }; }
    function hasRise(a) { return rise(a) > 1; }
    function hasRate(a) { return rate(a) > 0; }
    // Spotlight: CA's RecommendedDate, 0 meaning the app was never recommended
    function hasSpotlight(a) { return a.rd > 0; }
    // ich777/steamcmd backs dozens of unrelated game-server apps under one
    // shared image, so without this exclusion both trending sorts would fill
    // up with near-identical numbers instead of reading as "what's hot".
    function isSharedSteamImage(a) { return (a.ri || '').indexOf('ich777/steamcmd') === 0; }
    // Shared by Trending and New Installs: both need a run of weekly
    // samples and a download floor before a trending number means anything,
    // and both skip the shared SteamCMD image for the reason above. key is the
    // field each list actually ranks by, and it has to be present: the feed
    // carries a trending figure for 41 apps that have no trendDelta yet, and
    // without this they would pass the filter only to sink to the bottom of the
    // list, padding the count with apps that hold no position in it. nonZero is
    // set for New Installs, since CA defines that list as apps still actually
    // gaining installs, not merely ones it happens to have a reading for.
    function caTrend(key, minSamples, minDownloads, nonZero) {
      return function (a) {
        if (a.tc == null || a.tc < minSamples) return false;
        if (!(a.dl > minDownloads)) return false;
        if (a[key] == null) return false;
        if (nonZero && a[key] === 0) return false;
        return !isSharedSteamImage(a);
      };
    }
    // Popular Plugins: plugins only, and only ones the feed has a real
    // download count for
    function isCountedPlugin(a) { return a.ty === 'plugin' && a.dl > 0; }

    function fmt(n) {
      if (n == null) return '';
      var x = Math.abs(n);
      if (x >= 1e9) return (n / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
      if (x >= 1e6) return (n / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
      if (x >= 1e3) return (n / 1e3).toFixed(x >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'k';
      return '' + n;
    }

    // ---- what to put behind an icon ----
    //
    // Roughly a fifth of the catalog's icons are dark artwork drawn for a light
    // page, and this addon's icon tile is a near-black plate, so those arrived
    // invisible: dark ink on a plate of the same brightness is a blank square.
    // The plate answers the icon rather than the theme, so a bright icon keeps
    // the quiet tile it already had and only a dark one gets a light plate.
    //
    // The measuring cannot happen here. Most icons are served by ca.unraid.net,
    // which sends no CORS header, so drawing one to a canvas taints it and the
    // pixels cannot be read back; icontone.php reads them server side instead.
    // Every answer is held in localStorage, so a second visit asks for nothing.
    // Each answer now also carries a representative color of the icon, which
    // paintTone hands to the tile's strip.
    var TONE_KEY = 'asga_icontone_v10';
    var TONE_DARK = 78;   // 0-255 mean luminance; below this needs a plate
    var toneMap = {};
    try { toneMap = JSON.parse(localStorage.getItem(TONE_KEY) || '{}') || {}; } catch (e) { toneMap = {}; }
    // Entries stamped -1 by an older build are a stale failure, not a fact
    // about the icon, so they are dropped and the icon is asked about again.
    Object.keys(toneMap).forEach(function (u) { if (toneFailed(toneMap[u])) delete toneMap[u]; });
    // the catalog runs to four and a half thousand icons and localStorage to a
    // few megabytes, so the map starts over rather than growing without end
    if (Object.keys(toneMap).length > 2500) toneMap = {};
    var tonePending = {};
    var toneBusy = {};   // asked, not answered yet: url -> the images waiting on it
    var toneTimer = null;
    function paintTone(img, val) {
      if (val == null || val === -1) return;
      // a themed card's icon is fitted and colored by its own code
      if (img.dataset && img.dataset.ctIcon === '1') { ctPaintTone(img, val); return; }
      var lum = Array.isArray(val) ? val[0] : val;
      var col = Array.isArray(val) ? val[1] : '';
      if (Array.isArray(val)) fitIconInk(img, val[2]);
      if (lum >= 0) img.dataset.tone = (lum < TONE_DARK) ? 'dark' : 'lit';
      // the strip wears the icon's own color, so the card's top reads as the
      // app rather than as its kind
      var rgb = hexToRgb(col);
      if (rgb) {
        // Written onto the image before anything is looked up through the DOM,
        // because much of the time there is no DOM to look through yet: an icon
        // the browser already holds fires its load in the same tick the element
        // was created, which is before the card has appended it, so closest()
        // finds nothing and the strip keeps the default tint.
        img.dataset.asgaStrip = rgb;
        var tile = img.closest && img.closest('.asga-tile');
        var strip = tile && tile.querySelector('.asga-tile-strip');
        if (strip) strip.style.setProperty('--asga-strip-rgb', rgb);
      }
    }
    function hexToRgb(col) {
      if (!col || !/^[0-9a-f]{6}$/i.test(col)) return '';
      return parseInt(col.slice(0, 2), 16) + ', ' + parseInt(col.slice(2, 4), 16) + ', ' + parseInt(col.slice(4, 6), 16);
    }
    // The strip's color, asked for by icon URL rather than waited for on the
    // picture. Tones are keyed by that URL and most of them are already in
    // storage by the time a card is built, so the answer is usually there for
    // the asking, and asking is what keeps a strip from depending on when its
    // icon loads. Icons are lazy: below the fold one does not load until it is
    // scrolled to, so a strip that waited for the load event stayed gray for
    // every card the reader had not reached yet, and a card whose icon was
    // cached could be painted before it had a strip to paint. Both are the same
    // dependency, and this removes it.
    function toneRgb(url) {
      var rec = url ? toneMap[url] : undefined;
      return hexToRgb(Array.isArray(rec) ? rec[1] : '');
    }
    function stripFromIcon(icon, strip) {
      if (!icon || !strip) return;
      var rgb = (icon.dataset && icon.dataset.asgaStrip) || toneRgb(icon.getAttribute && icon.getAttribute('src'));
      if (rgb) strip.style.setProperty('--asga-strip-rgb', rgb);
    }
    // How much of the plate the artwork is given, and how far a small mark
    // may be enlarged to get there. The pad is a fraction of the plate rather
    // than a pixel count, so an icon keeps the same proportions at every card
    // width. The cap exists because a mark drawn 40px across inside a 512px
    // canvas goes soft long before it fills a tile, and a soft icon is worse
    // than a small one.
    var ICON_INK_PAD = 0.05;
    var ICON_INK_MAX = 2.4;
    // Scale and center an icon on the artwork icontone.php found inside it,
    // rather than on the canvas it was saved with. Two icons that differ only
    // in how much empty margin their author baked in then land on the card at
    // the same size, with the same gap to the plate's edge.
    //
    // Everything here is in fractions of the plate's side, and the transform
    // is written in percentages and a scale factor, so it survives a change of
    // card width without being recomputed. The plate itself is drawn on the
    // wrapper rather than on this image, because scaling the image scales
    // whatever is painted behind it too.
    function fitIconInk(img, box) {
      if (!img || !img.dataset || img.dataset.asgaCardIcon !== '1') return;
      // 'svg' means icontone.php could not rasterize this one and is asking
      // the browser, which draws it anyway, to measure it instead.
      if (box === 'svg') { measureSvgInk(img); return; }
      if (!Array.isArray(box) || box.length !== 4) return;
      var nw = img.naturalWidth, nh = img.naturalHeight;
      if (!nw || !nh) return;
      applyInk(img, box, nw, nh);
    }
    function applyInk(img, box, nw, nh) {
      // where object-fit: contain lands an image of this shape inside the
      // square plate, in fractions of the plate's side
      var dw = nw >= nh ? 1 : nw / nh;
      var dh = nh >= nw ? 1 : nh / nw;
      var ox = (1 - dw) / 2, oy = (1 - dh) / 2;
      var x0 = ox + (box[0] / 1000) * dw, x1 = ox + (box[2] / 1000) * dw;
      var y0 = oy + (box[1] / 1000) * dh, y1 = oy + (box[3] / 1000) * dh;
      var iw = x1 - x0, ih = y1 - y0;
      if (!(iw > 0.02) || !(ih > 0.02)) return;
      var room = 1 - 2 * ICON_INK_PAD;
      var s = Math.min(room / iw, room / ih, ICON_INK_MAX);
      var tx = -s * ((x0 + x1) / 2 - 0.5) * 100;
      var ty = -s * ((y0 + y1) / 2 - 0.5) * 100;
      img.classList.add('asga-icon-fit');
      img.style.transform = 'translate(' + tx.toFixed(2) + '%, ' + ty.toFixed(2) + '%) scale(' + s.toFixed(3) + ')';
    }
    // An SVG icon, drawn into a canvas of our own and read back for the same
    // artwork box icontone.php works out for every other kind. It has to come
    // through this server's own address to be readable: the maintainers' hosts
    // and ca.unraid.net send no CORS header, and an image from either taints
    // the canvas it is drawn on. icontone.php's ?svg= passthrough is what makes
    // it same-origin.
    //
    // The answer is written back into the tone record, so it is measured once
    // per icon per browser and read from storage after that.
    var svgInkAsked = {};
    function measureSvgInk(img) {
      var url = img.currentSrc || img.src || '';
      if (!url || svgInkAsked[url]) return;
      svgInkAsked[url] = 1;
      var probe = new Image();
      probe.onload = function () {
        var box = null, aw = probe.naturalWidth || 0, ah = probe.naturalHeight || 0;
        // A viewBox-only SVG reports no intrinsic size, and a canvas draw of
        // one is empty unless it is given a concrete one. Anything that does
        // report a size is drawn at its own shape, because that is the shape
        // object-fit: contain will letterbox on the card, and a box measured
        // out of a squashed drawing would not describe it.
        if (!aw || !ah) { aw = ah = 96; }
        var side = Math.max(aw, ah);
        var cw = Math.max(8, Math.round(aw * 96 / side));
        var ch = Math.max(8, Math.round(ah * 96 / side));
        try {
          var cv = document.createElement('canvas');
          cv.width = cw; cv.height = ch;
          var cx = cv.getContext('2d');
          cx.clearRect(0, 0, cw, ch);
          cx.drawImage(probe, 0, 0, cw, ch);
          var d = cx.getImageData(0, 0, cw, ch).data;
          var x0 = cw, y0 = ch, x1 = -1, y1 = -1, ink = 0;
          for (var y = 0; y < ch; y++) {
            for (var x = 0; x < cw; x++) {
              if (d[(y * cw + x) * 4 + 3] < 48) continue;
              ink++;
              if (x < x0) x0 = x;
              if (x > x1) x1 = x;
              if (y < y0) y0 = y;
              if (y > y1) y1 = y;
            }
          }
          if (x1 >= x0 && y1 >= y0 && ink > cw * ch * 0.003) {
            box = [Math.round(x0 * 1000 / cw), Math.round(y0 * 1000 / ch),
                   Math.round((x1 + 1) * 1000 / cw), Math.round((y1 + 1) * 1000 / ch)];
          }
        } catch (e) { box = null; }
        if (!box) return;
        rememberInk(url, box);
        applyInkByUrl(url, box);
      };
      probe.onerror = function () {};
      probe.src = PREFIX + 'icontone.php?svg=' + encodeURIComponent(url);
    }
    // Applied to whichever cards are showing this icon now, rather than to the
    // element that asked. Measuring an SVG takes a round trip, and a render in
    // the meantime replaces every tile, so the element that started this is
    // often no longer the one on screen.
    function applyInkByUrl(url, box) {
      var live = document.querySelectorAll('#asga-grid .asga-tile-icon img');
      for (var i = 0; i < live.length; i++) {
        var im = live[i];
        if ((im.currentSrc || im.src) === url) applyInk(im, box, im.naturalWidth || 1, im.naturalHeight || 1);
      }
    }
    // Fold a measured box into the icon's tone record so the next page load
    // reads it from storage instead of drawing the picture again.
    function rememberInk(url, box) {
      var rec = toneMap[url];
      if (!Array.isArray(rec)) return;
      rec[2] = box;
      try { localStorage.setItem(TONE_KEY, JSON.stringify(keepableTones())); } catch (e) {}
    }
    // Bound on load rather than on creation, because a card swaps in the
    // maintainer's GitHub avatar when a template's own icon 404s and the tone
    // has to describe whichever picture actually arrived.
    function watchTone(img) {
      if (!img || img.__asgaTone) return;
      img.__asgaTone = true;
      if (img.complete && img.naturalWidth) queueTone(img);
      else img.addEventListener('load', function () { queueTone(this); });
    }
    function queueTone(img) {
      var url = img.currentSrc || img.src || '';
      if (!url || url.indexOf('data:') === 0) return;
      if (toneMap[url] !== undefined) { paintTone(img, toneMap[url]); return; }
      if (toneBusy[url]) { toneBusy[url].push(img); return; }
      (tonePending[url] = tonePending[url] || []).push(img);
      if (!toneTimer) toneTimer = setTimeout(flushTone, 200);
    }
    // A -1 answer means the server could not fetch or read the icon just
    // then. It is held so the tile is not asked about on every render, asked
    // again after 5 and then 20 seconds (retryTone), and never written to
    // storage: one bad batch used to gray every strip in it for good.
    function keepableTones() {
      var out = {};
      Object.keys(toneMap).forEach(function (u) { if (toneMap[u] !== -1) out[u] = toneMap[u]; });
      return out;
    }
    // icontone.php answers a failed icon with a record of its own, [-1, '', ...],
    // and leaves out a URL the catalog does not name. Read as a real answer,
    // the first was stored and kept that card gray across reloads.
    function toneFailed(rec) {
      return rec === undefined || rec === null || rec === -1 || (Array.isArray(rec) && rec[0] === -1 && !rec[1]);
    }
    var toneTries = {};
    function retryTone(urls) {
      [5000, 20000].forEach(function (wait, i) {
        var again = urls.filter(function (u) { return toneMap[u] === -1 && (toneTries[u] || 0) === i; });
        if (!again.length) return;
        again.forEach(function (u) { toneTries[u] = i + 1; });
        setTimeout(function () {
          var ask = {};
          again.forEach(function (u) { if (toneMap[u] === -1) { delete toneMap[u]; ask[u] = 1; } });
          var live = document.querySelectorAll('.asga-tile img');
          for (var k = 0; k < live.length; k++) if (ask[live[k].currentSrc || live[k].src]) queueTone(live[k]);
        }, wait);
      });
    }
    // Two passes. The first asks only for what the server already has stored,
    // which it answers at once. Icons it has never measured must be downloaded
    // first, and one slow host used to hold back the color of every card in
    // the batch, so those are asked for after, a few at a time.
    var TONE_BATCH = 80, TONE_NEW = 12;
    function askTone(urls, storedOnly) {
      // form-encoded with the csrf token riding along, because the webGui
      // answers a token-less POST with an empty 200 rather than an error
      var q = new URLSearchParams();
      q.set('u', JSON.stringify(urls));
      if (storedOnly) q.set('c', '1');
      return bgFetch(PREFIX + 'icontone.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        credentials: 'same-origin',
        body: csrfBody(q)
      }, null, true);
    }
    function flushTone() {
      toneTimer = null;
      var batch = Object.keys(tonePending).slice(0, TONE_BATCH);
      if (!batch.length) return;
      batch.forEach(function (u) { toneBusy[u] = tonePending[u]; delete tonePending[u]; });
      askTone(batch, true).then(function (j) {
        var isNew = function (u) { return !j || j[u] === undefined; };
        settleTone(batch.filter(function (u) { return !isNew(u); }), j);
        var rest = batch.filter(isNew);
        for (var i = 0; i < rest.length; i += TONE_NEW) askNewTones(rest.slice(i, i + TONE_NEW));
      });
      if (Object.keys(tonePending).length) toneTimer = setTimeout(flushTone, 200);
    }
    function askNewTones(urls) {
      askTone(urls, false).then(function (j) { settleTone(urls, j); });
    }
    // Each answer is -1 on failure, or the [luminance, color, artwork box]
    // record, both handled by paintTone. The -1 answers stay in toneMap for
    // this page load only and are left out of what goes to storage.
    function settleTone(urls, j) {
      if (!urls.length) return;
      urls.forEach(function (u) {
        var rec = (j && !toneFailed(j[u])) ? j[u] : -1;
        var imgs = toneBusy[u] || [];
        delete toneBusy[u];
        toneMap[u] = rec;
        imgs.forEach(function (im) { paintTone(im, rec); });
      });
      try { localStorage.setItem(TONE_KEY, JSON.stringify(keepableTones())); } catch (e) {}
      retryTone(urls);
    }

    // Both settings.php and applist.php send cardsPerRow the same way, so
    // this is the one place that turns whatever they sent into a number the
    // grid can trust: an out-of-range or missing value falls back to dflt
    // rather than handing fitColumns() something it has to re-validate.
    // 20 covers a 5120px super-ultrawide at the smallest readable card; the
    // settings menu only lists the counts the current window can show.
    var MAX_COLS = 20;
    function colsOr(v, dflt) {
      var n = parseInt(v, 10);
      return (n >= 2 && n <= MAX_COLS) ? n : dflt;
    }
    // Until a full year of snapshots exists the year sorts rank by the gain
    // since this install began recording, so they say so, with the date.
    function relabelYearSorts() {
      if (!(historyDays > 0 && historyDays < 365)) return;
      // Label stays "past year"; only the tooltip says the window is shorter until a year is recorded.
      var note = '. Star history starts when the plugin was installed, so this counts from then until a full year is recorded';
      SORT_OPTS.forEach(function (o) {
        if (o.v !== 'ght365' && o.v !== 'ghp365') return;
        if (o.hint.indexOf(note) < 0) o.hint += note;
        var els = document.querySelectorAll('option[value="' + o.v + '"]');
        for (var i = 0; i < els.length; i++) els[i].title = o.hint;
      });
    }
    function loadApps(cb) {
      fetch(PREFIX + 'applist.php?_=' + Date.now())
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          APPS = dedupe((j && j.apps) || []);
          topStars = topPulls = 0;
          APPS.forEach(function (a) { topStars = Math.max(topStars, a.s || 0); topPulls = Math.max(topPulls, a.dl || 0); });
          REP = null;
          if (j && j.historyDays != null) historyDays = j.historyDays;
          relabelYearSorts();
          if (j && j.docker) docker = j.docker;
          // same validity test optFor() already backs the saved-sort read with,
          // so a config value the grid doesn't recognize is silently ignored
          // rather than handed straight to view.sort
          if (j && j.defaultSort && optFor(j.defaultSort).v === j.defaultSort) defaultSort = j.defaultSort;
          if (j) {
            savedCols = colsOr(j.cardsPerRow, 5);
            // a cards-per-row preview in the open drawer is left alone, like the theme's
            if (!(settingsPanel && openDrawerNow === settingsPanel)) cardsPerRow = savedCols;
            ctSaved(j);
            hideIncompatible = !!j.hideIncompatible;
            hideLangs = new Set(j.hideLanguages || []);
            langMode = j.langMode === 'only' ? 'only' : 'hide';
            fitColumns();
          }
          if (j) { stamps.feed = j.feedAt || 0; stamps.scan = j.scanAt || 0; updateStamp(); }
          // no answer at all counts as not ready, so a failed request retries
          // rather than freezing the grid on an empty catalog
          feedReady = !!j && j.feedReady !== false;
          cb && cb();
        })
        .catch(function () { APPS = APPS || []; feedReady = false; cb && cb(); });
    }
    // Poll until CA has written its catalog, then paint. Only the wait is new;
    // the grid renders from the same endpoint either way.
    function waitForFeed() {
      if (feedReady || feedWaits >= FEED_MAX_WAITS) return;
      feedWaits++;
      setTimeout(function () { loadApps(function () { render(true); waitForFeed(); }); }, FEED_POLL_MS);
    }
    // CA checks its feed on every Apps visit and, when the feed has moved,
    // downloads it again and rewrites its catalog, usually seconds after this
    // grid has painted from the copy already on disk. Without this the new
    // apps only showed on the next visit. Watches the catalog file's time for
    // two minutes after load and reloads the grid once when it changes; CA
    // deletes the file while it downloads, so a 0 means "still downloading".
    var FEED_WATCH_MS = 3000, FEED_WATCH_MAX = 40;
    function watchFeedSync(n) {
      n = n || 0;
      if (n >= FEED_WATCH_MAX || !stamps.feed) return;
      setTimeout(function () {
        fetch(PREFIX + 'applist.php?stamp=1&_=' + Date.now())
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) {
            var at = (j && j.feedAt) || 0;
            if (at && at !== stamps.feed) loadApps(function () { render(true); });
            else watchFeedSync(n + 1);
          })
          .catch(function () { watchFeedSync(n + 1); });
      }, FEED_WATCH_MS);
    }
    // The feed carries the same app under multiple templates (e.g. a repo and a
    // mirror), so the grid showed duplicates. Collapse by name+author, keeping
    // the richer record (has an icon, then the longer description).
    function dedupe(apps) {
      var by = {}, order = [];
      apps.forEach(function (a) {
        var key = (a.n || '').toLowerCase().trim() + '|' + (a.au || '').toLowerCase().trim();
        if (!by[key]) { by[key] = a; order.push(key); return; }
        var cur = by[key];
        var better = (!!a.ic && !cur.ic) || ((!!a.ic === !!cur.ic) && (a.de || '').length > (cur.de || '').length);
        if (better) by[key] = a;
      });
      return order.map(function (k) { return by[k]; });
    }

    // ---- sort persistence: remember the last sort, but reset to the
    // configured default if it has been more than 20 minutes since the Apps
    // page was last opened. Guarded to run once: loadApps() (which this relies
    // on for defaultSort) refires from waitForFeed(), a completed page scan and
    // pollProgress(), and running this again on any of those would yank the
    // sort out from under someone already mid-browse. ----
    // Read once, before initSort() and saveSort() overwrite it: the top-up
    // window in scanVisible() depends on how long the user was away.
    var lastVisitMs = 0;
    try { lastVisitMs = parseInt(localStorage.getItem('asga_visit_ts') || '0', 10) || 0; } catch (e) {}
    function initSort() {
      if (sortInited) return;
      sortInited = true;
      try {
        var ts = parseInt(localStorage.getItem('asga_visit_ts') || '0', 10);
        var saved = localStorage.getItem('asga_sort');
        if (saved && optFor(saved).v === saved && (Date.now() - ts) < 20 * 60 * 1000) view.sort = saved;
        else view.sort = defaultSort;
        localStorage.setItem('asga_visit_ts', '' + Date.now());
      } catch (e) {}
    }
    function saveSort() { try { localStorage.setItem('asga_sort', view.sort); localStorage.setItem('asga_visit_ts', '' + Date.now()); } catch (e) {} }

    // ---- filtering + sorting ----
    function catMatch(a, cat) {
      if (!cat) return true;
      // Matched against cf, CA's raw category list, and never against the ct we
      // print on the tile. ct has had its colons stripped and everything after
      // its first category thrown away, so it cannot match a menu key like
      // "Network:" or "Network:Management" - the key always carries a colon and
      // ct never does, so every category click filtered the grid to nothing.
      // Against cf this substring test is CA's own /category/i filter, down to
      // a parent like "MediaApp:" picking up every "MediaApp:Video" app. ct
      // stays as the fallback so a cached payload from before cf existed
      // degrades to the old behavior instead of matching nothing at all.
      var c = (a.cf || a.ct || '').toLowerCase();
      cat = cat.toLowerCase();
      return c === cat || c.indexOf(cat) >= 0;
    }
    // Community Applications matches a query against a wide set of fields: the
    // app's name, its author and repository, its categories, its FULL
    // description, and the hidden ExtraSearchTerms many templates carry. This
    // grid matched the name, category and repository alone, so a word like
    // "emulator" came back empty here while CA found dozens of apps that only
    // carry it mid-blurb. applist.php hands us that unshown text as sx. The
    // haystack is joined once per app and kept on the record.
    function haystack(a) {
      if (a.__hay === undefined) {
        a.__hay = [a.n, a.sn, a.au, a.rp, a.ri, a.ct, a.de, a.sx].join(' ').toLowerCase();
      }
      return a.__hay;
    }
    // CA's filterMatch(): every word of the query has to turn up somewhere, but
    // any field will do, so "linuxserver plex" can match on two of them.
    function qMatch(a, words) {
      var h = haystack(a);
      for (var i = 0; i < words.length; i++) if (h.indexOf(words[i]) < 0) return false;
      return true;
    }
    // CA lists apps whose name matches above ones that only mention the word in
    // their blurb, and so does this: a search for "plex" should not bury Plex
    // under everything that talks about it. The chosen sort still orders within
    // each of the two groups.
    // A name as the reader would type it: lower case, with dashes, dots and
    // underscores read as spaces ("unraid-modern_appstore" = "unraid modern appstore")
    function normName(v) { return String(v || '').toLowerCase().replace(/[-_.]+/g, ' ').replace(/\s+/g, ' ').trim(); }
    function nameMatch(a, words) {
      var h = ((a.n || '') + ' ' + (a.sn || '') + ' ' + (a.au || '') + ' ' + (a.rp || '')).toLowerCase();
      for (var i = 0; i < words.length; i++) if (h.indexOf(words[i]) < 0) return false;
      return true;
    }
    // A maintainer filter used to live only in view.special/view.repo, a mode
    // with nothing typed into the search box and so nothing to clear: clicking
    // Show All Apps left the reader stuck on one maintainer with no way back.
    // maintainer:NAME is that same filter spelled out as a qualifier the
    // reader can see sitting in the field and delete. Everything that is not
    // the qualifier stays free text, so "maintainer:atribe plex" still narrows
    // within that maintainer. The quoted form exists because a maintainer's
    // display name can carry a space, such as "Dusty Roberts".
    var MAINT_RE = /(^|\s)maintainer:(?:"([^"]*)"|(\S+))/i;
    function parseQuery(q) {
      var raw = String(q || '');
      var m = MAINT_RE.exec(raw);
      var who = '';
      if (m) {
        who = (m[2] !== undefined ? m[2] : m[3]) || '';
        raw = raw.replace(m[0], ' ');
      }
      return {
        maintainer: who.trim(),
        words: raw.trim().toLowerCase().split(/\s+/).filter(Boolean)
      };
    }
    // The other half of parseQuery, building the token wireRepoClick drops
    // into the search box. Quoted only when the name actually needs it, since
    // maintainer:atribe reads better than maintainer:"atribe" for the common
    // single-word case, and a stray quote in a maintainer's own name would
    // otherwise break the qualifier's own parsing.
    function maintainerToken(name) {
      var n = String(name || '').replace(/"/g, '').trim();
      if (!n) return '';
      return /[\s:]/.test(n) ? 'maintainer:"' + n + '"' : 'maintainer:' + n;
    }
    // The query as the words the filters actually test, shared by the list and
    // by the cards so the two can never disagree about what matched. Reads
    // through parseQuery now, so a maintainer qualifier is never handed to the
    // highlighter or the name-first ordering as though it were a word the
    // reader typed to search for.
    function searchWords() {
      return parseQuery(view.q).words;
    }
    // Which language an app's name and description look to be written in, or ''
    // when it reads as English or cannot be told. It reads only the card's own
    // text, so an app with an English blurb and a foreign interface is not
    // caught, and a short or mixed blurb errs on the side of staying visible.
    //
    // Writing systems are decided by their characters: three or more of them
    // are enough, and Japanese is told from Chinese by its kana. Latin-script
    // languages have no such tell, so they are decided by how much of the text
    // is that language's most common function words, and only when it clearly
    // outweighs English, so a mostly English blurb with one foreign phrase in
    // it stays English.
    var LANG_SCRIPTS = [
      ['ko', /[\uac00-\ud7af]/g, 3],
      ['ru', /[\u0400-\u04ff]/g, 1],
      ['ar', /[\u0600-\u06ff]/g, 1],
      ['el', /[\u0370-\u03ff]/g, 1],
      ['bn', /[\u0980-\u09ff]/g, 1]
    ];
    // Words that are common in one language and rare in English. A word two
    // languages share (de, la, en) counts for both; the language with the most
    // hits wins, so the rarer words in each list are what settle a close call.
    // One-letter words (y, e, i, w, z, o, u) are left out: initials, "e.g."
    // and list markup produce them in plain English text.
    var LANG_WORDS = {
      de: 'und der die das nicht mit ist f\u00fcr ein eine auf zu den von sie auch oder wird sich dem im werden kann \u00fcber bei aus',
      fr: 'et le la les des une pour dans est pas avec sur que qui du au sont vous nous votre de un par ce ou aux leur',
      es: 'el la los las una para con por que del es en se su como m\u00e1s pero sus este de al lo esta muy tu tus desde sin hay',
      pt: 'n\u00e3o para com uma os das dos que em \u00e9 do da no na ao mais como seu sua de um por voc\u00ea',
      it: 'il lo gli per con una che di del della non \u00e8 sono pi\u00f9 anche come questo un da nel alla delle',
      nl: 'het een van voor met niet zijn deze maar ook naar wordt dat de en te je jouw kunt',
      ca: 'els les amb per una del dels \u00e9s m\u00e9s aquest aquesta pel seu seva tamb\u00e9 per\u00f2 com que la el de',
      cs: 'je se na pro \u017ee jako nebo kter\u00e9 kter\u00fd kter\u00e1 jsou tak\u00e9 p\u0159i po od ze ve b\u00fdt v\u00e1m',
      pl: 'si\u0119 jest nie \u017ce dla oraz jak lub przez od po s\u0105 kt\u00f3ry kt\u00f3ra kt\u00f3re na',
      hr: 'je na za se da od su koji koja koje kao ili sa \u0161to ovo sve te',
      hu: 'az \u00e9s hogy nem egy meg van mint vagy csak ez fel m\u00e1r ki szerint amely sz\u00e1m\u00e1ra',
      ro: '\u0219i de la \u00een cu pe din care pentru este un sunt mai sau al ce fi prin acest',
      lv: 'un ir ar uz par kas lai tas ar\u012b bet vai k\u0101 j\u016bsu \u0161is pie',
      sv: 'och att det \u00e4r en som p\u00e5 f\u00f6r med av till den inte kan har fr\u00e5n eller din ditt ett',
      da: 'og det er til af som p\u00e5 med den ikke kan har fra eller jeres dine du din dit at',
      no: 'og det er til av som p\u00e5 med ikke kan har fra eller \u00e5 deg din ditt du'
    };
    Object.keys(LANG_WORDS).forEach(function (k) { LANG_WORDS[k] = new Set(LANG_WORDS[k].split(' ')); });
    var EN_WORDS = new Set('the and to of a is for with in that this your on it you an as are be or'.split(' '));
    // Latin letters including the accented ones the word lists use (Latin-1
    // and Latin Extended-A, plus the comma-below s and t of Romanian)
    var LATIN_RE = /[A-Za-z\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u017f\u0218-\u021b]/g;
    var WORD_RE = /[a-z\u00df-\u00f6\u00f8-\u00ff\u0100-\u017f\u0219\u021b]+/g;
    function appLang(a) {
      if (a.__lg !== undefined) return a.__lg;
      var lg = '';
      // tags and forum markup ([b], [span style=...]) are not words
      var t = ((a.n || '') + ' ' + (a.de || '')).replace(/<[^>]+>|\[[^\]]*\]/g, ' ');
      // A writing system counts only when it is a real share of the text, not
      // just present: an English blurb with a Chinese name in brackets, or one
      // Arabic word, is still an English app.
      var latin = (t.match(LATIN_RE) || []).length;
      var han = (t.match(/[\u4e00-\u9fff]/g) || []).length;
      var kana = (t.match(/[\u3040-\u30ff]/g) || []).length;
      // a Han, kana or Hangul character says about as much as a short Latin
      // word, so those count triple against the Latin letters around them
      var heavy = function (n, wt) { return n >= 3 && (n * wt) / (n * wt + latin) >= 0.3; };
      if (kana >= 3 && heavy(kana + han, 3)) lg = 'ja';
      else if (!kana && heavy(han, 3)) lg = 'zh';
      else {
        for (var i = 0; i < LANG_SCRIPTS.length && !lg; i++) {
          if (heavy((t.match(LANG_SCRIPTS[i][1]) || []).length, LANG_SCRIPTS[i][2])) lg = LANG_SCRIPTS[i][0];
        }
        // Ukrainian is Cyrillic with four letters Russian lacks (i, yi, ye, ge)
        if (lg === 'ru' && (t.match(/[\u0404\u0406\u0407\u0454\u0456\u0457\u0490\u0491]/g) || []).length >= 2) lg = 'uk';
      }
      if (!lg) {
        var w = t.toLowerCase().match(WORD_RE) || [];
        if (w.length >= 8) {
          var en = 0, best = 0;
          w.forEach(function (x) { if (EN_WORDS.has(x)) en++; });
          Object.keys(LANG_WORDS).forEach(function (k) {
            var n = 0;
            w.forEach(function (x) { if (LANG_WORDS[k].has(x)) n++; });
            if (n >= 3 && n > 2 * en && n / w.length >= 0.12 && n > best) { best = n; lg = k; }
          });
        }
      }
      a.__lg = lg;
      return lg;
    }
    // Hidden by the language setting. Installed Apps is exempt, like the
    // incompatible filter: an app already on the server is shown whatever its
    // blurb is written in. The Unraid language packs are exempt too, since
    // finding those is the point of the Language category.
    function langHidden(a) {
      if (!hideLangs.size || view.special === 'installed') return false;
      if (/(^|[\s,])Language($|[\s,])/.test(a.ct || '')) return false;
      // text no rule recognizes as another language is English
      var lg = appLang(a) || 'en';
      return langMode === 'only' ? !hideLangs.has(lg) : hideLangs.has(lg);
    }
    function currentList() {
      var q = parseQuery(view.q);
      var opt = optFor(view.sort);
      var list = APPS.filter(function (a) {
        if (view.special === 'pinned') { if (!pinnedSet || !pinnedSet.has((a.ri || '') + '&' + (a.pn || ''))) return false; }
        else if (view.special === 'installed') { if (!isInstalled(a)) return false; }
        // The Installed list is exempt: an app already on the server is a
        // fact to show, whatever CA now says about compatibility.
        if (hideIncompatible && a.xc && view.special !== 'installed') return false;
        if (langHidden(a)) return false;
        // Matched against the display author (a.au) exactly, never as a
        // substring: a substring test on a short maintainer name is
        // catastrophic here, a live measurement found "ITI" matching 1,789
        // apps against the 1 that maintainer actually publishes, and "Unraid"
        // matching 835 against 19. Exact, case-insensitive equality against
        // a.au was verified to return the identical set the old repository
        // match did, across all 1,118 maintainers in the catalog, with zero
        // display-name collisions between repositories.
        if (q.maintainer && (a.au || '').trim().toLowerCase() !== q.maintainer.toLowerCase()) return false;
        if (opt.filter && !opt.filter(a)) return false;   // e.g. trending: only movers
        if (!catMatch(a, view.cat)) return false;
        if (q.words.length && !qMatch(a, q.words)) return false;
        return true;
      });
      list.sort(opt.cmp);
      if (q.words.length) {
        // Name closeness first, the chosen sort inside each tier (the sort is
        // stable, so the order just set survives within a tier).
        var phrase = normName(q.words.join(' '));
        var tier = function (a) {
          var n = normName(a.n);
          if (n === phrase) return 0;                       // the exact name
          if (n.indexOf(phrase) === 0) return 1;            // starts with it
          if (n.indexOf(phrase) !== -1) return 2;           // holds the phrase
          var ns = n + ' ' + normName(a.sn);
          if (q.words.every(function (w) { return ns.indexOf(w) !== -1; })) return 3;   // every word in the name
          return nameMatch(a, q.words) ? 4 : 5;            // name plus maintainer or repo, then blurb only
        };
        var ranked = list.map(function (a, i) { return { a: a, t: tier(a), i: i }; });
        ranked.sort(function (x, y) { return x.t - y.t || x.i - y.i; });
        list = ranked.map(function (r) { return r.a; });
      }
      return list;
    }

    // ---- the scrolling box ----
    // CA either lets the page scroll or, in newer versions, pins its content
    // column and scrolls inside that. Everything that reads or sets the scroll
    // position goes through these. The column is only opened up (its overflow
    // made visible) where the page scrolls, or nothing would scroll at all.
    function scrollBox() {
      var m = document.querySelector('.mainArea');
      return m && /^(absolute|fixed)$/.test(getComputedStyle(m).position) ? m : null;
    }
    function pageY() { var b = scrollBox(); return b ? b.scrollTop : window.scrollY; }
    function pageTo(y) {
      var b = scrollBox();
      try { if (b) b.scrollTop = y; else window.scrollTo(0, y); } catch (e) {}
    }
    function syncScroll() {
      document.body.classList.toggle('asga-pagescroll', !scrollBox());
      // newer CA versions end the row with buttons of their own; ours sit beside them
      var own = document.querySelector('.searchArea .caSearchRowButtons'), w = own ? own.offsetWidth : 0;
      document.body.style.setProperty('--asga-bar-x', (w ? w + 8 : 0) + 'px');
      var band = document.querySelector('.searchAreaHolder'), area = document.querySelector('.ca_display_area');
      if (band && area && scrollBox() && getComputedStyle(band).position === 'fixed') {
        document.body.style.setProperty('--asga-main-top', Math.ceil(band.getBoundingClientRect().bottom - area.getBoundingClientRect().top) + 'px');
      }
    }
    // the search box people see: CA's own, or the inline one newer versions
    // put in front of it, or the row's sort button where both are hidden
    function searchEdge() {
      var sb = document.getElementById('searchBox');
      if (sb && sb.getBoundingClientRect().right > 0) return sb;
      var inl = document.querySelector('.caDesktopSearchInline');
      return inl && inl.offsetHeight ? inl : document.getElementById('asga-sortbtn') || sb;
    }
    // CA listens to its column's scrolling to fetch and recycle its own cards.
    // While the store shows its grid instead, those cards are hidden and the
    // fetches would run for nothing, so the events stop short of the column.
    ['scroll', 'wheel', 'touchmove'].forEach(function (t) {
      document.addEventListener(t, function (e) {
        var m = e.target;
        if (!m || !m.closest || !document.body.classList.contains('asga-active') || document.body.classList.contains('asga-caview') || document.body.classList.contains('asga-pagescroll')) return;
        if (t === 'scroll' ? m.matches('.mainArea') : m.closest('.mainArea')) e.stopPropagation();
      }, { passive: true, capture: true });
    });

    // ---- rendering ----
    function ensureGrid() {
      var host = document.querySelector('.mainArea');
      if (!host) return null;
      var wrap = document.getElementById('asga-view');
      if (wrap) return wrap;
      wrap = document.createElement('div');
      wrap.id = 'asga-view';
      wrap.innerHTML = '<div id="asga-dockerwarn" class="asga-dockerwarn" style="display:none"></div>' +
        '<div id="asga-count" class="asga-count"></div>' +
        '<div id="asga-grid" class="asga-grid"></div>' +
        '<div id="asga-pager" class="asga-pager"></div>';
      var anchor = document.getElementById('templates_content');
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(wrap, anchor);
      else host.appendChild(wrap);
      // one delegated click handles tiles + their Info/Support/Install
      // buttons; the same handler serves the repo drawer's cards
      document.getElementById('asga-grid').addEventListener('click', tileClick);
      return wrap;
    }

    // Runs Unraid's own update task, the one its Plugins and Docker pages
    // start (openPlugin / openDocker in DefaultPageLayout), so the progress
    // window and the log are Unraid's. When it finishes, the lists are read
    // again and the cards redrawn, which turns Update back into Installed.
    window.asgaUpdated = function () { loadViews(function () { render(true); }); };
    function updateApp(tile) {
      var kind = tile.getAttribute('data-updkind'), t = tile.getAttribute('data-updtarget');
      var n = tile.getAttribute('data-appname') || '';
      if (!t) return;
      if (kind === 'plugin') {
        if (typeof openPlugin === 'function') openPlugin('plugin update ' + t, 'Installing Update: ' + n, '', 'asgaUpdated');
        else openExt('/Plugins');
        return;
      }
      if (typeof openDocker !== 'function') { openExt('/Docker'); return; }
      var names = t.split('*');
      if (!window.confirm('Update container' + (names.length > 1 ? 's' : '') + ': ' + names.join(', ') + '?')) return;
      openDocker('update_container ' + names.map(encodeURIComponent).join('*'), 'Update container: ' + names.join(', '), '', 'asgaUpdated');
    }
    function tileClick(e) {
      var el = e.target;
      var tile = el.closest ? el.closest('.asga-tile') : null;
      if (!tile) return;
      var p = tile.getAttribute('data-apppath'), n = tile.getAttribute('data-appname');
      var btn = el.closest ? el.closest('.asga-btn') : null;
      if (btn) {
        e.stopPropagation();
        // Installed is a statement, not a control. Stopping here rather than
        // falling through is what makes it unclickable; Info, one pill along,
        // is the button for reading about an app already on the server.
        if (btn.classList.contains('asga-btn-installed')) return;
        if (btn.classList.contains('asga-install')) {
          installApp(tile);
        } else if (btn.classList.contains('asga-appupd')) {
          updateApp(tile);
        } else if (btn.classList.contains('asga-edit')) {
          // Unraid's own Docker page edits a container by navigating to
          // /Docker/UpdateContainer?xmlTemplate=edit:<template path> (its
          // editContainer()); the path is passed raw there, so it is here too.
          // Opened in a new tab, like Install, so the store stays put behind it.
          var ep = tile.getAttribute('data-editpath');
          if (ep) openExt('/Docker/UpdateContainer?xmlTemplate=edit:' + ep);
        } else if (btn.classList.contains('asga-project')) {
          openExt(tile.getAttribute('data-project'));
        } else if (btn.classList.contains('asga-support')) {
          openExt(tile.getAttribute('data-support'));
        } else if (btn.classList.contains('asga-maint')) {
          // CA's own repo drawer, the same one its Profile button opens
          var repo = tile.getAttribute('data-repo');
          if (repo) {
            lastDrawerOpen = function () { holdDrawer(); try { window.showRepoPopup(repo); } catch (e) {} };
            lastDrawerOpen();
          }
        } else if (btn.classList.contains('asga-pin')) {
          pinApp(tile, btn);
        } else { // Info
          openSidebar(p, n);
        }
        return;
      }
      // click anywhere else on the card opens the Info/Install drawer
      openSidebar(p, n);
    }

    // pin/unpin via CA's own pinApp action (keyed by RepoName & Name, exactly
    // like CA's drawer button), and reflect the toggled state on our button.
    function pinApp(tile, btn) {
      // CA keys pins by "<image ref>&<SortName>" (exactly what its own drawer
      // sends), so pinnedApps() can find the template again.
      var repo = tile.getAttribute('data-pinrepo') || '', name = tile.getAttribute('data-pinname') || '';
      if (!repo) return;
      var key = repo + '&' + name;
      var willPin = btn.textContent !== 'Unpin';
      var lab = btn.querySelector('.asga-btn-label') || btn;
      lab.textContent = willPin ? 'Unpin' : 'Pin';
      btn.classList.toggle('asga-pinned', willPin);
      if (pinnedSet) { if (willPin) pinnedSet.add(key); else pinnedSet.delete(key); }
      try {
        window.post({ action: 'pinApp', repository: repo, name: name }, function () {
          if (view.special === 'pinned') render(true);   // reflect an unpin immediately in the pinned view
        });
      } catch (e) {}
    }

    // The link exactly as the template carries it, which for most apps is
    // CA's own https://ca.unraid.net/cdn/ redirector. Where that lands is the
    // maintainer's business: seven templates redirect to a doubled scheme
    // ("https://https://github.com/...") because their authors typed it so,
    // and this opens that too, the same as CA does. Nothing is resolved or
    // repaired on the way, so a wrong destination is never this plugin's.
    function openExt(url) { if (url) try { window.open(url, '_blank', 'noopener'); } catch (e) {} }

    // Blank until finished. Set the moment a drawer is asked for, cleared by
    // drawerReady() once CA's own render has landed and this file's own fixups
    // have run over it.
    // True from the moment a drawer is asked for until CA has blanked the panel.
    // CA empties #sidenavContent synchronously when it opens a drawer, so
    // content seen before that blank is the outgoing drawer's, not the answer.
    var drawerAwaitBlank = false;
    // Re-runs the last opener, for the Retry button on a drawer that failed.
    var lastDrawerOpen = null;
    function holdDrawer() {
      var host = document.getElementById('sidenavContent');
      if (host) { host.classList.add('asga-drawer-wait'); host.classList.remove('asga-drawer-failed'); }
      // An already empty panel gives CA's blanking nothing to change, so no
      // mutation will ever announce it; waiting for one would hide the answer.
      drawerAwaitBlank = !!host && (host.children.length > 0 || host.textContent.trim() !== '');
      // The drawer's request goes first: the background lane stops and frees
      // its sockets until this one has landed (see bgFetch).
      bgHold(true);
      drawerHeldAt = Date.now();
      wireDrawerRequest();
      drawerXhr = null; drawerSent = false;
      if (host) host.classList.remove('asga-drawer-slow');
      clearTimeout(holdDrawer.t);
      holdDrawer.t = setTimeout(drawerCheck, DRAWER_SLOW_MS);
    }
    function showDrawer() {
      clearTimeout(holdDrawer.t);
      var host = document.getElementById('sidenavContent');
      if (host) host.classList.remove('asga-drawer-wait', 'asga-drawer-slow', 'asga-drawer-quick');
      bgHold(false);
    }

    // CA's own request for the drawer, watched directly.
    //
    // The panel used to decide it had failed from a clock alone: no content
    // 30 seconds after the click meant "Details did not load". A clock cannot
    // tell a request that failed from one that is still working, and on a busy
    // server CA's getPopupDescription can run past 30 seconds (it reads every
    // container's state from Docker and, for a plugin, downloads the .plg to
    // read its version), so a drawer that was about to arrive was declared
    // dead, and one that really had failed made the reader wait the whole 30
    // seconds to hear it. CA sends the request with $.post, so jQuery's global
    // ajax events see it go out and come back with its status:
    //   - an error status or an unreadable answer shows the failure at once,
    //     with the reason;
    //   - an answer that arrived is shown even if the panel's own mutation
    //     watch missed it;
    //   - a request still in flight keeps the wheel, says "Still loading"
    //     after DRAWER_SLOW_MS, and only gives up at DRAWER_GIVEUP_MS, the
    //     point past which nothing the drawer does should still be running.
    var DRAWER_SLOW_MS = 10000, DRAWER_GIVEUP_MS = 90000;
    var drawerXhr = null, drawerSent = false, drawerHeldAt = 0;
    function isDrawerPost(o) {
      return /community\.applications\/include\/exec\.php/.test((o && o.url) || '') &&
        /(^|&)action=(getPopupDescription|getRepoDescription)(&|$)/.test(typeof o.data === 'string' ? o.data : '');
    }
    // CA's drawer answers, kept per request (app name and template path) for
    // DRAWER_MEMO_MS, the newest DRAWER_MEMO_MAX only.
    var DRAWER_MEMO_MS = 600000, DRAWER_MEMO_MAX = 30;
    var drawerMemoMap = {}, drawerMemoKeys = [];
    // Unraid appends csrf_token to every POST body, after CA's own fields; it
    // is not part of what is being asked, so it is not part of the key.
    function drawerMemoKey(data) { return String(data || '').replace(/&csrf_token=[^&]*/, ''); }
    function drawerMemo(key) {
      key = drawerMemoKey(key);
      var m = drawerMemoMap[key];
      if (!m) return '';
      if (Date.now() - m.at > DRAWER_MEMO_MS) { delete drawerMemoMap[key]; return ''; }
      return m.text;
    }
    function drawerMemoPut(key, text) {
      key = drawerMemoKey(key);
      if (!drawerMemoMap[key]) drawerMemoKeys.push(key);
      drawerMemoMap[key] = { at: Date.now(), text: text };
      while (drawerMemoKeys.length > DRAWER_MEMO_MAX) delete drawerMemoMap[drawerMemoKeys.shift()];
    }
    function drawerMemoClear() { drawerMemoMap = {}; drawerMemoKeys = []; }
    function wireDrawerRequest() {
      var jq = window.jQuery;
      if (!jq || document.body.__asgaDrawerXhr) return;
      document.body.__asgaDrawerXhr = true;
      // Reopening the drawer the reader just closed answers from this memory:
      // CA's own render still runs on the same JSON, only the round trip goes.
      jq.ajaxTransport('+*', function (o) {
        var hit = isDrawerPost(o) && drawerMemo(o.data);
        if (!hit) return;
        return {
          send: function (h, done) { done(200, 'success', { text: hit }, 'Content-Type: application/json'); },
          abort: function () {}
        };
      });
      jq(document).ajaxSend(function (ev, xhr, o) {
        // a pin, favorite, install or any other write can change what the
        // drawer shows, so the memory is dropped; reads (get*) leave it
        var act = /(^|&)action=([^&]*)/.exec(typeof o.data === 'string' ? o.data : '');
        if (/community\.applications\/include\/exec\.php/.test(o.url || '') && act && !String(act[2]).startsWith('get')) drawerMemoClear();
      });
      jq(document).ajaxComplete(function (ev, xhr, o) {
        if (!isDrawerPost(o) || xhr.status !== 200) return;
        var j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) {}
        if (!j || j.error || !j.description) return;
        if (drawerTooEarly(o.data, j)) return;
        drawerMemoPut(o.data, xhr.responseText);
      });
      jq(document).ajaxSend(function (ev, xhr, o) {
        if (!isDrawerPost(o)) return;
        var host = document.getElementById('sidenavContent');
        if (!host || !host.classList.contains('asga-drawer-wait')) return;
        drawerXhr = xhr; drawerSent = true;
      });
      jq(document).ajaxComplete(function (ev, xhr) {
        if (xhr !== drawerXhr) return;
        drawerXhr = null;
        // CA's own done() handler, which writes the drawer, has already run by
        // the time jQuery fires this; the check waits one tick so the panel's
        // mutation pass lands first and shows the finished frame itself.
        setTimeout(function () { drawerAnswered(xhr); }, 0);
      });
    }
    // When CA downloads its feed again it writes the new list first and works
    // out which apps fit this Unraid version second. A drawer opened between
    // the two says "not compatible" about an app that is, and would have been
    // remembered that way. So a drawer that carries a warning, for an app the
    // grid holds as compatible, within DRAWER_FRESH_S of the list changing, is
    // held and asked for once more after the list is finished.
    var DRAWER_FRESH_S = 20, drawerRecheck = false, drawerAskedAgain = '';
    function drawerTooEarly(data, j) {
      var host = document.getElementById('sidenavContent');
      var m = /(^|&)appPath=([^&]*)/.exec(String(data || ''));
      if (!m || !lastDrawerOpen || !host || !host.classList.contains('asga-drawer-wait')) return false;
      if (String(j.description).indexOf('modComment') < 0) return false;
      var p = decodeURIComponent(m[2].replace(/\+/g, ' ')), a = p === openPath && ctApp(p);
      if (!a || a.xc || drawerAskedAgain === p) return false;
      var again = lastDrawerOpen, tries = 0;
      drawerRecheck = true;
      var mine = function () { return drawerRecheck && lastDrawerOpen === again; };
      var release = function () { if (mine()) { drawerRecheck = false; drawerReady(); } };
      var look = function () {
        fetch(PREFIX + 'applist.php?stamp=1&_=' + Date.now())
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (s) {
            if (!mine()) return;
            if (drawerClosed() || !s || !(s.age < DRAWER_FRESH_S)) { release(); return; }
            if (!s.feedAt && ++tries < 10) { setTimeout(look, 1000); return; }
            drawerAskedAgain = p;
            again();
          })
          .catch(release);
      };
      look();
      return true;
    }
    function drawerAnswered(xhr) {
      var host = document.getElementById('sidenavContent');
      if (!host || !host.classList.contains('asga-drawer-wait')) return;
      if (drawerClosed()) { showDrawer(); return; }
      if (drawerRecheck) return;
      var why = drawerError(xhr);
      if (why) { drawerFailure(host, why); return; }
      // CA answered and wrote the panel; whatever the mutation watch made of
      // it, the reader sees the answer now
      if (host.children.length) showDrawer();
      else drawerFailure(host, 'The server answered with no details for this app.');
    }
    function drawerError(xhr) {
      var st = xhr.status;
      if (st === 0) return 'The connection to the server was lost.';
      if (st >= 400) return 'The server answered with error ' + st + '.';
      var j = xhr.responseJSON;
      if (!j) {
        try { j = JSON.parse(xhr.responseText); } catch (e) { j = null; }
      }
      if (!j) return 'The server sent back something other than the app\'s details. Your login may have expired; reload the page.';
      if (j.error) return 'The server refused the request: ' + j.error;
      return '';
    }
    // The clock, now only a backstop for what the request itself cannot say.
    function drawerCheck() {
      var host = document.getElementById('sidenavContent');
      if (!host || !host.classList.contains('asga-drawer-wait')) return;
      if (drawerClosed()) { showDrawer(); return; }
      var waited = Date.now() - drawerHeldAt;
      if (!drawerSent) {
        // CA waits half a second before it asks; ten without a request
        // means the opener itself never ran
        drawerFailure(host, 'The request for this app was never sent. Reload the page and try again.');
        return;
      }
      if (waited >= DRAWER_GIVEUP_MS) {
        drawerFailure(host, 'The server did not answer within ' + Math.round(DRAWER_GIVEUP_MS / 1000) + ' seconds.');
        return;
      }
      host.classList.add('asga-drawer-slow');
      holdDrawer.t = setTimeout(drawerCheck, Math.min(5000, DRAWER_GIVEUP_MS - waited));
    }
    // Closed while it was still loading: CA's closeSidebar() blanks the panel
    // the same way an opening drawer does, so the panel being hidden is what
    // tells the two apart. The hold is released rather than left to its
    // backstop clock, which would keep the background lane stopped for nothing and
    // then write a failure into a panel nobody can see.
    function drawerClosed() {
      var nav = document.querySelector('.sidenav');
      return !!nav && !nav.classList.contains('sidenavShow');
    }
    // What finished looks like. CA fills the panel with ONE html() call, after
    // blanking it, so the first content after the blank is the answer: the
    // drawer, or on failure a plain sentence, which is shown in the failure
    // panel rather than bare. The check runs at the end of the observer's own
    // pass, after this file has moved what it moves, so the frame the reader
    // finally sees is the finished one rather than CA's.
    function drawerReady() {
      var host = document.getElementById('sidenavContent');
      if (!host) return;
      // CA's answer can still land after the failsafe gave up; once it has
      // replaced the failure panel the panel's centering goes with it.
      if (host.classList.contains('asga-drawer-failed') && !host.querySelector('.asga-drawer-fail')) {
        host.classList.remove('asga-drawer-failed');
      }
      if (!host.classList.contains('asga-drawer-wait')) return;
      if (drawerClosed()) { showDrawer(); return; }
      var text = host.textContent.trim();
      if (!host.children.length && !text) { drawerAwaitBlank = false; return; }
      if (drawerAwaitBlank || drawerRecheck) return;
      if (!host.children.length) { drawerFailure(host, text); return; }
      showDrawer();
    }
    // The failure panel: what happened, why, and what can be done about it.
    // Retry re-runs the opener that produced the drawer and is offered only
    // when one was recorded; Close is always there, since a drawer that did
    // not load has no close bar of its own.
    function drawerFailure(host, reason) {
      showDrawer();
      host.textContent = '';
      host.classList.add('asga-drawer-failed');
      var box = document.createElement('div');
      box.className = 'asga-drawer-fail';
      box.setAttribute('role', 'alert');
      var h = document.createElement('p');
      h.className = 'asga-drawer-fail-title';
      h.textContent = 'Details did not load';
      var why = document.createElement('p');
      why.className = 'asga-drawer-fail-why';
      why.textContent = reason;
      var row = document.createElement('div');
      row.className = 'asga-drawer-fail-actions';
      var pill = function (label, cls, fn) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'asga-drawer-pill ' + cls;
        b.textContent = label;
        b.addEventListener('click', fn);
        row.appendChild(b);
      };
      if (lastDrawerOpen) pill('Retry', 'asga-drawer-pill-lead', function () { lastDrawerOpen(); });
      pill('Close', '', function () { try { window.closeSidebar(); } catch (e) {} });
      box.appendChild(h); box.appendChild(why); box.appendChild(row);
      host.appendChild(box);
    }
    // The one way the grid opens CA's drawer, so the app it is showing is
    // always recorded. Everything the drawer does on our side (see
    // fixDrawerDetails) needs to know which app that is, and CA offers no way
    // to ask after the fact.
    // One render, and the reader sees it once.
    //
    // This used to stash each drawer's finished markup and paint the stash back
    // the instant the app was re-opened, to skip the hardcoded half second CA
    // waits before it even asks for the contents. It bought perhaps a second,
    // and it cost the thing that second was for: CA's own answer still arrived
    // behind the stash and replaced it, so the reader watched a complete drawer
    // turn into a different complete drawer. Worse, the stash was taken AFTER
    // this file had added its own rows to the Details table, and the flag that
    // says a table has already been added to is a property on the DOM node,
    // which does not survive being written back through innerHTML: the restored
    // table looked untouched, got a second Last Update and a second GitHub
    // stars row, and then lost them again when CA's render landed on top.
    // The wait is the honest version, and the panel says Loading while it runs.
    function openSidebar(p, n) {
      openPath = p || '';
      drawerRecheck = false;
      if (drawerAskedAgain !== p) drawerAskedAgain = '';
      lastDrawerOpen = function () { openSidebar(p, n); };
      // CA waits a fixed 500ms before asking for the drawer. When the answer is
      // already in drawerMemo there is nothing to wait for, so that one timer
      // runs at once; every other timer CA sets is left alone. The panel is
      // also marked quick: it is ready within a frame or two, so the Loading
      // wheel stays off rather than flashing for that moment.
      var jq = window.jQuery, st = window.setTimeout;
      var hit = jq && drawerMemo(jq.param({ action: 'getPopupDescription', appName: n, appPath: p }));
      var qh = document.getElementById('sidenavContent');
      if (qh) qh.classList.toggle('asga-drawer-quick', !!hit);
      holdDrawer();
      if (hit) window.setTimeout = function (fn, ms) { return st.call(window, fn, ms === 500 ? 0 : ms); };
      try { window.showSidebarApp(p, n); } catch (e) {}
      finally { window.setTimeout = st; }
    }

    // Screenshot lightbox. CA's own gallery (magnificPopup) closes the whole
    // drawer when a preview opens and re-opens it on close, which flashes the
    // pane blank and, because it re-binds each time, sometimes shows two images
    // overlaid. In modern view we intercept the click and show our own overlay
    // instead, so the drawer stays put.
    function wireLightbox() {
      if (document.body.__asgaLightbox) return;
      document.body.__asgaLightbox = true;
      var srcOf = function (el) { return el.getAttribute('href') || (el.querySelector('img') && el.querySelector('img').getAttribute('src')) || el.getAttribute('src'); };
      document.addEventListener('click', function (e) {
        if (!isOn()) return;
        // previews are <a class="screenshot mfp-image">; the app icon is
        // img.popupIcon.screenshot (handle it too so CA's gallery never fires).
        var scr = e.target.closest ? e.target.closest('#sidenavContent .screenshot') : null;
        if (!scr) return;
        // A video is not a picture. CA marks the two apart by class in the same
        // strip: an image opens mfp-image and a video opens mfp-iframe, which is
        // an embedded player in a modal. Playing a video inside a drawer inside
        // a page is three frames deep and YouTube's own controls fight the
        // outermost one for the click, so it leaves for a tab of its own,
        // behind the same confirm every other outbound link in this plugin
        // goes through.
        if (scr.classList.contains('mfp-iframe')) {
          e.preventDefault(); e.stopImmediatePropagation();
          var vid = scr.getAttribute('href') || '';
          if (vid) attentionModal(
            'This opens the video on YouTube in a new tab.\n\n' +
            'YouTube will see the visit, and whatever cookies your browser already holds for it.',
            function () { openExt(vid); },
            { title: 'Open on YouTube', ok: 'Open YouTube' }
          );
          return;
        }
        e.preventDefault(); e.stopImmediatePropagation();
        if (scr.classList.contains('popupIcon')) { var s = srcOf(scr); if (s) openLightbox([s], 0); return; }
        var items = [].slice.call(document.querySelectorAll('#sidenavContent .screenshot')).filter(function (el) { return !el.classList.contains('popupIcon') && !el.classList.contains('mfp-iframe'); });
        var srcs = items.map(srcOf).filter(Boolean);
        openLightbox(srcs, Math.max(0, items.indexOf(scr)));
      }, true);
    }
    // A preview that is not there. CA writes the screenshot straight out of the
    // template into both the <img> and the lightbox link beside it, and it
    // never checks that the picture still exists. Plenty no longer do: the URLs
    // are ca.unraid.net/cdn redirectors and a fair number of them answer 404
    // now, which is what agent-zero's does. The page-wide error handler then
    // paints the Docker question mark over the failure, and because .screen is
    // a full-width rule that 200px placeholder is stretched across the whole
    // drawer as a giant gray question mark, sitting under Additional
    // Requirements where it reads as part of the requirement. Clicking it opens
    // a lightbox onto the same 404, so it looks broken twice.
    //
    // A missing picture is not a picture. The link goes, and the bare <div> CA
    // wrapped the gallery in goes with it when nothing is left inside, so the
    // drawer closes up rather than keeping an empty band. This is by state
    // rather than by app: any template whose screenshot has rotted gets the
    // same treatment, and one that still resolves is untouched.
    //
    // Three things have to be watched because the substitution can land before
    // or after this runs: the src as it stands, the img's own error event, and
    // any later rewrite of src by CA's handler.
    function pruneShots() {
      if (!isOn()) return;
      var links = [].slice.call(document.querySelectorAll('#sidenavContent a.screenshot'));
      for (var i = 0; i < links.length; i++) watchShot(links[i]);
    }
    function watchShot(link) {
      if (link.__asgaShot || link.classList.contains('popupIcon')) return;
      link.__asgaShot = true;
      // a video preview is a YouTube thumbnail, which is served by YouTube and
      // does not go through CA's redirectors at all
      if (link.classList.contains('mfp-iframe')) return;
      // img.screen is CA's gallery picture and nothing else. The maintainer's
      // avatar is wrapped in a link of this same class, and it fails to load
      // often enough (511 of CA's repositories publish no icon) that matching
      // on the link alone would delete the maintainer's portrait along with the
      // rotted screenshots. fixMaintainerIcon already answers that one, with a
      // drawn glyph rather than a hole.
      var img = link.querySelector('img.screen');
      if (!img) return;
      var check = function () {
        var src = img.getAttribute('src') || '';
        if (src.indexOf('question.png') >= 0) { dropShot(link); return true; }
        if (img.complete && img.naturalWidth === 0) { dropShot(link); return true; }
        return false;
      };
      if (check()) return;
      img.addEventListener('error', function () { dropShot(link); });
      img.addEventListener('load', check);
      new MutationObserver(check).observe(img, { attributes: true, attributeFilter: ['src'] });
    }
    function dropShot(link) {
      var box = link.parentNode;
      if (!box) return;
      box.removeChild(link);
      // CA wraps the whole gallery in an unclassed div of its own, so an empty
      // one is the gallery and nothing else, and it is safe to take with it.
      if (!box.className && !box.id && box.children.length === 0 && box.parentNode) box.parentNode.removeChild(box);
    }

    // CA's slide-out drawer carries a Maintainer block with three buttons
    // (ca_repoSearchPopUp/repoPopup/ca_favouriteRepo), which our drawer already
    // renders and styles. All Apps runs CA's own repo search by default, which
    // used to be let through to CA_SPECIAL's 'repos' entry and hand the whole
    // page back to CA's grid: the user asked to see one maintainer's apps and
    // got CA's cards instead of ours. This intercepts that one button and
    // fills the search box with a maintainer:NAME qualifier instead, routing
    // through the search path that already exists rather than a view-state
    // flag of our own, so the filter is something the reader can see and
    // clear instead of a hidden mode with no way out.
    function wireRepoClick() {
      if (document.body.__asgaRepoClick) return;
      document.body.__asgaRepoClick = true;
      document.addEventListener('click', function (e) {
        if (!isOn()) return;   // modern view off: leave CA's own handler alone
        var btn = e.target.closest ? e.target.closest('#sidenavContent .ca_repoSearchPopUp') : null;
        if (!btn) return;
        e.preventDefault(); e.stopImmediatePropagation();
        var repo = (btn.getAttribute('data-repository') || '').trim();
        if (!repo) return;
        // data-repository carries CA's raw RepoName, such as "atribe's
        // Repository", but the grid filters on the display author (a.au), so
        // the raw name is only used here to look the display name up against
        // rn. A repository with no app currently in the catalog has nothing
        // for the qualifier to match, so the click does nothing rather than
        // filtering the grid to a name that would show zero tiles.
        var who = '';
        for (var i = 0; i < APPS.length; i++) {
          if ((APPS[i].rn || '').trim().toLowerCase() === repo.toLowerCase()) { who = APPS[i].au || ''; break; }
        }
        if (!who) return;
        if (typeof window.closeSidebar === 'function') try { window.closeSidebar(); } catch (e2) {}
        // applySearch() already resets the page, clears the category and
        // calls render, so nothing else is needed here.
        var token = maintainerToken(who);
        var box = document.getElementById('searchBox');
        if (box) box.value = token;
        applySearch(token);
      }, true);
    }
    // CA renders an app's Overview by turning newlines into <br> and leading
    // indentation into &nbsp; runs. Templates are authored in a plain-text
    // editor, so many of them carry hard-wrapped prose: a break mid-sentence
    // every 80-odd characters, each followed by four spaces of indent. Poured
    // into a drawer of a different width that reads as ragged, indented
    // nonsense rather than paragraphs.
    //
    // This is the one place the modern view rewrites CA's markup rather than
    // only restyling it, because the damage is in the markup: &nbsp; is a real
    // character and a <br> is a real element, so no stylesheet can undo either.
    // It is confined to the description block, it runs only in modern view, and
    // it touches nothing CA reads back.
    //
    // A lone break inside a long line is a hard wrap and becomes a space. A run
    // of two or more breaks is the author separating paragraphs and is left
    // alone. A lone break after a SHORT line is left alone too, because that is
    // how a template writes a list ("Port: 8080" on its own line), and joining
    // those would be the same vandalism in the other direction.
    var WRAP_MIN = 60;
    var NBSP = '\u00a0';
    function wireDescriptionTidy() {
      if (document.body.__asgaDescTidy) return;
      document.body.__asgaDescTidy = true;
      var host = document.getElementById('sidenavContent') || document.querySelector('.sidenav');
      if (!host) return;
      // our own edits re-enter this, but the per-element guard makes that a
      // no-op, and CA hands us a fresh element for every app it opens
      new MutationObserver(tidyDescription).observe(host, { childList: true, subtree: true });
      tidyDescription();
    }
    function tidyDescription() {
      if (!isOn()) return;
      var el = document.querySelector('#sidenavContent .popupDescription');
      if (!el || el.__asgaTidied) return;
      el.__asgaTidied = true;
      squashSpaces(el);
      var brs = [].slice.call(el.querySelectorAll('br'));
      for (var i = 0; i < brs.length; i++) {
        var br = brs[i];
        if (!br.parentNode) continue;
        if (isBr(meaningBefore(br)) || isBr(meaningAfter(br))) continue;   // paragraph break
        if (lineBefore(br).length < WRAP_MIN) continue;                    // deliberate short line
        br.parentNode.replaceChild(document.createTextNode(' '), br);
      }
      capBreaks(el);
      tightenLists(el);
      trimLineStarts(el);
    }
    // A list is a list, not eleven paragraphs. A template that writes its
    // features one per line arrives with a blank line between every bullet,
    // because CA turns the author's newline into a break and their blank line
    // into a second one, and the drawer then spends a screen and a half on
    // seven short items. Consecutive bullets close up to a single break; the
    // blank line above the first one stays, so the list still reads as a block
    // separated from the sentence that introduces it.
    var BULLET = /^[-*\u2022\u00b7]\s+/;
    function tightenLists(el) {
      var brs = [].slice.call(el.querySelectorAll('br'));
      for (var i = 0; i < brs.length; i++) {
        var br = brs[i];
        if (!br.parentNode) continue;
        var after = meaningAfter(br);
        if (!isBr(after) || !after.parentNode) continue;
        if (!BULLET.test(lineBefore(br))) continue;
        if (!BULLET.test(lineAfter(after))) continue;
        after.parentNode.removeChild(after);
      }
    }
    // the text of the line this break opens, up to the next break
    function lineAfter(br) {
      var s = '', n = br.nextSibling;
      while (n && n.nodeName !== 'BR') { s += (n.textContent || ''); n = n.nextSibling; }
      return s.replace(/\s+/g, ' ').trim();
    }
    // Every run of whitespace becomes one plain space, non-breaking spaces
    // included. That is what a browser already does to an ordinary space, so
    // the only thing this changes is the character CA writes for indentation:
    // it turns a leading tab or four spaces in the template into &nbsp; runs,
    // which do NOT collapse, and the drawer then prints the author's plain-text
    // indent as a real indent halfway down a paragraph.
    function squashSpaces(el) {
      var walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
      var node, re = new RegExp('[' + NBSP + '\\s]+', 'g');
      while ((node = walk.nextNode())) {
        if (re.test(node.nodeValue)) { re.lastIndex = 0; node.nodeValue = node.nodeValue.replace(re, ' '); }
        re.lastIndex = 0;
      }
    }
    // One blank line between paragraphs, never four. A template written in a
    // plain-text box carries its own blank lines, CA turns each newline into a
    // <br>, and a paragraph break authored as one blank line arrives as two
    // breaks while one written with three arrives as four. The drawer then
    // scrolls past acres of nothing. Two breaks is the blank line; the rest go.
    function capBreaks(el) {
      var brs = [].slice.call(el.querySelectorAll('br'));
      for (var i = 0; i < brs.length; i++) {
        var br = brs[i];
        if (!br.parentNode) continue;
        var run = 1, n = meaningAfter(br);
        while (isBr(n)) {
          run++;
          var next = meaningAfter(n);
          if (run > 2) { n.parentNode.removeChild(n); run--; }
          n = next;
        }
      }
    }
    // A line that starts with a space starts with an indent the reader can see,
    // because a <br> ends the line but does not restart the collapsing the way
    // the start of a block does. The indent was CA's rendering of the author's
    // plain-text layout, not something the author asked the drawer to draw, so
    // every line here begins at the margin its neighbors begin at.
    function trimLineStarts(el) {
      var first = el.firstChild;
      while (first && first.nodeType === 1 && first.firstChild) first = first.firstChild;
      if (first && first.nodeType === 3) first.nodeValue = first.nodeValue.replace(/^\s+/, '');
      var brs = [].slice.call(el.querySelectorAll('br'));
      for (var i = 0; i < brs.length; i++) {
        var n = brs[i].nextSibling;
        while (n && n.nodeType === 1 && n.nodeName !== 'BR' && n.firstChild) n = n.firstChild;
        if (n && n.nodeType === 3) n.nodeValue = n.nodeValue.replace(/^[ \t]+/, '');
      }
    }
    function isBr(n) { return !!n && n.nodeName === 'BR'; }
    function blankText(n) { return n && n.nodeType === 3 && !new RegExp('[^\\s' + NBSP + ']').test(n.nodeValue); }
    function meaningBefore(n) { n = n.previousSibling; while (blankText(n)) n = n.previousSibling; return n; }
    function meaningAfter(n) { n = n.nextSibling; while (blankText(n)) n = n.nextSibling; return n; }
    // the text of the line this break ends, back to the previous break. Reading
    // it after earlier joins is intended: once a paragraph starts being rebuilt
    // its later wraps look long too, which is exactly when they should join.
    function lineBefore(br) {
      var s = '', n = br.previousSibling;
      while (n && n.nodeName !== 'BR') { s = (n.textContent || '') + s; n = n.previousSibling; }
      return s.replace(/\s+/g, ' ').trim();
    }

    // ---- CA's own Details table: the two dates, plus stars and downloads ----
    //
    // CA prints "Last Update: Unknown" whenever its feed carries no LastUpdate
    // for an app, which is 1,164 of the 4,251 docker apps in the catalog. It
    // then tries to fill the row asynchronously, but that fallback only ever
    // asks Docker Hub, so an image published solely to ghcr.io, lscr.io or
    // quay.io stays Unknown for good however long you wait.
    //
    // The grid already knows the feed's date (applist.php sends it as lu, and
    // the card footer prints it), and lastupdate.php resolves the rest from
    // whichever registry actually hosts the image, so in modern view both dates
    // in this table are answered from our own data. Added gains its age for the
    // same reason the card shows one, and Last Update moves up to sit directly
    // under Added, because the two are the same kind of fact and reading them
    // together is the point.
    //
    // Taking the row over means dropping the id CA hung on it. CA fills it with
    // $("#template<ID>").html(...) once its own lookup returns; with the id
    // gone that call finds nothing and leaves our value alone, which is cleaner
    // than racing it. CA's asterisk marker goes with it: it points at a
    // footnote about statistics gathered every 30 days, and our value is not
    // that statistic.
    //
    // Below the dates go GitHub stars and Unraid downloads, the grid's s and dl
    // fields. Both figures already sit on the card as a corner badge, but a
    // badge only has room for an abbreviated number ("1.2k"), so the drawer is
    // where the exact count belongs. Downloads reuses CA's own row when it
    // wrote one, because applist.php's count is the more honest of the two: CA
    // credits an app built FROM an official base image with pulls of that base
    // image rather than the app, and CA omits the row for plugins entirely.
    //
    // CA runs every label in this table through window.tr() (its own
    // javascript/helpers.js), which swaps in the active language's string, so
    // recognising a row CA already wrote means asking tr() the same question
    // rather than matching the English text directly.
    // This file now also runs its own labels ('Total GitHub Stars' among them)
    // through tr() to check whether CA already wrote the row, and CA's
    // dictionary has no entry for a label it never shipped. A lookup that
    // returns empty or undefined for those is not a translation, it is a miss,
    // so only a genuine non-empty string is used and anything else falls
    // through to the English.
    function caLabel(english) {
      try {
        var t = (typeof window.tr === 'function') ? window.tr(english) : english;
        return (typeof t === 'string' && t) ? t : english;
      } catch (e) { return english; }
    }
    function rowByLabel(table, english) {
      var want = caLabel(english);
      for (var i = 0; i < table.rows.length; i++) {
        var cell = table.rows[i].querySelector('.popupTableLeft');
        if (cell && cell.textContent.trim() === want) return table.rows[i];
      }
      return null;
    }
    function wireDrawerDetails() {
      if (document.body.__asgaDrawerDetails) return;
      document.body.__asgaDrawerDetails = true;
      var host = document.getElementById('sidenavContent') || document.querySelector('.sidenav');
      if (!host) return;
      // Each fixup is its own try: one that throws must not stop drawerReady()
      // from running last, or the panel would wait on its timeout.
      function safely(fn) { try { fn(); } catch (e) {} }
      function fixups() {
        safely(fixDrawerDetails); safely(addReadmeButton); safely(cardSections); safely(renameFavourite);
        safely(fixDrawerIcon); safely(fixMaintainerIcon); safely(fixRepoDrawer); safely(pruneShots);
        safely(linkText); safely(drawerReady);
      }
      new MutationObserver(fixups).observe(host, { childList: true, subtree: true });
      // Closing a drawer that is still loading changes nothing inside the
      // panel (CA blanked it already), so only the drawer's own show/hide
      // class says it happened; drawerReady releases the hold on it.
      var nav = document.querySelector('.sidenav');
      if (nav) new MutationObserver(function () { safely(drawerReady); }).observe(nav, { attributes: true, attributeFilter: ['class'] });
      fixups();
      wireDrawerNav();
    }
    // The drawer must show the same icon the card did. CA resolves the drawer's
    // icon separately from the grid's, and when its own lookup comes up empty it
    // renders a Font Awesome glyph (<i class="fa fa-star popupIcon">) instead of
    // an image, so clicking a card with a perfectly good icon could open a
    // drawer showing a star. The grid already holds the URL that worked, so it
    // is copied across rather than trusting CA to resolve it twice.
    //
    // CA's own markup for this image is <img class="popupIcon screenshot">, and
    // the screenshot class is what our lightbox binds to, so a replacement has
    // to carry both classes or clicking the icon stops opening it.
    // Is the open drawer the maintainer profile rather than an app? CA emits a
    // BACK button in that drawer and in no other, and fixRepoDrawer marks the
    // same drawer with a class of our own the first time it runs; either alone
    // is enough, and both are asked because the class is not set until the
    // pass after the markup lands.
    function isRepoDrawer() {
      return !!document.querySelector('#sidenavContent .popUpBack') ||
             !!document.querySelector('#sidenavContent .asga-repo-drawer');
    }
    function fixDrawerIcon() {
      if (!isOn()) return;
      // Only the APP drawer. The maintainer profile CA opens from the Profile
      // button renders into this same #sidenavContent, and its icon is the
      // maintainer's avatar, not the app's, so copying the card's icon across
      // there replaced a correct picture with the wrong one.
      //
      // The test used to be the presence of .popupRepoDescription, CA's bio
      // block. buildRepoApps deletes that element to put the maintainer's own
      // app list where it was, so from the next mutation onwards this guard
      // saw an app drawer and painted the app's icon over the maintainer's
      // face. BACK is CA's own markup, appears in no other drawer, and nothing
      // here ever removes it.
      if (isRepoDrawer()) return;
      var host = document.querySelector('#sidenavContent .popupIcon');
      if (!host || host.__asgaIcon) return;
      var app = drawerApp();
      if (!app || !app.ic) return;
      host.__asgaIcon = true;
      var img = host.tagName === 'IMG' ? host : host.querySelector('img');
      if (!img) {
        // CA fell back to its glyph, so there is no image to correct
        var glyph = host.querySelector('i');
        if (glyph) glyph.remove();
        img = document.createElement('img');
        img.className = 'popupIcon screenshot';
        img.alt = '';
        host.appendChild(img);
      }
      img.setAttribute('href', app.ic);
      // Through holdImage rather than a bare src assignment, so a single
      // dropped request cannot leave a question mark standing on an icon that
      // loads perfectly well. See holdImage below for what does that.
      holdImage(img, app.ic);
    }

    // Keeps an image on the URL it is meant to be showing.
    //
    // CA's own showSidebarApp binds ONE error handler across every img on the
    // page after each drawer render, and it rewrites any image that fails to
    // load to the Docker question mark. github.com drops avatar requests when
    // a run of them is asked for at once, so one dropped request was enough to
    // leave a permanent placeholder on a picture that loads on the next open,
    // and nothing ever put it back: the rewrite is an attribute change, and
    // the drawer's own observer only watches for new nodes.
    //
    // The picture is loaded off-DOM and only swapped in once it has decoded,
    // so the element never stands empty (empty is a bordered box of alt text
    // sitting where a face should be). A dropped request is retried once, and
    // gone() decides what stands there when the URL really will not load.
    var IMG_RETRY_MS = 1200;
    function holdImage(img, url, gone) {
      if (!img || !url) return;
      img.__asgaWant = url;
      img.__asgaGone = gone || null;
      img.__asgaTries = 0;
      loadHeldImage(img);
      if (img.__asgaWatch) return;
      img.__asgaWatch = new MutationObserver(function () {
        var cur = img.getAttribute('src') || '';
        if (cur === img.__asgaWant || cur.indexOf('question.png') < 0) return;
        img.__asgaTries = 0;
        loadHeldImage(img);
      });
      img.__asgaWatch.observe(img, { attributes: true, attributeFilter: ['src'] });
    }
    function loadHeldImage(img) {
      var url = img.__asgaWant;
      var probe = new Image();
      probe.onload = function () {
        if (img.getAttribute('src') !== url) {
          img.setAttribute('src', url);
          // Whatever stood here before may already have been measured for its
          // brightness, and that verdict describes a different picture.
          img.__asgaTone = false;
        }
        watchTone(img);
      };
      probe.onerror = function () {
        if (++img.__asgaTries < 2) { setTimeout(function () { loadHeldImage(img); }, IMG_RETRY_MS); return; }
        if (img.__asgaWatch) { img.__asgaWatch.disconnect(); img.__asgaWatch = null; }
        if (img.__asgaGone) img.__asgaGone(img);
      };
      probe.src = url;
    }

    // The GitHub account behind an app, for anything that needs a face and has
    // not been handed one: the starred repository when the scanner matched it,
    // else whichever of the app's own links points at github.com. Plugins
    // carry no docker repository to read an owner off, which is why the
    // Project and plugin URLs are asked as well.
    var GH_OWNER_RE = /(?:github\.com|raw\.githubusercontent\.com)\/([^/?#]+)\//i;
    function ghOwner(a) {
      if (!a) return '';
      if (a.rp && a.rp.indexOf('/') > 0) return a.rp.split('/')[0];
      var m = GH_OWNER_RE.exec(a.pr || '') || GH_OWNER_RE.exec(a.pu || '');
      return m ? m[1] : '';
    }
    function ghAvatarFor(a) {
      var owner = ghOwner(a);
      return owner ? ('https://github.com/' + owner + '.png?size=128') : '';
    }

    // The picture that stands for an app, built into whatever box the caller
    // has. The order of answers is CA's own, which is the point: a card and
    // the drawer it opens are the same app and must never disagree about what
    // it looks like.
    //
    //   1. the icon the template names
    //   2. the FontAwesome glyph it names INSTEAD when it names no icon. 117
    //      displayable apps have no icon of their own and 59 of those carry
    //      one of these, which CA's drawer renders and this grid used to throw
    //      away, so Unassigned Devices sat on the page as a question mark
    //      while its own drawer drew the broken-link mark the author chose.
    //   3. the GitHub avatar of whoever publishes it, for the rest
    //   4. CA's question mark, which by here is the honest answer
    var ICON_FALLBACK = '/plugins/dynamix.docker.manager/images/question.png';
    function appIcon(a, cls) {
      if (!a.ic && a.fa) {
        var glyph = document.createElement('i');
        // a.fa is the bare glyph name; applist.php whitelists it to the
        // characters such a name is made of before it is ever sent, since it
        // lands in a class attribute here.
        //
        // Two icon fonts, not one. Unraid's webGui ships its own, whose
        // classes are the whole name and carry an icon- prefix
        // (icon-preclear), and putting FontAwesome's fa- in front of one of
        // those resolves to nothing: CA does exactly that, which is why
        // Unassigned Devices Preclear opens a drawer with a blank square where
        // its mark should be. A name that names the Unraid font is used as it
        // stands, and everything else is FontAwesome.
        var fontCls = a.fa.indexOf('icon-') === 0 ? a.fa : ('fa fa-' + a.fa);
        glyph.className = fontCls + (cls ? ' ' + cls : '') + ' asga-icon-fa';
        glyph.setAttribute('aria-hidden', 'true');
        return glyph;
      }
      var img = document.createElement('img');
      if (cls) img.className = cls;
      // Marks this as a card's own icon, which is the only kind fitIconInk()
      // may rescale: the drawer's icon is CA's, it carries its plate on the
      // image itself, and scaling it would scale that plate too. Set here
      // rather than tested through the DOM, because an icon already in the
      // browser's cache is measured in the same tick it is created, before
      // this element has been appended to anything.
      img.dataset.asgaCardIcon = '1';
      var ghAvatar = ghAvatarFor(a);
      img.src = a.ic || ghAvatar || ICON_FALLBACK;
      img.loading = 'lazy';
      img.alt = '';
      img.onerror = function (e) {
        // CA binds one error handler across every img on the page each time a
        // drawer renders, and it paints the Docker question mark on whatever
        // failed. This handler was assigned first, so stopping the event here
        // is what leaves the chain below in charge of its own fallbacks
        // instead of CA overwriting each one the moment it is chosen.
        if (e && e.stopImmediatePropagation) e.stopImmediatePropagation();
        if (ghAvatar && this.src !== ghAvatar && this.src.indexOf('github.com') < 0) { this.src = ghAvatar; return; }
        // github.com drops some of the avatar requests a full screen of cards
        // fires at once. Without a retry that transient miss became a permanent
        // question mark, on a card whose icon works perfectly on reload.
        if (ghAvatar && this.src.indexOf('github.com') >= 0 && !this.dataset.avatarRetry) {
          this.dataset.avatarRetry = '1';
          var im = this;
          setTimeout(function () { im.src = ghAvatar + '&retry=1'; }, 1200);
          return;
        }
        if (this.src.indexOf('question.png') < 0) this.src = ICON_FALLBACK;
      };
      if (ctBuilding) img.dataset.ctIcon = '1';
      watchTone(img);
      return img;
    }

    // CA publishes no icon for 511 of its 1182 repositories and serves the
    // Docker question mark for those, which is how the same maintainer ends up
    // with a face on the card and a placeholder in the drawer beside it.
    // applist.php already answers this for the grid by deriving their GitHub
    // avatar from the repository's own URL, so the drawer is handed the same
    // picture, and an app the catalog knows no repository for falls back to
    // the owner of its own GitHub links. Only the placeholder is replaced: a
    // maintainer who has published an icon keeps the one they chose, and it is
    // held there against CA's error handler like every other picture is.
    function paintMaintainerIcon(img, app) {
      if (!img || img.__asgaMaint) return;
      img.__asgaMaint = true;
      var cur = img.getAttribute('src') || '';
      var url = (cur && cur.indexOf('question.png') < 0) ? cur : ((app && app.mi) || ghAvatarFor(app));
      if (!url || url.indexOf('question.png') >= 0) { avatarGlyph(img); return; }
      holdImage(img, url, avatarGlyph);
    }
    // Nothing anywhere holds a picture of this maintainer. The card answers
    // that with a person glyph rather than a question mark, and so does the
    // drawer: the image is swapped for the same drawn mark, keeping whichever
    // of CA's classes sized the box it stood in. In the profile drawer the
    // image is wrapped in a lightbox link, and that goes with it rather than
    // being left behind to open a full-screen question mark.
    function avatarGlyph(img) {
      var host = img;
      var link = img.parentNode;
      if (link && link.tagName === 'A' && link.classList.contains('screenshot')) host = link;
      if (!host.parentNode) return;
      var span = document.createElement('span');
      span.className = img.className + ' asga-avatar-glyph';
      span.title = 'This maintainer has published no picture';
      span.insertAdjacentHTML('afterbegin', PERSON_ICON);
      host.parentNode.replaceChild(span, host);
    }
    function fixMaintainerIcon() {
      if (!isOn()) return;
      // Identified by what the app drawer HAS rather than by what the profile
      // drawer is not. Only the app drawer carries a Maintainer card, so its
      // heading is proof enough on its own, and asking that question cannot
      // misfire the way excluding the other drawer could: isRepoDrawer() reads
      // a class this file writes and a button CA writes, and either being left
      // behind by a previous drawer was enough to skip a card that was sitting
      // right there.
      if (!document.querySelector('#sidenavContent .popupInfoLeft .popupAuthorTitle')) return;
      // The app record is what carries the derived avatar, but a drawer opened
      // for an app the grid does not hold (CA restoring one from its cookie,
      // say) still gets the placeholder taken off it, since the icon CA
      // rendered is usually right and only ever needs holding in place.
      paintMaintainerIcon(document.querySelector('#sidenavContent img.popupAuthorIcon'), drawerApp());
    }
    // Which app the open drawer is showing. CA restores a drawer from its own
    // cookie on a page load, which never goes through openSidebar(), so its own
    // record of what is open is the fallback.
    function drawerApp() {
      var path = openPath || (window.data && window.data.sidebarapppath) || '';
      for (var i = 0; i < APPS.length; i++) { if (APPS[i].p === path) return APPS[i]; }
      return null;
    }
    // Every app this maintainer publishes, as a scrollable list in place of the
    // repository bio. The catalog is already in memory, so this needs no
    // request: the grid's own records carry the maintainer key (rn) that CA's
    // drawer is keyed by.
    // Twitter is X, and has been since 2023. CA still labels the link Twitter
    // and still draws the bird, both off its own .ca_twitter class: the glyph
    // is a FontAwesome ::before, so dropping the class is what removes it. The
    // mark that replaces it is inlined for the same reason every other icon in
    // this file is, so it draws in currentColor and follows the pill into the
    // accent on hover.
    var X_MARK = '<svg class="asga-x-mark" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-5.214-6.817L4.99 21.75H1.68l7.73-8.835L1.254 2.25H8.08l4.713 6.231zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg>';
    function retwitter(a) {
      if (!a.classList.contains('ca_twitter')) return;
      a.classList.remove('ca_twitter');
      a.textContent = 'X';
      a.title = 'This maintainer on X';
      a.insertAdjacentHTML('afterbegin', X_MARK);
    }
    // Every app the open profile drawer's maintainer publishes. CA keys this
    // drawer by the repository name it prints as the title, and the grid's own
    // records carry that same key in rn, so the catalog in memory answers
    // this without a request.
    function repoApps() {
      var nameEl = document.querySelector('#sidenavContent .popupName');
      var repo = nameEl ? nameEl.textContent.trim() : '';
      if (!repo) return [];
      var key = repo.toLowerCase();
      return APPS.filter(function (a) { return (a.rn || '').trim().toLowerCase() === key; });
    }
    function buildRepoApps(bio) {
      var mine = repoApps();
      if (!mine.length) return;   // nothing to show, leave CA's bio alone

      // The list is the grid's own cover cards, from the same builder and
      // the same click handler, so a maintainer's page shows their apps
      // exactly as the store does rather than as a second, flatter drawing
      // of the same facts. Until 2026.09.04h each app was a row: icon,
      // name and blurb, with the figures and dates in a right column.
      var list = document.createElement('div');
      list.className = 'asga-repo-apps asga-grid asga-repo-grid';
      ctMarkGrid(list);
      mine.sort(function (a, b) { return (a.sn || '').localeCompare(b.sn || ''); });
      mine.forEach(function (a) { list.appendChild(makeTile(a)); });
      list.addEventListener('click', tileClick);
      bio.parentNode.insertBefore(list, bio);
      bio.parentNode.removeChild(bio);
      // Statistics moves ABOVE the list. CA emits it as a sibling of the block
      // the list lives in, which put it after the list and pinned it to the
      // bottom of the drawer, so the list's own growing space opened as a band
      // of nothing between the two: a maintainer with one app got a single row
      // and then several hundred pixels of empty drawer. With the table sitting
      // directly under the header, the list starts where the table ends and
      // grows downward into that space instead, which is the direction it
      // actually grows as a maintainer publishes more.
      var links = document.querySelector('#sidenavContent .repoLinks');
      if (links && list.parentNode) list.parentNode.insertBefore(links, list);
      // A scroll container takes its scrollbar out of its own content box, so
      // without this every row would end a scrollbar's width short of the
      // drawer's right edge while starting flush against the left one. Pulling
      // the box out by that same width puts the scrollbar in the drawer's own
      // gutter and hands the rows the full column back. Measured rather than
      // assumed: the width differs between browsers, and it is zero outright
      // when the user has overlay scrollbars or the list is short enough not
      // to scroll.
      var sbw = list.offsetWidth - list.clientWidth;
      if (sbw > 0) list.style.marginRight = (-sbw) + 'px';
      fitRepoColumns(list);
    }

    // The drawer's grid picks its own column count the way fitColumns() does
    // for the store, from its own width: as many 340px cards as fit at 14px
    // gaps, one at the least. The drawer is not laid out on the frame it is
    // built, so a zero width is retried on the next frames rather than acted
    // on; fitTitles() then shrinks the names to the width they actually get.
    function fitRepoColumns(list, tries) {
      tries = tries || 0;
      var w = list.clientWidth;
      if (!w) {
        if (tries < 20) requestAnimationFrame(function () { fitRepoColumns(list, tries + 1); });
        return;
      }
      var cols = Math.max(1, Math.floor((w + 14) / (340 + 14)));
      list.style.setProperty('--asga-cols', cols);
      fitTitles(list);
    }

    // The two rows CA leaves out for anyone who does not publish Docker
    // containers. Its own counters are fed only by templates carrying a
    // Registry, so a maintainer of plugins alone gets neither row and a
    // maintainer of both gets a total that counts only half of what they make.
    // Both are answered here from the same dl figure the grid's cards print,
    // which covers a plugin's installs and a container's pulls alike, and CA's
    // own values are replaced rather than left beside ours so every profile
    // drawer reports the same six statistics on the same basis.
    //
    // The average divides by the apps that actually have a figure rather than
    // by all of them, which is CA's own definition: a maintainer whose newest
    // app has no count yet should not see their average fall because of it.
    //
    // a.rp is the owner/repo of the GitHub project an app is built from, and
    // a.s is that project's star count. Two templates by one maintainer often
    // package the SAME upstream project, so each distinct repository is
    // counted once rather than once per app: on a live catalog, "Firecrawl for
    // Unraid" publishes 5 apps that all point at one repository, and summing
    // per app reported 870,905 stars where the true figure is 174,181. 64 of
    // the 1,111 maintainers scanned are affected by this same duplication.
    //
    // The answer is null rather than 0 when nothing is known, which is what
    // keeps the row out of the table entirely: for a server with no GitHub
    // token configured every app's s is null, and for 258 of the 1,111
    // maintainers the scanner has matched no repository to any of their apps.
    function repoStarTotal(mine) {
      var seen = {}, total = 0, n = 0;
      for (var i = 0; i < mine.length; i++) {
        var a = mine[i];
        if (a.s == null || !a.rp) continue;
        if (seen[a.rp]) continue;
        seen[a.rp] = 1;
        total += a.s;
        n++;
      }
      return n ? total : null;
    }
    function fixRepoStats(mine) {
      var table = document.querySelector('#sidenavContent .repoTable');
      if (!table) return;
      var total = 0, counted = 0;
      mine.forEach(function (a) { if (a.dl > 0) { total += a.dl; counted++; } });
      if (counted) {
        setRepoRow(table, 'Total Known Downloads', total.toLocaleString());
        setRepoRow(table, 'Average Downloads Per App', Math.round(total / counted).toLocaleString());
      }
      // CA's own count reads 0 for a maintainer whose templates its popup
      // loop does not match (Binhex's 64 apps read as none), while the apps
      // themselves are listed right under the table. The list is the count.
      var appsRow = repoRowByLabel(table, 'Total Applications');
      var appsCell = appsRow ? appsRow.querySelector('.repoRight') : null;
      if (appsCell && parseInt(appsCell.textContent.replace(/[^0-9]/g, '') || '0', 10) === 0 && mine.length) {
        appsCell.textContent = mine.length.toLocaleString();
      }
      // CA keeps no statistic on GitHub stars at all. This one lands directly
      // above Total Docker Applications, and the tooltip says plainly that it
      // totals the upstream projects a maintainer packages, not their own work.
      var stars = repoStarTotal(mine);
      if (stars != null) {
        var starRow = setRepoRow(table, 'Total GitHub Stars', stars.toLocaleString(), 'Total Docker Applications');
        if (starRow) starRow.title = 'Combined stars of the GitHub projects this maintainer packages, each project counted once. These are the upstream projects, not this maintainer\'s own repositories.';
      }
      // A count of zero is not a statistic, it is a row saying this maintainer
      // does not do a thing nobody asked whether they did. CA prints all three
      // regardless: its own guard on the language row is an isset() against a
      // variable it initialises to zero at the top, so the test can never fail.
      // Total Applications stays whatever it reads, because that one is the
      // headline the rest of the table qualifies.
      ['Total Docker Applications', 'Total Plugin Applications', 'Total Languages'].forEach(function (label) {
        dropRepoRowIfZero(table, label);
      });
    }
    // CA runs every label in this table through its own tr(), so a row is
    // recognized by asking tr() the same question rather than by matching the
    // English text, which would find nothing on a server in any other language.
    // Shared by setRepoRow and dropRepoRowIfZero, which used to each run this
    // same scan on their own.
    function repoRowByLabel(table, english) {
      var want = caLabel(english);
      for (var i = 0; i < table.rows.length; i++) {
        var left = table.rows[i].querySelector('.repoLeft');
        if (left && left.textContent.trim() === want) return table.rows[i];
      }
      return null;
    }
    // Where a statistic sits in this table is part of what it says, so a
    // caller building a new row can name beforeEnglish, the row it should land
    // above, rather than always landing at the bottom. Appending is the
    // fallback when that row is not present. Either way the row itself is
    // returned, so the caller can go on to set something CA's own markup has
    // no row for, such as a title tooltip.
    function setRepoRow(table, english, value, beforeEnglish) {
      var want = caLabel(english);
      var body = table.tBodies[0] || table;
      var row = repoRowByLabel(table, english);
      if (row) {
        var right = row.querySelector('.repoRight');
        if (right) { right.textContent = value; return row; }
      }
      var tr = document.createElement('tr');
      var td1 = document.createElement('td');
      td1.className = 'repoLeft';
      td1.textContent = want;
      var td2 = document.createElement('td');
      td2.className = 'repoRight';
      td2.textContent = value;
      tr.appendChild(td1);
      tr.appendChild(td2);
      // Inserted against the anchor's OWN parent rather than the tbody this
      // function would otherwise append to. The two are the same element on
      // every table CA emits, but insertBefore throws when they are not, and
      // this runs inside the drawer's mutation observer, where a throw would
      // take the rest of that pass with it and leave the panel held on Loading
      // until its failsafe fires.
      var anchor = beforeEnglish ? repoRowByLabel(table, beforeEnglish) : null;
      if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(tr, anchor);
      else body.appendChild(tr);
      return tr;
    }
    // CA runs every label in this table through its own tr(), so a row is found
    // by asking tr() the same question rather than by matching English text,
    // which would match nothing on a server in any other language.
    function dropRepoRowIfZero(table, english) {
      var row = repoRowByLabel(table, english);
      if (!row) return;
      var right = row.querySelector('.repoRight');
      var n = right ? right.textContent.replace(/[^0-9]/g, '') : '';
      if (n === '' || parseInt(n, 10) === 0) row.parentNode.removeChild(row);
    }

    // The two buttons inside CA's own drawer that swap it for another one:
    // Profile, and BACK. Neither went through the blank-until-finished hold
    // every opener on the grid's side already uses, so both of them dropped
    // the reader into CA's half-built markup and then moved it around under
    // them. Both wait now. BACK used to repaint from a stash instead, which
    // was the same false economy openSidebar has stopped making: CA's own
    // request runs behind any repaint and lands on top of it either way, so
    // all the stash ever did was show the reader one finished drawer and then
    // replace it with another.
    function wireDrawerNav() {
      if (document.body.__asgaDrawerNav) return;
      document.body.__asgaDrawerNav = true;
      document.addEventListener('click', function (e) {
        if (!isOn() || !e.target.closest) return;
        var repoBtn = e.target.closest('#sidenavContent .repoPopup');
        var backBtn = e.target.closest('#sidenavContent .popUpBack');
        if (!repoBtn && !backBtn) return;
        // CA's own handler does the opening; this only records how to do it
        // again, reading window.data at retry time since CA keeps the current
        // repository and app there.
        lastDrawerOpen = repoBtn ? function () {
          holdDrawer(); try { window.showRepoPopup(window.data && window.data.repository); } catch (e) {}
        } : function () {
          try { openSidebar(window.data.sidebarapppath, window.data.sidebarappname); } catch (e) {}
        };
        holdDrawer();
      }, true);
    }
    // The maintainer profile drawer, tidied the same way the app drawer is.
    //
    // CA files the repository link as a row of its Statistics table, where it
    // is the only row with no value and the only thing in the table that is not
    // a number. It moves up to sit with See All Apps and Favourite, which is
    // where a link belongs. CA also emits CLOSE before BACK, so BACK lands to
    // the right of the close control; the order is flipped in CSS rather than
    // by moving nodes, since both are CA's own markup.
    function fixRepoDrawer() {
      if (!isOn()) return;
      var bio = document.querySelector('#sidenavContent .popupRepoDescription');
      if (!bio) return;
      var host = bio.parentNode;
      if (!host || host.__asgaRepo) return;
      host.__asgaRepo = true;
      // The stylesheet keys the whole profile-drawer theme off this class rather
      // than off .popupRepoDescription, because buildRepoApps below deletes that
      // bio element and every :has() rule that named it would die with it. CA
      // replaces the children of #sidenavContent on each open, so this marker
      // cannot leak into the next app drawer.
      host.classList.add('asga-repo-drawer');
      watchTone(document.querySelector('#sidenavContent .popupIcon img'));
      var actions = document.querySelector('#sidenavContent .ca_repoSearchPopUp');
      actions = actions && actions.parentNode;
      if (!actions) return;
      // CA only prints the Repository URL row when the server is in its own
      // developer mode, so on an ordinary install everything below this used
      // to be unreachable: the whole function returned the moment the link was
      // missing. Now the only thing that depends on the link is the link.
      var link = document.querySelector('#sidenavContent .repoTable a.popUpLink');
      if (link) {
        var row = link.closest ? link.closest('tr') : null;
        var btn = document.createElement('a');
        btn.className = 'caButton asga-repo-url';
        btn.href = link.getAttribute('href') || '#';
        btn.target = '_blank';
        btn.rel = 'noopener';
        btn.textContent = link.textContent.trim() || 'Repository';
        btn.title = 'Open this maintainer\'s repository';
        actions.appendChild(btn);
        if (row && row.parentNode) row.parentNode.removeChild(row);
      }

      // See All Apps reads Show All Apps, to pair with the Show App button on
      // each row of the list below: one shows the whole catalog filtered to
      // this maintainer, the other shows a single app.
      var allBtn = document.querySelector('#sidenavContent .ca_repoSearchPopUp');
      if (allBtn && /see all apps/i.test(allBtn.textContent)) allBtn.textContent = 'Show All Apps';

      // Web Page, Forum Profile and the rest are the maintainer's own links.
      // CA files them in a block of their own below the bio, which left the
      // header holding three buttons and a second run floating further down.
      // They join the header run so every action for this maintainer is in one
      // place, and the empty wrapper goes with them.
      var linkArea = document.querySelector('#sidenavContent .repoLinkArea');
      if (linkArea) {
        var links = [].slice.call(linkArea.querySelectorAll('a.appIconsPopUp'));
        links.forEach(function (a) { retwitter(a); actions.appendChild(a); });
        // CA nests the whole Statistics block inside .repoLinks alongside the
        // link area, so the wrapper only goes when moving the links out has
        // genuinely emptied it. The old test asked whether any anchor was
        // left, which the Repository URL row above had already taken away, and
        // the statistics table went out of the drawer with it.
        var wrap = linkArea.closest ? linkArea.closest('.repoLinks') : null;
        if (linkArea.parentNode) linkArea.parentNode.removeChild(linkArea);
        if (wrap && !wrap.children.length && wrap.parentNode) wrap.parentNode.removeChild(wrap);
      }

      // The bio CA prints here is whatever the maintainer wrote about their
      // repository, which on this drawer answers a question nobody asked: the
      // reason to open a maintainer is to see what they make. It is replaced by
      // the list of their apps, each with its icon, name, blurb and a way
      // through to it.
      var mine = repoApps();
      // The profile drawer's own header icon is the same repository picture, so
      // it takes the same fallback. Any one of this maintainer's apps carries
      // it, since mi is a property of the repository rather than of the app.
      // Called even when the grid holds none of their apps: with no record to
      // read a face off, the placeholder still becomes this plugin's own person
      // glyph rather than a Docker question mark.
      paintMaintainerIcon(document.querySelector('#sidenavContent .popupIcon img'), mine[0] || null);
      fixRepoStats(mine);
      buildRepoApps(bio);
    }
    function fixDrawerDetails() {
      if (!isOn()) return;
      var table = document.querySelector('#sidenavContent .popupTable.contents');
      // Marked in the DOM rather than with a property on the node. This
      // function ADDS rows, so running it twice on one table is two Last
      // Update rows and two GitHub stars rows, and a property is exactly the
      // kind of mark that goes missing: it is lost the moment the markup is
      // written back through innerHTML, which is how a drawer restored from a
      // stash used to arrive already carrying our rows while looking untouched.
      // An attribute is part of the markup and survives that round trip.
      if (!table || table.getAttribute('data-asga-details')) return;
      table.setAttribute('data-asga-details', '1');
      var app = drawerApp();
      if (!app) return;

      // Added is the third row CA emits and is the only one always present, so
      // it is found by position. Matching its label would break on every
      // non-English server, since CA runs every one of these through tr().
      var addedRow = table.rows.length > 2 ? table.rows[2] : null;
      var addedCell = addedRow && addedRow.querySelector('.popupTableRight');
      // The same date the card shows, once addeddate.php has found a better one.
      var addTs = addedMap[app.p] > 0 ? addedMap[app.p] : app.fs;
      if (addedCell && addTs) {
        addedCell.textContent = absDate(addTs, false) + ageBracket(addTs, false);
        addedCell.title = absDate(addTs, app.fx !== 1 && addTs > 1433649600);
      }

      // The Last Update row is found by the id CA hangs on it rather than by
      // its label, for the same translation reason. This whole block is
      // skippable rather than an early return, because stars and downloads
      // below still need to run even on the apps that qualify for neither a
      // CA row nor a built one.
      var span = table.querySelector('td.popupTableRight span[id^="template"]');
      var luRow = span ? span.parentNode.parentNode : null;
      if (span) span.removeAttribute('id');
      // CA omits this row for plugins, and for any app pinned to a tag other
      // than :latest, because the only date CA has is the repository's rather
      // than that tag's. Both now have a real answer here: a plugin's version
      // number IS its release date, and lastupdate.php resolves the exact tag
      // from the registry rather than the repository, so the row is built in
      // both cases.
      if (!luRow && ((app.lu && app.lk === 'v') || (app.ty === 'docker' && app.ri))) luRow = buildDetailRow(table, 'Last Update');
      if (luRow) {
        var luCell = luRow.querySelector('.popupTableRight');
        if (luCell) {
          // CA labels this one row "Last Update:" while every other row in the
          // table goes without a colon. Sitting three rows down that was easy
          // to miss; directly under Added it is the only punctuation in the
          // column.
          var luLabel = luRow.querySelector('.popupTableLeft');
          if (luLabel) luLabel.textContent = luLabel.textContent.replace(/\s*:\s*$/, '');
          if (addedRow && addedRow.parentNode) addedRow.parentNode.insertBefore(luRow, addedRow.nextSibling);
          if (app.lu) setLuCell(luCell, app.lu, app.lk);
          if (!app.lu || luStale(app)) resolveLastUpdate(app, luCell);
        }
      }

      // The maintainer belongs with the app's identity, not filed under the
      // change log. CA emits it as the second card inside .popupInfoSection,
      // after Details, which puts it below the Attention notice and the
      // statistics. Moved up to sit directly under the description, above
      // Attention, so who made this is answered before anything is said about
      // it. Matched by the heading it contains rather than by position, since
      // CA omits the whole card for an app with no repository.
      var maint = document.querySelector('#sidenavContent .popupInfoLeft:has(.popupAuthorTitle)');
      var desc = document.querySelector('#sidenavContent .popupDescription');
      if (maint && desc && desc.parentNode) desc.parentNode.insertBefore(maint, desc.nextSibling);

      // Stars then downloads, directly under whichever of Last Update / Added
      // is the last row placed above, so the run reads as one story: when it
      // arrived, when it last changed, how popular it is upstream, how popular
      // it is here. insertBefore against the anchor's own nextSibling each
      // time keeps the second insert from pushing the first out of order.
      var anchor = luRow || addedRow;
      if (anchor && anchor.parentNode && app.s != null) {
        var starRow = buildDetailRow(table, 'GitHub stars');
        anchor.parentNode.insertBefore(starRow, anchor.nextSibling);
        var starCell = starRow.querySelector('.popupTableRight');
        starCell.textContent = app.s.toLocaleString();
        starCell.title = starTitle(app.s);
        anchor = starRow;
      }
      if (anchor && anchor.parentNode && app.dl > 0) {
        var dlRow = rowByLabel(table, 'Downloads') || buildDetailRow(table, 'Downloads');
        anchor.parentNode.insertBefore(dlRow, anchor.nextSibling);
        var dlCell = dlRow.querySelector('.popupTableRight');
        dlCell.textContent = app.dl.toLocaleString();
        dlCell.title = downloadTitle(app.dl, app.ty, app.dz);
      }
    }
    // 721 templates name a readme and neither this grid nor CA's own drawer
    // ever linked it. It joins the run of actions in the drawer header, as
    // CA's own markup would have written it, so it reads as one more thing you
    // can do with the app rather than as something bolted on.
    function addReadmeButton() {
      if (!isOn() || isRepoDrawer()) return;
      var info = document.querySelector('#sidenavContent .popupInfo');
      if (!info || info.querySelector('.asga-readme-btn')) return;
      var app = drawerApp();
      if (!app || !app.rm) return;
      var btn = document.createElement('a');
      btn.className = 'caButton asga-readme-btn';
      btn.href = app.rm;
      btn.target = '_blank';
      btn.rel = 'noopener';
      btn.textContent = 'Readme';
      btn.title = 'Open this app\'s readme in a new tab';
      info.appendChild(btn);
    }
    // Five sections of this drawer arrive as a bare heading with loose text
    // sitting under it, while every other section (Description, Maintainer,
    // Details, Spotlight, the moderator comment) sits inside a gray card, so
    // the drawer read as two different designs stacked on top of each other.
    // CA emits Additional Requirements, the Trends chart, a changelog, the
    // Template Errors block and the maintainer profile's Statistics table as
    // flat siblings with no container of their own, so there is nothing for a
    // stylesheet to select and the wrapper has to be built by hand instead.
    //
    // A section runs from its heading down to the element before the next
    // thing that is either another heading or a block that already stands on
    // its own, and SECTION_STOP names that whole set. The test asks whether
    // the next element IS one of those or CONTAINS one, because CA wraps the
    // Details table in an unclassed div and the closing "statistics gathered
    // every 30 days" footnote in another, and a plain SECTION_STOP match
    // against the element itself would miss both of those wrapper divs even
    // though neither belongs inside the section sitting above it.
    //
    // It needs no idempotency flag of its own. Wrapping moves the heading out
    // of the host's direct children and into the new card, so a second pass
    // over host.children simply does not find it there again, which matters
    // because this runs on every mutation of the drawer.
    var SECTION_HEADS = '.additionalRequirementsHeader, .chartTitle, .changelogTitle, .templateErrors, .repoStats';
    var SECTION_STOP = SECTION_HEADS + ', .ca_popupIconArea, .popupCloseArea, .popupDescription, .popupInfoLeft, .popupInfoSection, .spotlightPopup, .modComment, .ca_note';
    // CA spells this the British way, in its markup and in its class name
    // alike (ca_favouriteRepo). The button is renamed the same guarded way
    // "See All Apps" becomes "Show All Apps" in the profile drawer: only when
    // the text is still the exact English CA shipped, so a server running a
    // language pack keeps whatever that pack translated it to rather than
    // having an English word forced back over it. CA emits this button in two
    // places, the profile drawer's header and the app drawer's maintainer
    // card, so it is matched by class across the whole panel rather than
    // inside either one.
    function renameFavourite() {
      if (!isOn()) return;
      var btns = document.querySelectorAll('#sidenavContent .ca_favouriteRepo');
      for (var i = 0; i < btns.length; i++) {
        if (btns[i].textContent.trim() === 'Favourite') btns[i].textContent = 'Favorite';
      }
    }

    function cardSections() {
      if (!isOn()) return;
      // Two hosts, not one. The app drawer hangs its sections off .popupContent,
      // but the maintainer profile puts its Statistics heading and table inside
      // a .repoLinks of their own, a sibling of that element rather than a child
      // of it, so a scan of one host walked straight past the profile drawer's
      // only section and left it the last split card in the plugin.
      var hosts = [
        document.querySelector('#sidenavContent .popupContent') || document.querySelector('#sidenavContent .popup'),
        document.querySelector('#sidenavContent .repoLinks')
      ];
      for (var h = 0; h < hosts.length; h++) if (hosts[h]) cardSectionsIn(hosts[h]);
    }
    function cardSectionsIn(host) {
      var kids = [].slice.call(host.children);
      for (var i = 0; i < kids.length; i++) {
        var head = kids[i];
        if (!head.matches || !head.matches(SECTION_HEADS)) continue;
        var card = document.createElement('div');
        card.className = 'asga-card';
        head.parentNode.insertBefore(card, head);
        var el = head;
        while (el) {
          var next = el.nextElementSibling;
          card.appendChild(el);
          if (!next) break;
          if (next.matches(SECTION_STOP) || next.querySelector(SECTION_STOP)) break;
          el = next;
        }
      }
    }
    // CA's own markup for a Details row, so the drawer's stylesheet applies to
    // this one exactly as it does to the rows CA wrote. The label loses CA's
    // trailing colon, which no other row in the table carries. Shared by the
    // Last Update, GitHub stars and Downloads rows, since all three are this
    // same two-cell shape with only the label differing.
    function buildDetailRow(table, label) {
      var tr = document.createElement('tr');
      var td1 = document.createElement('td');
      td1.className = 'popupTableLeft';
      td1.textContent = label;
      var td2 = document.createElement('td');
      td2.className = 'popupTableRight';
      tr.appendChild(td1); tr.appendChild(td2);
      (table.tBodies[0] || table).appendChild(tr);
      return tr;
    }
    function ageBracket(ts, dayOnly) {
      var rel = relDate(ts, dayOnly);
      return rel ? ' (' + rel + ')' : '';
    }
    function setLuCell(cell, ts, kind) {
      cell.textContent = absDate(ts, false) + ageBracket(ts, kind !== 'r');
      cell.title = kind === 'v'
        ? 'Release date of this plugin\'s current version, read from the version number itself.'
        : 'When this app\'s image was last published to its container registry.\n' + absDate(ts, true);
    }
    // CA only re-checks a registry every week or so, so its LastUpdate goes
    // stale the moment an image is pushed again. A CA date whose check is
    // over a day old is asked of the registry again.
    function luStale(a) {
      return a.lk === 'r' && a.ls > 0 && Date.now() / 1000 - a.ls > 86400;
    }
    // Keeps the newer of what the app already carries and a registry answer.
    // A push time dated in the future is never taken. True when it changed.
    function takeNewerLu(a, ts) {
      if (!ts || ts > Math.floor(Date.now() / 1000) || ts <= (a.lu || 0)) return false;
      a.lu = ts; a.lk = 'r';
      return true;
    }
    // Nothing in CA's feed, or CA's date is stale, so ask the registry that
    // actually hosts the image. The answer is written back onto the catalog
    // entry as well, so the app's own card carries the date the next time the
    // grid repaints. A stale CA date stays on screen while the check runs.
    function resolveLastUpdate(app, cell) {
      var ref = app.ri || '';
      if (!ref || app.ty !== 'docker') { if (!app.lu) cell.textContent = 'N/A'; return; }
      var done = function (ts) {
        // the drawer can be closed or already showing another app by the time
        // this lands, and writing into a detached cell would be invisible at
        // best and wrong at worst
        if (!document.contains(cell)) return;
        if (takeNewerLu(app, ts)) { setLuCell(cell, app.lu, 'r'); repaintDate(app); }
        else if (!app.lu) cell.textContent = 'N/A';
      };
      if (regDates[ref] != null) { done(regDates[ref]); return; }
      if (!app.lu) cell.textContent = 'Checking…';
      fetch(PREFIX + 'lastupdate.php?repo=' + encodeURIComponent(ref))
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { var ts = (j && j.ts) || 0; regDates[ref] = ts; done(ts); })
        .catch(function () { regDates[ref] = 0; done(0); });
    }

    function openLightbox(srcs, idx) {
      if (!srcs.length) return;
      var i = idx;
      var ov = document.createElement('div');
      ov.className = 'asga-lightbox';
      ov.innerHTML = '<span class="asga-lb-close">✕</span>' +
        (srcs.length > 1 ? '<span class="asga-lb-nav asga-lb-prev">‹</span><span class="asga-lb-nav asga-lb-next">›</span>' : '') +
        '<img class="asga-lb-img" alt="">';
      var imgEl = ov.querySelector('.asga-lb-img');
      var show = function () { imgEl.src = srcs[(i + srcs.length) % srcs.length]; };
      show();
      var close = function () { ov.remove(); document.removeEventListener('keydown', key, true); };
      var key = function (ev) { if (ev.key === 'Escape') { ev.stopImmediatePropagation(); close(); } else if (ev.key === 'ArrowRight') { i++; show(); } else if (ev.key === 'ArrowLeft') { i--; show(); } };
      ov.addEventListener('click', function (ev) {
        if (ev.target.classList.contains('asga-lb-close') || ev.target === ov) return close();
        if (ev.target.classList.contains('asga-lb-next')) { i++; show(); }
        else if (ev.target.classList.contains('asga-lb-prev')) { i--; show(); }
      });
      document.addEventListener('keydown', key, true);
      document.body.appendChild(ov);
    }

    // The modern view's own replacement for CA's Attention confirm (its
    // popupInstallXML), shown before an install when the template carries extra
    // requirements, a moderator note, or a port that is already taken. text is
    // rendered as plain lines, never HTML, since it comes from a third-party
    // template.
    // The plugin's one confirm dialog. Its header is the drawer's own header
    // (same classes: title left, X close right, divider below) so a dialog and
    // a drawer read as one system. opts.title names what is being confirmed and
    // opts.ok names the action; with no onOk it is a notice with a single OK.
    function attentionModal(text, onOk, opts) {
      opts = opts || {};
      var ov = document.createElement('div');
      ov.className = 'asga-modal-ov';

      var modal = document.createElement('div');
      modal.className = 'asga-modal';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'asga-modal-title');

      var header = document.createElement('div');
      header.className = 'asga-drawer-header';
      var title = document.createElement('h2');
      title.id = 'asga-modal-title';
      title.className = 'asga-drawer-title';
      title.textContent = opts.title || 'Attention';
      var xWrap = document.createElement('div');
      xWrap.className = 'asga-drawer-actions';
      var xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.className = 'asga-drawer-close';
      xBtn.title = 'Close';
      xBtn.setAttribute('aria-label', 'Close');
      xBtn.textContent = '✕';
      xWrap.appendChild(xBtn);
      header.appendChild(title);
      header.appendChild(xWrap);
      modal.appendChild(header);

      var body = document.createElement('div');
      body.className = 'asga-modal-body';
      // A blank line separates one notice from the next (the requirements text
      // from the port warning, say). Dropping it would leave both reading as one
      // run of prose, so it is carried across as extra space above the paragraph
      // that followed it rather than as an empty paragraph.
      var gap = false;
      String(text).split('\n').forEach(function (line) {
        if (!line.trim()) { gap = true; return; }
        var p = document.createElement('p');
        if (gap && body.firstChild) p.className = 'asga-modal-break';
        gap = false;
        p.textContent = line;
        body.appendChild(p);
      });
      if (opts.extra) body.appendChild(opts.extra);
      modal.appendChild(body);

      var actions = document.createElement('div');
      actions.className = 'asga-modal-actions';
      // Cancel first, the action last at the right edge, the order Unraid's
      // own dialogs use.
      var cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'asga-modal-btn asga-modal-cancel';
      cancelBtn.textContent = opts.cancel || 'Cancel';
      var okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'asga-modal-btn asga-modal-ok' + (opts.okClass ? ' ' + opts.okClass : '');
      okBtn.textContent = onOk ? (opts.ok || 'OK') : 'OK';
      if (onOk) actions.appendChild(cancelBtn);
      actions.appendChild(okBtn);
      modal.appendChild(actions);

      ov.appendChild(modal);

      var from = document.activeElement;
      var close = function () {
        ov.remove(); document.removeEventListener('keydown', key, true);
        if (from && from !== document.body && from.isConnected) try { from.focus({ preventScroll: true }); } catch (e) {}
      };
      // CA closes the sidebar behind on the same key, so Escape stops here
      var key = function (ev) { if (ev.key === 'Escape') { ev.stopImmediatePropagation(); close(); } };
      okBtn.addEventListener('click', function () { close(); if (onOk) onOk(); });
      cancelBtn.addEventListener('click', function () { close(); if (opts.onCancel) opts.onCancel(); });
      xBtn.addEventListener('click', close);
      ov.addEventListener('click', function (ev) { if (ev.target === ov) close(); });
      document.addEventListener('keydown', key, true);

      document.body.appendChild(ov);
      // preventScroll: on a short window the overlay scrolls, and focusing OK
      // would open the dialog already scrolled past the text it is asking about.
      try { okBtn.focus({ preventScroll: true }); } catch (e) { okBtn.focus(); }
    }

    // ---- Links in the sidebar ----
    //
    // CA prints a web address in a description, a maintainer's note or a
    // changelog as plain text. linkText() makes each one a real link, and
    // wireLinks() asks before any of the sidebar's links, buttons and Support
    // menu entries leaves the server, in this plugin's own dialog rather than
    // Unraid's. The answer to Always Allow is kept where Unraid keeps its own
    // (the allowedDomains cookie), so a site allowed there is allowed here.
    var LINK_RE = /(?:https?:\/\/|\bwww\.)[^\s<>"'`\u201c\u201d\u2018\u2019]+/gi;
    // a real public site: not an address a template gives as an example of
    // where the app will answer (http://192.168.1.5:8080, http://tower.local)
    function siteUrl(text) {
      var u;
      if (/^www\.[^.\/]*(?:\/|$)/i.test(text)) return null;
      try { u = new URL(/^www\./i.test(text) ? 'https://' + text : text); } catch (e) { return null; }
      if (!/^https?:$/.test(u.protocol) || !/\.(?:[a-z]{2,}|xn--[a-z0-9-]+)$/i.test(u.hostname)) return null;
      return /\.(?:local|lan|home|internal|localdomain|arpa|test|example|invalid)$/i.test(u.hostname) ? null : u;
    }
    function linkText() {
      if (!isOn()) return;
      var host = document.getElementById('sidenavContent');
      if (!host || !/https?:\/\/|www\./i.test(host.textContent)) return;
      var walk = document.createTreeWalker(host, NodeFilter.SHOW_TEXT, null), nodes = [], n;
      while ((n = walk.nextNode())) {
        if (/https?:\/\/|www\./i.test(n.nodeValue) && !n.parentNode.closest('a, button, .caButton, .ca_href, script, style, textarea, select')) nodes.push(n);
      }
      nodes.forEach(function (node) {
        var text = node.nodeValue, out = document.createDocumentFragment(), at = 0, m, any = false;
        LINK_RE.lastIndex = 0;
        while ((m = LINK_RE.exec(text))) {
          // the sentence's own punctuation is not part of the address, and
          // neither is a bracket that was opened before it
          // two addresses run together (a;b) are two links
          var t = m[0].split(/[;,|](?=https?:\/\/)/)[0];
          LINK_RE.lastIndex = m.index + t.length;
          t = t.replace(/[.,;:!?*]+$/, '');
          while (/[)\]}]$/.test(t)) {
            var c = t.slice(-1), o = { ')': '(', ']': '[', '}': '{' }[c];
            if (t.split(o).length >= t.split(c).length) break;
            t = t.slice(0, -1).replace(/[.,;:!?*]+$/, '');
          }
          var u = siteUrl(t);
          if (!u) continue;
          any = true;
          out.appendChild(document.createTextNode(text.slice(at, m.index)));
          var a = document.createElement('a');
          a.className = 'asga-textlink'; a.href = u.href; a.target = '_blank'; a.rel = 'noopener';
          a.textContent = t;
          out.appendChild(a);
          at = m.index + t.length;
        }
        if (!any) return;
        out.appendChild(document.createTextNode(text.slice(at)));
        node.parentNode.replaceChild(out, node);
      });
    }
    function allowedSites() {
      try { return JSON.parse(window.jQuery.cookie('allowedDomains')) || {}; } catch (e) { return {}; }
    }
    // Unraid's own sites open without asking, as they do everywhere else in
    // Unraid. ca.unraid.net/cdn is not one of them: it only passes the visitor
    // on to wherever the template's author pointed it.
    function leavesUnraid(u) {
      if (u.host === location.host) return false;
      if (u.hostname === 'ca.unraid.net') return true;
      return !/(^|\.)(my)?unraid\.net$/i.test(u.hostname);
    }
    function externalLink(u) {
      var relay = u.hostname === 'ca.unraid.net';
      var extra = document.createElement('div');
      var box = document.createElement('div');
      box.className = 'asga-modal-url';
      var site = document.createElement('b');
      site.textContent = u.hostname;
      if (relay) box.appendChild(site);
      else {
        box.appendChild(document.createTextNode(u.protocol + '//'));
        box.appendChild(site);
        var rest = u.href.slice(u.href.indexOf(u.host) + u.hostname.length);
        box.appendChild(document.createTextNode(rest === '/' ? '' : rest));
      }
      extra.appendChild(box);
      var allow = addSettingsSwitch(extra, 'asga-link-allow', 'Always Allow ' + u.hostname, 'on', 'off');
      allow.value = 'off';
      attentionModal(relay
        ? 'This link opens another website in a new tab. It goes through Unraid\u2019s link service, which sends you to the page the app\u2019s maintainer chose.'
        : 'This link opens another website in a new tab. It is not part of Unraid.',
        function () {
          if (allow.value === 'on') {
            var ok = allowedSites();
            ok[u.hostname] = true;
            try { window.jQuery.cookie('allowedDomains', JSON.stringify(ok), { expires: 3650 }); } catch (e) {}
          }
          openExt(u.href);
        }, { title: 'External Link', ok: 'Open Site', extra: extra });
    }
    function wireLinks() {
      if (document.body.__asgaLinks) return;
      document.body.__asgaLinks = true;
      // Capture, so this answers before the handler Unraid (or CA, on older
      // versions) hangs on every link in the page.
      document.addEventListener('click', function (e) {
        if (!isOn() || !e.target.closest) return;
        var el = e.target.closest('a[href], .ca_href');
        if (!el || !el.closest('.sidenav, .dropdown-context, .asga-drawer-panel') || el.closest('.screenshot')) return;
        var u;
        try { u = new URL((el.classList.contains('ca_href') ? el.getAttribute('data-href') : el.getAttribute('href')).trim(), location.href); } catch (err) { return; }
        if (!/^https?:$/.test(u.protocol) || !leavesUnraid(u)) return;
        e.preventDefault(); e.stopImmediatePropagation();
        // the Support menu closes on a click anywhere, and this one stops here
        if (el.closest('.dropdown-context')) document.documentElement.click();
        if (allowedSites()[u.hostname]) openExt(u.href);
        else externalLink(u);
      }, true);
    }

    // CA never opens the template editor directly: it POSTs createXML first, which
    // rewrites the template for THIS server (br0/eth0 fallback, missing-disk path
    // remapping, themed icon) before the editor reads it. Skipping that step, and
    // percent-encoding the path CA passes raw, is why the modern grid's Install
    // used to land on an editor that could not build the container.
    function createAndOpen(p) {
      if (typeof window.post === 'function') {
        window.post({ action: 'createXML', xml: p, type: 'default' }, function (r) {
          if (r && r.status === 'ok') openTemplate(p);
          else attentionModal((r && r.error) || 'The template could not be prepared for install.', null, { title: 'Install Failed' });
        });
        return;
      }
      fetch('/plugins/community.applications/include/exec.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: csrfBody(new URLSearchParams({ action: 'createXML', type: 'default', xml: p })),
        credentials: 'same-origin'
      }).then(function (r) { return r.json(); }).then(function (r) {
        if (r && r.status === 'ok') openTemplate(p);
      }).catch(function () {});
    }

    function openTemplate(p) {
      try { window.open('/Apps/AddContainer?xmlTemplate=default:' + p, '_blank', 'noopener'); } catch (e) {}
    }

    // Install in a NEW tab. Docker apps run CA's createXML step (see
    // createAndOpen) then open its template editor at /Apps/AddContainer;
    // plugins open CA's plugin-install page. Same targets CA uses, just forced
    // into a new tab.
    function installApp(tile) {
      var p = tile.getAttribute('data-apppath'), ty = tile.getAttribute('data-type');
      if (tile.getAttribute('data-incompatible')) return;
      if (ty === 'plugin') {
        // plugins: let CA drive its own plugin install (its flow differs from docker)
        openSidebar(p, tile.getAttribute('data-appname'));
        return;
      }
      // Nothing to install into, or nothing that would run if there were. The
      // card already says which, so this is a silent refusal rather than a
      // second telling.
      if (!docker.running) return;

      var notice = tile.getAttribute('data-requires') || '';
      var ports = (tile.getAttribute('data-ports') || '').split(',').filter(function (x) { return x !== ''; });
      if (ports.length && Array.isArray(window.portsInUse)) {
        var inUse = window.portsInUse.map(String);
        var collides = ports.some(function (port) { return inUse.indexOf(String(port)) !== -1; });
        if (collides) {
          var warn = 'One or more ports used by this application are already in use by another service or app running on your server. You will need to adjust the host ports accordingly on the template.';
          notice = notice ? (notice + '\n\n' + warn) : warn;
        }
      }

      if (notice) {
        attentionModal(notice, function () { createAndOpen(p); }, { title: 'Before You Install', ok: 'Install' });
      } else {
        createAndOpen(p);
      }
    }

    // A real arrival date, asked of addeddate.php for every app. For the apps
    // CA never dated it reads a plugin's own changelog. For the rest it reads
    // when the template was first committed to its maintainer's repository,
    // because CA's date is the feed build that first carried the app and one
    // build stamps every app published in the days since the last. Either
    // answer is -1 when nothing trustworthy is found. Answers are cached on
    // flash, so this costs a request once per app for the life of the install.
    var addedMap = {};
    var addedPending = {};
    var addedTimer = null;
    function queueAdded(a) {
      if (!a || !a.p || !a.fs) return;
      if (addedMap[a.p] !== undefined) return;
      addedPending[a.p] = true;
      if (!addedTimer) addedTimer = setTimeout(flushAdded, 200);
    }
    function flushAdded() {
      addedTimer = null;
      var paths = Object.keys(addedPending);
      if (!paths.length) return;
      var batch = paths.slice(0, 60);
      bgFetch(PREFIX + 'addeddate.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window.csrf_token || '' },
        body: JSON.stringify({ p: batch })
      }).then(function (j) {
          batch.forEach(function (p) {
            addedMap[p] = (j && j[p] !== undefined) ? j[p] : -1;
            delete addedPending[p];
            repaintAdded(p);
          });
          if (Object.keys(addedPending).length && !addedTimer) addedTimer = setTimeout(flushAdded, 200);
        })
        .catch(function () {
          // the endpoint is missing or the server refused; the queue is dropped
          // rather than asked again on every render
          batch.forEach(function (p) { addedMap[p] = -1; delete addedPending[p]; repaintAdded(p); });
        });
    }
    // The card was drawn before the answer arrived, so the one date it could be
    // wrong about is replaced in place. Same tile-lookup form paintFilledDate
    // uses for the Updated half of the footer: CSS.escape guards the path
    // going into the attribute selector, and the whole thing is a no-op when
    // the tile isn't on screen any more (paged away, or never in the grid, as
    // buildRepoApps' maintainer-drawer rows are).
    function repaintAdded(p) {
      if (typeof CSS === 'undefined' || !CSS.escape) return;
      var tile = document.querySelector('#asga-grid .asga-tile[data-apppath="' + CSS.escape(p) + '"]');
      if (!tile) return;
      var old = tile.querySelector('.asga-tile-added');
      var a = null;
      for (var i = 0; i < APPS.length; i++) { if (APPS[i].p === p) { a = APPS[i]; break; } }
      if (!a) return;
      if (tile.classList.contains('asga-ct')) {
        if (tile.getAttribute('data-ctadd') !== String(ctAddedTs(a))) ctRebuildTile(tile, a);
        return;
      }
      var fresh = addedSpan(a, true);
      if (!fresh) { if (old) old.remove(); return; }
      if (old) old.replaceWith(fresh);
      else {
        var facts = tile.querySelector('.asga-tile-facts');
        if (facts) facts.appendChild(fresh);
      }
    }

    // applist.php already applies CA's own floor to FirstSeen, so every app has
    // a date here and it is the same date CA's stock drawer prints. The time of
    // day is asked for only above that floor: below it the clock reads whatever
    // CA's constant happens to encode rather than anything that happened.
    function addedSpan(a, short) {
      // Not one of the apps CA lost the date for: its own value stands.
      if (a.fx !== 1) {
        if (!a.fs) return null;
        queueAdded(a);
        var pub = addedMap[a.p];
        if (pub > 0) {
          var ps = dateSpan('asga-tile-added', CAL_ICON, 'Added', pub, false, true, short);
          return ps;
        }
        return dateSpan('asga-tile-added', CAL_ICON, 'Added', a.fs, false, a.fs > 1433649600, short);
      }
      queueAdded(a);
      var resolved = addedMap[a.p];
      // The plugin's own changelog said when it was first released. That is a
      // date somebody published, not one inferred from anything.
      if (resolved > 0) {
        var s = dateSpan('asga-tile-added', CAL_ICON, 'Added', resolved, true, false, short);
        s.title = 'First released ' + absDate(resolved, false) + ', read from this plugin’s own changelog. The app catalog holds no record of when it was added.';
        return s;
      }
      // Failing that, the repository it is built from has a birthday, which is
      // the earliest the app can possibly have existed.
      if (resolved !== undefined && a.ca) {
        var g = dateSpan('asga-tile-added', CAL_ICON, 'Added', a.ca, true, false, short);
        g.title = 'Source repository created ' + absDate(a.ca, false) + '. The app catalog holds no record of when this app was added, and this is the earliest it can have existed.';
        return g;
      }
      // Nothing anywhere holds it. The field stays rather than the card growing
      // a gap its neighbors do not have, and it says so plainly instead of
      // printing the date CA manufactures for these.
      if (resolved !== undefined) {
        var u = document.createElement('span');
        u.className = 'asga-tile-added asga-stat-none';
        u.insertAdjacentHTML('afterbegin', CAL_ICON);
        u.title = 'The app catalog holds no record of when this app was added';
        var t = document.createElement('span');
        t.className = 'asga-datetext';
        t.textContent = 'N/A';
        u.appendChild(t);
        return u;
      }
      // The answer has not come back yet. CA's own value holds the slot so the
      // footer does not jump, and repaintAdded replaces it the moment it does.
      return dateSpan('asga-tile-added', CAL_ICON, 'Added', a.fs, false, false, short);
    }

    // The card's blurb with the searched words marked. Built as text nodes and
    // marked spans rather than as a string of markup, because every character
    // of this came out of a public feed and none of it may be parsed as HTML.
    //
    // Marking is all it does. An earlier version replaced the blurb with a
    // window cut around a word found somewhere in the app's searchable text,
    // and that text is not prose: applist.php builds it from the maintainer's
    // name, the template's extra search terms and the overview joined together,
    // so a search for a maintainer landed in the name and printed the sentence
    // fragment that happened to sit beside it. The card said something the app
    // never said. It prints the blurb now, and only the blurb.
    function fillSnippet(el, text, words) {
      el.textContent = '';
      var low = text.toLowerCase();
      var marks = [];
      words.forEach(function (w) {
        var from = 0, at;
        while ((at = low.indexOf(w, from)) > -1) { marks.push([at, at + w.length]); from = at + w.length; }
      });
      if (!marks.length) { el.textContent = text; return; }
      marks.sort(function (x, y) { return x[0] - y[0]; });
      var merged = [marks[0]];
      for (var i = 1; i < marks.length; i++) {
        var last = merged[merged.length - 1];
        if (marks[i][0] <= last[1]) last[1] = Math.max(last[1], marks[i][1]);
        else merged.push(marks[i]);
      }
      var pos = 0;
      merged.forEach(function (m) {
        if (m[0] > pos) el.appendChild(document.createTextNode(text.slice(pos, m[0])));
        var hit = document.createElement('span');
        hit.className = 'asga-hit';
        hit.textContent = text.slice(m[0], m[1]);
        el.appendChild(hit);
        pos = m[1];
      });
      if (pos < text.length) el.appendChild(document.createTextNode(text.slice(pos)));
    }

    // CA files a category as space separated tokens, each either a parent with a
    // trailing colon or a parent and child joined by one: "Other: Productivity:
    // Tools:Utilities Plugins:". The trailing colons are punctuation marking the
    // end of a token rather than part of a name, so they come off, and what is
    // left reads as the list it always was.
    function allCategories(cf) {
      if (!cf) return '';
      return String(cf).split(/\s+/).filter(Boolean)
        .map(function (t) { return t.replace(/:+$/, ''); })
        .filter(Boolean).join(', ');
    }

    // Which app the reader just asked to be shown, so the grid can point at it.
    // A search for an app's name can return a dozen cards and nothing in the
    // result says which one was asked for, so the one that was gets marked and
    // the mark is cleared the moment the reader looks anywhere else.
    var flashPath = '';
    function clearFlash() {
      if (!flashPath) return;
      flashPath = '';
      var lit = document.querySelectorAll('#asga-grid .asga-tile.asga-flash');
      for (var i = 0; i < lit.length; i++) lit[i].classList.remove('asga-flash');
    }
    function wireFlashDismiss() {
      if (document.body.__asgaFlash) return;
      document.body.__asgaFlash = true;
      // Capture, so a click that lands on a card and opens its drawer still
      // clears the mark on the way through rather than leaving it lit behind
      // the panel.
      document.addEventListener('click', clearFlash, true);
    }

    // What the catalog says about a maintainer, summed from the apps already in
    // hand: how many templates they publish and the GitHub stars across them.
    // No request is made for this; every figure is on the list already.
    function repFor(au) {
      if (!REP) {
        REP = {};
        for (var i = 0; i < APPS.length; i++) {
          var a = APPS[i];
          var k = (a.au || '').toLowerCase().trim();
          if (!k) continue;
          var r = REP[k] || (REP[k] = { apps: 0, stars: 0 });
          r.apps++;
          if (a.s != null) r.stars += a.s;
        }
      }
      return REP[(au || '').toLowerCase().trim()] || null;
    }
    // "(3 apps · ★ 41)" after the maintainer's name, the way a forum prints
    // karma beside a handle. Stars are left out when none of the maintainer's
    // apps has been matched to a repository, so a bracket never shows a zero
    // that means "unknown".
    function repSpan(au) {
      var r = repFor(au);
      if (!r) return null;
      var s = document.createElement('span');
      s.className = 'asga-tile-rep';
      s.appendChild(document.createTextNode('(' + r.apps + (r.apps === 1 ? ' app' : ' apps')));
      // Star before the figure, the order the strip prints it in.
      if (r.stars > 0) {
        s.appendChild(document.createTextNode(' · '));
        s.insertAdjacentHTML('beforeend', STAR_ICON);
        s.appendChild(document.createTextNode(' ' + fmt(r.stars)));
      }
      s.appendChild(document.createTextNode(')'));
      s.title = r.apps + (r.apps === 1 ? ' template' : ' templates') + ' in the catalog from this maintainer' +
        (r.stars > 0 ? ', ' + r.stars.toLocaleString() + ' GitHub stars across them' : '');
      return s;
    }
    // ---- card themes ----
    //
    // Eleven designs for the app cards, picked in Settings. 'classic' is the
    // card makeTile() has always drawn; the rest are built by CT_BUILD[key],
    // one function each, from the same data. Every class they use is
    // prefixed ct- and every rule for them is scoped under .asga-ct (see
    // inject.css), because Community Applications and Unraid both carry global
    // CSS. The button row is the classic one (buildBtns), so tileClick works
    // on a themed card without knowing it is one.
    var CARD_THEMES = [
      ['classic', 'Classic'],
      ['A1', 'Trading Card: Full Art'],
      ['B1a', 'Medal Ribbon: Shaded Corner'],
      ['B1b', 'Medal Ribbon: Corner Tab'],
      ['B2a', 'Medal Citation: Shaded Corner'],
      ['B2b', 'Medal Citation: Corner Tab'],
      ['C1', 'Movie Poster'],
      ['D1', 'Game Cartridge'],
      ['E', 'App Facts'],
      ['G', 'GitHub'],
      ['S1', 'SpaceinvaderOne'],
      ['S2', 'SpaceinvaderOne V2']
    ];
    // What the pickers show: one entry per design, and a second Corner label
    // choice beside it for the two medal designs, which come in a shaded
    // corner (a) and a corner tab (b). The saved value stays the full key
    // above (B1a, B2b...), so no saved setting changes meaning.
    var CT_STYLES = [
      ['classic', 'Classic'], ['A1', 'Trading Card'], ['B1', 'Medal Ribbon'], ['B2', 'Medal Citation'],
      ['C1', 'Movie Poster'], ['D1', 'Game Cartridge'], ['E', 'App Facts'], ['G', 'GitHub'], ['S1', 'SpaceinvaderOne'],
      ['S2', 'SpaceinvaderOne V2']
    ];
    function ctHasCorner(style) { return style === 'B1' || style === 'B2'; }
    // What a design leaves out of Settings, because it would change nothing
    // there: Classic draws logos one way only, and these four have no hover
    // motion. ModernAppStore.page gasThemeSync() hides the same ones.
    var CT_STILL = /^(classic|D1|E|G)$/;
    // the designs whose own app name style is already all caps
    var CT_CAPS = /^(C1|S1|S2)$/;
    // Of two choices that draw the same thing, list one: the picked one, or
    // the first when neither is picked. No saved choice is changed by this.
    function ctOneOf(sel, first, second, same) {
      var o = function (v) { return Array.prototype.find.call(sel.options, function (x) { return x.value === v; }); };
      o(first).hidden = same && sel.value === second;
      o(second).hidden = same && sel.value !== second;
    }
    // The status label (New, Updated, Trending, Rising) can sit in each
    // design's own place ('') or in a shaded corner (a) or corner tab (b),
    // on every design. The choice rides on the saved key as a last letter
    // (Ea, C1b, classica); a medal has no place of its own, so its '' is a.
    var CT_LABELS = [['', 'Default'], ['a', 'Shaded Corner'], ['b', 'Corner Tab']];
    var CT_LBL_RE = /^(classic|A1|C1|D1|E|G|S1|S2)([ab])$/;
    function ctSplit(key) {
      if (key.length === 3 && ctHasCorner(key.slice(0, 2))) return [key.slice(0, 2), key.slice(2)];
      var m = CT_LBL_RE.exec(key);
      return m ? [m[1], m[2]] : [key, ''];
    }
    function ctJoin(style, corner) {
      if (ctHasCorner(style)) return ctThemeOr(style + (corner === 'b' ? 'b' : 'a'));
      return ctThemeOr(style + (corner === 'a' || corner === 'b' ? corner : ''));
    }
    // what the grid shows now (a settings preview may differ from what is
    // saved), and what the server holds
    var cardTheme = 'classic', cardAccent = 'system';
    var savedTheme = 'classic', savedAccent = 'system';
    // the themed cards' hover motion (lift, medal spin, shine, title scroll)
    var cardMotion = true, savedMotion = true;
    // how app names are cased: theme | author | upper | title | lower
    var CT_NAMES = ['theme', 'author', 'upper', 'title', 'lower'];
    var cardNames = 'theme', savedNames = 'theme';
    var cardLogos = 'theme', savedLogos = 'theme';
    // Side Menu Styling: the left menu wears the card theme ('theme') or not
    var menuStyle = 'theme', savedMenu = 'theme';
    function ctMenuOr(v) { return v === 'off' ? 'off' : 'theme'; }
    // Button Style, on the Classic card: solid fills, or the Official badge's tint
    var cardButtons = 'tint', savedButtons = 'tint';
    function ctButtonsOr(v) { return v === 'solid' ? 'solid' : 'tint'; }
    function ctSetButtons(v) {
      cardButtons = ctButtonsOr(v);
      document.body.classList.toggle('asga-btns-tint', cardButtons === 'tint');
    }
    function ctLogosOr(v) { return v === 'plain' || v === 'framed' ? v : 'theme'; }
    // Original swaps every theme's logo treatment for the logo as its
    // author made it: the neon slots get the plain icon, the plates go clear.
    // Theme V2 (framed) puts the real logo in the SpaceinvaderOne
    // themes' slot instead of the neon, on a plate ringed in the accent;
    // every other theme gets a dark accent-ringed tile (inject.css).
    function ctLogoClass() {
      document.body.classList.toggle('asga-logos-plain', cardLogos === 'plain');
      document.body.classList.toggle('asga-logos-framed', cardLogos === 'framed');
    }
    function ctSetLogos(v) {
      v = ctLogosOr(v);
      var changed = v !== cardLogos;
      cardLogos = v;
      ctLogoClass();
      if (changed) {
        var y = pageY();
        render(); fitTitles();
        pageTo(y);
      }
    }
    function ctNamesOr(v) { return CT_NAMES.indexOf(v) >= 0 ? v : 'theme'; }
    // How large app names are drawn, in pixels, on every design: 'md' keeps
    // the design's own size, a number sets that exact size. The themed
    // designs size the whole name box with zoom (so its line height and
    // reserved height follow), at target / the design's own size; the classic
    // card sets the font size itself. config.php gas_title_sizes() lists the
    // same sizes.
    var CT_TSIZES = ['md', '12', '13', '14', '15', '16', '17', '18', '20', '22', '24', '26', '28', '30', '32', '36'];
    var titleSize = 'md', savedTitleSize = 'md';
    function ctTitleSizeOr(v) { v = String(v == null ? '' : v); return CT_TSIZES.indexOf(v) >= 0 ? v : 'md'; }
    function ctSetTitleSize(v) {
      v = ctTitleSizeOr(v);
      var changed = v !== titleSize;
      titleSize = v;
      document.body.classList.toggle('asga-tsize-px', v !== 'md');
      if (v === 'md') document.body.style.removeProperty('--asga-tpx');
      else document.body.style.setProperty('--asga-tpx', v + 'px');
      if (changed) fitTitles();
    }
    var CT_NAME_BOX = '.asga-ct :is(.ct-nm2, .ct-ttl, .ct-gn, .ct-st1, .ct-mt)';
    // The design's own name size in px: the first name box measured with its
    // zoom and any fitted size taken off, then both put back.
    function ctNameBase(root) {
      var box = (root || document).querySelector(CT_NAME_BOX);
      if (box) {
        var txt = box.firstElementChild || box, z = box.style.zoom, f = txt.style.fontSize;
        box.style.zoom = '1'; txt.style.fontSize = '';
        var px = parseFloat(getComputedStyle(txt).fontSize);
        box.style.zoom = z; txt.style.fontSize = f;
        return px || 0;
      }
      var nm = (root || document).querySelector('.asga-tile-name');
      if (!nm) return 0;
      var cls = document.body.classList.contains('asga-tsize-px'), fs = nm.style.fontSize;
      document.body.classList.remove('asga-tsize-px'); nm.style.fontSize = '';
      var b = parseFloat(getComputedStyle(nm).fontSize);
      document.body.classList.toggle('asga-tsize-px', cls); nm.style.fontSize = fs;
      return b || 0;
    }
    // the drawer's App Name Size select, whose Default entry names the
    // current design's own size
    var ctTsizeSel = null;
    function ctApplyTitleZoom(root) {
      if (!root) return;
      var base = ctNameBase(root);
      if (base && titleSize !== 'md') root.style.setProperty('--asga-tz', (parseFloat(titleSize) / base).toFixed(4));
      else root.style.removeProperty('--asga-tz');
      if (ctTsizeSel && base && root.id === 'asga-grid') {
        var o = ctTsizeSel.options[0], t = 'Default (' + Math.round(base) + ' px)';
        if (o.text !== t) { o.text = t; ctTsizeSel.value = ctTsizeSel.value; }
      }
    }
    // The Theme Accent choices: each theme's own default, a few ready-made
    // colors saved as their hex (config.php gas_accent_presets() lists the
    // same ones), and Custom, which opens the color picker.
    var CT_ACCENTS = [['system', 'Default'], ['ff8c2f', 'Unraid Orange'], ['3fdc3f', 'SpaceinvaderOne Green'], ['2de2e6', 'Cyan'], ['ff4fa3', 'Pink'],
      ['b5e61d', 'Lime'], ['ffd429', 'Gold'], ['8b5cf6', 'Purple'], ['ff3b4e', 'Red'], ['custom', 'Custom']];
    function ctAccentMode(acc) {
      if (acc === 'system') return 'system';
      for (var i = 1; i < CT_ACCENTS.length - 1; i++) if (CT_ACCENTS[i][0] === acc) return acc;
      return 'custom';
    }
    function ctSetNames(v) {
      v = ctNamesOr(v);
      var changed = v !== cardNames;
      cardNames = v;
      document.body.classList.toggle('asga-names-set', v !== 'theme');
      if (changed) {
        var y = pageY();
        render(); fitTitles();
        pageTo(y);
      }
    }
    function ctSetMotion(on) {
      cardMotion = !!on;
      document.body.classList.toggle('asga-motion-off', !cardMotion);
    }
    // true only while appIcon() is building a themed card's icon, so the
    // image is marked before its tone can arrive
    var ctBuilding = false;
    function ctThemeOr(v) {
      if (v === 'A3') return 'A1'; // the retired text-on-art card shows as full art
      if (CT_LBL_RE.test(v)) return v;
      for (var i = 0; i < CARD_THEMES.length; i++) if (CARD_THEMES[i][0] === v) return v;
      return 'classic';
    }
    function ctHexOr(v) {
      v = String(v == null ? '' : v).replace(/^#/, '');
      return /^[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : '';
    }
    function ctAccentOr(v) { return ctHexOr(v) || 'system'; }
    function ctLum(v) { return .299 * v[0] + .587 * v[1] + .114 * v[2]; }
    // white or the dark ink, whichever has the higher WCAG contrast on a color
    function ctRgb(c) {
      var m = /^#(..)(..)(..)$/.exec(c);
      return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : (/(\d+)\D+(\d+)\D+(\d+)/.exec(c) || [0, 0, 0, 0]).slice(1, 4).map(Number);
    }
    function ctWcag(a, b) {
      var rl = function (v) { v = v.map(function (x) { x /= 255; return x <= .03928 ? x / 12.92 : Math.pow((x + .055) / 1.055, 2.4); }); return .2126 * v[0] + .7152 * v[1] + .0722 * v[2]; };
      var x = rl(a), y = rl(b);
      return (Math.max(x, y) + .05) / (Math.min(x, y) + .05);
    }
    function ctInk(c) {
      var v = ctRgb(c), d = ctWcag(v, [29, 27, 27]), w = ctWcag(v, [255, 255, 255]);
      // a middle tone like purple passes with neither; pure black does
      return Math.max(d, w) < 4.5 ? '#000' : d >= w ? '#1d1b1b' : '#fff';
    }
    // a color mixed toward white (or black) just until it reads as text on bg
    function ctTone(c, bg, to) {
      var v = ctRgb(c), o = v;
      for (var k = .06; ctWcag(o, bg) < 4.7 && k <= 1; k += .06) o = v.map(function (x) { return Math.round(x + (to - x) * k); });
      return 'rgb(' + o.join(',') + ')';
    }
    // The same hue at the brightness of another color. Tints of one strength
    // only look equally strong when the colors they are made of are equally
    // bright: a dark blue at 35% all but vanishes where a light green shows.
    function ctAtLum(c, ref) {
      var v = ctRgb(c), black = [0, 0, 0], t = ctWcag(ctRgb(ref), black), up = ctWcag(v, black) < t, o = v;
      for (var i = 0, lo = 0, hi = 1; i < 12; i++) {
        var k = (lo + hi) / 2;
        o = v.map(function (x) { return Math.round(x + ((up ? 255 : 0) - x) * k); });
        if ((ctWcag(o, black) < t) === up) lo = k; else hi = k;
      }
      return 'rgb(' + o.join(',') + ')';
    }
    // a fill so close to a gray surface that a button drawn in it loses its shape
    function ctFaint(c, g) { return ctWcag(ctRgb(c), [g, g, g]) < 1.6; }
    // a color's hue in degrees, or -1 for a gray, which matches nothing
    function ctHue(c) {
      var v = ctRgb(c), mx = Math.max.apply(null, v), d = mx - Math.min.apply(null, v);
      if (d < 30) return -1;
      var h = mx === v[0] ? (v[1] - v[2]) / d : mx === v[1] ? (v[2] - v[0]) / d + 2 : (v[0] - v[1]) / d + 4;
      return (h * 60 + 360) % 360;
    }
    // The accent the cards wear, and the ink that reads on it. Default is
    // the design's own: GitHub's green, the SpaceinvaderOne neon, and Unraid's
    // orange on the rest.
    var CT_GH_GREEN = '#238636';
    function ctAccentVals(theme) {
      var fam = CT_MENU_FAM[ctSplit(theme || cardTheme)[0]];
      if (cardAccent !== 'system') return ['#' + cardAccent, ctInk('#' + cardAccent)];
      if (fam === 'gh') return [CT_GH_GREEN, '#fff'];
      if (fam === 'neon') { var n = ctNeonPair(theme)[0]; return [n, ctInk(n)]; }
      return ['var(--brand-orange, #ff8c2f)', '#1d1b1b'];
    }
    // What each color says, the same on buttons and status labels:
    //   accent            Install, New
    //   green outline     Installed, Edit
    //   update color      Update, Updated
    //   lime, violet      Trending, Rising
    // A state whose hue lands within 47 degrees of the accent takes its spare,
    // so Update never looks like Install and no label looks like New.
    // Each is [color, spare]; the update color also has a brighter tone for
    // text and neon on a dark surface.
    var CT_STATES = { upd: ['#1f6feb', '#f2a93b'], updT: ['#58a6ff', '#ffb84d'], hot: ['#b5e61d', '#ff6fb5'], rise: ['#7c4dff', '#0f766e'] };
    function ctMarkStates(el, theme) {
      var acc = ctAccentVals(theme)[0], ah = ctHue(/^var/.test(acc) ? '#ff8c2f' : acc);
      var near = function (c) { var h = ctHue(c), d = Math.abs(h - ah); return ah >= 0 && Math.min(d, 360 - d) < 47; };
      var pick = function (k) { return CT_STATES[k][near(CT_STATES[k][0]) ? 1 : 0]; };
      var upd = pick('upd');
      el.style.setProperty('--asga-st-upd', upd);
      el.style.setProperty('--asga-st-upd-ink', ctInk(upd));
      el.style.setProperty('--asga-st-upd-t', CT_STATES.updT[upd === CT_STATES.upd[0] ? 0 : 1]);
      el.style.setProperty('--asga-st-hot', pick('hot'));
      el.style.setProperty('--asga-st-rise', pick('rise'));
      // the same three as text on their own tint on a light page
      [['upd', upd], ['hot', pick('hot')], ['rise', pick('rise')]].forEach(function (s) {
        el.style.setProperty('--asga-st-' + s[0] + '-d', ctTone(s[1], ctRgb(s[1]).map(function (x) { return x * .16 + 245 * .84; }), 0));
      });
      // The badges and tinted buttons, each matched to the Official badge: the
      // tint's own color, its text on a dark page, its text on a light one
      [['new', acc], ['upd', el.style.getPropertyValue('--asga-st-upd-t')], ['hot', pick('hot')], ['rise', pick('rise')]].forEach(function (s) {
        var c = /^var/.test(s[1]) ? '#ff8c2f' : s[1];
        el.style.setProperty('--asga-b-' + s[0], ctAtLum(c, '#6ac47f'));
        el.style.setProperty('--asga-b-' + s[0] + '-t', ctAtLum(c, '#8ed9a0'));
        el.style.setProperty('--asga-b-' + s[0] + '-d', ctAtLum(s[0] === 'upd' ? upd : c, '#17592b'));
      });
      // the neon cards draw Install as an outline too, so on a green neon
      // Installed goes plain
      if (CT_MENU_FAM[ctSplit(theme || cardTheme)[0]] === 'neon' && near('#5cbf73')) el.style.setProperty('--asga-st-in', '#c9d1d9');
      else el.style.removeProperty('--asga-st-in');
    }
    function ctMarkGrid(grid, theme) {
      if (!grid) return;
      grid.classList.toggle('asga-grid-ct', ctSplit(cardTheme)[0] !== 'classic');
      grid.classList.toggle('asga-tint', cardAccent !== 'system');
      var v = ctAccentVals(theme);
      ctMarkStates(grid, theme);
      grid.style.setProperty('--asga-card-accent', v[0]);
      grid.style.setProperty('--asga-card-accent-ink', v[1]);
      // the accent as text on its own faint tint, for the dark and light pages
      var ac = /^var/.test(v[0]) ? '#ff8c2f' : v[0], mix = function (g) { return ctRgb(ac).map(function (x) { return x * .16 + g * .84; }); };
      grid.style.setProperty('--asga-card-accent-t', ctTone(ac, mix(38), 255));
      grid.style.setProperty('--asga-card-accent-d', ctTone(ac, mix(245), 0));
      // Install keeps an edge where the accent would vanish into the card
      grid.classList.toggle('asga-faint-k', ctFaint(ac, 38));
      grid.classList.toggle('asga-faint-l', ctFaint(ac, 232));
      var nn = ctNeonPair(theme);
      grid.style.setProperty('--ct-neon', nn[0]);
      grid.style.setProperty('--ct-neon2', nn[1]);
      grid.style.setProperty('--ct-neon3', nn[2]);
    }
    // The left menu takes the card theme's family and accent: SpaceinvaderOne
    // lights the current entry as a neon sign, GitHub marks it the way its
    // own side nav does, and the other themes tint it in the card accent.
    // which side menu and header dress each card theme takes (inject.css)
    var CT_MENU_FAM = { classic: 'classic', A1: 'tc', B1: 'medal', B2: 'medal', C1: 'poster', D1: 'cart', E: 'facts', G: 'gh', S1: 'neon', S2: 'neon' };
    // GitHub's green as it prints text and outlines on its dark canvas; its
    // buttons keep the darker CT_GH_GREEN
    var CT_GH_TEXT = '#3fb950';
    function ctMarkMenu() {
      var b = document.body, base = ctSplit(cardTheme)[0];
      // the header's controls (search, sort, toggle, settings) always follow
      // the card theme; the side menu does unless Side Menu Styling is off
      var cf = CT_MENU_FAM[base] || 'tint';
      var fam = menuStyle === 'off' ? '' : cf;
      if (cf) { b.setAttribute('data-asga-chrome', cf); b.setAttribute('data-asga-menu-t', base); }
      else { b.removeAttribute('data-asga-chrome'); b.removeAttribute('data-asga-menu-t'); }
      if (fam) b.setAttribute('data-asga-menu', fam); else b.removeAttribute('data-asga-menu');
      var av = ctAccentVals();
      // the same accent the cards wear, so the toolbar, the side menu, the
      // drawers and the dialogs always agree with the Install button
      var acc = cf === 'neon' ? ctNeonPair(cardTheme)[0] : av[0], ink = cf === 'neon' ? ctInk(acc) : av[1], raw = /^var/.test(acc) ? '#ff8c2f' : acc;
      b.style.setProperty('--asga-menu-acc', acc);
      b.style.setProperty('--asga-menu-ink', ink);
      b.style.setProperty('--asga-ui', acc);
      b.style.setProperty('--asga-ui-ink', ink);
      // The accent fills buttons and switches as picked. As text or an outline
      // it is toned until it reads on what is behind it: -tk on dark, -td on
      // light, -tc on the cartridge's plastic. -ek and -ed edge a filled
      // button, toned only when the fill would vanish into the page.
      var onto = function (g) { return ctRgb(raw).map(function (x) { return x * .2 + g * .8; }); };
      var tk = cf === 'gh' && cardAccent === 'system' ? CT_GH_TEXT : ctWcag(ctRgb(raw), [40, 40, 40]) >= 5.5 ? acc : ctTone(raw, onto(44), 255), td = ctTone(raw, onto(228), 0);
      var faint = function (g) { return ctFaint(raw, g); };
      b.style.setProperty('--asga-ui-tk', tk);
      b.style.setProperty('--asga-ui-td', td);
      b.style.setProperty('--asga-ui-tc', ctTone(raw, [188, 185, 178], 0));
      b.style.setProperty('--asga-ui-ek', faint(38) ? tk : acc);
      b.style.setProperty('--asga-ui-ed', faint(232) ? td : acc);
      b.style.setProperty('--asga-ui-knob', faint(255) ? ink : '#fff');
      ctMarkStates(b);
      if (cardAccent === 'system') b.removeAttribute('data-asga-acc'); else b.setAttribute('data-asga-acc', '1');
      alignMenuGap();
    }
    function ctMarkAll() {
      ctMarkMenu();
      ctMarkGrid(document.getElementById('asga-grid'));
      var repo = document.querySelectorAll('.asga-repo-grid');
      for (var i = 0; i < repo.length; i++) ctMarkGrid(repo[i]);
    }
    // What the server says is saved. A settings preview in progress is left
    // alone: it ends on Apply or on closing the drawer.
    function ctSaved(j) {
      if (!j) return;
      savedTheme = ctThemeOr(j.cardTheme);
      savedAccent = ctAccentOr(j.cardAccent);
      savedMotion = j.cardMotion !== false;
      savedNames = ctNamesOr(j.cardNames);
      savedLogos = ctLogosOr(j.cardLogos);
      savedMenu = ctMenuOr(j.menuStyle);
      savedButtons = ctButtonsOr(j.cardButtons);
      savedTitleSize = ctTitleSizeOr(j.titleSize);
      if (settingsPanel && openDrawerNow === settingsPanel) return;
      ctSetTitleSize(savedTitleSize);
      cardTheme = savedTheme; cardAccent = savedAccent;
      ctSetMotion(savedMotion);
      cardNames = savedNames;
      document.body.classList.toggle('asga-names-set', cardNames !== 'theme');
      cardLogos = savedLogos;
      ctLogoClass();
      menuStyle = savedMenu;
      ctSetButtons(savedButtons);
      ctMarkAll();
    }
    // Show a theme and accent now. A new theme repaints the whole grid (no
    // stale markup survives) and keeps the reader's place on the page.
    function ctSetLook(theme, accent) {
      var changed = theme !== cardTheme;
      cardTheme = theme; cardAccent = accent;
      ctMarkAll();
      if (changed) {
        var y = pageY();
        render();
        pageTo(y);
      }
    }
    function ctReadLook(els) {
      var m = els.accentMode.value;
      var accent = m === 'custom' ? (ctHexOr(els.accentColor.value) || 'system') : ctAccentOr(m);
      return { theme: ctJoin(els.cardStyle.value, els.cardCorner.value), accent: accent, motion: els.motion.value !== 'off', names: ctNamesOr(els.names.value), logos: ctLogosOr(els.logos.value), buttons: ctButtonsOr(els.buttons.value), tsize: ctTitleSizeOr(els.tsize.value) };
    }
    function ctRevertLook() {
      if (cardTheme !== savedTheme || cardAccent !== savedAccent) ctSetLook(savedTheme, savedAccent);
      if (cardMotion !== savedMotion) ctSetMotion(savedMotion);
      if (cardNames !== savedNames) ctSetNames(savedNames);
      if (cardLogos !== savedLogos) ctSetLogos(savedLogos);
      if (cardButtons !== savedButtons) ctSetButtons(savedButtons);
      if (titleSize !== savedTitleSize) ctSetTitleSize(savedTitleSize);
      if (menuStyle !== savedMenu) { menuStyle = savedMenu; ctMarkMenu(); }
      if (cardsPerRow !== savedCols) { cardsPerRow = savedCols; fitColumns(); fitTitles(); }
    }

    // ---- category icons: one per Community Applications category ----
    var CT_CAT_LIST = [
      ['AI', '#8b5cf6', '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M10 10h4v4h-4zM9 2v4M15 2v4M9 18v4M15 18v4M2 9h4M2 15h4M18 9h4M18 15h4"/>', 'ai'],
      ['Backup', '#0f9d8a', '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5M12 7v5l3 2"/>', 'backup'],
      ['Cloud', '#0ea5e9', '<path d="M7 18h10a4 4 0 0 0 .6-8A6 6 0 0 0 6.1 9.2 4.5 4.5 0 0 0 7 18z"/>', 'cloud'],
      ['Crypto', '#d4a017', '<circle cx="12" cy="12" r="9"/><path d="M9.5 8h3.8a2 2 0 0 1 0 4H9.5h4.3a2 2 0 0 1 0 4H9.5zM11 6v2m0 8v2"/>', 'crypto'],
      ['Downloaders', '#16a34a', '<path d="M12 3v12M7 10l5 5 5-5M4 20h16"/>', 'downloaders'],
      ['Drivers', '#78716c', '<rect x="5" y="5" width="14" height="14" rx="2"/><path d="M9 9h6v6H9zM9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3"/>', 'drivers'],
      ['Game servers', '#db2777', '<rect x="2" y="7" width="20" height="11" rx="4"/><path d="M7 11v3M5.5 12.5h3"/><circle cx="16" cy="11.5" r=".6"/><circle cx="18" cy="13.5" r=".6"/>', 'gameservers'],
      ['Home automation', '#f59e0b', '<path d="M3 11l9-7 9 7"/><path d="M5 10v10h14V10"/><path d="M10 20v-5h4v5"/>', 'homeautomation'],
      ['Media apps', '#e0453a', '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 9l5 3-5 3z"/>', 'mediaapp', 'mediaapps'],
      ['Media servers', '#5b6cf0', '<rect x="4" y="3" width="16" height="7" rx="1.5"/><rect x="4" y="14" width="16" height="7" rx="1.5"/><path d="M8 6.5h.01M8 17.5h.01"/>', 'mediaserver', 'mediaservers'],
      ['Network', '#1d91e6', '<circle cx="12" cy="5" r="2"/><circle cx="5" cy="19" r="2"/><circle cx="19" cy="19" r="2"/><path d="M12 7v5M12 12l-5.5 5.5M12 12l5.5 5.5"/>', 'network'],
      ['Other', '#8a8a92', '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>', 'other'],
      ['Plugins', '#a855f7', '<path d="M4 8h4a2 2 0 1 1 4 0h4v4a2 2 0 1 1 0 4v4H4z"/>', 'plugins', 'plugin'],
      ['Productivity', '#3fa34d', '<path d="M9 11l3 3 8-8"/><path d="M20 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>', 'productivity'],
      ['Security', '#dc4c2a', '<path d="M12 3l8 3v6c0 5-3.5 8-8 9-4.5-1-8-4-8-9V6z"/><path d="M9 12l2 2 4-4"/>', 'security'],
      ['Tools', '#d97706', '<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>', 'tools']
    ];
    var CT_CATS = {};
    CT_CAT_LIST.forEach(function (c) { for (var i = 3; i < c.length; i++) CT_CATS[c[i]] = c; });
    function ctCatInfo(name) { return CT_CATS[String(name || '').toLowerCase().replace(/[^a-z]/g, '')] || CT_CATS.other; }
    // Primary category and the rest, from the same list makeTile reads. CA files
    // "MediaApp:Video Tools:Utilities" and the like; the first token's parent is
    // the primary, everything else is the muted remainder.
    function ctCatParts(a) {
      var cats = a.cf ? allCategories(a.cf).split(', ') : [];
      if (!cats.length && a.ct) cats = String(a.ct).replace(/ and \d+ more$/, '').split(/,\s*/);
      cats = cats.filter(Boolean);
      if (!cats.length) return { cp: '', cr: '' };
      var show = function (n) { var i = ctCatInfo(n); return CT_CATS[String(n).toLowerCase().replace(/[^a-z]/g, '')] ? i[0] : n; };
      var first = cats[0], colon = first.indexOf(':');
      var parent = colon > 0 ? first.slice(0, colon) : first;
      var rest = [];
      if (colon > 0 && first.slice(colon + 1).trim()) rest.push(first.slice(colon + 1).trim());
      for (var i = 1; i < cats.length; i++) {
        var c = cats[i], k = c.indexOf(':');
        rest.push(k > 0 ? show(c.slice(0, k)) + (c.slice(k + 1).trim() ? ': ' + c.slice(k + 1).trim() : '') : show(c));
      }
      return { cp: show(parent), cr: rest.join(', ') };
    }

    // ---- small helpers the designs share ----
    var CT_MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    var CT_NIL = '<span class="ct-nil" title="Not available">–</span>';
    function ctEsc(s) {
      return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
        return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
      });
    }
    // Day and month while it is recent, month and year once it is old
    function ctWhen(ts) {
      var x = new Date(ts * 1000), age = (Date.now() / 1000 - ts) / 86400;
      return age < 300 ? x.getDate() + ' ' + CT_MON[x.getMonth()] : CT_MON[x.getMonth()] + ' ' + x.getFullYear();
    }
    function ctNil(v) { return v == null ? CT_NIL : v; }
    // the Updated date, or 0 when there is none or it has not happened yet
    function ctLu(a) { return (a.lu > 0 && a.lu * 1000 <= Date.now() + 86400000) ? a.lu : 0; }
    // The Added date, resolved the way addedSpan() resolves it, as a number
    // (or null when nothing holds one)
    function ctAddedTs(a) {
      if (a.fx !== 1) {
        if (!a.fs) return null;
        queueAdded(a);
        var pub = addedMap[a.p];
        return pub > 0 ? pub : a.fs;
      }
      queueAdded(a);
      var r = addedMap[a.p];
      if (r > 0) return r;
      if (r !== undefined && a.ca) return a.ca;
      if (r !== undefined) return null;
      return a.fs || null;
    }
    // One status per card, strongest first: NEW (added in the past 7 days),
    // RISING (this week's star pace at least twice the 23 days before, the
    // Rising sort's own rule), TRENDING (top 5% of the catalog by stars gained
    // this week), UPDATED (in the past 7 days). New and Updated are "fresh"
    // when it happened since the previous visit, and show brighter.
    var CT_WEEK = 7 * 86400;
    var ctHotFor = null, ctHotMin = Infinity;
    function ctHotLine() {
      if (ctHotFor === APPS) return ctHotMin;
      var g = [];
      for (var i = 0; i < APPS.length; i++) if (APPS[i].t7 > 0) g.push(APPS[i].t7);
      g.sort(function (x, y) { return y - x; });
      ctHotFor = APPS;
      ctHotMin = g.length ? Math.max(20, g[Math.floor(g.length * 0.05)] || g[g.length - 1]) : Infinity;
      return ctHotMin;
    }
    function ctState(a) {
      var now = Date.now() / 1000, lu = ctLu(a);
      if (a.fs && now - a.fs < CT_WEEK) return 'new';
      if (rise(a) >= 2) return 'rise';
      if (a.t7 != null && a.t7 >= ctHotLine()) return 'hot';
      if (lu && now - lu < CT_WEEK) return 'upd';
      return '';
    }
    function ctFresh(a, st) {
      if (!(lastVisitMs > 0)) return false;
      if (st === 'new') return a.fs * 1000 > lastVisitMs;
      if (st === 'upd') return ctLu(a) * 1000 > lastVisitMs;
      return false;
    }
    // the status word, and the short fact under it
    function ctStWord(st) { return { 'new': 'NEW', upd: 'UPDATED', hot: 'TRENDING', rise: 'RISING' }[st] || ''; }
    function ctStFact(st, d) {
      if (st === 'new') return ctWhen(d.a.fs);
      if (st === 'upd') return ctWhen(d.lu);
      return '+' + fmt(d.a.t7) + ' \u2605';
    }
    // App names, cased the way Settings asks
    function ctCaseName(n) {
      n = String(n || '');
      if (cardNames === 'upper') return n.toUpperCase();
      if (cardNames === 'lower') return n.toLowerCase();
      if (cardNames === 'title') return n.replace(/(^|[\s_\-.])(\S)/g, function (m, p, c) { return p + c.toUpperCase(); });
      return n;
    }
    function ctHsl(h, s, l) {
      var q = s * Math.min(l, 1 - l);
      var f = function (n) { var k = (n + h / 30) % 12; return l - q * Math.max(-1, Math.min(k - 3, Math.min(9 - k, 1))); };
      return [f(0), f(8), f(4)].map(function (v) { return Math.round(v * 255); });
    }
    // a color from the name, for an app whose icon gives none
    function ctNameTone(s) {
      var h = 0;
      s = String(s || '');
      for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
      return ctHsl(h % 360, .5, .46);
    }
    function ctSetTone(tile, v) {
      tile.style.setProperty('--ct-tone', v.join(','));
      tile.style.setProperty('--ct-ink', ctLum(v) > 165 ? '#1d1b1b' : '#fff');
      // cartridge stats: the shell is the tone mixed 68% with gray. The stat
      // text is a deep or a pale shade of that same shell (never flat black or
      // white), whichever reads with more contrast on it.
      var lin = function (c) { c /= 255; return c <= .03928 ? c / 12.92 : Math.pow((c + .055) / 1.055, 2.4); };
      var lum = function (c) { return .2126 * lin(c[0]) + .7152 * lin(c[1]) + .0722 * lin(c[2]); };
      var shell = v.map(function (c) { return c * .68 + 140 * .32; });
      var Ls = lum(shell);
      var Ld = lum(shell.map(function (c) { return c * .18; }));
      var Ll = lum(shell.map(function (c) { return c * .05 + 255 * .95; }));
      var useDark = (Ls + .05) / (Ld + .05) >= (Ll + .05) / (Ls + .05);
      tile.style.setProperty('--ct-semb', useDark ? 'color-mix(in srgb, var(--ct-shellc) 18%, #000)' : 'color-mix(in srgb, var(--ct-shellc) 5%, #fff)');
      tile.style.setProperty('--ct-semb-glow', useDark ? 'color-mix(in srgb, var(--ct-shellc) 40%, #fff)' : 'color-mix(in srgb, var(--ct-shellc) 45%, #000)');
    }
    function ctData(a) {
      var cp = ctCatParts(a), rep = repFor(a.au), lu = ctLu(a), added = ctAddedTs(a), plug = a.ty === 'plugin';
      var dd = {
        a: a, n: ctCaseName(a.n), au: a.au || '', rep: rep, cp: cp.cp, cr: cp.cr,
        s: a.s == null ? null : a.s, dl: a.dl == null ? null : a.dl,
        g7: a.t7 == null ? null : a.t7, lu: lu, fs: added, st: ctState(a),
        fr: false,
        plug: plug, kindw: plug ? 'Plugin' : 'Docker', Noun: plug ? 'Installs' : 'Pulls', noun: plug ? 'installs' : 'pulls',
        vS: a.s == null ? null : fmt(a.s), vD: a.dl == null ? null : fmt(a.dl),
        vU: lu ? ctWhen(lu) : null, vA: added ? ctWhen(added) : null,
        vG: a.t7 == null ? null : (a.t7 > 0 ? '+' + fmt(a.t7) : String(a.t7))
      };
      dd.fr = ctFresh(a, dd.st);
      return dd;
    }
    // what a card's figures looked like when it was drawn, so a repaint
    // that changes none of them can leave it alone
    function ctSig(a) {
      var r = repFor(a.au);
      return a.s + '|' + (r ? r.apps + '/' + r.stars : '');
    }
    function ctBtxt(s, d) {
      return ctStWord(s) + ' · ' + ctStFact(s, d).toUpperCase();
    }
    // the status class list: ct-new / ct-upd / ct-hot / ct-rise, plus ct-fresh
    function ctStc(d) { return ' ct-' + d.st + (d.fr ? ' ct-fresh' : ''); }
    var CT_STAR = '<svg class="ct-star" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"><path d="M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z"/></svg>';
    var CT_GL = {
      star: '<path d="M12 3l2.9 5.9 6.5.9-4.7 4.6 1.1 6.5L12 17.8 6.2 20.9l1.1-6.5L2.6 9.8l6.5-.9z"/>',
      down: '<path d="M12 4v12M6 11l6 6 6-6M5 20h14"/>',
      upd: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5"/>',
      add: '<rect x="4" y="5" width="16" height="15" rx="2"/><path d="M4 10h16M9 3v4M15 3v4"/>'
    };
    function ctGl(k) { return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' + CT_GL[k] + '</svg>'; }
    function ctCatSvg(d) {
      var c = ctCatInfo(d.cp);
      return '<svg class="ct-cico" style="--ct-cc:' + c[1] + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><title>' + ctEsc(d.cp || 'Other') + '</title>' + c[2] + '</svg>';
    }
    function ctTsym(d) {
      var c = ctCatInfo(d.cp);
      return '<span class="ct-tsym" style="--ct-cc:' + c[1] + '" title="Category: ' + ctEsc(d.cp || 'Other') + '"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">' + c[2] + '</svg></span>';
    }
    function ctKind(d) {
      return d.plug
        ? '<svg class="ct-kind" viewBox="0 0 24 24" fill="none" stroke="#a78bfa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><title>Plugin</title><path d="M9 2v6M15 2v6"/><path d="M6 8h12v3a6 6 0 0 1-12 0V8z"/><path d="M12 17v5"/></svg>'
        : '<svg class="ct-kind" viewBox="0 0.5 24 24" fill="none" stroke="#1d91e6" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><title>Docker app</title><path d="M4 12h17a1 1 0 0 1 1 1 7 7 0 0 1-7 7H9a7 7 0 0 1-7-7v-1z"/><path d="M6 12V9h3v3M10 12V9h3v3M14 12V9h3v3M10 8V5h3v3"/></svg>';
    }
    // Badges for an app's flags. The medal designs print them as "ct-fl"
    // stamps, the cartridge stage as "ct-chip" pills; same flags, same words.
    function ctFlags(d, cls) {
      var a = d.a, k = cls || 'ct-fl';
      function f(on, c, t, w) { return on ? '<span class="' + k + ' ' + c + '" title="' + t + '">' + w + '</span>' : ''; }
      return f(a.xc, 'ct-xc', 'Not compatible with this version of Unraid, install unavailable', 'Blocked') +
        f(a.of, 'ct-of', 'Published by the people who make this software', 'Official') +
        f(a.lt, 'ct-ur', 'Published by Unraid', 'Unraid') +
        f(a.bt, 'ct-bt', 'A test release', 'Beta') +
        f(a.pv, 'ct-pv', 'Runs with full access to the server', 'Privileged');
    }
    function ctRepT(d) {
      var r = d.rep;
      if (!r) return '';
      return '(' + r.apps + (r.apps === 1 ? ' app' : ' apps') + (r.stars > 0 ? ' · ' + CT_STAR + ' ' + fmt(r.stars) : '') + ')';
    }
    function ctRepTitle(d) {
      var r = d.rep;
      return r.apps + (r.apps === 1 ? ' template' : ' templates') + ' in the catalog from this maintainer' +
        (r.stars > 0 ? ', ' + r.stars.toLocaleString() + ' GitHub stars across them' : '');
    }
    function ctWho(d, pre) {
      return '<div class="ct-ln">' + (pre || '') + (d.au
        ? '<span data-ctslot="av"></span><span class="ct-t" title="' + ctEsc(d.au) + '">' + ctEsc(d.au) + '</span>' +
          (d.rep ? '<span class="ct-rep" title="' + ctEsc(ctRepTitle(d)) + '">' + ctRepT(d) + '</span>' : '')
        : '<span class="ct-t">' + CT_NIL + '</span>') + '</div>';
    }
    function ctCatText(d) { return d.cp ? ctEsc(d.cp) + (d.cr ? ': ' + ctEsc(d.cr) : '') : ''; }
    function ctCatl(d, pre, post) {
      return '<div class="ct-ln">' + (pre || '') + ctCatSvg(d) + '<span class="ct-t">' +
        (d.cp ? '<b>' + ctEsc(d.cp) + (d.cr ? ':' : '') + '</b>' + (d.cr ? ' <span class="ct-cm">' + ctEsc(d.cr) + '</span>' : '') : CT_NIL) + '</span>' + (post || '') + '</div>';
    }
    function ctNm2(d) { return '<div class="ct-nm2"><span title="' + ctEsc(d.n) + '">' + ctEsc(d.n) + '</span></div>'; }
    function ctIco(sz) { return '<span class="ct-ib" style="--ct-isz:' + sz + 'px" data-ctslot="icon"></span>'; }
    var CT_BTNS = '<div data-ctslot="btns"></div>';
    var CT_DE = '<div class="ct-c3" data-ctslot="de"></div>';
    function ctTier(d) {
      var s = d.s;
      return s >= 10000 ? ['GOLD', '#e7c14a', 'Gold: 10k+ stars'] : s >= 1000 ? ['SILVER', '#c9cdd2', 'Silver: 1k+ stars'] : s > 0 ? ['BRONZE', '#dc9c5c', 'Bronze: under 1k stars'] : s === 0 ? ['', '#6b6563', 'No GitHub stars yet'] : ['', '#6b6563', 'No GitHub star count'];
    }

    // ---- the designs ----
    // trading card (A1)
    function ctHp(d) { return '<div class="ct-hp"><small>STARS</small><b>' + ctNil(d.vS) + '</b>' + ctTsym(d) + '</div>'; }
    function ctFoil(d) { return d.st ? '<span class="ct-foil' + ctStc(d) + '">' + ctBtxt(d.st, d) + '</span>' : ''; }
    function ctInfo(d) {
      return '<div class="ct-info">' + ctCatSvg(d) + '<span class="ct-t" title="' + ctCatText(d) + '">' + (ctCatText(d) || CT_NIL) + '</span>' + ctFoil(d) + '</div>';
    }
    function ctAtk(g, col, l, v) { return '<div class="ct-atk"><span class="ct-cost" style="--ct-cc:' + col + '">' + ctGl(g) + '</span><span class="ct-al">' + l + '</span><b>' + v + '</b></div>'; }
    function ctTcBody(d) {
      return '<div class="ct-b"><div class="ct-abil"><span class="ct-tag">ABOUT</span>' + CT_DE + '</div></div>' +
        '<div class="ct-d">' + ctAtk('down', '#8b6ee0', d.Noun, ctNil(d.vD)) + ctAtk('star', '#d9a21b', 'Stars this week', ctNil(d.vG)) + '</div>' +
        '<div class="ct-f"><div class="ct-wrr"><div><small>updated</small><b>' + ctNil(d.vU) + '</b></div><div><small>added</small><b>' + ctNil(d.vA) + '</b></div></div></div>';
    }
    function ctColl(d) {
      return '<div class="ct-coll"><span class="ct-il">Illus.</span>' + (d.au
        ? '<span data-ctslot="av"></span><span class="ct-t">' + ctEsc(d.au) + '</span><span class="ct-rep">' + ctRepT(d) + '</span>'
        : '<span class="ct-t">' + CT_NIL + '</span>') + '<span class="ct-kd">' + d.kindw + '</span></div>';
    }
    function ctStg(d) { return '<div class="ct-stg"><span>' + d.kindw + '</span>' + ctFlags(d, 'ct-chip') + '</div>'; }
    function ctNb(d) { return '<div class="ct-nb">' + ctNm2(d) + ctHp(d) + '</div>'; }
    function ctBuildA1(d) {
      return '<div class="ct-h ct-rays"><span class="ct-sheen"></span>' + ctStg(d) + ctNb(d) + '<div class="ct-pic">' + ctIco(70) + '</div>' + ctInfo(d) + '</div>' +
        ctTcBody(d) + '<div class="ct-x"><div class="ct-pan">' + CT_BTNS + '</div>' + ctColl(d) + '</div>';
    }
    // medals (B1a, B1b, B2a, B2b)
    function ctCn(d, corner) {
      return d.st ? '<span class="ct-cn ct-' + corner + ctStc(d) + '"><b>' + ctStWord(d.st) + '</b><small>' + ctStFact(d.st, d) + '</small></span>' : '';
    }
    function ctStars(d) { return '<div class="ct-stars">' + (d.s > 0 ? CT_STAR + fmt(d.s) + (d.s === 1 ? ' star' : ' stars') : '') + '</div>'; }
    function ctMedVars(d) { var t = ctTier(d); return '--ct-tier:' + t[1] + ';--ct-tierc:' + (d.s > 0 ? t[1] : 'var(--ct-mut)'); }
    function ctStrip(d) {
      var c = function (col, g, l, v) { return '<div style="--ct-c:' + col + '">' + ctGl(g) + '<b>' + v + '</b><small>' + l + '</small></div>'; };
      return '<div class="ct-strip">' + c('#d9a21b', 'star', 'this week', ctNil(d.vG)) + c('#8b6ee0', 'down', d.noun, ctNil(d.vD)) + c('#2a8be0', 'upd', 'updated', ctNil(d.vU)) + c('#e0622a', 'add', 'added', ctNil(d.vA)) + '</div>';
    }
    function ctBuildB1(d, corner) {
      var t = ctTier(d);
      return ctCn(d, corner) + '<div class="ct-h" style="' + ctMedVars(d) + '"><div class="ct-ribbon"></div><div class="ct-disc" title="' + t[2] + '">' + ctIco(74) + '</div>' + ctStars(d) + ctNm2(d) +
        '<div class="ct-kc">' + ctKind(d) + d.kindw + ctFlags(d) + '</div></div>' +
        '<div class="ct-b">' + ctWho(d) + ctCatl(d) + '</div><div class="ct-d">' + CT_DE + '</div>' +
        '<div class="ct-f">' + ctStrip(d) + '</div><div class="ct-x">' + CT_BTNS + '</div>';
    }
    function ctBuildB2(d, corner) {
      var t = ctTier(d);
      var r = function (c, l, v) { return '<div><span class="ct-ri" style="--ct-c:' + c + '"></span><span>' + l + '</span><b>' + v + '</b></div>'; };
      return ctCn(d, corner) + '<div class="ct-h" style="' + ctMedVars(d) + '"><div class="ct-hang"><div class="ct-ribbon"></div><div class="ct-disc" title="' + t[2] + '">' + ctIco(74) + '</div></div>' +
        '<div class="ct-side"><div class="ct-tier">' + t[0] + '</div>' + ctNm2(d) + '<div class="ct-kc">' + ctKind(d) + d.kindw + ctFlags(d) + '</div></div></div>' +
        '<div class="ct-b">' + ctWho(d) + ctCatl(d) + '</div><div class="ct-d">' + CT_DE + '</div>' +
        '<div class="ct-f"><div class="ct-medrows">' + r('#d9a21b', 'Stars', ctNil(d.vS)) + r('#8b6ee0', d.Noun, ctNil(d.vD)) + r('#2a8be0', 'Updated', ctNil(d.vU)) + r('#e0622a', 'Added', ctNil(d.vA)) + '</div></div>' +
        '<div class="ct-x">' + CT_BTNS + '</div>';
    }
    // movie poster (C1)
    var CT_LAUREL = '<svg viewBox="0 0 13 30" fill="currentColor"><path d="M10 29C5 25 3 19 4 13 5 8 7 4 10 1 8.6 5 8 8 8 12c0 6 1 11 2 17z" opacity=".9"/><ellipse cx="5" cy="8" rx="1.8" ry="3.4" transform="rotate(-30 5 8)"/><ellipse cx="3.2" cy="14.5" rx="1.8" ry="3.4" transform="rotate(-10 3.2 14.5)"/><ellipse cx="3.6" cy="21" rx="1.8" ry="3.4" transform="rotate(10 3.6 21)"/></svg>';
    function ctLaurel(top, bot) {
      return '<div class="ct-laurel">' + CT_LAUREL + '<div><b>' + top + '</b><small>' + bot + '</small></div>' + CT_LAUREL.replace('<svg ', '<svg style="transform:scaleX(-1)" ') + '</div>';
    }
    function ctHonour(d) {
      var a = d.a;
      return a.of ? ctLaurel('OFFICIAL', 'SELECTION') : a.lt ? ctLaurel('UNRAID', 'ORIGINAL') : a.bt ? ctLaurel('SNEAK', 'PREVIEW') : '';
    }
    function ctStarLaurel(d) { return d.s > 0 ? ctLaurel(fmt(d.s), 'GITHUB STARS') : d.s === 0 ? ctLaurel('INDIE', 'DEBUT') : ctLaurel('LIMITED', 'RELEASE'); }
    function ctBilling(d) {
      var l1 = [d.vD == null ? '' : '<b>' + d.vD + '</b> ' + (d.vD === '1' ? d.noun.replace(/s$/, '') : d.noun), d.vS == null ? '' : '<b>' + d.vS + '</b> ' + (d.vS === '1' ? 'star' : 'stars')].filter(Boolean).join(' · ');
      var l2 = (d.vA ? 'in servers <b>' + d.vA + '</b>' : '') + (d.vU ? (d.vA ? ' · ' : '') + 'updated <b>' + d.vU + '</b>' : '');
      return '<div class="ct-bill">' + (d.a.pv
        ? '<div class="ct-rt" title="Needs privileged access to the server"><b>P</b><small>PRIVILEGED</small></div>'
        : '<div class="ct-rt" title="Runs without special access"><b>G</b><small>GENERAL</small></div>') +
        '<div class="ct-lines"><div>' + l1 + '</div><div>' + l2 + '</div></div></div>';
    }
    function ctBuildC1(d) {
      return '<div class="ct-h"><div class="ct-ptop' + (d.st ? ctStc(d) : '') + '">' + (d.st ? ctBtxt(d.st, d) : '') + '</div>' +
        '<div class="ct-laurels">' + ctStarLaurel(d) + ctHonour(d) + '</div>' +
        '<div class="ct-pic">' + ctIco(72) + '</div><div class="ct-ttl"><span title="' + ctEsc(d.n) + '">' + ctEsc(d.n) + '</span></div>' +
        '<div class="ct-prod">' + (d.au ? ctEsc(d.au) + '&nbsp;presents' : '') + '</div></div>' +
        '<div class="ct-b">' + ctWho(d, '<span class="ct-lbl">From</span>') + ctCatl(d, '<span class="ct-lbl">Genre</span>') + '</div><div class="ct-d">' + CT_DE + '</div>' +
        '<div class="ct-f">' + ctBilling(d) + '</div><div class="ct-x">' + CT_BTNS + '</div>';
    }
    // game cartridge (D1)
    function ctEmb(v, l) { return '<div class="ct-emb"><b>' + v + '</b><small>' + l + '</small></div>'; }
    function ctBuildD1(d) {
      var bdg = d.st ? '<span class="ct-bdg' + ctStc(d) + '">' + ctBtxt(d.st, d) + '</span>' : '';
      return '<div class="ct-h"><div class="ct-ridges"></div><div class="ct-lab-t"><div class="ct-kstrip ct-onDark"><span>' + d.kindw + '</span>' + ctFlags(d) + bdg + '</div>' +
        '<div class="ct-art ct-rays">' + ctIco(56) + ctNm2(d) + '</div></div></div>' +
        '<div class="ct-b"><div class="ct-lab-m">' + ctWho(d) + ctCatl(d) + '</div></div><div class="ct-d"><div class="ct-lab-b">' + CT_DE + '</div></div>' +
        '<div class="ct-f"><div class="ct-sb"><div class="ct-mold"><span class="ct-arw">&#9660;</span>' + ctEmb(ctNil(d.vS), 'stars') + ctEmb(ctNil(d.vD), d.noun) + ctEmb(ctNil(d.vU), 'updated') + ctEmb(ctNil(d.vA), 'added') + '</div></div><div class="ct-pcb"></div></div>' +
        '<div class="ct-x">' + CT_BTNS + '</div>';
    }
    // App Facts (E)
    function ctBuildE(d) {
      var bar = function (v, M) { return v ? Math.min(100, Math.max(4, Math.round(Math.log10(v + 1) / Math.log10(M + 1) * 100))) : 0; };
      var r = function (l, v, meter) { return '<div class="ct-fr"><b>' + l + '</b><span>' + v + '</span>' + meter + '</div>'; };
      var mt = function (v, M) { return v == null ? '<span class="ct-meter ct-none"></span>' : '<span class="ct-meter"><span class="ct-mi" style="width:' + bar(v, M) + '%"></span></span>'; };
      return '<div class="ct-h"><div class="ct-est' + (d.st ? ctStc(d) : '') + '">' + (d.st ? ctBtxt(d.st, d) : '') + '</div>' + ctIco(72) + ctNm2(d) +
        '<div class="ct-serv">' + ctKind(d) + '<span class="ct-sv">Serving: 1 ' + (d.plug ? 'plugin' : 'container') + '</span>' + ctFlags(d) + '</div></div>' +
        '<div class="ct-b">' + ctWho(d) + ctCatl(d) + '</div><div class="ct-d">' + CT_DE + '</div>' +
        '<div class="ct-f"><div class="ct-hd"><span>Amount</span><span>vs. top app</span></div>' + r('Stars', ctNil(d.vS), mt(d.s, topStars)) + r(d.Noun, ctNil(d.vD), mt(d.dl, topPulls)) +
        r('Updated', ctNil(d.vU), '<span class="ct-meter ct-nil"></span>') + r('Added', ctNil(d.vA), '<span class="ct-meter ct-nil"></span>') + '</div>' +
        '<div class="ct-x">' + CT_BTNS + '</div>';
    }
    // GitHub (G): the app as its repository's card, on GitHub's dark
    // palette. The repo slug sits above the app's own name, since one repo
    // can carry several apps (11 AppFlowy templates share one), and the
    // badges and repo row only print figures the catalog or GitHub hold.
    var CT_OCT = {
      info: '<path d="M0 8a8 8 0 1 1 16 0A8 8 0 0 1 0 8Zm8-6.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM6.5 7.75A.75.75 0 0 1 7.25 7h1a.75.75 0 0 1 .75.75v2.75h.25a.75.75 0 0 1 0 1.5h-2a.75.75 0 0 1 0-1.5h.25v-2h-.25a.75.75 0 0 1-.75-.75ZM8 6a1 1 0 1 1 0-2 1 1 0 0 1 0 2Z"/>',
      pin: '<path d="m11.294.984 3.722 3.722a1.75 1.75 0 0 1-.504 2.826l-1.327.613a3.089 3.089 0 0 0-1.707 2.084l-.584 2.454c-.317 1.332-1.972 1.8-2.94.832L5.75 11.311 1.78 15.28a.749.749 0 1 1-1.06-1.06l3.969-3.97-2.204-2.204c-.968-.968-.5-2.623.832-2.94l2.454-.584a3.08 3.08 0 0 0 2.084-1.707l.613-1.327a1.75 1.75 0 0 1 2.826-.504ZM6.283 9.723l2.732 2.731a.25.25 0 0 0 .42-.119l.584-2.454a4.586 4.586 0 0 1 2.537-3.098l1.328-.613a.25.25 0 0 0 .072-.404l-3.722-3.722a.25.25 0 0 0-.404.072l-.613 1.328a4.584 4.584 0 0 1-3.098 2.537l-2.454.584a.25.25 0 0 0-.119.42l2.731 2.732Z"/>',
      proj: '<path d="M3.75 2h3.5a.75.75 0 0 1 0 1.5h-3.5a.25.25 0 0 0-.25.25v8.5c0 .138.112.25.25.25h8.5a.25.25 0 0 0 .25-.25v-3.5a.75.75 0 0 1 1.5 0v3.5A1.75 1.75 0 0 1 12.25 14h-8.5A1.75 1.75 0 0 1 2 12.25v-8.5C2 2.784 2.784 2 3.75 2Zm6.854-1h4.146a.25.25 0 0 1 .25.25v4.146a.25.25 0 0 1-.427.177L13.03 4.03 9.28 7.78a.751.751 0 0 1-1.042-.018.751.751 0 0 1-.018-1.042l3.75-3.75-1.543-1.543A.25.25 0 0 1 10.604 1Z"/>',
      sup: '<path d="M1 2.75C1 1.784 1.784 1 2.75 1h10.5c.966 0 1.75.784 1.75 1.75v7.5A1.75 1.75 0 0 1 13.25 12H9.06l-2.573 2.573A1.458 1.458 0 0 1 4 13.543V12H2.75A1.75 1.75 0 0 1 1 10.25Zm1.75-.25a.25.25 0 0 0-.25.25v7.5c0 .138.112.25.25.25h2a.75.75 0 0 1 .75.75v2.19l2.72-2.72a.749.749 0 0 1 .53-.22h4.5a.25.25 0 0 0 .25-.25v-7.5a.25.25 0 0 0-.25-.25Z"/>',
      repo: '<path d="M2 2.5A2.5 2.5 0 0 1 4.5 0h8.75a.75.75 0 0 1 .75.75v12.5a.75.75 0 0 1-.75.75h-2.5a.75.75 0 0 1 0-1.5h1.75v-2h-8a1 1 0 0 0-.714 1.7.75.75 0 1 1-1.072 1.05A2.495 2.495 0 0 1 2 11.5Zm10.5-1h-8a1 1 0 0 0-1 1v6.708A2.486 2.486 0 0 1 4.5 9h8ZM5 12.25a.25.25 0 0 1 .25-.25h3.5a.25.25 0 0 1 .25.25v3.25a.25.25 0 0 1-.4.2l-1.45-1.087a.249.249 0 0 0-.3 0L5.4 15.7a.25.25 0 0 1-.4-.2Z"/>',
      dl: '<path d="M2.75 14A1.75 1.75 0 0 1 1 12.25v-2.5a.75.75 0 0 1 1.5 0v2.5c0 .138.112.25.25.25h10.5a.25.25 0 0 0 .25-.25v-2.5a.75.75 0 0 1 1.5 0v2.5A1.75 1.75 0 0 1 13.25 14Z"/><path d="M7.25 7.689V2a.75.75 0 0 1 1.5 0v5.689l1.97-1.969a.749.749 0 1 1 1.06 1.06l-3.25 3.25a.749.749 0 0 1-1.06 0L4.22 6.78a.749.749 0 1 1 1.06-1.06l1.97 1.969Z"/>',
      issue: '<path d="M8 9.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z"/><path d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Z"/>',
      fork: '<path d="M5 5.372v.878c0 .414.336.75.75.75h4.5a.75.75 0 0 0 .75-.75v-.878a2.25 2.25 0 1 1 1.5 0v.878a2.25 2.25 0 0 1-2.25 2.25h-1.5v2.128a2.251 2.251 0 1 1-1.5 0V8.5h-1.5A2.25 2.25 0 0 1 3.5 6.25v-.878a2.25 2.25 0 1 1 1.5 0ZM5 3.25a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Zm6.75.75a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm-3 8.75a.75.75 0 1 0-1.5 0 .75.75 0 0 0 1.5 0Z"/>',
      law: '<path d="M8.75.75V2h.985c.304 0 .603.08.867.231l1.29.736c.038.022.08.033.124.033h2.234a.75.75 0 0 1 0 1.5h-.427l2.111 4.692a.75.75 0 0 1-.154.838l-.53-.53.529.531-.001.002-.002.002-.006.006-.006.005-.01.01-.045.04c-.21.176-.441.327-.686.45C14.556 10.78 13.88 11 13 11a4.498 4.498 0 0 1-2.023-.454 3.544 3.544 0 0 1-.686-.45l-.045-.04-.016-.015-.006-.006-.004-.004v-.001a.75.75 0 0 1-.154-.838L12.178 4.5h-.162c-.305 0-.604-.079-.868-.231l-1.29-.736a.245.245 0 0 0-.124-.033H8.75V13h2.5a.75.75 0 0 1 0 1.5h-6.5a.75.75 0 0 1 0-1.5h2.5V3.5h-.984a.245.245 0 0 0-.124.033l-1.289.737c-.265.15-.564.23-.869.23h-.162l2.112 4.692a.75.75 0 0 1-.154.838l-.53-.53.529.531-.001.002-.002.002-.006.006-.016.015-.045.04c-.21.176-.441.327-.686.45C4.556 10.78 3.88 11 3 11a4.498 4.498 0 0 1-2.023-.454 3.544 3.544 0 0 1-.686-.45l-.045-.04-.016-.015-.006-.006-.004-.004v-.001a.75.75 0 0 1-.154-.838L2.178 4.5H1.75a.75.75 0 0 1 0-1.5h2.234a.249.249 0 0 0 .125-.033l1.288-.737c.265-.15.564-.23.869-.23h.984V.75a.75.75 0 0 1 1.5 0Zm2.945 8.477c.285.135.718.273 1.305.273s1.02-.138 1.305-.273L13 6.327Zm-10 0c.285.135.718.273 1.305.273s1.02-.138 1.305-.273L3 6.327Z"/>',
      edit: '<path d="M11.013 1.427a1.75 1.75 0 0 1 2.474 0l1.086 1.086a1.75 1.75 0 0 1 0 2.474l-8.61 8.61c-.21.21-.47.364-.756.445l-3.251.93a.75.75 0 0 1-.927-.928l.929-3.25c.081-.286.235-.547.445-.758l8.61-8.61Zm.176 4.823L9.75 4.81l-6.286 6.287a.253.253 0 0 0-.064.108l-.558 1.953 1.953-.558a.249.249 0 0 0 .108-.064Zm1.238-3.763a.25.25 0 0 0-.354 0L10.811 3.75l1.439 1.44 1.263-1.263a.25.25 0 0 0 0-.354Z"/>',
      check: '<path d="M13.78 4.22a.75.75 0 0 1 0 1.06l-7.25 7.25a.75.75 0 0 1-1.06 0L2.22 9.28a.751.751 0 0 1 .018-1.042.751.751 0 0 1 1.042-.018L6 10.94l6.72-6.72a.75.75 0 0 1 1.06 0Z"/>'
    };
    function ctOct(k) { return '<svg class="ct-oc" viewBox="0 0 16 16" aria-hidden="true">' + CT_OCT[k] + '</svg>'; }
    function ctBadge(l, v, c) { return '<span class="ct-sb"><i>' + l + '</i><b class="' + c + '">' + ctEsc(v) + '</b></span>'; }
    function ctBuildG(d) {
      var a = d.a, rp = String(a.rp || ''), sl = rp.indexOf('/');
      // The top line is the repository's owner, as on GitHub; the repo name
      // has its own line beside the repo facts, so neither is cut short.
      // Without a repo it names the kind of app: the maintainer already has
      // a row of their own.
      var own = sl > 0 ? rp.slice(0, sl) : '', rn = sl > 0 ? rp.slice(sl + 1) : '';
      var path = own ? ctEsc(own) : (d.plug ? 'Plugin' : 'Docker');
      var repoLn = rn ? '<span class="ct-grepo" title="' + ctEsc(rp) + '">' + ctOct('repo') + '<em>' + ctEsc(rn) + '</em></span>' : '';
      var gw = { 'new': 'New', upd: 'Updated', hot: 'Trending', rise: 'Rising' }[d.st];
      // the word alone: the card's own stats already carry the date
      var tag = d.st ? '<span class="ct-gst' + ctStc(d) + '" title="' + ctEsc(gw + ' ' + ctStFact(d.st, d)) + '">' + gw + '</span>' : '';
      var bd = (d.plug && a.vr ? ctBadge('version', a.vr, 'ct-sb-v') : '') +
        (d.vD != null ? ctBadge(d.noun, d.vD, 'ct-sb-d') : '') +
        (d.vS != null ? ctBadge('stars', d.vS, 'ct-sb-s') : '') +
        (a.mv ? ctBadge('unraid', a.mv + '+', 'ct-sb-u') : '');
      var rr = repoLn + (a.fk != null
        ? '<span title="Open issues and pull requests">' + ctOct('issue') + '<b>' + fmt(a.oi) + '</b> Open</span>' +
          '<span>' + ctOct('fork') + '<b>' + fmt(a.fk) + '</b> ' + (a.fk === 1 ? 'Fork' : 'Forks') + '</span>' +
          '<span>' + ctOct('law') + (a.li ? ctEsc(a.li) : 'No license') + '</span>'
        : '<span class="ct-gnil">' + (rp ? 'No repo details yet' : 'No GitHub repo listed') + '</span>');
      var st = function (v, l) { return '<div><b>' + ctNil(v) + '</b><span>' + l + '</span></div>'; };
      return '<div class="ct-h"><div class="ct-gh"><div class="ct-go"><span class="ct-t" title="' + (rp ? ctEsc(rp) : '') + '">' + path + '</span></div>' +
        '<div class="ct-gn"><span title="' + ctEsc(d.n) + '">' + ctEsc(d.n) + '</span>' + tag + '</div></div>' + ctIco(46) + '</div>' +
        '<div class="ct-b">' + CT_DE + '</div>' +
        '<div class="ct-d"><div class="ct-sbs">' + bd + '</div><div class="ct-rr">' + rr + ctFlags(d) + '</div></div>' +
        '<div class="ct-f">' + ctWho(d) + ctCatl(d) + '<div class="ct-gs">' + st(d.vS, 'Stars') + st(d.vD, d.Noun) + st(d.vU, 'Updated') + st(d.vA, 'Added') + '</div></div>' +
        '<div class="ct-x">' + CT_BTNS + '</div>';
    }
    // GitHub's own octicons on the GitHub card's buttons, keyed by the
    // button classes tileClick dispatches on. The icon goes before the label
    // span, so the Pin and Unpin toggle, which rewrites only the label, keeps it.
    var CT_GBTN = [['asga-info', 'info'], ['asga-pin', 'pin'], ['asga-project', 'proj'], ['asga-support', 'sup'],
      ['asga-maint', 'repo'], ['asga-install', 'dl'], ['asga-appupd', 'dl'], ['asga-edit', 'edit'], ['asga-btn-installed', 'check']];
    function ctGBtns(tile) {
      var bs = tile.querySelectorAll('.ct-btn');
      for (var i = 0; i < bs.length; i++) {
        for (var j = 0; j < CT_GBTN.length; j++) {
          if (bs[i].classList.contains(CT_GBTN[j][0])) { bs[i].insertAdjacentHTML('afterbegin', ctOct(CT_GBTN[j][1])); break; }
        }
      }
    }
    // SpaceinvaderOne (S1): a fan tribute to the Unraid community's
    // SpaceinvaderOne, drawn as his neon video headers. Every logo is redrawn as
    // neon tubes from its own pixels (ctNeonMasks), in the neon color the
    // reader picks, so no original logo color survives on this card.
    var CT_CRAB = ['..X.....X..', '...X...X...', '..XXXXXXX..', '.XX.XXX.XX.', 'XXXXXXXXXXX', 'X.XXXXXXX.X', 'X.X.....X.X', '...XX.XX...'];
    // the arcade crab's second frame, arms up: with Card Animations on the
    // two frames swap (inject.css) so the invaders march the way they did
    var CT_CRAB2 = ['..X.....X..', 'X..X...X..X', 'X.XXXXXXX.X', 'XXX.XXX.XXX', 'XXXXXXXXXXX', '.XXXXXXXXX.', '..X.....X..', '.X.......X.'];
    function ctCrab(cls) {
      var g = function (rows, fc) {
        var r = '';
        rows.forEach(function (row, y) { for (var x = 0; x < row.length; x++) if (row[x] === 'X') r += '<rect x="' + x + '" y="' + y + '" width="1" height="1"/>'; });
        return '<g class="' + fc + '" fill="currentColor">' + r + '</g>';
      };
      return '<svg class="ct-crab ' + cls + '" viewBox="0 0 11 8" shape-rendering="crispEdges" aria-hidden="true">' + g(CT_CRAB, 'ct-f1') + g(CT_CRAB2, 'ct-f2') + '</svg>';
    }
    function ctBuildS1(d) {
      var a = d.a, sub = a.vr ? 'v' + a.vr : (d.vU ? 'updated ' + d.vU : '');
      var st = function (v, l) { return '<div><b>' + ctNil(v) + '</b><span>' + l + '</span></div>'; };
      return '<div class="ct-h"><div class="ct-shd">' + ctCrab('ct-cl') + '<div class="ct-sau">' + ctEsc(String(d.au || '').toUpperCase()) + '</div>' +
        '<div class="ct-stp">' + d.kindw.toUpperCase() + ' TOPICS</div>' + ctCrab('ct-cr') + '</div>' +
        '<div class="ct-scn"><span class="ct-neo" data-ctslot="neon"></span><div class="ct-stx"><div class="ct-st1"><span title="' + ctEsc(d.n) + '">' + ctEsc(d.n) + '</span></div>' +
        (sub ? '<div class="ct-st2">' + ctEsc(sub) + '</div>' : '') + '</div>' +
        (d.st ? '<span class="ct-sfl' + ctStc(d) + '">' + ctBtxt(d.st, d) + '</span>' : '') + '</div></div>' +
        '<div class="ct-b">' + ctWho(d) + ctCatl(d, '', ctFlags(d)) + '</div><div class="ct-d">' + CT_DE + '</div>' +
        '<div class="ct-f"><div class="ct-ss">' + st(d.vS, 'Stars') + st(d.vD, d.Noun) + st(d.vU, 'Updated') + st(d.vA, 'Added') + '</div></div>' +
        '<div class="ct-x">' + CT_BTNS + '</div>';
    }
    // SpaceinvaderOne V2 (S2): his 2019 video intro. Deep space over a
    // cratered moon, the app's name in his yellow with a red edge, the logo
    // redrawn in neon where his invader stood, and a small green invader
    // keeping watch in the corner. The card below is the S1 card's (the tile
    // also carries ct-S1), recolored for the night sky.
    function ctBuildS2(d) {
      var a = d.a, sub = a.vr ? 'v' + a.vr : (d.vU ? 'updated ' + d.vU : '');
      var st = function (v, l) { return '<div><b>' + ctNil(v) + '</b><span>' + l + '</span></div>'; };
      return '<div class="ct-h"><div class="ct-sky"><div class="ct-moon"></div><div class="ct-sk">' + d.kindw.toUpperCase() + '</div>' +
        (d.st ? '<span class="ct-sfl' + ctStc(d) + '">' + ctBtxt(d.st, d) + '</span>' : '') +
        '<div class="ct-mt"><span title="' + ctEsc(d.n) + '">' + ctEsc(d.n) + '</span></div>' +
        '<span class="ct-neo" data-ctslot="neon"></span>' +
        '<div class="ct-mbt"><span class="ct-mv">' + ctEsc(sub) + '</span>' + ctCrab('ct-cm') + '</div></div></div>' +
        '<div class="ct-b">' + ctWho(d) + ctCatl(d, '', ctFlags(d)) + '</div><div class="ct-d">' + CT_DE + '</div>' +
        '<div class="ct-f"><div class="ct-ss">' + st(d.vS, 'Stars') + st(d.vD, d.Noun) + st(d.vU, 'Updated') + st(d.vA, 'Added') + '</div></div>' +
        '<div class="ct-x">' + CT_BTNS + '</div>';
    }
    // The neon redraw, the way a sign maker bends glass to a logo. The logo
    // is drawn at the size it is shown on screen (84 css px times the
    // screen's pixel ratio, 2 or 3) and its flat background plate (read off
    // the edge pixels) is dropped. It is then cut into a few flat colors,
    // specks and small print are folded into what surrounds them, and pieces
    // that only drift in shade (a gradient) are joined. A thin piece (a bar,
    // a hairline, a letter) becomes one tube along itself; every other piece
    // gets a tube centered on its edges, the outline a little wider than the
    // inner lines. A logo too busy to read as a sign (a photo, a render) is
    // simplified again until its lines fit a budget. Grey and white parts
    // light in the main neon color, colored parts in the second. The answer
    // is three alpha masks (main, second, white core) that CSS paints in the
    // current colors, so a new neon color needs no redraw.
    var ctNeonCache = {}, ctNeonQ = [], ctNeonLive = 0;
    var CT_NEO_M = 84 * Math.min(3, Math.max(2, Math.ceil(window.devicePixelRatio || 1)));
    function ctNeonSrc(u) {
      if (/^data:|^\/(?!\/)/.test(u) || u.indexOf(location.origin + '/') === 0) return u;
      return PREFIX + 'icontone.php?px=' + encodeURIComponent(u);
    }
    // exact squared Euclidean distance transform (Felzenszwalb and
    // Huttenlocher): f holds 0 on seed pixels and a large number elsewhere
    function ctEdt(f, W, H) {
      var n = Math.max(W, H), v = new Int32Array(n), z = new Float64Array(n + 1), g = new Float64Array(n), r = new Float64Array(n);
      var line = function (len) {
        var k = 0, q, sq;
        v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
        for (q = 1; q < len; q++) {
          do { sq = ((g[q] + q * q) - (g[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); } while (sq <= z[k] && --k >= 0);
          k++; v[k] = q; z[k] = sq; z[k + 1] = Infinity;
        }
        for (k = 0, q = 0; q < len; q++) { while (z[k + 1] < q) k++; r[q] = (q - v[k]) * (q - v[k]) + g[v[k]]; }
      };
      var x, y;
      for (x = 0; x < W; x++) { for (y = 0; y < H; y++) g[y] = f[y * W + x]; line(H); for (y = 0; y < H; y++) f[y * W + x] = r[y]; }
      for (y = 0; y < H; y++) { for (x = 0; x < W; x++) g[x] = f[y * W + x]; line(W); for (x = 0; x < W; x++) f[y * W + x] = r[x]; }
      return f;
    }
    function ctCanvas(M) { var c = document.createElement('canvas'); c.width = c.height = M; return c; }
    // Pure apart from ctCanvas and ctEdt, so the same source runs in the
    // tracing workers (ctNeonWorkers) with an OffscreenCanvas. Answers the
    // three masks as ImageData plus the shape's left edge.
    function ctNeonMasks(img) {
      var M = CT_NEO_M, sc = M / 72, cv = ctCanvas(M);
      var cx = cv.getContext('2d', { willReadFrequently: true });
      cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
      cx.drawImage(img, 0, 0, M, M);
      var d = cx.getImageData(0, 0, M, M).data, N = M * M, k, x, y;
      var edge = [];
      for (k = 0; k < M; k++) edge.push(k * 4, ((M - 1) * M + k) * 4, (k * M) * 4, (k * M + M - 1) * 4);
      var op = edge.filter(function (o) { return d[o + 3] > 200; }), bg = null;
      if (op.length > edge.length * .4) {
        bg = [0, 0, 0];
        op.forEach(function (o) { bg[0] += d[o]; bg[1] += d[o + 1]; bg[2] += d[o + 2]; });
        bg = bg.map(function (v) { return v / op.length; });
      }
      // a logo drawn on its own colored tile (opaque all round the edge, and
      // not white) keeps the tile as its outline, the way the logo shows it;
      // a white background is still dropped
      var tile = !!bg && op.length > edge.length * .9 && Math.min(bg[0], bg[1], bg[2]) < 200;
      var mask = new Uint8Array(N), cnt = 0, plate = tile;
      var cut = function () {
        cnt = 0;
        for (k = 0; k < N; k++) {
          var o = k * 4;
          mask[k] = d[o + 3] > 128 && (plate || !bg || Math.hypot(d[o] - bg[0], d[o + 1] - bg[1], d[o + 2] - bg[2]) > 70) ? 1 : 0;
          cnt += mask[k];
        }
        // a dropped plate with rounded corners often has a rim (a lighter
        // border line or a bevel) that is not the plate's color; a piece that
        // lies wholly along the plate's own edge is that rim, not the logo
        if (bg && !plate && op.length <= edge.length * .9) {
          var ds = new Float64Array(N), seen = new Uint8Array(N), band = Math.pow(.05 * M, 2);
          for (k = 0; k < N; k++) { var xk = k % M, yk = (k - xk) / M; ds[k] = d[k * 4 + 3] > 128 && xk > 0 && yk > 0 && xk < M - 1 && yk < M - 1 ? 1e9 : 0; }
          ctEdt(ds, M, M);
          for (var s1 = 0; s1 < N; s1++) {
            if (!mask[s1] || seen[s1]) continue;
            var pc = [s1], st1 = [s1], nin = 0; seen[s1] = 1;
            while (st1.length) {
              var q1 = st1.pop(), qx1 = q1 % M, qy1 = (q1 - qx1) / M;
              if (ds[q1] < band) nin++;
              for (var dy1 = -1; dy1 <= 1; dy1++) for (var dx1 = -1; dx1 <= 1; dx1++) {
                var nx1 = qx1 + dx1, ny1 = qy1 + dy1, n1 = ny1 * M + nx1;
                if (nx1 < 0 || ny1 < 0 || nx1 >= M || ny1 >= M || !mask[n1] || seen[n1]) continue;
                seen[n1] = 1; pc.push(n1); st1.push(n1);
              }
            }
            if (nin >= pc.length * .85) { pc.forEach(function (q2) { mask[q2] = 0; }); cnt -= pc.length; }
          }
        }
      };
      cut();
      // a logo that is all plate (one flat color) keeps its own silhouette
      if (bg && cnt < N * .04) { plate = true; cut(); }
      // Every logo comes with its own empty margin, so the shape found (its
      // visible left, right, top and bottom pixels) is scaled, aspect ratio
      // kept, and centered. Scaling by the longest side alone made a square
      // logo look far bigger than a wide or a thin one, so the scale sets the
      // geometric mean of the shape's width and height to 76% of the box, the
      // way icon sets balance optical size, and is capped so no side passes
      // 92%: every logo, letter tile and small-in-its-file logo reads as one
      // size.
      var x0 = M, y0 = M, x1 = -1, y1 = -1;
      for (y = 0; y < M; y++) for (x = 0; x < M; x++) if (mask[y * M + x]) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      if (x1 >= x0) {
        var bw = x1 - x0 + 1, bh = y1 - y0 + 1;
        var f2 = Math.min(M * .76 / Math.sqrt(bw * bh), M * .92 / Math.max(bw, bh));
        if (Math.abs(f2 - 1) > .02) {
          var cxm = (x0 + x1 + 1) / 2, cym = (y0 + y1 + 1) / 2;
          cx.clearRect(0, 0, M, M);
          cx.setTransform(f2, 0, 0, f2, M / 2 - cxm * f2, M / 2 - cym * f2);
          cx.drawImage(img, 0, 0, M, M);
          cx.setTransform(1, 0, 0, 1, 0, 0);
          d = cx.getImageData(0, 0, M, M).data;
          cut();
        }
      }

      // ---- Regions. The logo is smoothed a little, then cut into at most six
      // flat colors (k-means), so shading, noise and photo texture fall away
      // and only the shapes a sign maker would bend in glass are left.
      var R = new Float32Array(N * 3), gb = Math.max(1, Math.round(.5 * sc));
      (function () {
        var s = new Float32Array(N * 4), t = new Float32Array(N * 4), i, c;
        for (k = 0; k < N; k++) if (mask[k]) { s[k * 4] = d[k * 4]; s[k * 4 + 1] = d[k * 4 + 1]; s[k * 4 + 2] = d[k * 4 + 2]; s[k * 4 + 3] = 1; }
        for (var pass = 0; pass < 2; pass++) {
          var src = pass ? t : s, dst = pass ? s : t;
          for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
            var acc = [0, 0, 0, 0];
            for (i = -gb; i <= gb; i++) {
              var xx = pass ? x : x + i, yy = pass ? y + i : y;
              if (xx < 0 || yy < 0 || xx >= M || yy >= M) continue;
              var o = (yy * M + xx) * 4; for (c = 0; c < 4; c++) acc[c] += src[o + c];
            }
            var o2 = (y * M + x) * 4; for (c = 0; c < 4; c++) dst[o2 + c] = acc[c];
          }
        }
        for (k = 0; k < N; k++) if (mask[k]) { var w = s[k * 4 + 3] || 1; R[k * 3] = s[k * 4] / w; R[k * 3 + 1] = s[k * 4 + 1] / w; R[k * 3 + 2] = s[k * 4 + 2] / w; }
      })();
      var idx = []; for (k = 0; k < N; k += 2) if (mask[k]) idx.push(k);
      var C = [], dc = function (k2, c2) { return Math.hypot(R[k2 * 3] - c2[0], R[k2 * 3 + 1] - c2[1], R[k2 * 3 + 2] - c2[2]); };
      if (idx.length) {
        C.push([R[idx[0] * 3], R[idx[0] * 3 + 1], R[idx[0] * 3 + 2]]);
        while (C.length < 6) {
          var far = -1, fd = 0;
          idx.forEach(function (k2) { var m2 = Infinity; C.forEach(function (c2) { m2 = Math.min(m2, dc(k2, c2)); }); if (m2 > fd) { fd = m2; far = k2; } });
          if (fd < 40) break;
          C.push([R[far * 3], R[far * 3 + 1], R[far * 3 + 2]]);
        }
        for (var it = 0; it < 8; it++) {
          var S = C.map(function () { return [0, 0, 0, 0]; });
          idx.forEach(function (k2) { var b = 0, bd = Infinity; C.forEach(function (c2, j) { var v = dc(k2, c2); if (v < bd) { bd = v; b = j; } }); S[b][0] += R[k2 * 3]; S[b][1] += R[k2 * 3 + 1]; S[b][2] += R[k2 * 3 + 2]; S[b][3]++; });
          C = S.filter(function (s2) { return s2[3]; }).map(function (s2) { return [s2[0] / s2[3], s2[1] / s2[3], s2[2] / s2[3]]; });
        }
        // colors closer than a shade apart are one color
        for (var a1 = 0; a1 < C.length; a1++) for (var b1 = C.length - 1; b1 > a1; b1--) if (Math.hypot(C[a1][0] - C[b1][0], C[a1][1] - C[b1][1], C[a1][2] - C[b1][2]) < 52) C.splice(b1, 1);
      }
      var lab = new Int16Array(N).fill(-1);
      for (k = 0; k < N; k++) if (mask[k]) { var bj = 0, bdd = Infinity; for (var j = 0; j < C.length; j++) { var vv = dc(k, C[j]); if (vv < bdd) { bdd = vv; bj = j; } } lab[k] = bj; }
      // A color that lies between two others and only ever shows as a thin
      // band along an edge is anti-aliasing, not part of the design: left
      // alone it glues the letters of a word into one blob and draws a
      // second line beside every edge. Each of its pixels goes back to the
      // nearer of the two colors it blends (the dropped plate counts as one).
      (function () {
        var nC = C.length, ends = C.slice(), tot = new Float64Array(nC), bnd = new Float64Array(nC), x5, y5, dx5, dy5;
        if (bg && !plate) ends.push(bg);
        if (ends.length < 2) return;
        for (y5 = 0; y5 < M; y5++) for (x5 = 0; x5 < M; x5++) {
          var k5 = y5 * M + x5, L5 = lab[k5]; if (L5 < 0) continue;
          tot[L5]++;
          search: for (dy5 = -2; dy5 <= 2; dy5++) for (dx5 = -2; dx5 <= 2; dx5++) {
            var xa = x5 + dx5, ya = y5 + dy5;
            if (xa >= 0 && ya >= 0 && xa < M && ya < M && lab[ya * M + xa] !== L5) { bnd[L5]++; break search; }
          }
        }
        var seg = function (p, a, b) {
          var v = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], w = [p[0] - a[0], p[1] - a[1], p[2] - a[2]];
          var vv = v[0] * v[0] + v[1] * v[1] + v[2] * v[2] || 1, t = (w[0] * v[0] + w[1] * v[1] + w[2] * v[2]) / vv;
          return [t, Math.hypot(w[0] - t * v[0], w[1] - t * v[1], w[2] - t * v[2])];
        };
        // and it really sits between them: most of its pixels have both
        // colors within two pixels (a thin line of its own color does not)
        var near = function (j, a, b) {
          var hit = 0, la = a >= nC ? -1 : a, lb = b >= nC ? -1 : b;
          for (var k7 = 0; k7 < N; k7++) {
            if (lab[k7] !== j) continue;
            var x7 = k7 % M, y7 = (k7 - x7) / M, fa = false, fb = false;
            for (var dy7 = -2; dy7 <= 2 && !(fa && fb); dy7++) for (var dx7 = -2; dx7 <= 2; dx7++) {
              var xb = x7 + dx7, yb = y7 + dy7, L7 = xb >= 0 && yb >= 0 && xb < M && yb < M ? lab[yb * M + xb] : -1;
              if (L7 === la) fa = true; if (L7 === lb) fb = true;
            }
            if (fa && fb) hit++;
          }
          return hit >= tot[j] * .6;
        };
        var remap = [], any = false;
        for (var j5 = 0; j5 < nC; j5++) {
          remap.push(null);
          if (!tot[j5] || bnd[j5] < tot[j5] * .85) continue;
          var cand = [];
          for (var a5 = 0; a5 < ends.length; a5++) for (var b5 = a5 + 1; b5 < ends.length; b5++) {
            if (a5 === j5 || b5 === j5) continue;
            var sg = seg(C[j5], ends[a5], ends[b5]);
            if (sg[0] > .12 && sg[0] < .88 && sg[1] < 22) cand.push([sg[1], a5, b5]);
          }
          cand.sort(function (p, q) { return p[0] - q[0]; });
          for (var c5 = 0; c5 < cand.length; c5++) if (near(j5, cand[c5][1], cand[c5][2])) { remap[j5] = [cand[c5][1], cand[c5][2]]; any = true; break; }
        }
        if (!any) return;
        for (var k6 = 0; k6 < N; k6++) {
          var r6 = lab[k6] >= 0 && remap[lab[k6]]; if (!r6) continue;
          var t6 = seg([R[k6 * 3], R[k6 * 3 + 1], R[k6 * 3 + 2]], ends[r6[0]], ends[r6[1]])[0], to = t6 < .5 ? r6[0] : r6[1];
          lab[k6] = to >= nC ? -1 : to;
        }
      })();
      // connected pieces of one color (4-connected); outside is its own label
      var comp = new Int32Array(N), stack = new Int32Array(N), areas, ncomp;
      var label = function () {
        comp.fill(-1); areas = []; ncomp = 0;
        for (var s0 = 0; s0 < N; s0++) {
          if (comp[s0] >= 0) continue;
          var L0 = lab[s0], sp = 0, n0 = 0; stack[sp++] = s0; comp[s0] = ncomp;
          while (sp) {
            var q0 = stack[--sp], qx = q0 % M, qy = (q0 - qx) / M; n0++;
            if (qx > 0 && comp[q0 - 1] < 0 && lab[q0 - 1] === L0) { comp[q0 - 1] = ncomp; stack[sp++] = q0 - 1; }
            if (qx < M - 1 && comp[q0 + 1] < 0 && lab[q0 + 1] === L0) { comp[q0 + 1] = ncomp; stack[sp++] = q0 + 1; }
            if (qy > 0 && comp[q0 - M] < 0 && lab[q0 - M] === L0) { comp[q0 - M] = ncomp; stack[sp++] = q0 - M; }
            if (qy < M - 1 && comp[q0 + M] < 0 && lab[q0 + M] === L0) { comp[q0 + M] = ncomp; stack[sp++] = q0 + M; }
          }
          areas.push(n0); ncomp++;
        }
        extents();
      };
      // specks (a piece smaller than minA) take the color around them, the
      // largest neighbor first, so tiny text and texture vanish; a busy logo
      // is simplified harder until its lines fit the edge budget
      var ext;
      var extents = function () {
        ext = new Int16Array(ncomp * 4); for (var e = 0; e < ncomp; e++) { ext[e * 4] = M; ext[e * 4 + 1] = M; ext[e * 4 + 2] = -1; ext[e * 4 + 3] = -1; }
        for (var k7 = 0; k7 < N; k7++) { var c7 = comp[k7] * 4, x7 = k7 % M, y7 = (k7 - x7) / M; if (x7 < ext[c7]) ext[c7] = x7; if (y7 < ext[c7 + 1]) ext[c7 + 1] = y7; if (x7 > ext[c7 + 2]) ext[c7 + 2] = x7; if (y7 > ext[c7 + 3]) ext[c7 + 3] = y7; }
      };
      // small print: a piece under 3.5% of the box tall and wide is a letter
      // of a line of fine text; a logo with many of them (a paragraph, not a
      // short word) loses them all, so a sign never shows gray mush
      var isSmall = function (c8) { return Math.max(ext[c8 * 4 + 2] - ext[c8 * 4], ext[c8 * 4 + 3] - ext[c8 * 4 + 1]) < M * .04; };
      var fine = false;
      var tiny = function (c8, minA) { return areas[c8] < minA || (fine && isSmall(c8)); };
      // neighboring pieces whose colors only drift (a gradient cut in two
      // by the color count) are one piece: across their shared edge the
      // color two pixels either side changes by less than a step
      var mergeGrad = function () {
        label();
        var sum2 = {}, par = new Int32Array(ncomp), j9;
        for (j9 = 0; j9 < ncomp; j9++) par[j9] = j9;
        var find = function (a9) { while (par[a9] !== a9) a9 = par[a9] = par[par[a9]]; return a9; };
        for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
          k = y * M + x; if (lab[k] < 0) continue;
          for (var dir = 0; dir < 2; dir++) {
            var st = dir ? M : 1; if (dir ? y >= M - 1 : x >= M - 1) continue;
            var n9 = k + st; if (lab[n9] < 0 || comp[n9] === comp[k]) continue;
            var a0 = dir ? (y > 1 ? k - st : k) : (x > 1 ? k - st : k), b0 = dir ? (y < M - 3 ? n9 + st : n9) : (x < M - 3 ? n9 + st : n9);
            if (lab[a0] < 0) a0 = k; if (lab[b0] < 0) b0 = n9;
            var df = Math.hypot(R[a0 * 3] - R[b0 * 3], R[a0 * 3 + 1] - R[b0 * 3 + 1], R[a0 * 3 + 2] - R[b0 * 3 + 2]);
            var ky = comp[k] < comp[n9] ? comp[k] + ':' + comp[n9] : comp[n9] + ':' + comp[k];
            var e9 = sum2[ky] || (sum2[ky] = [0, 0]); e9[0] += df; e9[1]++;
          }
        }
        var any = false;
        Object.keys(sum2).forEach(function (ky) { var e9 = sum2[ky]; if (e9[0] / e9[1] < 48) { var p9 = ky.split(':'), ra = find(+p9[0]), rb = find(+p9[1]); if (ra !== rb) { par[ra] = rb; any = true; } } });
        if (!any) return;
        var big = {}, labOf = {};
        for (j9 = 0; j9 < ncomp; j9++) { var r9 = find(j9); if (!big[r9] || areas[j9] > big[r9]) { big[r9] = areas[j9]; labOf[r9] = -2 - j9; } }
        var first = {};
        for (k = 0; k < N; k++) if (lab[k] >= 0 && comp[k] === -2 - labOf[find(comp[k])]) first[find(comp[k])] = lab[k];
        for (k = 0; k < N; k++) if (lab[k] >= 0) lab[k] = first[find(comp[k])];
        label();
      };
      var despeck = function (minA) {
        label(); var nsm = 0; for (var c9 = 0; c9 < ncomp; c9++) if (areas[c9] >= minA && isSmall(c9)) nsm++; fine = nsm > 24;
        for (var rep = 0; rep < 4; rep++) {
          label();
          var small = false, votes = {};
          for (var k3 = 0; k3 < N; k3++) {
            var cc = comp[k3]; if (!tiny(cc, minA) || lab[k3] < 0) continue;
            small = true;
            var x3 = k3 % M, nb = [x3 > 0 ? k3 - 1 : -1, x3 < M - 1 ? k3 + 1 : -1, k3 >= M ? k3 - M : -1, k3 < N - M ? k3 + M : -1];
            for (var u = 0; u < 4; u++) { var nn = nb[u]; if (nn < 0 || comp[nn] === cc) continue; var key2 = cc + ':' + lab[nn]; votes[key2] = (votes[key2] || 0) + areas[comp[nn]] + 1; }
          }
          if (!small) break;
          var best = {};
          Object.keys(votes).forEach(function (kk) { var p3 = kk.split(':'), c3 = +p3[0]; if (!best[c3] || votes[kk] > best[c3][1]) best[c3] = [+p3[1], votes[kk]]; });
          for (k3 = 0; k3 < N; k3++) { var b3 = best[comp[k3]]; if (b3 && tiny(comp[k3], minA) && lab[k3] >= 0) lab[k3] = b3[0]; }
        }
        label();
      };
      // thickness of each piece: twice its deepest inner distance
      var inner = new Float64Array(N), thick, stroke;
      var measure = function () {
        for (k = 0; k < N; k++) inner[k] = 0;
        for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
          k = y * M + x; if (lab[k] < 0) continue;
          var edge2 = x === 0 || y === 0 || x === M - 1 || y === M - 1 || lab[k - 1] !== lab[k] || lab[k + 1] !== lab[k] || lab[k - M] !== lab[k] || lab[k + M] !== lab[k];
          inner[k] = edge2 ? 0 : 1e9;
        }
        for (k = 0; k < N; k++) if (lab[k] < 0) inner[k] = 0;
        ctEdt(inner, M, M);
        thick = new Float32Array(ncomp);
        for (k = 0; k < N; k++) if (lab[k] >= 0) { var tk = Math.sqrt(inner[k]); if (tk > thick[comp[k]]) thick[comp[k]] = tk; }
      };
      var lumC = C.map(function (c2) { return c2[0] * .3 + c2[1] * .59 + c2[2] * .11; });
      var satC = C.map(function (c2) { var mx2 = Math.max(c2[0], c2[1], c2[2]), mn2 = Math.min(c2[0], c2[1], c2[2]); return mx2 && (mx2 - mn2) / mx2 >= .3 ? 1 : 0; });
      // a stroke: a piece no thicker than a tube (a bar, a hairline, a
      // letter). Its own pixels carry one thin tube instead of being outlined
      // on both sides, so close bars stay apart.
      var TS = 1.7 * sc, minA = Math.round(N * .0006), seeds, nseed;
      var isLetter = function (c8) { return Math.max(ext[c8 * 4 + 2] - ext[c8 * 4], ext[c8 * 4 + 3] - ext[c8 * 4 + 1]) < M * .075; };
      var findSeeds = function () {
        stroke = new Uint8Array(ncomp); var firstPx = new Int32Array(ncomp).fill(-1); for (var k5 = 0; k5 < N; k5++) if (firstPx[comp[k5]] < 0) firstPx[comp[k5]] = k5;
        for (var c4 = 0; c4 < ncomp; c4++) stroke[c4] = thick[c4] <= TS && lab[firstPx[c4]] >= 0 ? 1 : 0;
        seeds = new Int8Array(N).fill(-1); nseed = 0;
        for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
          k = y * M + x;
          var a4 = lab[k], s4 = a4 >= 0 && stroke[comp[k]];
          // a stroke's own pixels carry the tube, so a hairline and a bar
          // light at much the same width
          // a small stroke (a letter of short print) gets a finer tube and
          // no white core, so a word stays a word instead of a glowing smear
          if (s4) { seeds[k] = (isLetter(comp[k]) ? 6 : 4) + satC[a4]; continue; }
          var nb4 = [x > 0 ? k - 1 : -1, x < M - 1 ? k + 1 : -1, y > 0 ? k - M : -1, y < M - 1 ? k + M : -1];
          for (var u4 = 0; u4 < 4; u4++) {
            var n4 = nb4[u4], b4 = n4 < 0 ? -1 : lab[n4];
            if (b4 === a4) continue;
            if (s4 || (n4 >= 0 && b4 >= 0 && stroke[comp[n4]])) continue;
            if (a4 < 0) continue; // the boundary is drawn from the inside pixel, centered by the half pixel below
            // the brighter side names the color: outside counts as dark
            var lc = b4 < 0 || lumC[a4] >= lumC[b4] ? a4 : b4;
            seeds[k] = (b4 < 0 ? 2 : 0) + satC[lc]; nseed++;
            break;
          }
        }
      };
      mergeGrad(); despeck(minA); measure(); findSeeds();
      // edge budget: a logo whose lines run past nine box widths is too busy
      // to read as a sign, so it is simplified again with a coarser speck size
      // (a pass that does not shorten the lines by a tenth only erased detail,
      // so it is undone and simplifying stops)
      for (var tries = 0; tries < 3 && (nseed > 12 * M || areas.filter(function (a) { return a >= N * .004; }).length > 24); tries++) {
        var keepLab = lab.slice(), keepN = nseed, keepBig = areas.filter(function (a) { return a >= N * .004; }).length;
        minA *= 2.6; despeck(minA); measure(); findSeeds();
        if (nseed > keepN * .9 && keepBig <= 24) { lab = keepLab; label(); measure(); findSeeds(); break; }
      }
      // four distance fields: outline and inner lines, each in two colors
      var F = [0, 1, 2, 3, 4, 5, 6, 7].map(function (t5) { var g5 = new Float64Array(N); for (k = 0; k < N; k++) g5[k] = seeds[k] === t5 ? 0 : 1e9; return ctEdt(g5, M, M); });
      var r1 = .5 * sc, rO = 1.1 * sc, rI = .8 * sc, rS = .45 * sc, rF = .3 * sc;
      var ramp = function (v) { return v <= 0 ? 0 : v >= 1 ? 1 : v; };
      var A = [new Float32Array(N), new Float32Array(N), new Float32Array(N)];
      for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
        k = y * M + x;
        var lit = [0, 0], cor = 0;
        for (var t6 = 0; t6 < 8; t6++) {
          var dd = Math.sqrt(F[t6][k]) - (lab[k] < 0 && t6 >= 2 && t6 < 4 ? .5 : 0);
          var rr = t6 >= 6 ? rF : t6 >= 4 ? rS : t6 >= 2 ? rO : rI, tb = ramp(rr + .5 - dd);
          if (tb > lit[t6 & 1]) lit[t6 & 1] = tb;
          if (t6 < 6) cor = Math.max(cor, ramp((t6 >= 4 ? .3 * sc : r1) + .5 - dd));
        }
        var fill = lab[k] >= 0 && !(lit[0] || lit[1]) ? 16 / 255 : 0;
        if (fill) lit[lab[k] >= 0 ? satC[lab[k]] : 0] = fill;
        A[0][k] = lit[0]; A[1][k] = lit[1]; A[2][k] = cor * (140 / 255);
      }
      var lum = 0;
      for (k = 0; k < N; k++) lum += A[0][k] + A[1][k];
      lum /= N;
      var gain = lum > .15 ? Math.max(.75, .15 / lum) : 1;
      if (gain < 1) for (k = 0; k < N; k++) {
        var c0 = A[2][k] * 255 / 140;
        A[0][k] = A[0][k] && c0 + (A[0][k] - c0) * gain;
        A[1][k] = A[1][k] && c0 + (A[1][k] - c0) * gain;
      }
      // where the shape's left edge sits in the box, so a design can line the
      // lit edge up with its text (SpaceinvaderOne does, see --ct-ix)
      var ix = 0;
      for (x = 0; x < M && !ix; x++) for (y = 0; y < M; y++) if (mask[y * M + x]) { ix = x / M; break; }
      // one pass of a 3x3 [1 2 1] blur takes the last stair step off the
      // shape's own outline
      // (separable: a row pass then a column pass, 6 taps a pixel, not 9;
      // an edge pixel weighs only the neighbors it has, as before)
      var tmp = new Float32Array(N);
      var out = A.map(function (a) {
        var im = cx.createImageData(M, M), od = im.data, l, r, u, d;
        for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
          var i0 = y * M + x;
          l = x > 0 ? a[i0 - 1] : 0; r = x < M - 1 ? a[i0 + 1] : 0;
          tmp[i0] = (l + 2 * a[i0] + r) / (2 + (x > 0) + (x < M - 1));
        }
        for (y = 0; y < M; y++) for (x = 0; x < M; x++) {
          var i1 = y * M + x;
          u = y > 0 ? tmp[i1 - M] : 0; d = y < M - 1 ? tmp[i1 + M] : 0;
          od[i1 * 4 + 3] = Math.round(255 * (u + 2 * tmp[i1] + d) / (2 + (y > 0) + (y < M - 1)));
        }
        return im;
      });
      // the glow around the tube, drawn once here rather than by a CSS blur
      // on every paint: the lit shape blurred 3px and 7px (a CSS shadow's
      // 6px and 14px), on a canvas a quarter wider on each side so it spills
      // past the logo's box. Three box passes stand in for each gaussian.
      var P = Math.round(M * .25), G = M + 2 * P, GN = G * G, px = M / 84;
      var g0 = new Float32Array(GN);
      for (y = 0; y < M; y++) for (x = 0; x < M; x++) { k = y * M + x; g0[(y + P) * G + x + P] = Math.max(A[0][k], A[1][k]); }
      var box = function (a, b, r, hz) {
        var w = 2 * r + 1, o, i, s, ad, rm;
        for (o = 0; o < G; o++) {
          s = 0;
          for (i = 0; i <= r; i++) s += a[hz ? o * G + i : i * G + o];
          for (i = 0; i < G; i++) {
            b[hz ? o * G + i : i * G + o] = s / w;
            ad = i + r + 1; rm = i - r;
            if (ad < G) s += a[hz ? o * G + ad : ad * G + o];
            if (rm >= 0) s -= a[hz ? o * G + rm : rm * G + o];
          }
        }
      };
      var gauss = function (sig) {
        var a = g0.slice(), b = new Float32Array(GN), r = Math.max(1, Math.round(sig));
        for (var pass = 0; pass < 3; pass++) { box(a, b, r, 1); box(b, a, r, 0); }
        return a;
      };
      var gs = gauss(3 * px), gl = gauss(7 * px), gi = cx.createImageData(G, G);
      for (k = 0; k < GN; k++) gi.data[k * 4 + 3] = Math.round(255 * Math.min(1, gs[k] * .5 + gl[k] * .3));
      out.push(ix, gi);
      return out;
    }
    // masks drawn on this page (the letter tiles, and any logo a worker
    // could not read, like an SVG) are encoded here as data URLs
    function ctNeonEnc(out) {
      if (!out) return null;
      var M = CT_NEO_M, cv = ctCanvas(M), cx = cv.getContext('2d');
      var enc = function (im) { cv.width = im.width; cv.height = im.height; cx.putImageData(im, 0, 0); return cv.toDataURL(); };
      var urls = out.slice(0, 3).map(enc);
      urls.push(out[3], out[4] ? enc(out[4]) : null);
      return urls;
    }
    // An app with no logo gets its first letter, drawn as a logo would be (a
    // gray rounded plate with the letter in white) and run through the same
    // redraw, so it lights exactly like every other card's logo.
    function ctNeonLetter(ch) {
      var key = 'letter:' + ch;
      if (Object.prototype.hasOwnProperty.call(ctNeonCache, key)) return ctNeonCache[key];
      var M = CT_NEO_M, cv = document.createElement('canvas'), cx = cv.getContext('2d');
      cv.width = cv.height = M;
      var i = M * .05, w = M - 2 * i, rr = M * .2;
      cx.fillStyle = '#6b6b6b';
      cx.beginPath();
      cx.moveTo(i + rr, i); cx.arcTo(i + w, i, i + w, i + w, rr); cx.arcTo(i + w, i + w, i, i + w, rr); cx.arcTo(i, i + w, i, i, rr); cx.arcTo(i, i, i + w, i, rr);
      cx.closePath(); cx.fill();
      cx.fillStyle = '#fff';
      // the letter fills the plate: measured from its own baseline (its
      // ink's top and bottom), then set so the ink's middle is the plate's
      cx.font = '700 ' + Math.round(M * .7) + 'px clear-sans, "Helvetica Neue", Arial, sans-serif';
      cx.textAlign = 'center'; cx.textBaseline = 'alphabetic';
      var m = cx.measureText(ch), asc = m.actualBoundingBoxAscent, desc = m.actualBoundingBoxDescent || 0;
      cx.fillText(ch, M / 2, asc ? M / 2 + (asc - desc) / 2 : M * .75);
      var v = null;
      try { v = ctNeonEnc(ctNeonMasks(cv)); } catch (e) {}
      ctNeonCache[key] = v;
      ctNeonKeep(key, v);
      return v;
    }
    // The traced masks outlive the page: each one is kept in IndexedDB under
    // its icon address, so a reload paints every logo from the stored masks
    // without fetching or tracing it again. They are alpha masks only, so a
    // new neon color reuses them too. Only the logos a page shows are read
    // back, in one transaction, never the whole store. The store is tagged
    // with CT_NEO_V and the trace size (the screen's pixel ratio); a
    // different tag empties it once. Bump CT_NEO_V whenever the tracer
    // changes.
    var CT_NEO_V = 'n11', CT_NEO_TAG = CT_NEO_V + '|' + CT_NEO_M, ctNeonDb = null;
    var ctNeonReady = new Promise(function (res) {
      try {
        var rq = indexedDB.open('asga-neon', 1);
        rq.onupgradeneeded = function () { rq.result.createObjectStore('m'); };
        rq.onerror = function () { res(); };
        rq.onsuccess = function () {
          var db = rq.result;
          try {
            var tx = db.transaction('m', 'readwrite'), os = tx.objectStore('m'), g = os.get('__tag');
            g.onsuccess = function () { if (g.result !== CT_NEO_TAG) { os.clear(); os.put(CT_NEO_TAG, '__tag'); } };
            // every stored trace is read into memory up front, in one go,
            // before the grid is drawn: IndexedDB hands back Blob handles,
            // not the bytes, so this stays cheap however many are kept, and
            // a reload then paints each logo with its card instead of a
            // moment after it
            var ks = os.getAllKeys(), vs = os.getAll();
            tx.oncomplete = function () {
              ctNeonDb = db;
              try {
                if (g.result === CT_NEO_TAG && ks.result && vs.result) {
                  for (var i = 0; i < ks.result.length; i++) {
                    if (ks.result[i] !== '__tag' && vs.result[i] && typeof vs.result[i] === 'object') ctNeonCache[ks.result[i]] = vs.result[i];
                  }
                }
              } catch (e) {}
              res();
            };
            tx.onerror = tx.onabort = function () { res(); };
          } catch (e) { res(); }
        };
      } catch (e) { res(); }
    });
    function ctNeonKeep(u, v) {
      if (!ctNeonDb || !v) return;
      try { ctNeonDb.transaction('m', 'readwrite').objectStore('m').put(v, u); } catch (e) {}
    }
    // Tracing runs in workers, off the page's thread, so the page scrolls
    // and clicks while logos light. Each worker fetches its logo, traces it
    // and hands back the masks as PNG blobs. A logo a worker cannot read (an
    // SVG, or a browser without OffscreenCanvas) is traced on the page.
    var ctNeonPool = null, ctNeonJobs = {}, ctNeonSeq = 0;
    function ctNeonWorkers() {
      if (ctNeonPool !== null) return ctNeonPool;
      ctNeonPool = [];
      try {
        if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' || typeof createImageBitmap === 'undefined') return ctNeonPool;
        var src = 'var CT_NEO_M=' + CT_NEO_M + ';function ctCanvas(M){return new OffscreenCanvas(M,M);}' + ctEdt.toString() + ctNeonMasks.toString() +
          'onmessage=function(e){var id=e.data.id;fetch(e.data.url,{credentials:"same-origin"}).then(function(r){if(!r.ok)throw 0;return r.blob();})' +
          '.then(function(b){return createImageBitmap(b);}).then(function(bm){var out=ctNeonMasks(bm),M=CT_NEO_M,cv=new OffscreenCanvas(M,M),cx=cv.getContext("2d");' +
          'var enc=function(i){var im=out[i];cv.width=im.width;cv.height=im.height;cx.putImageData(im,0,0);return cv.convertToBlob();};' +
          'return enc(0).then(function(a){return enc(1).then(function(b){return enc(2).then(function(c){return enc(4).then(function(g){postMessage({id:id,v:[a,b,c,out[3],g]});});});});});})' +
          '.catch(function(){postMessage({id:id,fail:1});});};';
        var url = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
        var n = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 4) - 1));
        for (var w = 0; w < n; w++) {
          var wk = new Worker(url);
          // a worker spends most of a job waiting on the download, so each
          // takes up to four at once; the tracing itself still runs one at a time
          wk.live = 0;
          wk.onmessage = function (e) { var f = ctNeonJobs[e.data.id]; delete ctNeonJobs[e.data.id]; this.live = Math.max(0, this.live - 1); if (f) f(e.data); };
          ctNeonPool.push(wk);
        }
      } catch (e) { ctNeonPool = []; }
      return ctNeonPool;
    }
    // a logo nearest the screen is traced first: an observer marks the slots
    // in or near view, and the queue serves those before the rest
    var ctNeonIO = null;
    function ctNeonWatch(el) {
      if (!ctNeonIO && typeof IntersectionObserver !== 'undefined') {
        ctNeonIO = new IntersectionObserver(function (es) {
          es.forEach(function (e) { e.target._ctVis = e.isIntersecting; });
          ctNeonPump();
        }, { rootMargin: '400px 0px' });
      }
      if (ctNeonIO) ctNeonIO.observe(el);
    }
    function ctNeonNext() {
      for (var i = 0; i < ctNeonQ.length; i++) {
        if (ctNeonQ[i].els.some(function (e) { return e._ctVis && e.isConnected; })) return ctNeonQ.splice(i, 1)[0];
      }
      return ctNeonQ.shift();
    }
    function ctNeonDone(job, v) {
      ctNeonCache[job.u] = v;
      ctNeonKeep(job.u, v);
      job.els.forEach(function (e) { if (ctNeonIO) ctNeonIO.unobserve(e); });
      job.cbs.forEach(function (cb) { cb(v); });
    }
    function ctNeonOnPage(job) {
      ctNeonLive++;
      var img = new Image();
      var fin = function (v) { ctNeonLive--; ctNeonDone(job, v); ctNeonPump(); };
      img.onload = function () { var v = null; try { v = ctNeonEnc(ctNeonMasks(img)); } catch (e) {} fin(v); };
      img.onerror = function () { fin(null); };
      img.src = ctNeonSrc(job.u);
    }
    function ctNeonPump() {
      var pool = ctNeonWorkers();
      if (!pool.length) {
        while (ctNeonLive < 2 && ctNeonQ.length) ctNeonOnPage(ctNeonNext());
        return;
      }
      pool.forEach(function (wk) {
        while (wk.live < 4 && ctNeonQ.length) ctNeonSend(wk, ctNeonNext());
      });
    }
    function ctNeonSend(wk, job) {
        var id = ++ctNeonSeq;
        wk.live++;
        ctNeonJobs[id] = function (r) {
          if (r.fail) ctNeonOnPage(job); else ctNeonDone(job, r.v);
          ctNeonPump();
        };
        wk.postMessage({ id: id, url: new URL(ctNeonSrc(job.u), location.href).href });
    }
    // Logos a page asks for are gathered for a moment and read back from
    // the store together; the ones not stored are queued for tracing.
    var ctNeonAsk = [], ctNeonAskT = 0;
    function ctNeonLookup() {
      ctNeonAskT = 0;
      var ask = ctNeonAsk; ctNeonAsk = [];
      var miss = function (jobs) {
        jobs.forEach(function (q) {
          if (Object.prototype.hasOwnProperty.call(ctNeonCache, q.u)) { q.cbs.forEach(function (f) { f(ctNeonCache[q.u]); }); return; }
          ctNeonQ.push(q);
        });
        ctNeonPump();
      };
      if (!ctNeonDb) { miss(ask); return; }
      try {
        var tx = ctNeonDb.transaction('m', 'readonly'), os = tx.objectStore('m'), left = [];
        ask.forEach(function (q) {
          var g = os.get(q.u);
          g.onsuccess = function () {
            if (g.result) { ctNeonCache[q.u] = g.result; q.els.forEach(function (e) { if (ctNeonIO) ctNeonIO.unobserve(e); }); q.cbs.forEach(function (f) { f(g.result); }); }
            else left.push(q);
          };
        });
        tx.oncomplete = function () { miss(left); };
        tx.onerror = tx.onabort = function () { miss(left); };
      } catch (e) { miss(ask); }
    }
    function ctNeon(u, cb, el) {
      if (Object.prototype.hasOwnProperty.call(ctNeonCache, u)) { cb(ctNeonCache[u]); return; }
      var all = ctNeonAsk.concat(ctNeonQ);
      for (var i = 0; i < all.length; i++) if (all[i].u === u) { all[i].cbs.push(cb); if (el) all[i].els.push(el); return; }
      ctNeonAsk.push({ u: u, cbs: [cb], els: el ? [el] : [] });
      if (el) ctNeonWatch(el);
      if (!ctNeonAskT) { ctNeonAskT = 1; ctNeonReady.then(function () { setTimeout(ctNeonLookup, 0); }); }
    }
    // a stored mask is a Blob (from a worker) or a data URL (traced here);
    // each Blob gets one object URL for the life of the page
    var ctNeonObj = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
    function ctNeonUrl(m) {
      if (typeof m === 'string') return m;
      if (!ctNeonObj) return URL.createObjectURL(m);
      var u = ctNeonObj.get(m);
      if (!u) { u = URL.createObjectURL(m); ctNeonObj.set(m, u); }
      return u;
    }
    // Only logos on screen flicker: a page of ninety-six running animations
    // kept the browser restyling every frame even with nothing moving.
    var ctFlickIO = null;
    function ctFlickWatch(el) {
      if (!ctFlickIO) {
        if (typeof IntersectionObserver === 'undefined') { el.classList.add('ct-iv'); return; }
        ctFlickIO = new IntersectionObserver(function (es) {
          es.forEach(function (e) { e.target.classList.toggle('ct-iv', e.isIntersecting); });
        });
      }
      ctFlickIO.observe(el);
    }
    function ctNeonFill(el, a) {
      // each logo flickers on its own clock when Card Animations is on
      el.style.setProperty('--ct-dl', (-Math.random() * 9).toFixed(2) + 's');
      ctFlickWatch(el);
      var paint = function (m) {
        el.classList.remove('ct-neo-l');
        el.innerHTML = (m[4] ? '<i class="ct-n0"></i>' : '') + '<i class="ct-n1"></i><i class="ct-n2"></i><i class="ct-n3"></i>';
        el.style.setProperty('--ct-ix', String(m[3] || .12));
        var lay = m[4] ? [4, 0, 1, 2] : [0, 1, 2];
        for (var j = 0; j < lay.length; j++) {
          var l = el.children[j];
          l.style.webkitMaskImage = l.style.maskImage = 'url(' + ctNeonUrl(m[lay[j]]) + ')';
        }
      };
      var letter = function () {
        var ch = (String(a.n || '?').trim()[0] || '?').toUpperCase();
        var m = ctNeonLetter(ch);
        if (m) { paint(m); return; }
        el.classList.add('ct-neo-l');
        el.textContent = ch;
      };
      // same order as appIcon: the logo, then its glyph, then the author's avatar
      var u = a.ic || (a.fa ? '' : ghAvatarFor(a));
      if (!u && a.fa) { ctNeonGlyph(a.fa, function (m) { if (m) paint(m); else letter(); }); return; }
      if (!u) { letter(); return; }
      ctNeon(u, function (m) { if (m) paint(m); else letter(); }, el);
    }
    // A plugin whose logo is an icon-font glyph (Unassigned Devices' unlink,
    // VM Backup's clone) is lit from that glyph, the same mark CA shows: drawn
    // white, centered on its own ink, and traced like any other logo.
    var ctNeonGlyphQ = {};
    function ctNeonGlyph(fa, cb) {
      var key = 'fa:' + fa;
      if (Object.prototype.hasOwnProperty.call(ctNeonCache, key)) { cb(ctNeonCache[key]); return; }
      if (ctNeonGlyphQ[key]) { ctNeonGlyphQ[key].push(cb); return; }
      ctNeonGlyphQ[key] = [cb];
      var done = function (v) { ctNeonCache[key] = v; var q = ctNeonGlyphQ[key]; delete ctNeonGlyphQ[key]; q.forEach(function (f) { f(v); }); };
      var i = document.createElement('i');
      i.className = fa.indexOf('icon-') === 0 ? fa : 'fa fa-' + fa;
      i.setAttribute('aria-hidden', 'true');
      i.style.cssText = 'position:absolute;left:-9999px;top:0;visibility:hidden';
      document.body.appendChild(i);
      var cs = getComputedStyle(i, '::before'), ch = String(cs.content || '').replace(/^["']|["']$/g, '');
      var M = CT_NEO_M, font = (cs.fontWeight || '400') + ' ' + Math.round(M * .62) + 'px ' + cs.fontFamily;
      i.remove();
      if (!ch || ch === 'none' || ch === 'normal') { done(null); return; }
      var draw = function () {
        var v = null;
        try {
          var cv = document.createElement('canvas'), cx = cv.getContext('2d');
          cv.width = cv.height = M;
          cx.font = font; cx.fillStyle = '#fff'; cx.textAlign = 'left'; cx.textBaseline = 'alphabetic';
          var m = cx.measureText(ch);
          var l = m.actualBoundingBoxLeft || 0, r = m.actualBoundingBoxRight || m.width, up = m.actualBoundingBoxAscent || M * .5, dn = m.actualBoundingBoxDescent || 0;
          if (r + l > 0) {
            cx.fillText(ch, M / 2 - (r - l) / 2, M / 2 + (up - dn) / 2);
            v = ctNeonEnc(ctNeonMasks(cv));
          }
        } catch (e) {}
        done(v);
      };
      if (document.fonts && document.fonts.load) document.fonts.load(font, ch).then(draw, draw); else draw();
    }
    // The theme's neon colors. Left on Default it is the cyan and pink
    // of his headers. A picked color is run through one rule so every part
    // of the card (logo tubes, name, author, version, invaders) comes from
    // it and still reads as neon: its hue is kept, its saturation raised to
    // at least 60% and its lightness held between 50% and 65% (where the
    // default cyan and pink sit), so a dark or dull pick still glows. The
    // second color is the same hue at 80% lightness, the paler, hotter part
    // of the same tube. A color already in that range (Unraid orange and the
    // other presets) comes back as it was picked.
    function ctNeonPair(theme) {
      // the third color is the name's edge on SpaceinvaderOne V2: his red,
      // or a deep shade of a picked color's hue
      if (cardAccent === 'system') return /^S[23]$/.test(ctSplit(theme || cardTheme)[0]) ? ['#ffd429', '#3fdc3f', '#c4161c'] : ['#2de2e6', '#ff4fa3', '#c4161c'];
      var v = [0, 2, 4].map(function (i) { return parseInt(cardAccent.slice(i, i + 2), 16) / 255; });
      var mx = Math.max.apply(null, v), mn = Math.min.apply(null, v), h = 0, c = mx - mn;
      if (c) h = mx === v[0] ? 60 * (((v[1] - v[2]) / c) % 6) : mx === v[1] ? 60 * ((v[2] - v[0]) / c + 2) : 60 * ((v[0] - v[1]) / c + 4);
      h = (h % 360 + 360) % 360;
      var l = (mx + mn) / 2, sat = c ? c / (1 - Math.abs(2 * l - 1)) : 0;
      var inRange = l >= .5 && l <= .65 && (!c || sat >= .6);
      if (c) sat = Math.max(sat, .6);
      var l1 = Math.min(.65, Math.max(.5, l)), p1 = inRange ? null : ctHsl(h, sat, l1);
      // a purple or blue tube is lightened until it reads on the night sky
      while (ctWcag(p1 || ctRgb('#' + cardAccent), [11, 26, 51]) < 4.7 && l1 < .85) { l1 += .02; p1 = ctHsl(h, sat, l1); }
      var p2 = ctHsl(h, sat, .8), p3 = ctHsl(h, sat, .3);
      return [p1 ? 'rgb(' + p1.join(',') + ')' : '#' + cardAccent, 'rgb(' + p2.join(',') + ')', 'rgb(' + p3.join(',') + ')'];
    }
    // A one-time note the first time a reader picks this theme: it is a fan
    // tribute, not his work and not endorsed by him. Kept in localStorage, so
    // it is shown once per browser and never again after any way out of it.
    function ctSiNote() {
      try { if (localStorage.getItem('asga_si1_note') === '1') return; } catch (e) { return; }
      try { localStorage.setItem('asga_si1_note', '1'); } catch (e) {}
      attentionModal('This is just a fan appreciation theme inspired by one of the community pioneers, SpaceinvaderOne.\n\nIt is not endorsed by SpaceinvaderOne.', null, { title: 'SpaceinvaderOne Theme' });
    }
    var CT_BUILD = {
      A1: ctBuildA1,
      B1a: function (d) { return ctBuildB1(d, 'shade'); }, B1b: function (d) { return ctBuildB1(d, 'tab'); },
      B2a: function (d) { return ctBuildB2(d, 'shade'); }, B2b: function (d) { return ctBuildB2(d, 'tab'); },
      C1: ctBuildC1, D1: ctBuildD1, E: ctBuildE, G: ctBuildG, S1: ctBuildS1, S2: ctBuildS2
    };
    // the mockup's group classes: .tc, .md, .pst and the design's own
    var CT_FAMILY = {
      A1: ['tc', 'A1'],
      B1a: ['md', 'B1', 'cvar'], B1b: ['md', 'B1', 'cvar'], B2a: ['md', 'B2', 'cvar'], B2b: ['md', 'B2', 'cvar'],
      C1: ['pst', 'C1'], D1: ['D1'], E: ['E'], G: ['G'], S1: ['S1'], S2: ['S1', 'S2']
    };

    // ---- icon fitting on a themed card ----
    // icontone.php answers [luminance, color, box, fit]; fit is null or
    // [kind, plateHex, scale, tx, ty], with tx and ty already scaled. The
    // plate is the round .ct-ib the icon sits in.
    function ctApplyFit(img, fit) {
      var plate = img.parentNode;
      if (!Array.isArray(fit) || fit.length < 5) return;
      var sc = Number(fit[2]), tx = Number(fit[3]), ty = Number(fit[4]);
      if (!(sc > 0.1 && sc < 8) || !isFinite(tx) || !isFinite(ty)) return;
      img.style.transform = 'translate(' + tx + '%, ' + ty + '%) scale(' + sc + ')';
      var hex = ctHexOr(fit[1]);
      if (plate) {
        plate.style.background = hex ? '#' + hex : '';
        plate.setAttribute('data-fit', String(fit[0] || ''));
      }
    }
    function ctApplyTone(tile, img, rec) {
      if (!Array.isArray(rec)) return;
      var rgb = hexToRgb(rec[1]);
      if (rgb) ctSetTone(tile, rgb.split(', ').map(Number));
      // the logo's second color stripes the medal ribbon (see icontone.php)
      var hex2 = ctHexOr(rec[4]);
      if (hex2) tile.style.setProperty('--ct-rib2', '#' + hex2); else tile.style.removeProperty('--ct-rib2');
      if (Array.isArray(rec[3])) ctApplyFit(img, rec[3]);
      else if (rec[2] === 'svg') ctMeasureSvg(img);
      // dark line art on a clear background (no tile of its own) gets a light
      // plate wherever the plate would otherwise be dark (Theme V2,
      // Original), so a black logo never vanishes into the card
      var kind = Array.isArray(rec[3]) ? rec[3][0] : 'm';
      tile.classList.toggle('ct-inkdk', typeof rec[0] === 'number' && rec[0] >= 0 && rec[0] < 70 && kind === 'm');
    }
    // Called by paintTone for an icon marked as a themed card's. The record
    // may arrive before the image is inside its card; the builder applies it
    // then, from the same place.
    function ctPaintTone(img, val) {
      img.__ctRec = Array.isArray(val) ? val : null;
      var tile = img.closest && img.closest('.asga-ct');
      if (tile && img.__ctRec) ctApplyTone(tile, img, img.__ctRec);
    }
    // The server could not rasterize this one (an SVG), so the browser, which
    // draws it anyway, fits it: the same measuring the mockup does, on the
    // same-origin probe image measureSvgInk() already uses.
    var ctSvgAsked = {};
    function ctMeasureSvg(img) {
      var url = img.currentSrc || img.src || '';
      if (!url || ctSvgAsked[url]) return;
      ctSvgAsked[url] = 1;
      var probe = new Image();
      probe.onload = function () {
        var fit = ctCircular(probe);
        if (!fit) return;
        var rec = toneMap[url];
        if (Array.isArray(rec)) {
          rec[3] = fit;
          try { localStorage.setItem(TONE_KEY, JSON.stringify(keepableTones())); } catch (e) {}
        }
        var live = document.querySelectorAll('.asga-ct img[data-ct-icon]');
        for (var i = 0; i < live.length; i++) {
          if ((live[i].currentSrc || live[i].src) === url) ctApplyFit(live[i], fit);
        }
      };
      probe.onerror = function () {};
      probe.src = PREFIX + 'icontone.php?svg=' + encodeURIComponent(url);
    }
    // Fit a logo to a circle by measuring it (a port of the mockup's
    // circular()). Draw at 64px, find the box its solid pixels fill, then
    // classify: a round logo ('d'), a square or rounded-square tile ('t', or
    // 'p' when its background is patterned) or a bare mark ('m').
    function ctCircular(img) {
      try {
        var N = 64, cv = document.createElement('canvas');
        cv.width = cv.height = N;
        var x = cv.getContext('2d'), w = img.naturalWidth || N, h = img.naturalHeight || N, k = N / Math.max(w, h);
        x.drawImage(img, (N - w * k) / 2, (N - h * k) / 2, w * k, h * k);
        var d = x.getImageData(0, 0, N, N).data;
        var px = function (X, Y) {
          X = Math.max(0, Math.min(N - 1, Math.round(X))); Y = Math.max(0, Math.min(N - 1, Math.round(Y)));
          var i = (Y * N + X) * 4; return [d[i], d[i + 1], d[i + 2], d[i + 3]];
        };
        var dist = function (p, q) { return Math.sqrt((p[0] - q[0]) * (p[0] - q[0]) + (p[1] - q[1]) * (p[1] - q[1]) + (p[2] - q[2]) * (p[2] - q[2])); };
        var x0 = N, y0 = N, x1 = -1, y1 = -1, X, Y;
        for (Y = 0; Y < N; Y++) for (X = 0; X < N; X++) {
          if (d[(Y * N + X) * 4 + 3] > 40) { if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y; }
        }
        if (x1 < 0) return null;
        var bw = x1 - x0 + 1, bh = y1 - y0 + 1, cx = (x0 + x1 + 1) / 2, cy = (y0 + y1 + 1) / 2;
        var P = function (u, v) { return px(cx - .5 + u * bw / 2, cy - .5 + v * bh / 2); };
        var solid = function (l) { return l.every(function (p) { return p[3] > 200; }); };
        var sq = Math.min(bw, bh) / Math.max(bw, bh) > .9;
        var edges = solid([P(0, -.92), P(0, .92), P(-.92, 0), P(.92, 0)]);
        var corners = solid([P(.86, .86), P(-.86, .86), P(.86, -.86), P(-.86, -.86)]);
        var mid = solid([P(.74, .74), P(-.74, .74), P(.74, -.74), P(-.74, -.74)]);
        var kind = sq && edges ? (corners || mid ? 'tile' : 'disc') : 'mark';
        var reach = function (keep) {
          var r = 0;
          for (Y = 0; Y < N; Y++) for (X = 0; X < N; X++) {
            if (keep(px(X, Y), X, Y)) { var dd = Math.hypot(X + .5 - cx, Y + .5 - cy); if (dd > r) r = dd; }
          }
          return r;
        };
        var s, plate = '', code = 'm', S = [];
        if (kind !== 'mark') {
          for (var i = 0; i < 28; i++) {
            var t = -.6 + (i % 7) * .2;
            S.push(kind === 'tile' ? [P(t, -.88), P(t, .88), P(-.88, t), P(.88, t)][i / 7 | 0] : (function (an) { return P(.86 * Math.cos(an), .86 * Math.sin(an)); })(i / 28 * 2 * Math.PI));
          }
          var med = [0, 1, 2].map(function (ch) { var v = S.map(function (p) { return p[ch]; }).sort(function (p, q) { return p - q; }); return v[v.length >> 1]; });
          var even = S.filter(function (p) { return dist(p, med) < 36; }).length / S.length >= .8;
          plate = med.map(function (v) { return ('0' + v.toString(16)).slice(-2); }).join('');
          if (kind === 'disc') { s = N / Math.max(bw, bh) * 1.03; code = 'd'; }
          else if (even) {
            code = 't';
            var rc = reach(function (p, X2, Y2) { return p[3] > 128 && dist(p, med) > 48 && Math.abs(X2 + .5 - cx) < bw * .45 && Math.abs(Y2 + .5 - cy) < bh * .45; });
            s = rc ? Math.min(.38 * N / rc, N / Math.min(bw, bh) * 1.03) : N / Math.min(bw, bh) * 1.03;
          } else { code = 'p'; s = N / Math.min(bw, bh) * 1.03; }
        } else {
          var lum = 0, n = 0;
          var rm = reach(function (p) { if (p[3] > 128) { lum += .299 * p[0] + .587 * p[1] + .114 * p[2]; n++; return true; } return false; });
          if (!rm) return null;
          s = .40 * N / rm;
          if (n && lum / n > 215) plate = '242426';
        }
        return [code, plate, Number(s.toFixed(3)), Number((s * (N / 2 - cx) / N * 100).toFixed(2)), Number((s * (N / 2 - cy) / N * 100).toFixed(2))];
      } catch (e) { return null; }
    }

    // ---- building a themed card ----
    function ctMonoEl(a) {
      var m = document.createElement('span');
      m.className = 'ct-ic ct-mono';
      m.setAttribute('aria-hidden', 'true');
      m.textContent = (a.n || '?').charAt(0).toUpperCase();
      return m;
    }
    // An icon that failed (or never existed) becomes a letter disc on the
    // app's color
    function ctToMono(img, a) {
      var tile = img.closest && img.closest('.asga-ct'), plate = img.parentNode;
      if (!plate) return;
      img.replaceWith(ctMonoEl(a));
      plate.style.background = '';
      plate.removeAttribute('data-fit');
      if (tile) ctSetTone(tile, ctNameTone(a.n));
    }
    // A maintainer's picture. onerror stops other listeners (the same hijack
    // the tile icon guards against) and hands the parent to the caller's
    // fallback, once the image is still attached.
    function avatarImg(src, cls, fail) {
      var av = document.createElement('img');
      av.className = cls;
      av.src = src;
      av.loading = 'lazy';
      av.alt = '';
      av.onerror = function (e) {
        if (e && e.stopImmediatePropagation) e.stopImmediatePropagation();
        if (this.parentNode) fail(this, this.parentNode);
      };
      return av;
    }
    function ctAvPh() {
      var s = document.createElement('span');
      s.className = 'ct-avph';
      s.insertAdjacentHTML('afterbegin', PERSON_ICON);
      return s;
    }
    function ctAvatar(a) {
      if (!a.mi) return ctAvPh();
      var av = avatarImg(a.mi, 'ct-av', function (img) { img.replaceWith(ctAvPh()); });
      return av;
    }
    function ctFill(tile, d) {
      var a = d.a, slots = tile.querySelectorAll('[data-ctslot]');
      for (var i = 0; i < slots.length; i++) {
        var s = slots[i], k = s.getAttribute('data-ctslot');
        if (k === 'av') s.replaceWith(ctAvatar(a));
        else if (k === 'neon') { s.removeAttribute('data-ctslot'); ctNeonFill(s, a); }
        else if (k === 'btns') s.replaceWith(buildBtns(a, tile, true));
        else if (k === 'de') {
          s.removeAttribute('data-ctslot');
          var qwords = searchWords();
          if (qwords.length) fillSnippet(s, a.de || '', qwords);
          else s.textContent = a.de || '';
          if (blocked(a) && !a.xc) {
            var note = document.createElement('div');
            note.className = 'asga-tile-blocked-note';
            note.textContent = blockReason(a) + ', install unavailable';
            s.insertBefore(note, s.firstChild);
          }
        } else if (k === 'icon') {
          s.removeAttribute('data-ctslot');
          if (!a.ic && !a.fa && !ghAvatarFor(a)) { s.appendChild(ctMonoEl(a)); continue; }
          ctBuilding = true;
          var img;
          try { img = appIcon(a, 'ct-ic'); } finally { ctBuilding = false; }
          s.appendChild(img);
          if (img.tagName === 'IMG') {
            var chk = function () { if ((img.currentSrc || img.src).indexOf('question.png') >= 0) ctToMono(img, a); };
            img.addEventListener('load', chk);
            if (img.complete && img.naturalWidth) chk();
            var rec = img.__ctRec || toneMap[img.src];
            if (img.parentNode && Array.isArray(rec)) ctApplyTone(tile, img, rec);
          }
        }
      }
      if (blocked(a)) tile.classList.add('asga-tile-blocked');
    }
    function makeThemedTile(a, key, lbl) {
      var tile = tileRoot(a);
      tile.classList.add('asga-ct', 'asga-ct-' + key);
      if (lbl) tile.classList.add('ct-lbl');
      var fam = CT_FAMILY[key];
      for (var i = 0; i < fam.length; i++) tile.classList.add('ct-' + fam[i]);
      var d = ctData(a);
      // a neutral gray until the icon's own color arrives (ctApplyTone); a
      // hue from the name belongs only to the letter disc that stands in for
      // a missing icon (ctToMono), never to a real logo
      ctSetTone(tile, [128, 128, 128]);
      tile.setAttribute('data-ctsig', ctSig(a));
      // what the card was drawn with for the two facts that arrive late, so
      // an answer that changes nothing redraws nothing
      tile.setAttribute('data-ctadd', String(ctAddedTs(a)));
      tile.setAttribute('data-ctdl', String(a.dl));
      var cn = lbl ? ctCn(d, lbl === 'b' ? 'tab' : 'shade') : '';
      var ctHtml = CT_BUILD[key](d);
      if (cardLogos !== 'theme') ctHtml = ctHtml.replace('<span class="ct-neo" data-ctslot="neon"></span>', ctIco(key === 'S1' ? 84 : 76));
      tile.insertAdjacentHTML('beforeend', (key === 'A1' ? '' : cn) + ctHtml);
      // the trading card's top corner holds its star count, so its label
      // corner sits on the art panel's corner instead
      if (cn && key === 'A1') tile.querySelector('.ct-pic').insertAdjacentHTML('beforeend', cn);
      ctFill(tile, d);
      if (key === 'G') ctGBtns(tile);
      return tile;
    }
    function ctApp(p) {
      for (var i = 0; i < APPS.length; i++) if (APPS[i].p === p) return APPS[i];
      return null;
    }
    // The in-place repainters patch the classic card's markup; a themed card
    // is rebuilt whole instead, flash and all.
    // Late answers (Added dates, pull counts, update dates) arrive in
    // batches; the cards they change are redrawn together on the next frame,
    // each once, so a batch costs the page one restyle instead of one per card.
    var ctRebuildQ = [], ctRebuildRaf = 0;
    function ctRebuildTile(tile, a) {
      if (!tile || !tile.parentNode || !a) return;
      for (var i = 0; i < ctRebuildQ.length; i++) if (ctRebuildQ[i][0] === tile) { ctRebuildQ[i][1] = a; return; }
      ctRebuildQ.push([tile, a]);
      if (ctRebuildRaf) return;
      ctRebuildRaf = requestAnimationFrame(function () {
        ctRebuildRaf = 0;
        var q = ctRebuildQ, fresh = [];
        ctRebuildQ = [];
        q.forEach(function (e) {
          if (!e[0].parentNode) return;
          var f = makeTile(e[1]);
          e[0].replaceWith(f);
          fresh.push(f);
        });
        fresh.forEach(function (f) { if (f.classList.contains('asga-ct')) ctFit(f); else fitTitles(f); });
      });
    }
    // An update date that arrived after the card was drawn, from the page's
    // own lookups or from an open drawer. The Classic card swaps the date in
    // place, unless the date also earns it an Updated label: that sits in the
    // corner or beside the name, so the card is rebuilt whole.
    function repaintDate(a) {
      if (!a || typeof CSS === 'undefined' || !CSS.escape) return;
      var tile = document.querySelector('#asga-grid .asga-tile[data-apppath="' + CSS.escape(a.p) + '"]');
      if (!tile || tile.getAttribute('data-lu') === String(a.lu || 0)) return;
      if (tile.classList.contains('asga-ct') || ctState(a) === 'upd') { ctRebuildTile(tile, a); return; }
      tile.setAttribute('data-lu', a.lu || 0);
      var up = tile.querySelector('.asga-tile-updated');
      // rebuilt through the same helper the initial paint uses, so a date
      // filled in after the fact gets its icon and today highlight too
      if (up) up.replaceWith(dateSpan('asga-tile-updated', CLOCK_ICON, 'Updated', a.lu, a.lk !== 'r', a.lk === 'r', true));
    }
    // The poster's title is one line; one that overflows scrolls on hover.
    // Measured after the card is in the page and again when widths change.
    function ctShrink(list, floor, step, over, shown) {
      var els = [], i;
      for (i = 0; i < list.length; i++) list[i].style.removeProperty('font-size');
      for (i = 0; i < list.length; i++) {
        var e = list[i];
        if (!e[shown] || !over(e)) continue;
        var base = parseFloat(getComputedStyle(e).fontSize);
        els.push({ e: e, min: base * floor, fs: base });
      }
      while (els.length) {
        for (i = 0; i < els.length; i++) { var o = els[i]; o.fs = Math.max(o.min, o.fs - step); o.e.style.fontSize = o.fs + 'px'; }
        els = els.filter(function (o) { return o.fs > o.min && over(o.e); });
      }
    }
    function ctFit(root) {
      root = root || document;
      // The GitHub card's app name stays on one line: a name wider than the
      // card is set smaller, down to 70%. One that is still too long there
      // gives the status label's room to the name: the label moves up beside
      // the owner, and the name is fitted again.
      // The SpaceinvaderOne title gets two lines, set smaller to fit
      // before it is ever cut. Every card steps down together: all reads,
      // then all writes, so a page of cards costs one layout a step, not
      // one a card a step.
      var wide = function (e) { return e.scrollWidth > e.clientWidth; };
      root.querySelectorAll('.asga-ct .ct-go > .ct-gst').forEach(function (t) { t.closest('.ct-gh').querySelector('.ct-gn').appendChild(t); });
      var gn = root.querySelectorAll('.asga-ct .ct-gn > span:first-child');
      ctShrink(gn, .7, .5, wide, 'clientWidth');
      var cut = Array.prototype.filter.call(gn, wide);
      cut.forEach(function (e) { var t = e.nextElementSibling; if (t) t.closest('.ct-gh').querySelector('.ct-go').appendChild(t); });
      ctShrink(cut, .5, .5, wide, 'clientWidth');
      ctShrink(root.querySelectorAll('.asga-ct :is(.ct-st1, .ct-mt) > span'), .65, 1, function (e) { return e.scrollHeight > e.clientHeight + 3; }, 'clientHeight');
      // Its badges stay on one line too: a badge that would be cut by the
      // card's edge is hidden whole, from the right, rather than half shown.
      var rows = root.querySelectorAll('.asga-ct .ct-sbs');
      for (var r = 0; r < rows.length; r++) {
        var row = rows[r], kids = row.children, right = row.getBoundingClientRect().right;
        for (var k = 0; k < kids.length; k++) kids[k].style.removeProperty('display');
        for (k = kids.length - 1; k > 0 && kids[k].getBoundingClientRect().right > right + .5; k--) kids[k].style.display = 'none';
      }
      var spans = root.querySelectorAll('.asga-ct .ct-ttl > span');
      for (var i = 0; i < spans.length; i++) {
        var sp = spans[i], box = sp.parentNode;
        box.classList.remove('ct-long');
        sp.style.removeProperty('--ct-ov');
        sp.style.removeProperty('--ct-dur');
        var ov = sp.scrollWidth - sp.clientWidth;
        if (ov > 1) {
          box.classList.add('ct-long');
          sp.style.setProperty('--ct-ov', ov + 'px');
          sp.style.setProperty('--ct-dur', Math.max(3, ov / 30).toFixed(1) + 's');
        }
      }
    }

    // The card's root element and the data the click handler and the
    // installer read off it. Shared by the classic card and every themed one.
    function tileRoot(a) {
      var tile = document.createElement('div');
      tile.className = 'asga-tile';
      if (flashPath && a.p === flashPath) tile.classList.add('asga-flash');
      tile.setAttribute('data-apppath', a.p);
      tile.setAttribute('data-appname', a.n);
      tile.setAttribute('data-lu', a.lu || 0);   // the update date it was drawn with
      if (a.rn) tile.setAttribute('data-repo', a.rn);
      if (a.pr) tile.setAttribute('data-project', a.pr);
      if (a.su) tile.setAttribute('data-support', a.su);
      if (a.ri) { tile.setAttribute('data-pinrepo', a.ri); tile.setAttribute('data-pinname', a.pn || a.n); }
      tile.setAttribute('data-type', a.ty || 'docker');
      if (a.xc) tile.setAttribute('data-incompatible', '1');
      if (a.pu) tile.setAttribute('data-plugurl', a.pu);
      if (a.rq) tile.setAttribute('data-requires', a.rq);
      if (a.po && a.po.length) tile.setAttribute('data-ports', a.po.join(','));
      tile.title = a.n;
      return tile;
    }
    // The button row, shared by the classic card and every themed one. The
    // class names are what tileClick() dispatches on, so they are the same
    // everywhere; only the container's own class differs.
    function buildBtns(a, tile, themed) {
      var btns = document.createElement('div');
      btns.className = 'asga-tile-btns';
      btns.appendChild(mkBtn('Info', 'asga-info'));
      if (a.ri) {
        var isPinned = pinnedSet && pinnedSet.has(a.ri + '&' + (a.pn || ''));
        var pb = mkBtn(isPinned ? 'Unpin' : 'Pin', 'asga-pin');
        if (isPinned) pb.classList.add('asga-pinned');
        btns.appendChild(pb);
      }
      // Project always renders, grayed out when the template carries no link,
      // so every card in a row has the same buttons in the same places rather
      // than a row of cards whose button count varies. 347 of the 3,889 apps
      // in the feed have no Project URL at all: their template simply never
      // declared one, which CA answers by leaving the entry out of its own
      // Support menu entirely.
      var prBtn = mkBtn('Project', 'asga-project');
      if (!a.pr) {
        prBtn.classList.add('asga-btn-off');
        prBtn.title = 'This app\'s template does not list a project page';
      }
      btns.appendChild(prBtn);
      // Support gets the same treatment for the same reason, on the 198 apps
      // whose template names no support thread.
      var suBtn = mkBtn('Support', 'asga-support');
      if (!a.su) {
        suBtn.classList.add('asga-btn-off');
        suBtn.title = 'This app\'s template does not list a support thread';
      }
      btns.appendChild(suBtn);
      // Straight to the maintainer's own drawer, the one the app drawer's
      // Profile button opens. Labelled Repo rather than Maintainer because the
      // drawer it opens is titled "<name>'s Repository" and the word has to fit
      // a card pill beside five others.
      var mtBtn = mkBtn('Repo', 'asga-maint');
      if (a.rn) {
        mtBtn.title = 'Open ' + a.rn;
      } else {
        mtBtn.classList.add('asga-btn-off');
        mtBtn.title = 'This app\'s template names no maintainer repository';
      }
      btns.appendChild(mtBtn);
      // An app already on this server has nothing for Install to do. A Docker
      // container gets an Edit button instead, linking to Unraid's own
      // container editor (see tileClick); an installed plugin, which has no
      // container template to open, keeps the plain gray Installed marker:
      // arrow cursor, no hover, inert under the click handler below.
      var upd = appUpdate(a);
      if (upd) {
        // An update is waiting: Update takes Installed's (or Edit's) place,
        // filled like Install because it is again the thing the card is for,
        // in the update color the Updated label wears.
        var upBtn = mkBtn('Update', 'asga-appupd');
        upBtn.title = upd.kind === 'plugin' ? 'Install the new version of this plugin' : 'Pull the new image and recreate ' + upd.target.split('*').join(', ');
        tile.setAttribute('data-updkind', upd.kind);
        tile.setAttribute('data-updtarget', upd.target);
        btns.appendChild(upBtn);
      } else if (isInstalled(a)) {
        var ep = installedTemplate(a);
        if (ep) {
          var edBtn = mkBtn('Edit', 'asga-edit');
          edBtn.title = 'Edit this container’s settings in Unraid';
          tile.setAttribute('data-editpath', ep);
          btns.appendChild(edBtn);
        } else {
          var instBtn = mkBtn('Installed', 'asga-btn-installed');
          instBtn.title = 'Already installed on this server';
          instBtn.setAttribute('aria-disabled', 'true');
          btns.appendChild(instBtn);
        }
      } else {
        var ib = mkBtn('Install', 'asga-install');
        // Docker down: the card still lists the app and still opens its Info
        // drawer, only Install is off, exactly as CA behaves.
        if (blocked(a)) {
          ib.classList.add('asga-btn-off');
          ib.title = blockReason(a) + ', this app cannot be installed';
        }
        btns.appendChild(ib);
      }

      if (themed) {
        btns.className = 'ct-btns' + (btns.children.length < 6 ? ' ct-btns-short' : '');
        for (var bi = 0; bi < btns.children.length; bi++) {
          var bn = btns.children[bi];
          bn.classList.add('ct-btn');
          if (bn.classList.contains('asga-install')) bn.classList.add('ct-go');
          if (bn.classList.contains('asga-appupd')) bn.classList.add('ct-up');
          if (bn.classList.contains('asga-btn-installed') || bn.classList.contains('asga-edit')) bn.classList.add('ct-done');
        }
      }
      return btns;
    }
    function makeTile(a) {
      var look = ctHasCorner(ctSplit(cardTheme)[0]) ? [cardTheme, ''] : ctSplit(cardTheme);
      if (look[0] !== 'classic' && CT_BUILD[look[0]]) return makeThemedTile(a, look[0], look[1]);
      var tile = tileRoot(a);
      // a corner label replaces the status flag beside the name
      if (look[1]) {
        tile.classList.add('asga-cl-lbl');
        var cdd = ctData(a);
        if (cdd.st) tile.insertAdjacentHTML('beforeend', ctCn(cdd, look[1] === 'b' ? 'tab' : 'shade'));
      }

      // header: a tinted strip carrying the facts and the kind glyph, the icon
      // overlapping its bottom edge, then the name and one byline row of
      // maintainer and category. Four pieces, one band.
      var head = document.createElement('div');
      head.className = 'asga-tile-head';

      // The strip names the kind by color before the glyph at its end spells
      // it out, and gives the facts and the kind glyph a row of their own so
      // they never have to compete with the name or the byline for space.
      var strip = document.createElement('div');
      strip.className = 'asga-tile-strip';
      var marks = document.createElement('span');
      marks.className = 'asga-tile-marks';
      var kind = document.createElement('span');
      kind.className = 'asga-tile-kind';
      kind.insertAdjacentHTML('beforeend', (a.ty === 'plugin') ? PLUGIN_ICON : DOCKER_ICON);
      // The standing facts (stars, downloads or installs, last shipped, first
      // seen) sit in the strip beside the kind glyph rather than on a band of
      // their own: the strip was 40px of color holding one glyph while the
      // facts took a whole row, and merging the two hands the description the
      // room. Ages print in their short form here (8d, 3mo, 2y) since four of
      // them share the strip with the glyph; the tooltip still carries the
      // absolute date.
      var facts = document.createElement('div');
      facts.className = 'asga-tile-facts';
      facts.appendChild(statSpan('asga-stat-stars', STAR_ICON, a.s, 'star', starTitle(a.s)));
      facts.appendChild(statSpan('asga-stat-dl', DL_ICON, a.dl, a.ty === 'plugin' ? 'install' : 'pull', downloadTitle(a.dl, a.ty, a.dz)));
      // Always, even with no date to give. An app the feed holds no update
      // date for used to have no clock at all, so one card in a row carried
      // two facts and the next carried one, and the missing one read as a
      // hole rather than as an unknown. It prints "unknown" dimmed, the same
      // way a missing count does, and fillMissingDates() replaces it in place
      // once the registry that hosts the image has answered.
      facts.appendChild(dateSpan('asga-tile-updated', CLOCK_ICON, 'Updated', a.lu, a.lk !== 'r', a.lk === 'r', true));
      // Added is last and only when known: a date the catalog holds nothing
      // for still takes no room rather than printing a word where one belongs.
      var added = addedSpan(a, true);
      if (added) facts.appendChild(added);
      marks.appendChild(facts);
      marks.appendChild(kind);
      strip.appendChild(marks);
      head.appendChild(strip);

      var iconWrap = document.createElement('div');
      iconWrap.className = 'asga-tile-icon';
      var icon = appIcon(a, '');
      iconWrap.appendChild(icon);
      head.appendChild(iconWrap);
      stripFromIcon(icon, strip);

      // The name gets the whole width of the card, on a band of its own above
      // the icon row, rather than the slot beside the icon that the stat rail
      // and the icon between them left 250px wide at four columns. 202 of the
      // catalog's 3,862 names did not fit that slot and lost their tail to an
      // ellipsis, and for 78 of them the tail was the only part that told two
      // apps apart. Across the full card the plain stylesheet size fits all
      // but a handful, and fitTitles() shrinks those few down to the width
      // they have (never below the floor it sets, which the longest name in
      // the catalog clears at the narrowest card this grid draws), so every
      // card prints its whole name on one line and no card's header is ever
      // taller than its neighbor's.
      var title = document.createElement('div');
      title.className = 'asga-tile-title';
      var name = document.createElement('div');
      name.className = 'asga-tile-name';
      name.textContent = ctCaseName(a.n);
      title.appendChild(name);
      // The flags sit beside the name, since they are facts about this app
      // and read as its qualifiers; the strip's corner keeps only the kind
      // glyph. fitTitles() takes their width off the room the name gets.
      var flags = document.createElement('span');
      flags.className = 'asga-tile-flags';
      if (a.xc) flags.appendChild(mkFlag('Blocked', 'asga-flag-xc', 'Not compatible with this version of Unraid, install unavailable'));
      if (a.lt) flags.appendChild(mkFlag('Unraid', 'asga-flag-unraid', 'Published by Unraid'));
      if (a.of) flags.appendChild(mkFlag('Official', 'asga-flag-official',
        'Published by the people who make this software, rather than repackaged by a third party'));
      if (a.bt) flags.appendChild(mkFlag('Beta', 'asga-flag-beta',
        'The maintainer marks this template as pre-release'));
      if (a.pv) flags.appendChild(mkFlag('Privileged', 'asga-flag-priv',
        'This container runs privileged, with elevated access to the host'));
      // The status label is a badge like Official and stands right after it, or
      // right after the name on an app that is not Official.
      var cst = ctState(a);
      if (cst && !look[1]) {
        var cd = { a: a, lu: ctLu(a) };
        var stf = mkFlag(cst === 'upd' ? 'Updated' : cst === 'hot' ? 'Trending' : cst === 'rise' ? 'Rising' : 'New',
          'asga-flag-st asga-flag-' + cst,
          { 'new': 'Added ', upd: 'Updated ', hot: 'Among the most starred this week: ', rise: 'Gaining stars much faster than usual: ' }[cst] + ctStFact(cst, cd));
        var off = flags.querySelector('.asga-flag-official');
        flags.insertBefore(stf, off ? off.nextSibling : flags.firstChild);
      }
      if (flags.firstChild) title.appendChild(flags);
      head.appendChild(title);

      // Two lines: the maintainer with their standing, then the categories on
      // a line of their own. They shared one line until the standing bracket
      // arrived beside the name and left the categories "Downloaders and 2
      // more" on most cards; a line each prints both whole.
      var byline = document.createElement('div');
      byline.className = 'asga-tile-byline';
      // The maintainer wears their own face. CA publishes an icon for 671 of
      // its 1182 repositories and the rest fall back to a person glyph, which
      // is the shape this line always had; the picture is simply better at
      // saying which of two similarly named maintainers this is.
      if (a.au) {
        var au = document.createElement('div');
        au.className = 'asga-tile-author';
        if (a.mi) {
          // What is left behind on a failed load is the person glyph the
          // branch below draws for a maintainer with no picture at all, so a
          // face that fails to load reads as one that was never published.
          var av = avatarImg(a.mi, 'asga-tile-avatar', function (img, line) {
            img.remove();
            if (!line.querySelector('.asga-bicon')) line.insertAdjacentHTML('afterbegin', PERSON_ICON);
          });
          au.appendChild(av);
        } else {
          au.insertAdjacentHTML('afterbegin', PERSON_ICON);
        }
        var aun = document.createElement('span');
        aun.className = 'asga-tile-authorname';
        aun.textContent = a.au;
        au.appendChild(aun);
        var rep = repSpan(a.au);
        if (rep) au.appendChild(rep);
        byline.appendChild(au);
      }
      // CA files a category as "Parent: Child, Child". The parent is the part
      // worth reading first, so it carries the weight and the children trail
      // after it muted, rather than the whole string arriving at one strength.
      var cat = document.createElement('div');
      cat.className = 'asga-tile-cat';
      cat.insertAdjacentHTML('afterbegin', TAG_ICON);
      var raw = a.ct || '';
      // The tooltip is built from cf, CA's own untouched category string:
      // every category the app is filed under, in full.
      if (a.cf || raw) cat.title = allCategories(a.cf) || raw;
      // The line itself prints as many of those as the card has room for,
      // and "and N more" only for the ones it has not. applist.php's ct
      // shows two and folds the rest, the way CA's own cards do, which on a
      // card this wide left "and 1 more" standing where the word it stood
      // for would have fit. cf is the list; fitCats() below picks the count
      // once the byline is laid out and knows its width. ct is the fallback
      // for the apps whose feed entry names no category, where it comes from
      // the stored template and is already a finished label.
      var cats = a.cf ? allCategories(a.cf).split(', ') : [];
      if (!cats.length && raw) cats = [raw];
      cat.__cats = cats;
      // The two halves live in ONE text run, separated by a real space, rather
      // than being two flex items with a margin between them. They are one
      // sentence, and as separate items each carried its own box that the
      // browser positioned and rounded on its own: the space between them was
      // an em of a font sized by a clamp() on a container query unit, while
      // the icon's gap beside it was a fixed pixel margin, so the two scaled
      // differently and drifted apart at some page zooms and not others.
      // Measured across five zooms, the word gap ran 2.28, 3.39, 3.31, 3.19
      // and 5.84px while the icon gap climbed evenly from 5.39 to 9. A space
      // character is sized by the font that surrounds it, at every zoom,
      // without anything here having to say so.
      var txt = document.createElement('span');
      txt.className = 'asga-tile-cattext';
      writeCat(txt, catLabel(cats, cats.length));
      cat.appendChild(txt);
      head.appendChild(byline);
      var catline = document.createElement('div');
      catline.className = 'asga-tile-byline asga-tile-catline';
      catline.appendChild(cat);
      head.appendChild(catline);
      tile.appendChild(head);

      // description (verbiage)
      // Always appended, even empty. The card is a three-band subgrid and each
      // band occupies one of the grid's own row tracks, so a card that skipped
      // its description would slide every band below it up a track and stop
      // lining up with its neighbors.
      var desc = document.createElement('div');
      desc.className = 'asga-tile-desc';
      // A search marks the words it matched, and changes nothing else. The card
      // prints the app's own blurb whether or not a search is running, so the
      // reader is never shown a sentence the app does not actually say.
      var qwords = searchWords();
      if (qwords.length) fillSnippet(desc, a.de || '', qwords);
      else desc.textContent = a.de || '';
      tile.appendChild(desc);

      // Why Install is off. It goes INSIDE the description band rather than
      // becoming a fifth child, because the card spans exactly three of the
      // grid's row tracks and an extra top-level element would push the button
      // row out of its track on blocked cards only.
      if (blocked(a)) {
        tile.classList.add('asga-tile-blocked');
        // Incompatibility is said by the badge beside the name; the note is
        // only for Docker being down, which no badge covers.
        if (!a.xc) {
          var note = document.createElement('div');
          note.className = 'asga-tile-blocked-note';
          note.textContent = blockReason(a) + ', install unavailable';
          // Ahead of the blurb, not after it. The band is clamped to three lines
          // and the clamp counts this note as one of them, so appended it landed
          // on line four of any app whose blurb already filled them and was
          // clipped away unseen: the card dimmed Install and gave no reason at
          // all, which on the 36 apps CA marks incompatible is the whole message.
          desc.insertBefore(note, desc.firstChild);
        }
      }

      // Info / Pin / Project / Support / Install buttons (Project + Support are
      // direct links, no submenu)
      tile.appendChild(buildBtns(a, tile, false));
      return tile;
    }
    // The absolute form. CA's FirstSeen is a unix timestamp, and it floors
    // anything older than its own record-keeping to 1433000000 (Jun 2015); for
    // those the time of day is an artifact, so the caller asks for date only.
    function absDate(ts, withTime) {
      var d = new Date(ts * 1000);
      if (isNaN(d.getTime())) return '';
      var opts = { year: 'numeric', month: 'short', day: 'numeric' };
      if (withTime) { opts.hour = 'numeric'; opts.minute = '2-digit'; }
      try { return d.toLocaleString(undefined, opts); }
      catch (e) { return d.toDateString(); }
    }
    // How long ago, expressed in one unit, at any distance. This used to stop
    // at 30 days and return nothing, because a bare "94 days ago" reads worse
    // than a date and the caller printed the date instead. Now that both are
    // always shown together (see setLuCell), the interval is the gloss rather
    // than the whole answer, and a coarse "3 months ago" is exactly what it
    // should say at that distance.
    // dayOnly is for a value that was only ever a day, such as a plugin's
    // date-formed version number. Its clock reads midnight because that is what
    // a bare date parses to, not because anything happened then, so those never
    // report hours or minutes.
    function relDate(ts, dayOnly) {
      var now = Math.floor(Date.now() / 1000);
      var age = now - ts;
      // a feed clock running ahead of ours would otherwise read "-2 hours ago"
      if (age < 0) return '';
      if (!dayOnly) {
        if (age < 60) return 'just now';
        if (age < 3600) return countOf(Math.floor(age / 60), 'minute') + ' ago';
        if (age < 86400) return countOf(Math.floor(age / 3600), 'hour') + ' ago';
      }
      var days = dayGap(ts, now);
      if (days <= 0) return 'today';
      if (days === 1) return 'yesterday';
      if (days < 14) return countOf(days, 'day') + ' ago';
      if (days < 61) return countOf(Math.floor(days / 7), 'week') + ' ago';
      var months = monthGap(ts, now);
      if (months < 24) return countOf(Math.max(1, months), 'month') + ' ago';
      return countOf(Math.floor(months / 12), 'year') + ' ago';
    }
    // The same age in the fewest characters, for the strip, where four ages
    // share one line with the kind glyph: 8d, 3w, 5mo, 2y. The absolute date
    // is in the tooltip, so nothing is lost by the abbreviation.
    function relDateShort(ts, dayOnly) {
      var now = Math.floor(Date.now() / 1000);
      var age = now - ts;
      if (age < 0) return '';
      if (!dayOnly) {
        if (age < 60) return 'now';
        if (age < 3600) return Math.floor(age / 60) + 'm';
        if (age < 86400) return Math.floor(age / 3600) + 'h';
      }
      var days = dayGap(ts, now);
      if (days <= 0) return 'today';
      if (days < 14) return days + 'd';
      if (days < 61) return Math.floor(days / 7) + 'w';
      var months = monthGap(ts, now);
      if (months < 24) return Math.max(1, months) + 'mo';
      return Math.floor(months / 12) + 'y';
    }
    function countOf(n, unit) { return n + ' ' + unit + (n === 1 ? '' : 's'); }
    // Calendar days apart rather than 24-hour blocks, so 11pm last night is
    // "yesterday" to someone reading at 1am, which is what they would call it.
    function dayGap(ts, now) {
      var a = new Date(ts * 1000), b = new Date(now * 1000);
      a.setHours(0, 0, 0, 0);
      b.setHours(0, 0, 0, 0);
      return Math.round((b - a) / 86400000);
    }
    // Calendar months for the same reason: someone reading "Nov 13, 2024" on
    // the 29th of August counts nine months off a calendar, not 289 days
    // divided by 30. The day-of-month test is what stops a date eight days
    // short of its anniversary being called a full month older.
    function monthGap(ts, now) {
      var a = new Date(ts * 1000), b = new Date(now * 1000);
      var m = (b.getFullYear() - a.getFullYear()) * 12 + (b.getMonth() - a.getMonth());
      if (b.getDate() < a.getDate()) m--;
      return m;
    }
    // One half of the card's date footer (Added or Updated): an icon plus the
    // age only, so the two halves can't drift apart the way separately-written
    // label functions would. word/dayOnly/withTime are what actually differ
    // between Added and Updated; everything else about the two is identical.
    // ts falsy (date unknown) returns the wrapper empty, no icon, no text, no
    // title, so the footer still reserves its line.
    // An unknown date still renders its icon and the word "unknown" rather
    // than vanishing. A card that quietly drops a field it has no value for
    // reads as a different card from the one beside it, and a grid of those is
    // what makes a wall of cards look untidy. The slot is always there; only
    // what fills it changes, and an unknown one is dimmed so a real value still
    // wins the eye.
    function dateSpan(cls, icon, word, ts, dayOnly, withTime, short) {
      var wrap = document.createElement('span');
      wrap.className = cls;
      wrap.insertAdjacentHTML('afterbegin', icon);
      var txt = document.createElement('span');
      txt.className = 'asga-datetext';
      // A date later than today is not a date this app can have reached, so it
      // is shown as no date rather than as a fact. It reaches the card from a
      // plugin version numbered ahead of the calendar, or from a registry with
      // a bad clock; either way printing it would have the store claim an app
      // was updated in the future. Compared by calendar day, so an app updated
      // an hour ago in a timezone ahead of this server still reads as today.
      var future = ts && dayGap(ts, Math.floor(Date.now() / 1000)) < 0;
      if (!ts || future) {
        wrap.classList.add('asga-stat-none');
        wrap.title = future
          ? word + ' reads ' + absDate(ts, false) + ', which has not happened yet'
          : word + ' date is not in the app catalog';
        txt.textContent = 'N/A';
      } else {
        if (dayGap(ts, Math.floor(Date.now() / 1000)) <= 0) wrap.classList.add('asga-date-today');
        wrap.title = word + ' ' + absDate(ts, withTime);
        // relDate returns '' only for a feed clock running ahead of ours; fall
        // back to the absolute date so a date that IS known is never blank.
        txt.textContent = (short ? relDateShort(ts, dayOnly) : relDate(ts, dayOnly)) || absDate(ts, false);
      }
      wrap.appendChild(txt);
      return wrap;
    }
    // One footer stat: its icon, the abbreviated figure, and the word for what
    // is being counted. The word is what the old corner badge had no room for,
    // which is why a number in the corner never said whether it meant stars,
    // pulls or anything else. The exact figure stays in the tooltip. Built the
    // same shape dateSpan() builds above (icon then text, one flex box), so a
    // star and a download count line up with the two dates beside them.
    // The noun is pluralised off the RAW count rather than the abbreviated
    // figure beside it, because "1.2k" is many and "1" is one, and the two do
    // not agree once fmt() has shortened the number.
    //
    // This card used to print the number nought for a figure nobody had
    // measured, on 998 cards for downloads and 1,689 for stars, where only 4
    // and 164 respectively were real zeros. A zero is a claim. The word is
    // not, so a null count now reads as "n/a" instead. The noun is dropped in
    // that case too, so a missing count never grows into something like
    // "n/a stars" that could be mistaken for a real figure at a glance.
    function statSpan(cls, icon, n, noun, title) {
      var s = document.createElement('span');
      var known = (n != null);
      s.className = 'asga-stat ' + cls + (known && n > 0 ? '' : ' asga-stat-none');
      s.title = title;
      s.insertAdjacentHTML('afterbegin', icon);
      s.appendChild(document.createTextNode(known ? fmt(n) : 'n/a'));
      if (known) {
        // the noun rides in its own element so the button row, which has no
        // room for it, can drop the word and keep the figure. The tooltip
        // still spells the whole thing out either way.
        var w = document.createElement('span');
        w.className = 'asga-stat-noun';
        w.textContent = ' ' + noun + (n === 1 ? '' : 's');
        s.appendChild(w);
      }
      return s;
    }
    function starTitle(s) {
      if (s == null) return 'This app has not been matched to a GitHub repository yet';
      if (s === 0) return 'This app\'s source repository has no stars yet';
      return s.toLocaleString() + ' GitHub star' + (s === 1 ? '' : 's') +
             ' on this app\'s source repository';
    }
    // Plugins carry a real install count of their own, and "Docker image pulls"
    // is the wrong noun for something that was never pulled from a registry.
    //
    // A null count and a real zero used to read the same tooltip, which is the
    // same mistake the number nought made on the tile itself: 998 cards showed
    // "0 Downloads" when only 4 apps in the whole catalog carry an explicit
    // zero, the rest being an image CA never got a pull count for at all (most
    // often because it is published outside Docker Hub, which is where CA's
    // count comes from). Null and 0 now get their own sentence apiece.
    // Three different reasons a figure is missing, and the reader is owed the
    // one that applies. 72 apps run a shared official base image (mongo,
    // postgres, nginx, redis) and were being told they are "published
    // somewhere else", which is plainly untrue: those images are on Docker Hub,
    // and the reason there is no number is that the only number available is
    // that base image's global pulls across every project using it, which says
    // nothing whatever about this app. dz carries which case it is, because dl
    // is null either way and the card cannot tell them apart from that alone.
    function downloadTitle(dl, ty, dz) {
      if (dl == null) {
        if (dz === 'b') {
          return 'This app runs a shared official base image, and the only count available is that image\'s pulls across every project using it, which says nothing about this app. So it is not shown.';
        }
        return ty === 'plugin'
          ? 'The app catalog has no install count for this plugin'
          : 'The app catalog has no pull count for this image. Counts come from Docker Hub, and this app is published somewhere else.';
      }
      if (dz === 'g') {
        return dl.toLocaleString() + ' downloads of this app\'s image from GitHub\'s container registry, as its package page reports them';
      }
      if (dl === 0) {
        return ty === 'plugin'
          ? 'No Unraid server has installed this plugin yet'
          : 'This app\'s image has no pulls recorded yet';
      }
      return ty === 'plugin'
        ? dl.toLocaleString() + ' Unraid servers have installed this plugin'
        : dl.toLocaleString() + ' pulls of this app\'s Docker image';
    }
    // The icon is optional so a caller that wants a bare pill still gets one.
    // The label rides in its own span because the row is nowrap and the span is
    // what ellipsises when a column gets narrow, rather than the button growing
    // and pushing Install off the card.
    function mkBtn(label, cls) {
      var b = document.createElement('span');
      b.className = 'asga-btn ' + cls;
      var t = document.createElement('span');
      t.className = 'asga-btn-label';
      t.textContent = label;
      b.appendChild(t);
      return b;
    }
    function mkFlag(label, cls, title) {
      var s = document.createElement('span');
      s.className = 'asga-flag ' + cls;
      s.title = title;
      s.textContent = label;
      return s;
    }

    // A trending sort filters to apps that moved in its window, so an empty grid
    // is ambiguous: nothing moved, or no star history was ever gathered. The
    // year sorts rank by the gain since recording began, so history length no
    // longer empties them; only having none at all does.
    function emptySortNote() {
      if (view.sort !== 'ght365' && view.sort !== 'ghp365') return '';
      return historyDays > 0 ? '' : 'The plugin has not recorded any star history yet, so the year sorts have nothing to rank.';
    }

    // The catalog is CA's file in /tmp, rebuilt by CA's own Apps page after a
    // boot. Until it lands there is nothing to show and nothing wrong, so say
    // that rather than "No apps to show", which reads like an empty store.
    function feedWaitNote() {
      if (feedWaits >= FEED_MAX_WAITS) {
        return 'Community Applications has not published its app catalog yet. Reload this page, ' +
               'or turn Modern View off once to let Community Applications download the feed.';
      }
      return 'Waiting for Community Applications to download the app catalog. ' +
             'It is rebuilt after every reboot, and this grid fills in as soon as it lands.';
    }

    // Same message CA puts in its page banner, restated inside the grid. CA's
    // banner is dismissible and stays dismissed for a month by cookie, so the
    // modern view says it itself rather than relying on a banner that may not
    // be there. Plugins remain fully installable, which is the point of it.
    function renderDockerNotice() {
      var el = document.getElementById('asga-dockerwarn');
      if (!el) return;
      if (docker.running || !docker.warn) { el.style.display = 'none'; el.textContent = ''; return; }
      el.textContent = '⚠ ' + (DOCKER_MSG[docker.reason] || 'Docker apps not available to install') +
        '. Only plugins can be installed or managed until Docker is running. Docker apps are still listed here.';
      el.style.display = '';
    }
    // Two different reasons an app cannot be installed, and the card says
    // which. CA marks 36 of the 3,873 displayable apps incompatible with this
    // server and its own drawer answers by rendering no install action at
    // all, while this grid used to offer them a working Install button.
    // Docker being down is the other reason and it stops docker apps only,
    // since a plugin still installs fine.
    function blockReason(a) {
      if (a.xc) return 'Not compatible with this version of Unraid';
      if (!docker.running && (a.ty || 'docker') !== 'plugin') return (DOCKER_MSG[docker.reason] || 'Docker not available');
      return '';
    }
    function blocked(a) { return !!blockReason(a); }

    // Every name on one line, at the stylesheet's size where it fits and
    // smaller where it does not. Measured on a canvas rather than by laying
    // the text out, so the pass costs no reflow per card, and against the
    // title band's own width, so it follows the column count and the window.
    // The size is reset before measuring so a pass after the window widens
    // measures the stylesheet's size and restores it, rather than shrinking
    // a name that an earlier, narrower pass had already shrunk.
    // 10px is the floor. The longest name in the catalog (49 characters,
    // 510px at the four-column size) fits a 272px band at 10.7px, and 272px
    // is the band a 300px phone gives it, so nothing in the catalog reaches
    // the floor at any width this grid draws.
    var fitCanvas = null;
    // The label for the first `shown` of a card's categories, the rest folded
    // into "and N more". With every one shown there is nothing to fold.
    function catLabel(cats, shown) {
      var out = cats.slice(0, shown).join(', ');
      if (cats.length > shown) out += ' and ' + (cats.length - shown) + ' more';
      return out;
    }
    // Writes a category label as one text run: the part up to the first colon
    // at full strength, a word space, then the rest muted.
    function writeCat(txt, label) {
      while (txt.firstChild) txt.removeChild(txt.firstChild);
      var colon = label.indexOf(':');
      if (colon > 0) {
        var lead = document.createElement('span');
        lead.className = 'asga-tile-catlead';
        lead.textContent = label.slice(0, colon + 1);
        var rest = document.createElement('span');
        rest.className = 'asga-tile-catrest';
        rest.textContent = label.slice(colon + 1);
        txt.appendChild(lead);
        txt.appendChild(document.createTextNode(' '));
        txt.appendChild(rest);
      } else {
        var only = document.createElement('span');
        only.className = 'asga-tile-catrest';
        only.textContent = label;
        txt.appendChild(only);
      }
    }
    // Cards are drawn for a 340px column. The grid shows cardsPerRow of them
    // unless that would make a card narrower than CARD_MIN_W, the smallest
    // that stays readable once scaled. A card narrower than 340px is laid out
    // at 340px and zoomed down whole (--asga-zoom), so every design, classic
    // or themed, shrinks without any band reflowing or overflowing.
    var CARD_W = 340, CARD_MIN_W = 260, fitW = 0, fitAgain = 0;
    function fitColumns() {
      var grid = document.getElementById('asga-grid');
      if (!grid) return;
      var w = grid.clientWidth;
      // 0 means the grid is not laid out yet, same reasoning fitTitles uses.
      if (!w) return;
      fitW = w;
      var fit = Math.max(1, Math.floor((w + 14) / (CARD_MIN_W + 14)));
      var cols = Math.min(cardsPerRow, fit);
      // Counts this window cannot show (a card would fall under CARD_MIN_W)
      // are left out of the settings menu; the saved count stays listed so
      // the button never names a missing item. Recomputed on every resize.
      var colSel = document.querySelector('#asga-set-cols + select');
      if (colSel) {
        for (var oi = 0; oi < colSel.options.length; oi++) {
          var o = colSel.options[oi];
          o.hidden = +o.value > fit && o.value !== colSel.value;
          o.disabled = false;
          o.text = o.value;
        }
        var colBtn = document.getElementById('asga-set-cols');
        if (colBtn && colSel.selectedIndex >= 0) colBtn.textContent = colSel.options[colSel.selectedIndex].text;
      }
      var zoom = Math.min(1, (w - 14 * (cols - 1)) / cols / CARD_W);
      grid.style.setProperty('--asga-zoom', zoom.toFixed(4));
      grid.classList.toggle('asga-zoomed', zoom < 1);
      // Comparing against the current inline value before writing keeps a
      // resize that lands on the same column count from touching styles at
      // all, so it never fights fitTitles() over whether a repaint is due.
      if (grid.style.getPropertyValue('--asga-cols') !== String(cols)) {
        grid.style.setProperty('--asga-cols', cols);
      }
      alignMenuGap();
    }
    // How many of a card's categories its byline can print whole. The
    // maintainer's name never shrinks (see .asga-tile-author), so the box
    // the category lands in is exactly the room left on the line, and the
    // widest label that fits it is the one printed. A label of one category
    // is printed whatever its width, and ellipsises like any other text.
    function fitCats(root) {
      root = root || document.getElementById('asga-grid'); if (!root) return;
      var cats = root.querySelectorAll('.asga-tile-cat');
      if (!cats.length) return;
      if (!fitCanvas) fitCanvas = document.createElement('canvas');
      var ctx = fitCanvas.getContext('2d');
      var font = '', todo = [];
      // every card is measured before any is written: a write between two
      // measurements makes the browser lay the whole page out again
      for (var i = 0; i < cats.length; i++) {
        var cat = cats[i], list = cat.__cats, txt = cat.lastChild;
        if (!list || list.length < 2 || !txt) continue;
        var mark = cat.firstChild;
        var avail = cat.clientWidth - (mark && mark !== txt ? mark.getBoundingClientRect().width + 6 : 0);
        if (avail <= 0) continue;
        if (!font) { font = getComputedStyle(txt).font; ctx.font = font; }
        var shown = list.length;
        while (shown > 1 && ctx.measureText(catLabel(list, shown)).width > avail) shown--;
        var label = catLabel(list, shown);
        if (txt.textContent !== label) todo.push([txt, label]);
      }
      todo.forEach(function (d) { writeCat(d[0], d[1]); });
    }
    function fitTitles(root) {
      root = root || document.getElementById('asga-grid'); if (!root) return;
      fitCats(root);
      ctApplyTitleZoom(root);
      ctFit(root);
      var names = root.querySelectorAll('.asga-tile-name');
      if (!names.length) return;
      // badges an earlier pass moved down go back beside the name first
      root.querySelectorAll('.asga-tile-byline > .asga-flag').forEach(function (f) { f.closest('.asga-tile-head').querySelector('.asga-tile-flags').appendChild(f); });
      for (var i = 0; i < names.length; i++) names[i].style.fontSize = '';
      var cs = getComputedStyle(names[0]);
      var base = parseFloat(cs.fontSize);
      var band = names[0].parentNode.clientWidth;
      // 0 means the grid is not laid out (display: none, or not painted yet);
      // measuring against that would shrink every name to the floor, so the
      // pass is abandoned rather than any name touched on bad data.
      if (!base || !band) return;
      if (!fitCanvas) fitCanvas = document.createElement('canvas');
      var ctx = fitCanvas.getContext('2d');
      ctx.font = cs.font;
      var gap = parseFloat(getComputedStyle(names[0].parentNode).columnGap) || 0;
      // a shaded corner keeps the end of its card's line clear
      var shade = root.querySelector('.asga-cl-lbl > .ct-cn.ct-shade');
      var corner = shade ? parseFloat(getComputedStyle(shade.parentNode.querySelector('.asga-tile-title')).paddingRight) || 0 : 0;
      for (var k = 0; k < names.length; k++) {
        var el = names[k];
        var room = band - (corner && el.closest('.asga-tile').querySelector(':scope > .ct-cn.ct-shade') ? corner : 0);
        // The flags beside a name take their width off the band's; a card
        // with none keeps the whole line.
        var flags = el.nextSibling;
        // offsetWidth, like the band: a rect would be in the grid's zoomed pixels.
        var avail = room - (flags ? flags.offsetWidth + 1 + gap : 0);
        var w = ctx.measureText(el.textContent).width;
        if (w <= avail) continue;
        // A long name beside several badges would come out tiny. Its last
        // badges (Privileged, then Beta) move down to the maintainer's line
        // until the name keeps 80% of its size, or one badge is left.
        var line = flags && el.closest('.asga-tile-head').querySelector('.asga-tile-author');
        var down = null;
        while (line && avail < w * .8 && flags.children.length > 1) {
          line.parentNode.insertBefore(flags.lastChild, down);
          down = line.parentNode.querySelector('.asga-flag');
          avail = room - flags.offsetWidth - 1 - gap;
        }
        if (w <= avail) continue;
        el.style.fontSize = Math.max(10, Math.floor(base * avail / w * 10) / 10) + 'px';
      }
    }
    // A resize fires continuously while a window is dragged, and the band's
    // width follows the column count, so the names genuinely have to be refit
    // as the window moves, just not on every frame of the drag. The fonts
    // hook covers the first paint landing before clear-sans has loaded, when
    // the canvas would have measured the fallback face.
    // Puts the grid heading on the same center line as CA's first menu item
    // ("Installed Apps"), by pulling the grid up under the search band. Only
    // ever closes a gap; a heading already level with or above the item is
    // left alone.
    // Letters carry their own side space (an A almost none, a P a lot), so the
    // heading is placed by its first letter's ink: 2px inside the left edge the
    // search box and the cards share, whatever the word, font or theme.
    var headCtx = null;
    function alignHeadInk(title) {
      if (!title || !title.textContent) return;
      var cs = getComputedStyle(title);
      headCtx = headCtx || document.createElement('canvas').getContext('2d');
      headCtx.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
      var m = headCtx.measureText(title.textContent.charAt(0));
      if (typeof m.actualBoundingBoxLeft === 'number') title.style.marginLeft = (2 + m.actualBoundingBoxLeft).toFixed(2) + 'px';
    }
    function alignHeading() {
      var view = document.getElementById('asga-view');
      var title = document.querySelector('#asga-count .asga-count-title');
      alignHeadInk(title);
      // Measured only at the top of the page, since the band and the menu are
      // sticky and their rects stop being flow positions once scrolled. A
      // resize while scrolled keeps the offset from the last measurement.
      if (pageY() !== 0) return;
      if (view) view.style.marginTop = '';
      if (!view || !title) return;
      // the first entry under Home's divider
      var item = document.querySelector('.menuItems .caMenuItem.allApps') || document.querySelector('.caMenuItem[data-category="installed_apps"]');
      // offsetParent is null where CA hides the menu on a narrow layout
      if (!item || item.offsetParent === null) return;
      // the item may hold a nested submenu list, so measure its own first text
      var range = document.createRange();
      var w = document.createTreeWalker(item, NodeFilter.SHOW_TEXT, null), n;
      while ((n = w.nextNode())) { if (n.nodeValue.trim()) { range.selectNodeContents(n); break; } }
      var mr = range.getBoundingClientRect();
      if (!mr.height) return;
      var tr = title.getBoundingClientRect();
      var delta = (mr.top + mr.height / 2) - (tr.top + tr.height / 2);
      if (delta >= 0) return;
      var holder = document.querySelector('.searchAreaHolder');
      var base = parseFloat(getComputedStyle(view).marginTop) || 0;
      // its letters stop just under the toolbar; the empty part of its line may
      // run under the toolbar's edge
      var air = headCtx ? Math.max(0, (tr.height - headCtx.measureText('H').actualBoundingBoxAscent) / 2) : 0;
      var floor = holder ? holder.getBoundingClientRect().bottom - air : -Infinity;
      var up = Math.min(-delta, Math.max(0, tr.top - floor));
      view.style.marginTop = (base - up) + 'px';
    }
    function wireTitleFit() {
      if (document.body.__asgaTitleFit) return;
      document.body.__asgaTitleFit = true;
      var t = null;
      window.addEventListener('resize', function () {
        clearTimeout(t);
        t = setTimeout(function () { fitColumns(); fitTitles(); alignHeading(); }, 120);
      });
      if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { fitColumns(); fitTitles(); alignHeading(); });
    }

    // keep: a repaint nobody asked for (the list was refreshed in the
    // background) leaves the page where the reader has scrolled to
    function render(keep) {
      if (!isOn() || caSpecial) return;
      var at = keep === true ? pageY() : 0;
      renderGen++;
      var wrap = ensureGrid();
      if (!wrap) return;
      geoRestore();
      renderDockerNotice();
      var list = currentList();
      var total = list.length;
      var pages = Math.max(1, Math.ceil(total / view.perPage));
      if (view.page > pages) view.page = pages;
      if (view.page < 1) view.page = 1;
      var start = (view.page - 1) * view.perPage;
      var pageItems = list.slice(start, start + view.perPage);

      var grid = document.getElementById('asga-grid');
      ctMarkGrid(grid);
      grid.textContent = '';
      if (!total) {
        var empty = document.createElement('div');
        empty.className = 'asga-empty';
        // while the catalog is still downloading the page is working, not
        // empty, so it gets a wheel; the note alone reads like a dead store
        if (!feedReady && feedWaits < FEED_MAX_WAITS) {
          var spin = document.createElement('div');
          spin.className = 'asga-empty-spin';
          empty.appendChild(spin);
        }
        empty.appendChild(document.createTextNode(
          !feedReady ? feedWaitNote()
          : view.special === 'pinned' ? 'No pinned apps yet. Use the Pin App button on any app to add it here.'
          : view.special === 'installed' ? 'No installed apps matched the App Store catalog.'
          : view.q ? 'No apps match "' + view.q + '".'
          : emptySortNote() || 'No apps to show.'));
        grid.appendChild(empty);
      } else {
        var frag = document.createDocumentFragment();
        for (var i = 0; i < pageItems.length; i++) frag.appendChild(makeTile(pageItems[i]));
        grid.appendChild(frag);
      }

      // A maintainer qualifier names its own maintainer, so the heading reads
      // that name directly rather than the generic "All Apps" the free-text
      // path falls back to, and the sub-line below shows only the free text
      // beside it rather than repeating the qualifier back at the reader.
      var q = parseQuery(view.q);
      var noun = q.maintainer ? 'apps by this maintainer' : view.special === 'pinned' ? 'pinned apps' : view.special === 'installed' ? 'installed apps' : 'apps';
      var title = q.maintainer ? q.maintainer : view.special === 'pinned' ? 'Pinned Apps' : view.special === 'installed' ? 'Installed Apps' : (view.cat ? view.catLabel : 'All Apps');
      var from = total ? start + 1 : 0, to = Math.min(start + view.perPage, total);
      var cnt = document.getElementById('asga-count');
      cnt.textContent = '';
      var h = document.createElement('span'); h.className = 'asga-count-title'; h.textContent = title;
      var s = document.createElement('span'); s.className = 'asga-count-sub';
      s.textContent = total ? ('  ' + from + '–' + to + ' of ' + total + ' ' + noun + (q.words.length ? ' matching "' + q.words.join(' ') + '"' : '')) : '';
      cnt.appendChild(h); cnt.appendChild(s);
      renderPager(pages);
      markCurrentCategory();
      pageItemsNow = pageItems;
      queueScan();
      pageTo(at);
      fillMissingDates();
      fitColumns();
      fitTitles();
      alignHeading();
    }

    // 1,164 of the 4,251 docker apps in CA's feed carry no LastUpdate at all,
    // and every app pinned to a tag other than :latest reports none either,
    // so those cards land here with an empty right-hand slot. lastupdate.php
    // can resolve all of them from the registry that actually hosts the
    // image, same as a drawer open already does for one app at a time; this
    // walks the page that just painted and asks for the rest of it, through
    // the shared background lane (see bgFetch). A lookup for an app that has
    // left the page by the time its turn comes is dropped unasked, and
    // re-queued if the reader pages back. The server caches each repo's
    // answer, so paging back and forth costs nothing after the first pass.
    function fillMissingDates() {
      try {
        var gen = renderGen;
        var has = Object.prototype.hasOwnProperty;
        // By image, not by app object: when the catalog is loaded again the page
        // holds new objects for the same apps, and those share the lookup the
        // old ones queued. Matched by object, it was dropped for both.
        var offPage = function (a) { return function () { return !pageItemsNow.some(function (x) { return x && x.ri === a.ri; }); }; };
        var ask = function (a, url, done) {
          bgFetch(PREFIX + url + '?repo=' + encodeURIComponent(a.ri), null, offPage(a))
            .then(function (j) { if (j !== BG_DROPPED) done(a, j); });
        };
        for (var i = 0; i < pageItemsNow.length; i++) {
          var a = pageItemsNow[i];
          if (!a || a.ty !== 'docker' || !a.ri) continue;
          if (!a.lu || luStale(a)) {
            // already asked this session; a real answer still needs painting
            // onto this card, since a freshly rendered tile has lost the text
            if (has.call(regDates, a.ri)) { if (regDates[a.ri]) paintFilledDate(a, regDates[a.ri], gen); }
            else ask(a, 'lastupdate.php', dateDone);
          }
          // same for the GitHub registry count: a card drawn from a fresh
          // copy of the app has lost the figure an earlier page fetched
          if (needsGhcrCount(a)) {
            if (has.call(ghcrDl, a.ri)) { if (ghcrDl[a.ri] != null) paintFilledDl(a, ghcrDl[a.ri], gen); }
            else ask(a, 'ghcrdl.php', dlDone);
          }
        }
        function dateDone(a, j) {
          var ts = (j && j.ts) || 0; regDates[a.ri] = ts;
          if (ts) paintFilledDate(a, ts, gen);
        }
        function dlDone(a, j) {
          var n = (j && typeof j.n === 'number') ? j.n : null; ghcrDl[a.ri] = n;
          if (n != null) paintFilledDl(a, n, gen);
        }
      } catch (e) {}
    }
    // Community Applications counts Docker Hub pulls only, so an image on
    // GitHub's container registry arrives with no figure. ghcrdl.php reads the
    // total GitHub publishes on the package page. Cached per image for the
    // session in ghcrDl (null once asked and unresolved), and written back onto
    // the app so a repaint draws it straight away.
    var ghcrDl = {};
    function needsGhcrCount(a) {
      return a.dl == null && a.dz !== 'b' && /^ghcr\.io\//i.test(a.ri || '');
    }
    function paintFilledDl(a, n, gen) {
      a.dl = n; a.dz = 'g';
      try {
        if (gen !== renderGen) return;
        if (typeof CSS === 'undefined' || !CSS.escape) return;
        var tile = document.querySelector('#asga-grid .asga-tile[data-apppath="' + CSS.escape(a.p) + '"]');
        if (tile && tile.classList.contains('asga-ct')) {
          if (tile.getAttribute('data-ctdl') !== String(a.dl)) ctRebuildTile(tile, a);
          return;
        }
        var old = tile && tile.querySelector('.asga-stat-dl');
        if (!old) return;
        old.replaceWith(statSpan('asga-stat-dl', DL_ICON, a.dl, 'pull', downloadTitle(a.dl, a.ty, a.dz)));
      } catch (e) {}
    }
    // Writing the date onto the app record happens whether or not this page
    // is still the one on screen, since the next render should not have to
    // ask again; painting the tile itself is guarded by gen, because a paint
    // that lands after the user has turned the page would touch a card that
    // no longer belongs to this walk (or, worse, a different app that has
    // since reused the same DOM node).
    function paintFilledDate(a, ts, gen) {
      // Only a newer, non-future push time enters the catalog entry (see
      // takeNewerLu), so a registry answer older than CA's own date never
      // replaces it and the tile is left as painted. A page drawn again while
      // the lookup was out has two of these waiting on one answer: the first
      // takes the date and finds its page gone, so the second still paints.
      takeNewerLu(a, ts);
      try {
        if (gen !== renderGen) return;
        repaintDate(a);
      } catch (e) {}
    }

    // Stars are fetched for the apps on screen rather than the whole 3600-app
    // catalog: paging or filtering tops up whatever the new page is missing.
    // Anything tried inside the staleness window (see staleWindowSec) is left
    // alone (the server enforces that too), and each path is only
    // auto-requested once per page load.
    function queueScan() {
      clearTimeout(scanTimer);
      scanTimer = setTimeout(function () { scanVisible(false); }, 400);
    }
    // Window = time away, kept between the schedule's own interval and 3 days.
    // A regular visitor with a working schedule never has an on-screen app
    // older than both, so nothing is fetched; someone back after a long gap
    // gets fresh counts for what they look at. 'off' counts as 6 hours.
    function staleWindowSec() {
      var DAY = 86400, CEIL = 3 * DAY;
      var every = String((window.__modernAppStore || {}).scanEvery || '1');
      var iv = { '6h': 6 * 3600, '12h': 12 * 3600, '1': DAY, '2': 2 * DAY, '3': 3 * DAY, '7': 7 * DAY, 'off': 6 * 3600 }[every] || DAY;
      var floor = Math.min(iv, CEIL);
      var away = lastVisitMs > 0 ? (Date.now() - lastVisitMs) / 1000 : CEIL;
      return Math.max(floor, Math.min(away, CEIL));
    }
    function scanVisible(force) {
      if (!isOn()) return;
      // a page turn while a scan is running would otherwise be dropped, so the
      // new page is picked up as soon as the current request lands
      if (scanInFlight) { scanPending = true; return; }
      scanPending = false;
      var now = Math.floor(Date.now() / 1000);
      var want = [];
      var staleSec = staleWindowSec();
      for (var i = 0; i < pageItemsNow.length; i++) {
        var a = pageItemsNow[i];
        if (!a || !a.p) continue;
        var due = force || a.s == null || !a.sa || (now - a.sa) > staleSec;
        if (!due) continue;
        if (!force && scanAsked[a.p]) continue;
        want.push(a.p);
      }
      if (!want.length) {
        setRefreshSpin(false);
        // only when the user asked: the automatic top-up runs on every page
        // turn and has nothing to announce when the page is already current
        if (force) scanStatus('Nothing to refresh on this page');
        return;
      }
      want.forEach(function (p) { scanAsked[p] = 1; });
      scanInFlight = true;
      bgFetch(PREFIX + 'scanpage.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': window.csrf_token || '' },
        body: JSON.stringify({ paths: want, force: !!force, staleHours: Math.ceil(staleSec / 3600) })
      })
        .then(function (j) {
          scanInFlight = false;
          setRefreshSpin(false);
          if (scanPending) queueScan();
          var stars = (j && j.stars) || {};
          var byPath = {};
          for (var i = 0; i < APPS.length; i++) byPath[APPS[i].p] = APPS[i];
          var changed = 0;
          want.forEach(function (p) {
            var a = byPath[p];
            if (!a) return;
            a.sa = now;                                    // tried; don't ask again inside the window
            if (!Object.prototype.hasOwnProperty.call(stars, p)) return;
            if (stars[p] !== a.s) changed++;
            a.s = stars[p];
          });
          REP = null;
          paintStars(stars);
          if (force) {
            if (!j) scanStatus('Refresh failed, the server did not answer');
            else scanStatus('Checked ' + want.length + ' app' + (want.length === 1 ? '' : 's') + ', ' +
                            (changed ? changed + ' star count' + (changed === 1 ? '' : 's') + ' changed' : 'all up to date'));
          }
        });
    }
    // Repaint badges in place. A full render() would jump the page back to the
    // top under the user while they are reading.
    function paintStars(stars) {
      var grid = document.getElementById('asga-grid');
      if (!grid) return;
      var themed = grid.querySelectorAll('.asga-ct');
      for (var ti = 0; ti < themed.length; ti++) {
        var ta = ctApp(themed[ti].getAttribute('data-apppath'));
        if (ta && ctSig(ta) !== themed[ti].getAttribute('data-ctsig')) ctRebuildTile(themed[ti], ta);
      }
      var tiles = grid.querySelectorAll('.asga-tile:not(.asga-ct)');
      for (var i = 0; i < tiles.length; i++) {
        var t = tiles[i];
        var p = t.getAttribute('data-apppath');
        var v = stars[p];
        if (v == null) continue;
        // The figure lives on the facts line now and is rebuilt through the
        // same helper the first paint used, so a count that arrives late gets
        // the same icon, class and tooltip.
        var old = t.querySelector('.asga-tile-facts .asga-stat-stars');
        if (!old) continue;
        old.replaceWith(statSpan('asga-stat-stars', STAR_ICON, v, 'star', starTitle(v)));
      }
      // The brackets sum those same counts, so they are refreshed in the same
      // pass rather than waiting for the next full render.
      var reps = grid.querySelectorAll('.asga-tile-rep');
      for (var j = 0; j < reps.length; j++) {
        var nm = reps[j].parentNode && reps[j].parentNode.querySelector('.asga-tile-authorname');
        var fresh = nm ? repSpan(nm.textContent) : null;
        if (fresh) reps[j].replaceWith(fresh);
      }
    }

    function renderPager(pages) {
      var p = document.getElementById('asga-pager');
      p.textContent = '';
      if (pages <= 1) return;
      var mk = function (label, page, disabled, cur) {
        var b = document.createElement('a');
        b.className = 'asga-page' + (cur ? ' asga-page-cur' : '') + (disabled ? ' asga-page-off' : '');
        b.textContent = label;
        if (!disabled && !cur) b.addEventListener('click', function () { view.page = page; render(); });
        return b;
      };
      p.appendChild(mk('‹ Prev', view.page - 1, view.page <= 1, false));
      // windowed page numbers around current
      var win = 3, lo = Math.max(1, view.page - win), hi = Math.min(pages, view.page + win);
      if (lo > 1) { p.appendChild(mk('1', 1, false, view.page === 1)); if (lo > 2) p.appendChild(dots()); }
      for (var n = lo; n <= hi; n++) p.appendChild(mk('' + n, n, false, n === view.page));
      if (hi < pages) { if (hi < pages - 1) p.appendChild(dots()); p.appendChild(mk('' + pages, pages, false, view.page === pages)); }
      p.appendChild(mk('Next ›', view.page + 1, view.page >= pages, false));
    }
    function dots() { var s = document.createElement('span'); s.className = 'asga-dots'; s.textContent = '…'; return s; }

    // Builds the <option>/<optgroup> markup for a sort dropdown straight from
    // SORT_OPTS: grouped by data source, with the two name orders ungrouped
    // at the top since they belong to neither. Shared by the toolbar's own
    // sort select and the settings panel's Default Sort Order field, so the
    // two lists are read off the one array and can never drift apart.
    function sortOptionsHtml() {
      var opts = '', group = '';
      SORT_OPTS.forEach(function (o) {
        if (o.g !== group) {
          if (group) opts += '</optgroup>';
          // g: '' is the ungrouped tier, so no optgroup ever opens for it,
          // not even an empty-labeled one. data-mark carries the option's
          // own m property onto the optgroup markup itself, so themeSelect()
          // can draw the GitHub/Unraid glyph on the group heading by reading
          // the DOM, the same place it reads everything else about this
          // list, rather than reaching back into SORT_OPTS.
          if (o.g) opts += '<optgroup label="' + o.g + '"' + (o.m ? ' data-mark="' + o.m + '"' : '') + '>';
          group = o.g;
        }
        opts += '<option value="' + o.v + '"' + (o.hint ? ' title="' + o.hint + '"' : '') + '>' + o.label + '</option>';
      });
      if (group) opts += '</optgroup>';
      return opts;
    }

    // ---- our toolbar (toggle + dropdown + refresh) in CA's search row ----
    function addSortBar() {
      var host = document.getElementById('searchFilter');
      if (!host || document.getElementById('asga-bar')) return;
      var opts = sortOptionsHtml();
      var bar = document.createElement('span');
      bar.id = 'asga-bar';
      bar.className = 'asga-bar';
      bar.innerHTML =
        '<label class="asga-toggle" title="Toggle between the modern view and the stock Community Applications view">' +
          '<input type="checkbox" id="asga-toggle-cb"><span class="asga-toggle-track"><span class="asga-toggle-knob"></span></span>' +
          '<span class="asga-toggle-lbl">Modern View</span>' +
        '</label>' +
        '<span class="asga-sortwrap"><span class="asga-bar-label">Sort By:</span>' +
        '<select id="asga-sortsel" class="asga-sortsel">' + opts + '</select>' +
        '<a id="asga-refresh" class="asga-refreshlink" title="Refresh GitHub star data">↻</a>' +
        '<span id="asga-updated" class="asga-updated"></span></span>' +
        // Hidden by default (inline style, not a class, so CA's own CSS
        // reset on <a> elements cannot un-hide it by accident) and only
        // un-hidden by checkForUpdate() once latest.php actually reports a
        // newer version. A control that is always present and almost always
        // means nothing stops being read at all, so this one only exists on
        // the page at all when there is something to act on. It is an
        // anchor to /Plugins rather than a button so a middle click or a
        // ctrl/cmd click opens the plugins page in a tab like any other link.
        '<a id="asga-update" class="asga-update" href="/Plugins" ' +
          'title="A newer version of this plugin is available. Opens the Plugins page, where it can be updated." ' +
          'aria-label="Plugin update available">' +
          '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">' +
          '<path d="M8 1.5v8.4"/><path d="M4.6 6.5 8 9.9l3.4-3.4"/><path d="M2.5 12.5h11"/></svg>' +
        '</a>' +
        // The gear lives in the bar so it is present in both view states, and
        // it stays a plain link (see the click handler below) so a middle
        // click or a ctrl/cmd click still opens the real settings page in a
        // tab; only a plain left click is taken over to open the panel.
        '<a id="asga-settings" class="asga-settings" href="/Settings/ModernAppStore" ' +
          'title="Unraid Modern App Store settings (opens here; middle-click or Ctrl/Cmd-click for the full settings page)">' +
          '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 4.75a3.25 3.25 0 1 0 0 6.5 3.25 3.25 0 0 0 0-6.5zm0 5a1.75 1.75 0 1 1 0-3.5 1.75 1.75 0 0 1 0 3.5z"/>' +
          '<path d="M6.94.75a.75.75 0 0 0-.74.63l-.2 1.2a5.5 5.5 0 0 0-1.05.61l-1.14-.43a.75.75 0 0 0-.9.33l-1.06 1.82a.75.75 0 0 0 .16.94l.94.78a5.6 5.6 0 0 0 0 1.22l-.94.78a.75.75 0 0 0-.16.94l1.06 1.82c.18.31.55.44.9.33l1.14-.43c.32.24.68.45 1.05.61l.2 1.2c.06.36.38.63.74.63h2.12c.36 0 .68-.27.74-.63l.2-1.2c.37-.16.73-.37 1.05-.61l1.14.43c.35.11.72-.02.9-.33l1.06-1.82a.75.75 0 0 0-.16-.94l-.94-.78a5.6 5.6 0 0 0 0-1.22l.94-.78a.75.75 0 0 0 .16-.94l-1.06-1.82a.75.75 0 0 0-.9-.33l-1.14.43a5.5 5.5 0 0 0-1.05-.61l-.2-1.2a.75.75 0 0 0-.74-.63H6.94zm.64 1.5h.84l.17 1.02c.05.3.27.54.56.62.44.13.86.37 1.22.7.22.2.54.26.82.15l.97-.36.42.73-.8.66a.75.75 0 0 0-.26.8c.12.44.12.9 0 1.34a.75.75 0 0 0 .26.8l.8.66-.42.73-.97-.36a.75.75 0 0 0-.82.15c-.36.33-.78.57-1.22.7a.75.75 0 0 0-.56.62l-.17 1.02h-.84l-.17-1.02a.75.75 0 0 0-.56-.62 4 4 0 0 1-1.22-.7.75.75 0 0 0-.82-.15l-.97.36-.42-.73.8-.66a.75.75 0 0 0 .26-.8 3.9 3.9 0 0 1 0-1.34.75.75 0 0 0-.26-.8l-.8-.66.42-.73.97.36c.28.11.6.05.82-.15.36-.33.78-.57 1.22-.7a.75.75 0 0 0 .56-.62l.17-1.02z"/></svg>' +
        '</a>';
      host.appendChild(bar);
      var sel = document.getElementById('asga-sortsel');
      sel.value = view.sort;
      sel.addEventListener('change', function (e) { view.sort = e.target.value; view.page = 1; saveSort(); render(); });
      // toolbar specifics (the button's own id, its width measured from the
      // widest label, and the menu positioned absolute inside .asga-sortwrap
      // so it matches the button's exact left edge and width) are passed in
      // as options; the shared widget itself knows none of that
      themeSelect(sel, {
        btnId: 'asga-sortbtn',
        btnClass: 'asga-sortbtn',
        btnTitle: 'Change the sort order',
        fixedWidth: true,
        position: 'absolute'
      });
      document.getElementById('asga-refresh').addEventListener('click', onRefreshClick);
      document.getElementById('asga-settings').addEventListener('click', function (e) {
        // a modifier key or a non-left click is the browser being asked to
        // open the real settings page itself (new tab, new window); only a
        // plain left click is taken over to open the panel instead, so the
        // anchor still behaves like a normal link in every other case
        if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        openSettingsPanel(e.currentTarget);
      });
      // start reading the settings as the cursor arrives, so the drawer
      // opens already filled
      document.getElementById('asga-settings').addEventListener('pointerenter', function () { if (!settingsJ) settingsFetch().then(function (j) { if (j && !settingsJ) settingsJ = j; }); });
      var cb = document.getElementById('asga-toggle-cb');
      cb.checked = isOn();
      cb.addEventListener('change', function () { setOn(cb.checked); });
      updateStamp();
      // once a minute so a page left open does not read "just now" all night
      if (!bar.__stampTick) bar.__stampTick = setInterval(updateStamp, 60000);
      checkForUpdate();
    }

    // Safari renders a <select>'s open list as a native macOS menu that no CSS
    // can theme, so this turns ANY native select into a button that opens a
    // themed menu of our own, drawn with the refresh menu's language. 7.1
    // keeps every native select, since that layout is verified and left
    // alone. The select stays in the DOM as the state holder: it is what
    // code reads and writes, and it keeps firing a change event when a menu
    // item is picked, so an existing change listener (the toolbar's own,
    // wired before this is called) never has to know this widget exists.
    //
    // Started life as the toolbar's own sort menu; the settings drawer's four
    // selects need the identical look, so this is now that same code with
    // its toolbar-only specifics (the fixed id, the width measured from the
    // widest label, the menu positioned to match a non-scrolling button)
    // pulled out into options, and the drawer-only specifics (full width,
    // no id transfer needed vs. transferred, fixed positioning so the drawer's
    // own scrolling body can't clip the open list) added as options too.
    //
    // options:
    //   btnId          a fixed id for the trigger button (the toolbar's own)
    //   moveIdToButton if true, moves the SELECT's existing id onto the
    //                  button instead (so a <label for> written before
    //                  theming keeps pointing at whichever element is now
    //                  the interactive one)
    //   btnClass       class(es) for the trigger button
    //   btnTitle       the trigger button's title attribute
    //   fixedWidth     true sizes the button to its widest OPTION TEXT, read
    //                  off the select's own <option> elements, never
    //                  SORT_OPTS, since reading the DOM rather than any one
    //                  caller's data is what makes this reusable. Left
    //                  unset, the button takes whatever width its CSS gives
    //                  it (100%, for the drawer's full-width fields).
    //   position       'absolute' (default): the menu is inserted next to
    //                  the button and positioned to match its exact left
    //                  edge and width, the way the toolbar always has.
    //                  'fixed': the menu is appended to <body> instead and
    //                  pinned with position:fixed from the button's live
    //                  getBoundingClientRect(). Needed inside the settings
    //                  drawer, whose body scrolls (overflow-y:auto) and
    //                  would otherwise clip an absolutely positioned menu;
    //                  appending to <body> also steps around the drawer
    //                  panel's own transform, which would otherwise become
    //                  the containing block for a fixed-position descendant.
    //   scrollHost     (fixed mode only) the scrolling ancestor to close the
    //                  menu on scroll, since a fixed menu does not follow
    //                  its trigger and re-tracking it on every scroll tick
    //                  is not worth doing when closing is the honest fix.
    function themeSelect(sel, options) {
      if (document.documentElement.classList.contains('Theme--legacyOS')) return null;
      var opts = options || {};
      var wrap = sel.parentNode;
      var btn = document.createElement('button');
      btn.type = 'button';
      if (opts.moveIdToButton && sel.id) { btn.id = sel.id; sel.removeAttribute('id'); }
      else if (opts.btnId) { btn.id = opts.btnId; }
      btn.className = opts.btnClass || '';
      if (opts.btnTitle) btn.title = opts.btnTitle;
      wrap.insertBefore(btn, sel);
      sel.classList.add('asga-sortsel-hidden');

      function label() {
        var o = sel.options[sel.selectedIndex];
        btn.textContent = o ? o.text : '';
      }
      label();
      sel.addEventListener('change', label);
      // A caller that sets sel.value directly, rather than through this
      // widget's own menu, never fires a change event (the settings drawer
      // repopulates its selects with fresh server data every time it opens,
      // straight assignment, no event), so the button would silently go
      // stale. Wrapping the property is what lets every existing
      // "sel.value = x" line keep working untouched while the button still
      // follows it.
      var nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
      if (nativeValue && nativeValue.configurable) {
        Object.defineProperty(sel, 'value', {
          configurable: true,
          get: function () { return nativeValue.get.call(sel); },
          set: function (v) { nativeValue.set.call(sel, v); label(); }
        });
      }

      if (opts.fixedWidth) {
        // The button is as wide as the widest entry, measured in its own
        // font, so changing the selection never resizes it and the open
        // list can share its exact box.
        // Measured on a canvas rather than with a probe span laid out in the
        // page. The toolbar is built while CA's search row is still hidden
        // (html.asga-pre without .asga-ready keeps it display: none until the
        // first render lands), and a span inside a hidden row has no layout,
        // so the probe measured every label at 0 and the button was set to
        // its padding alone, 48px. A canvas measures text without any layout
        // at all, and the computed font is available on a hidden element.
        // Measured again once the fonts have loaded, since the first pass
        // can run before clear-sans is in and would size the box for the
        // fallback face.
        function fitWidth() {
          var ctx = document.createElement('canvas').getContext('2d');
          ctx.font = getComputedStyle(btn).font;
          var maxW = 0;
          for (var i = 0; i < sel.options.length; i++) {
            maxW = Math.max(maxW, ctx.measureText(sel.options[i].text).width);
          }
          if (!maxW) return;
          // 14px left padding plus 30px right padding, and a little slack so
          // a fractional measurement never wraps the longest label
          btn.style.width = Math.ceil(maxW + 44 + 4) + 'px';
        }
        fitWidth();
        if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitWidth);
      }

      btn.addEventListener('click', function (e) {
        e.stopPropagation(); e.preventDefault();
        if (openThemeMenu && openThemeMenu.btn === btn) { closeThemeMenu(); return; }
        closeThemeMenu();
        openThemeMenuFor(sel, btn, wrap, opts);
      });

      return { sel: sel, btn: btn };
    }

    // Only one themed menu is ever open at a time anywhere on the page: the
    // toolbar's sort menu and the drawer's four each go through this same
    // slot, so opening one closes whichever other is already up first.
    var openThemeMenu = null;
    function closeThemeMenu() {
      if (!openThemeMenu) return;
      var cur = openThemeMenu;
      openThemeMenu = null;
      cur.cleanup();
    }

    // Builds the menu's items straight from the select's own <option> and
    // <optgroup> elements, in document order, so the menu can never drift
    // out of step with whatever the select actually offers. curValue is
    // read once, at open time, and marks the matching item the way the sort
    // menu always has: the accent color alone, no tick, since a tick would
    // knock its label out of line with every other entry.
    function appendThemeItems(menu, optList, curValue) {
      for (var i = 0; i < optList.length; i++) {
        var opt = optList[i];
        if (opt.hidden) continue;
        var it = document.createElement('span');
        it.className = 'asga-refitem asga-sortmenu-item' + (opt.value === curValue ? ' asga-sortmenu-cur' : '') + (opt.disabled ? ' asga-sortmenu-off' : '');
        if (opt.disabled) it.setAttribute('aria-disabled', 'true');
        it.setAttribute('data-v', opt.value);
        if (opt.title) it.title = opt.title;
        it.textContent = opt.text;
        menu.appendChild(it);
      }
    }
    function buildThemeMenuBody(menu, sel) {
      var curValue = sel.value;
      var kids = sel.children;
      for (var i = 0; i < kids.length; i++) {
        var el = kids[i];
        if (el.tagName === 'OPTGROUP') {
          var h = document.createElement('div');
          h.className = 'asga-sortmenu-group';
          // the group header carries a mark to say where its numbers come
          // from, read off the optgroup's own data-mark attribute (see
          // sortOptionsHtml()) rather than a string test on the group name,
          // which a rename would silently break. It goes AFTER the name, not
          // before: the two marks are different widths, so leading them
          // would start the two headers on different left edges instead of
          // one.
          var mark = el.getAttribute('data-mark');
          h.textContent = el.label;
          if (mark === 'un') h.insertAdjacentHTML('beforeend', UN_MARK);
          else if (mark === 'gh') h.insertAdjacentHTML('beforeend', GH_MARK);
          menu.appendChild(h);
          appendThemeItems(menu, el.children, curValue);
        } else if (el.tagName === 'OPTION') {
          appendThemeItems(menu, [el], curValue);
        }
      }
    }

    // Positions a position:fixed menu from the trigger's live viewport box.
    // Opens downward by default; if the list is taller than the room left
    // below the button before the viewport's bottom edge, and there is more
    // room above, it opens upward instead. Either way its height is capped
    // to whatever room it actually has, so a long list (the drawer's Default
    // sort order field carries 19 entries) scrolls internally rather than
    // running off the screen.
    function positionFixedMenu(menu, btn) {
      var r = btn.getBoundingClientRect();
      var gap = 6;
      menu.style.position = 'fixed';
      menu.style.left = r.left + 'px';
      menu.style.width = r.width + 'px';
      menu.style.zIndex = '10070';   // above the drawer panel (10061) and its backdrop (10060)
      // already appended to <body> by the caller, so scrollHeight reads the
      // list's full natural height even though its own CSS caps what shows
      var natural = menu.scrollHeight;
      var vh = window.innerHeight;
      var below = vh - r.bottom - gap;
      var above = r.top - gap;
      if (natural > below && above > below) {
        menu.style.top = 'auto';
        menu.style.bottom = (vh - r.top + gap) + 'px';
        menu.style.maxHeight = Math.max(100, Math.min(natural, above)) + 'px';
      } else {
        menu.style.bottom = 'auto';
        menu.style.top = (r.bottom + gap) + 'px';
        menu.style.maxHeight = Math.max(100, Math.min(natural, below)) + 'px';
      }
    }

    function openThemeMenuFor(sel, btn, wrap, opts) {
      var menu = document.createElement('div');
      menu.className = 'asga-refmenu asga-sortmenu';
      buildThemeMenuBody(menu, sel);

      var fixed = opts.position === 'fixed';
      if (fixed) {
        document.body.appendChild(menu);
        positionFixedMenu(menu, btn);
      } else {
        wrap.insertBefore(menu, btn.nextSibling);
        // the open list wears the button's exact left edge and width
        menu.style.left = btn.offsetLeft + 'px';
        menu.style.width = btn.offsetWidth + 'px';
      }

      function pick(ev) {
        var item = ev.target.closest ? ev.target.closest('.asga-sortmenu-item') : null;
        if (!item) return;
        closeThemeMenu();
        sel.value = item.getAttribute('data-v');   // the wrapped setter above keeps the button's label in step
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      menu.addEventListener('click', pick);

      var closers = [];
      if (fixed) {
        closers.push([window, 'resize']);
        if (opts.scrollHost) closers.push([opts.scrollHost, 'scroll']);
      }
      armThemeMenu(btn, menu, closers);
    }

    // An open menu closes on a click outside it, on Escape, and on each
    // [target, event] pair given (a scroll or a resize that would leave it
    // floating away from its button); its cleanup removes it and every listener.
    function armThemeMenu(btn, menu, closers) {
      function outside(ev) {
        if (menu.contains(ev.target) || ev.target === btn) return;
        closeThemeMenu();
      }
      function onKey(ev) { if (ev.key === 'Escape') closeThemeMenu(); }
      setTimeout(function () { document.addEventListener('click', outside, true); }, 0);
      document.addEventListener('keydown', onKey, true);
      closers.forEach(function (c) { c[0].addEventListener(c[1], closeThemeMenu); });
      openThemeMenu = {
        btn: btn,
        menu: menu,
        cleanup: function () {
          menu.remove();
          document.removeEventListener('click', outside, true);
          document.removeEventListener('keydown', onKey, true);
          closers.forEach(function (c) { c[0].removeEventListener(c[1], closeThemeMenu); });
        }
      };
    }

    // ---- drawer shell: a right-edge slide-in panel with a backdrop, a
    // sticky header (title + close), a scrollable body, Escape to close,
    // backdrop click to close, focus into the panel on open and back to the
    // opener on close, and a body.asga-drawer-open scroll lock. The About
    // panel and the Settings panel are both built from this, so all of that
    // is written, and fixed, exactly once. Only one drawer is ever open at a
    // time: opening one closes whichever other one is already open first. ----
    var openDrawerNow = null;   // the drawer object currently open, or null
    // A themed select's own menu (see themeSelect() above) also closes on
    // Escape, and its keydown listener sits on the same document node this
    // one does, so without this check one Escape press would close both at
    // once. The first press instead only closes the open menu; a second
    // press is what closes the drawer behind it.
    function drawerEscHandler(ev) {
      if (ev.key !== 'Escape') return;
      if (openThemeMenu) { closeThemeMenu(); return; }
      // a dialog over the drawer takes Escape itself
      if (document.querySelector('.asga-modal-ov')) return;
      if (openDrawerNow && openDrawerNow.onBack && openDrawerNow.onBack()) return;
      closeDrawer(openDrawerNow);
    }

    // headerAction is optional and only the About panel passes one (see
    // ensureAboutPanel): { icon, title, onClick } for a button that sits left
    // of Close. The About panel now carries two of these, a check-for-updates
    // action and the report-an-issue action it always had, so this also
    // accepts an ARRAY of that same shape and builds one button per entry, in
    // order, each to the left of the one after it and all of them left of
    // Close. A single object is still accepted, since that is what every
    // other caller passes. An argument rather than a second method keeps
    // every drawer built through this one call; Settings passes nothing, so
    // its header keeps the single close button it always had.
    function makeDrawer(id, titleText, headerAction) {
      var d = {};
      var backdrop = document.createElement('div');
      backdrop.className = 'asga-drawer-backdrop';
      backdrop.addEventListener('click', function () { closeDrawer(d); });

      var panel = document.createElement('div');
      panel.id = id;
      panel.className = 'asga-drawer-panel';
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('aria-modal', 'true');
      var titleId = id + '-title';
      panel.setAttribute('aria-labelledby', titleId);

      var header = document.createElement('div');
      header.className = 'asga-drawer-header';
      var title = document.createElement('h2');
      title.id = titleId;
      title.className = 'asga-drawer-title';
      title.textContent = titleText;

      // Close (and whatever header actions come before it) sit in their own
      // cluster rather than as direct children of the header, so the header
      // always has exactly two flex children (title, cluster). That keeps
      // the header's own justify-content:space-between doing the same job it
      // always did, title flush left and the cluster flush right, instead of
      // centering a third top-level child in the gap between title and Close.
      var actions = document.createElement('div');
      actions.className = 'asga-drawer-actions';
      if (headerAction) {
        var headerActions = Array.isArray(headerAction) ? headerAction : [headerAction];
        for (var hi = 0; hi < headerActions.length; hi++) {
          var entry = headerActions[hi];
          var actionBtn = document.createElement('button');
          actionBtn.type = 'button';
          actionBtn.className = 'asga-drawer-action';
          if (entry.id) actionBtn.id = entry.id;
          actionBtn.title = entry.title;
          actionBtn.setAttribute('aria-label', entry.title);
          actionBtn.innerHTML = entry.icon;
          actionBtn.addEventListener('click', entry.onClick);
          actions.appendChild(actionBtn);
        }
      }
      var closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'asga-drawer-close';
      closeBtn.title = 'Close';
      closeBtn.setAttribute('aria-label', 'Close');
      closeBtn.textContent = '✕';
      closeBtn.addEventListener('click', function () { if (d.onBack && d.onBack()) return; closeDrawer(d); });
      actions.appendChild(closeBtn);
      header.appendChild(title);
      header.appendChild(actions);

      var body = document.createElement('div');
      body.className = 'asga-drawer-body';

      panel.appendChild(header);
      panel.appendChild(body);
      document.body.appendChild(backdrop);
      document.body.appendChild(panel);

      d.backdrop = backdrop; d.panel = panel; d.body = body; d.closeBtn = closeBtn; d.opener = null;
      return d;
    }
    function openDrawer(d, opener) {
      // only one drawer at a time: close whatever else is open first, so the
      // two never fight over the Escape handler or the scroll lock
      if (openDrawerNow && openDrawerNow !== d && !closeDrawer(openDrawerNow)) return;
      d.opener = opener || null;
      openDrawerNow = d;
      document.body.classList.add('asga-drawer-open');
      d.backdrop.classList.add('asga-open');
      d.panel.classList.add('asga-open');
      document.addEventListener('keydown', drawerEscHandler, true);
      // preventScroll: the button that opened this can sit far down the
      // sticky toolbar, and a plain focus() would otherwise scroll the page
      // back to it
      try { d.closeBtn.focus({ preventScroll: true }); } catch (e) { d.closeBtn.focus(); }
    }
    // Returns false when it stayed open: Settings with changes not yet
    // applied asks first whether to save them (force skips the question).
    function closeDrawer(d, force) {
      if (!d) return true;
      if (settingsPanel && d === settingsPanel) {
        if (!force && settingsDirty()) { askSaveSettings(); return false; }
        // anything previewed but not applied goes back to what is saved
        ctRevertLook();
      }
      // a fixed-position themed menu is appended to <body>, outside the
      // panel, so it would otherwise be left floating on screen with its
      // trigger already gone
      closeThemeMenu();
      if (d.resetView) d.resetView();
      d.backdrop.classList.remove('asga-open');
      d.panel.classList.remove('asga-open');
      document.body.classList.remove('asga-drawer-open');
      document.removeEventListener('keydown', drawerEscHandler, true);
      if (openDrawerNow === d) openDrawerNow = null;
      if (d.opener) try { d.opener.focus({ preventScroll: true }); } catch (e) { d.opener.focus(); }
      return true;
    }
    // what the settings form holds now, as one string, to compare with what
    // it held when it was last filled from the server
    function settingsSnap() {
      var els = settingsPanel.els;
      return [els.service.value, els.notif.value, els.scanDays.value, els.sort.value, els.cols.value,
        els.cardStyle.value, els.cardCorner.value, els.accentMode.value,
        els.accentMode.value === 'custom' ? els.accentColor.value.toLowerCase() : '',
        els.hideXc.value, els.hideLang.value, els.hideLang.mode, els.motion.value, els.names.value, els.logos.value, els.buttons.value, els.menu.value, els.tsize.value, els.dataDir.value, els.token.value].join('\u0001');
    }
    function settingsDirty() {
      return settingsPanel.base != null && settingsSnap() !== settingsPanel.base;
    }
    function askSaveSettings() {
      attentionModal('You changed settings without applying them.\n\nSave them before closing?', function () {
        applySettingsPanel(function () { closeDrawer(settingsPanel, true); });
      }, { title: 'Unsaved Settings', ok: 'Save', cancel: 'Don\u2019t Save', onCancel: function () { closeDrawer(settingsPanel, true); } });
    }

    // ---- About / Help panel: what the plugin is, its last few changelog
    // entries, and when it was last updated. Built once, the first time the
    // help button is clicked, and reused after that (unlike the attention
    // modal or the lightbox, which are thrown away on close), so opening it a
    // second time never rebuilds the DOM or refires the network request. ----
    var aboutData = null;    // about.php's answer, or the string 'error' after a failed fetch; null means "not fetched yet"
    var aboutPanel = null;   // the About and help section in the settings drawer (buildAboutView)
    var updateInfo = null;   // latest.php's answer, set once checkForUpdate()'s fetch lands; null means "not answered yet"
    // The sentence runUpdateCheck leaves behind ("Checking...", "You are
    // running the latest version...", a failure). The header button that
    // starts a check has nothing of its own to say once the check is done,
    // so this is where the result lives until the next repaint prints it.
    var checkStatusText = '';

    // Confirms before leaving the page: reuses attentionModal, this plugin's
    // own confirm dialog, rather than a second one. Confirming opens the
    // issue chooser in a new tab (openExt); canceling closes the confirm and
    // does nothing else.
    function reportIssue() {
      attentionModal(
        'Reporting an issue opens this plugin\'s GitHub page in a new tab.\n\n' +
        'You will need a GitHub account, and the issue form opens with the repository\'s own template already selected.',
        function () { openExt(ISSUE_URL); },
        { title: 'Report an Issue', ok: 'Open GitHub' }
      );
    }

    // About and help is a second view of the settings drawer, opened from
    // the header's info button so the settings view never grows a scroll
    // bar. The view swaps in place (title, body, footer); Close and Escape
    // step back to the settings, and closing the drawer resets it.
    function buildAboutView(d) {
      var view = document.createElement('div');
      view.className = 'asga-about-view asga-settings-help';
      var acts = document.createElement('div');
      acts.className = 'asga-settings-help-acts';
      var mk = function (id, icon, label, fn) {
        var b = document.createElement('button');
        b.type = 'button';
        if (id) b.id = id;
        b.className = 'asga-settings-refreshbtn asga-settings-helpbtn';
        b.innerHTML = icon;
        b.appendChild(document.createTextNode(label));
        b.addEventListener('click', fn);
        acts.appendChild(b);
      };
      mk('asga-about-checkbtn', UPDATE_CHECK_ICON, 'Check for Updates', runUpdateCheck);
      mk('', ISSUE_ICON, 'Report an Issue', reportIssue);
      view.appendChild(acts);
      var body = document.createElement('div');
      body.className = 'asga-about-body';
      view.appendChild(body);
      d.body.parentNode.insertBefore(view, d.body.nextSibling);
      aboutPanel = { body: body, el: view };
      var title = d.panel.querySelector('.asga-drawer-title');
      var mainTitle = title.textContent;
      d.showAbout = function () {
        closeThemeMenu();
        d.panel.classList.add('asga-about-on');
        title.textContent = 'About and Help';
        d.closeBtn.title = 'Back to Settings';
        d.closeBtn.setAttribute('aria-label', 'Back to Settings');
        view.scrollTop = 0;
        openAboutPanel();
        try { d.closeBtn.focus({ preventScroll: true }); } catch (e) { d.closeBtn.focus(); }
      };
      d.resetView = function () {
        if (!d.panel.classList.contains('asga-about-on')) return false;
        d.panel.classList.remove('asga-about-on');
        title.textContent = mainTitle;
        d.closeBtn.title = 'Close';
        d.closeBtn.setAttribute('aria-label', 'Close');
        return true;
      };
      d.onBack = function () {
        if (!d.resetView()) return false;
        var ab = document.getElementById('asga-about-btn');
        if (ab) try { ab.focus({ preventScroll: true }); } catch (e) { ab.focus(); }
        return true;
      };
    }

    // one heading plus a run of plain paragraphs, built from our own copy
    // rather than anything the endpoint returns
    function appendAboutSection(body, heading, paragraphs) {
      var sec = document.createElement('div');
      sec.className = 'asga-about-section';
      var h = document.createElement('h3');
      h.className = 'asga-about-heading';
      h.textContent = heading;
      sec.appendChild(h);
      paragraphs.forEach(function (t) {
        var p = document.createElement('p');
        p.textContent = t;
        sec.appendChild(p);
      });
      body.appendChild(sec);
    }

    // Repaints the panel body from aboutData: once with nothing yet (the
    // loading line), and again once the fetch settles, success or failure.
    // The two explainer sections are our own copy and always render; only the
    // version line and the changelog depend on the endpoint actually answering,
    // and the changelog falls back to a plain line rather than staying blank
    // or throwing when it can't be read.
    function renderAboutBody() {
      var body = aboutPanel.body;
      while (body.firstChild) body.removeChild(body.firstChild);

      if (aboutData === null) {
        var loading = document.createElement('p');
        loading.className = 'asga-about-muted';
        loading.textContent = 'Loading...';
        body.appendChild(loading);
        return;
      }
      var data = (aboutData && aboutData !== 'error') ? aboutData : null;

      if (data && data.version) {
        var verLine = document.createElement('p');
        verLine.className = 'asga-about-version';
        var txt = 'Version ' + data.version;
        if (data.updatedAt) txt += ' (updated ' + new Date(data.updatedAt * 1000).toLocaleDateString() + ')';
        verLine.textContent = txt;
        body.appendChild(verLine);
      }

      // A second, separately colored line only when checkForUpdate() has
      // actually found something newer than what is installed; updateInfo
      // stays null until that fetch lands and stays an object with
      // updateAvailable: false once it lands clean but current, so both of
      // those read as "say nothing" here, the same way the toolbar glyph
      // stays hidden for them.
      if (updateInfo && updateInfo.updateAvailable && updateInfo.latest) {
        var upLine = document.createElement('p');
        upLine.className = 'asga-about-update';
        upLine.textContent = 'Version ' + updateInfo.latest + ' is available. Update it from the Plugins page.';
        body.appendChild(upLine);
      }

      // Whatever the header's check button last had to say ("Checking...",
      // an up-to-date confirmation, a failure) reads as a third line under
      // the two above, in the same rhythm, rather than living beside a
      // button that no longer exists in the body.
      if (checkStatusText) {
        var st = document.createElement('p');
        st.className = 'asga-about-checkstatus';
        st.textContent = checkStatusText;
        body.appendChild(st);
      }

      appendAboutSection(body, 'What This Does', [
        'It replaces Community Applications\' own grid with its own: every app in the catalog, sorted and paged right on the page instead of round-tripping to the server.',
        'It adds GitHub star counts to app tiles, and sort orders (trending, most starred, recently updated) the stock store does not have.',
        'The Modern View toggle in the toolbar turns this off and hands the page straight back to Community Applications.'
      ]);

      appendAboutSection(body, 'Acknowledgement', [
        'Thank you to Squid, who created Community Applications in 2015. It has served the Unraid community for over a decade, and this plugin is meant as a contribution to his work, not a replacement for it.'
      ]);

      appendAboutSection(body, 'Why Some Sorts Can Be Empty', [
        'GitHub restricted its stargazers listing endpoints in July 2026, so dated star data can no longer be fetched from GitHub at all. The plugin records its own daily star snapshot instead, so the "past year" windows count from when the plugin was installed until a full year of history exists.'
      ]);

      var whatsNew = document.createElement('div');
      whatsNew.className = 'asga-about-section';
      var wnHead = document.createElement('h3');
      wnHead.className = 'asga-about-heading';
      wnHead.textContent = 'What\'s New';
      whatsNew.appendChild(wnHead);
      if (data && data.entries && data.entries.length) {
        data.entries.slice(0, 1).forEach(function (entry) {
          var ver = document.createElement('div');
          ver.className = 'asga-about-entry-version';
          ver.textContent = entry.version;
          whatsNew.appendChild(ver);
          var ul = document.createElement('ul');
          ul.className = 'asga-about-entry-list';
          (entry.bullets || []).forEach(function (b) {
            var li = document.createElement('li');
            li.textContent = b;
            ul.appendChild(li);
          });
          whatsNew.appendChild(ul);
        });
      } else {
        var none = document.createElement('p');
        none.className = 'asga-about-muted';
        none.textContent = 'The changelog could not be read.';
        whatsNew.appendChild(none);
      }
      body.appendChild(whatsNew);

      if (data && data.support) {
        var link = document.createElement('a');
        link.className = 'asga-about-link';
        link.href = data.support;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.textContent = 'Support and Source';
        body.appendChild(link);
      }
    }

    function openAboutPanel() {
      if (!aboutPanel) return;
      renderAboutBody();
      // fetched once per page load and cached in aboutData; reopening just
      // repaints from the cache instead of asking about.php again
      if (aboutData === null) {
        fetch(PREFIX + 'about.php?_=' + Date.now())
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (j) { aboutData = j || 'error'; renderAboutBody(); })
          .catch(function () { aboutData = 'error'; renderAboutBody(); });
      }
    }

    // ---- Settings panel: the same fields as the Unraid settings page
    // (Settings, Utilities, Unraid Modern App Store), read and written
    // through the shared settings.php endpoint the settings page itself
    // uses, so the two are true mirrors of one another rather than two
    // copies of the same config. This panel never touches the config file
    // directly, and it re-reads settings.php every time it OPENS rather than
    // caching them like the About panel does, since the settings page may
    // have changed them in another tab. ----
    var settingsPanel = null;   // the drawer object, plus .els (the form controls), built lazily by ensureSettingsPanel()

    // one label above one full-width control, appended to body; returns the control
    function addSettingsField(body, id, labelText, control) {
      var field = document.createElement('div');
      field.className = 'asga-settings-field';
      var label = document.createElement('label');
      label.className = 'asga-settings-label';
      label.setAttribute('for', id);
      label.textContent = labelText;
      control.id = id;
      field.appendChild(label);
      field.appendChild(control);
      body.appendChild(field);
      return control;
    }
    function addSettingsSelect(body, id, labelText, options) {
      var sel = document.createElement('select');
      sel.className = 'asga-settings-select';
      options.forEach(function (o) {
        var opt = document.createElement('option');
        opt.value = o.v; opt.textContent = o.label;
        sel.appendChild(opt);
      });
      return addSettingsField(body, id, labelText, sel);
    }

    // "Language Filter": a switch, like Incompatible Apps Filter, and
    // under it a dropdown of languages that shows only while the switch is
    // on. The dropdown is the drawer's own select button and the sort
    // control's own menu, so it looks like every other select here; the one
    // difference is that a pick toggles that language and leaves the list
    // open, since several can be chosen. The list of languages comes from the
    // settings endpoint (gas_languages in config.php), so it is filled when
    // the form is. The value is the chosen codes as a comma list, the shape
    // the cfg stores, and '' whenever the switch is off.
    function addLanguageFilter(body) {
      var sw = addSettingsSwitch(body, 'asga-set-hidelang', 'Language Filter', 'yes', 'no',
        'Hides apps by the language their name and description are written in, from every list except Installed Apps. Exclude hides the languages you pick; Include shows only them. The Unraid language packs always show.');
      var row = document.createElement('div');
      row.className = 'asga-settings-row asga-settings-langfield';
      body.appendChild(row);
      var modeSel = addSettingsSelect(row, 'asga-set-langmode', 'Filter', [
        { v: 'hide', label: 'Exclude' }, { v: 'only', label: 'Include' }
      ]);
      var field = document.createElement('div');
      field.className = 'asga-settings-field';
      var flab = document.createElement('label');
      flab.className = 'asga-settings-label';
      flab.setAttribute('for', 'asga-set-langs');
      flab.textContent = 'Languages';
      field.appendChild(flab);
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'asga-set-langs';
      btn.className = 'asga-settings-selectbtn';
      btn.setAttribute('aria-haspopup', 'listbox');
      field.appendChild(btn);
      row.appendChild(field);
      var names = {}, picked = [];
      function ordered() {
        return Object.keys(names).filter(function (c) { return picked.indexOf(c) !== -1; });
      }
      function paint() {
        var t = ordered();
        btn.textContent = !t.length ? 'Choose Languages'
          : t.length <= 3 ? t.map(function (c) { return names[c]; }).join(', ')
          : t.length + ' languages';
        btn.classList.toggle('asga-settings-placeholder', !t.length);
        row.hidden = sw.value !== 'yes';
      }
      function openMenu() {
        closeThemeMenu();
        var menu = document.createElement('div');
        menu.className = 'asga-refmenu asga-sortmenu asga-langmenu';
        menu.setAttribute('role', 'listbox');
        menu.setAttribute('aria-multiselectable', 'true');
        Object.keys(names).forEach(function (code) {
          var it = document.createElement('span');
          var on = picked.indexOf(code) !== -1;
          it.className = 'asga-refitem asga-sortmenu-item' + (on ? ' asga-sortmenu-cur' : '');
          it.setAttribute('role', 'option');
          it.setAttribute('aria-selected', on ? 'true' : 'false');
          it.setAttribute('data-v', code);
          it.textContent = names[code];
          menu.appendChild(it);
        });
        document.body.appendChild(menu);
        positionFixedMenu(menu, btn);
        // 24 entries would run the full height of the window: the list shows
        // about nine at a time and scrolls inside itself
        menu.style.maxHeight = Math.min(parseFloat(menu.style.maxHeight) || 320, 320) + 'px';
        menu.addEventListener('click', function (ev) {
          var it = ev.target.closest ? ev.target.closest('.asga-sortmenu-item') : null;
          if (!it) return;
          var code = it.getAttribute('data-v');
          var i = picked.indexOf(code);
          if (i === -1) picked.push(code); else picked.splice(i, 1);
          var on = i === -1;
          it.classList.toggle('asga-sortmenu-cur', on);
          it.setAttribute('aria-selected', on ? 'true' : 'false');
          paint();
        });
        armThemeMenu(btn, menu, [[body, 'scroll'], [window, 'resize']]);
      }
      btn.addEventListener('click', function (e) {
        e.stopPropagation(); e.preventDefault();
        if (openThemeMenu && openThemeMenu.btn === btn) { closeThemeMenu(); return; }
        openMenu();
      });
      // On opens the list straight away when nothing is chosen yet, so the
      // switch never sits on with nothing to hide. Off clears the choice.
      sw.addEventListener('change', function () {
        if (sw.value !== 'yes') { picked = []; closeThemeMenu(); }
        paint();
        if (sw.value === 'yes' && !picked.length) openMenu();
      });
      paint();
      return {
        get value() { return sw.value === 'yes' ? ordered().join(',') : ''; },
        get mode() { return modeSel.value; },
        modeSel: modeSel,
        fill: function (langs, on, mode) {
          names = langs || {};
          picked = (on || []).filter(function (c) { return names[c]; });
          sw.value = picked.length ? 'yes' : 'no';
          modeSel.value = mode === 'only' ? 'only' : 'hide';
          paint();
        }
      };
    }
    // A one-line on/off switch. A hidden two-option <select> stays the state
    // holder, so "els.x.value" reads and writes the same as the other fields;
    // its value setter is wrapped so a straight assignment moves the switch.
    // Clicking the label shows what the setting does, the way Unraid's own
    // settings pages do; only the switch itself turns it on or off.
    function addSettingsSwitch(body, id, labelText, onV, offV, helpText) {
      var field = document.createElement('div');
      field.className = 'asga-settings-switchrow';
      var label = document.createElement('span');
      label.className = 'asga-settings-switchlabel';
      label.id = id + '-label';
      label.textContent = labelText;
      var sel = document.createElement('select');
      sel.className = 'asga-switch-state';
      sel.hidden = true;
      [onV, offV].forEach(function (v) {
        var o = document.createElement('option');
        o.value = v; o.textContent = v;
        sel.appendChild(o);
      });
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.id = id;
      btn.className = 'asga-switch';
      btn.setAttribute('role', 'switch');
      btn.setAttribute('aria-labelledby', label.id);
      var paint = function () { btn.setAttribute('aria-checked', sel.value === onV ? 'true' : 'false'); };
      var nativeValue = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
      Object.defineProperty(sel, 'value', {
        configurable: true,
        get: function () { return nativeValue.get.call(sel); },
        set: function (v) { nativeValue.set.call(sel, v); paint(); }
      });
      btn.addEventListener('click', function () {
        sel.value = sel.value === onV ? offV : onV;
        sel.dispatchEvent(new Event('change'));
      });
      paint();
      field.appendChild(label);
      field.appendChild(btn);
      field.appendChild(sel);
      body.appendChild(field);
      if (helpText) {
        var help = document.createElement('p');
        help.className = 'asga-settings-help-text';
        help.id = id + '-help';
        help.hidden = true;
        help.textContent = helpText;
        body.appendChild(help);
        label.classList.add('asga-settings-haslabelhelp');
        label.setAttribute('role', 'button');
        label.setAttribute('tabindex', '0');
        label.setAttribute('aria-expanded', 'false');
        label.setAttribute('aria-controls', help.id);
        btn.setAttribute('aria-describedby', help.id);
        var flip = function () {
          help.hidden = !help.hidden;
          label.setAttribute('aria-expanded', help.hidden ? 'false' : 'true');
        };
        label.addEventListener('click', flip);
        label.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); flip(); } });
      }
      return sel;
    }

    function setSettingsStatus(text) {
      var el = document.getElementById('asga-set-status');
      if (el) el.textContent = text || '';
    }

    function ensureSettingsPanel() {
      if (settingsPanel) return settingsPanel;
      // the header's arrow-out button leaves for the plugin's own page in
      // Unraid's Settings (the same page the toolbar gear links to)
      var d = makeDrawer('asga-settings-panel', 'Unraid Modern App Store Settings', [{
        id: 'asga-about-btn', icon: INFO_ICON, title: 'About and Help',
        onClick: function () { if (d.showAbout) d.showAbout(); }
      }, {
        icon: OPEN_PAGE_ICON, title: 'Open in Unraid Settings',
        onClick: function () { if (closeDrawer(settingsPanel)) location.href = '/Settings/ModernAppStore'; }
      }]);
      var body = d.body;
      var els = {};

      // Every select in this drawer gets the same themed button the toolbar's
      // sort control uses (see themeSelect() above): a native <select>'s open
      // list is browser chrome no CSS can reach, and it read as a jarring,
      // unthemed system menu next to every other control here. Full width
      // rather than the toolbar's fixed-to-the-widest-label sizing, since
      // every other control in this form is full width too, and 'fixed'
      // positioning rather than 'absolute', since this panel's body scrolls
      // (overflow-y:auto) and would otherwise clip the open list. The id
      // already carries the <label for> written by addSettingsField(), so it
      // moves onto the button instead of a fixed one being set here.
      function themeSettingsSelect(sel) {
        themeSelect(sel, {
          moveIdToButton: true,
          btnClass: 'asga-settings-selectbtn',
          position: 'fixed',
          scrollHost: body
        });
      }

      // Laid out to fit without scrolling: on/off settings are one-line
      // switches, short selects share a row, and Apply sits in a footer
      // pinned below the scrolling body.
      function addSection(title) {
        var h = document.createElement('div');
        h.className = 'asga-settings-section';
        h.textContent = title;
        body.appendChild(h);
      }
      function addRow() {
        var r = document.createElement('div');
        r.className = 'asga-settings-row';
        body.appendChild(r);
        return r;
      }

      addSection('General');
      els.service = addSettingsSwitch(body, 'asga-set-service', 'Enable Unraid Modern App Store', 'enabled', 'disabled',
        'Turns the modern grid on or off. Off hands the Apps page back to Community Applications\u2019 own view.');
      els.notif = addSettingsSwitch(body, 'asga-set-notif', 'Enable Notifications', 'enabled', 'disabled',
        'Posts a note to Unraid\u2019s notification area when no GitHub token is set, once when the plugin starts.');
      els.hideXc = addSettingsSwitch(body, 'asga-set-hidexc', 'Incompatible Apps Filter', 'yes', 'no',
        'Hides apps Community Applications marks as not compatible with this Unraid version, from every list except Installed Apps.');
      els.hideLang = addLanguageFilter(body);
      themeSettingsSelect(els.hideLang.modeSel);

      // token: a password input that never carries the saved secret (the
      // endpoint never returns it either), plus a clear-token control that
      // only shows once a token is actually on file
      var tokInput = document.createElement('input');
      tokInput.type = 'password';
      tokInput.autocomplete = 'new-password';
      tokInput.className = 'asga-settings-input';
      addSettingsField(body, 'asga-set-token', 'GitHub Personal Access Token', tokInput);
      var clearWrap = document.createElement('div');
      clearWrap.className = 'asga-settings-clearwrap';
      clearWrap.style.display = 'none';
      var clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'asga-settings-clearbtn';
      clearBtn.textContent = 'Clear Saved Token';
      clearBtn.addEventListener('click', clearSettingsToken);
      clearWrap.appendChild(clearBtn);
      tokInput.parentNode.appendChild(clearWrap);
      els.token = tokInput; els.clearWrap = clearWrap;

      var row1 = addRow();
      els.scanDays = addSettingsSelect(row1, 'asga-set-scandays', 'Trending Refresh', [
        { v: '6h', label: '6 Hours' }, { v: '12h', label: '12 Hours' },
        { v: '1', label: '1 Day' }, { v: '2', label: '2 Days' },
        { v: '3', label: '3 Days' }, { v: '7', label: '1 Week' },
        { v: 'off', label: 'Off' }
      ]);
      themeSettingsSelect(els.scanDays);
      // built FROM SORT_OPTS via the same helper the toolbar's own sort
      // select uses, so this list is exactly the grid's own sort menu and
      // cannot drift out of step with it
      var sortSel = document.createElement('select');
      sortSel.className = 'asga-settings-select';
      sortSel.innerHTML = sortOptionsHtml();
      els.sort = addSettingsField(row1, 'asga-set-sort', 'Default Sort', sortSel);
      themeSettingsSelect(els.sort);

      var dataDirInput = document.createElement('input');
      dataDirInput.type = 'text';
      dataDirInput.className = 'asga-settings-input';
      els.dataDir = addSettingsField(body, 'asga-set-datadir', 'Database Directory', dataDirInput);

      addSection('Cards');
      // The design and its accent share a row, since they are picked together;
      // where the status label sits goes beside Cards per Row.
      var rowT = addRow();
      els.cardStyle = addSettingsSelect(rowT, 'asga-set-cardtheme', 'Card Theme', CT_STYLES.map(function (t) { return { v: t[0], label: t[1] }; }));
      themeSettingsSelect(els.cardStyle);

      var row2 = addRow();
      // Two to MAX_COLS: more per row means smaller cards. fitColumns() hides
      // the counts this window is too narrow for, so a wide monitor offers more.
      var colsOpts = [];
      for (var ci = 2; ci <= MAX_COLS; ci++) colsOpts.push({ v: String(ci), label: String(ci) });
      els.cols = addSettingsSelect(row2, 'asga-set-cols', 'Cards per Row', colsOpts);
      themeSettingsSelect(els.cols);
      fitColumns(); // hide the counts this window cannot show, before the saved settings arrive
      // accent: the select, and the color well beside it when Custom
      els.accentMode = addSettingsSelect(rowT, 'asga-set-accentmode', 'Theme Accent', CT_ACCENTS.map(function (c) { return { v: c[0], label: c[1] }; }));
      var accentPair = document.createElement('div');
      accentPair.className = 'asga-settings-pair';
      var accentBox = document.createElement('span');
      els.accentMode.parentNode.appendChild(accentPair);
      accentBox.appendChild(els.accentMode);
      accentPair.appendChild(accentBox);
      themeSettingsSelect(els.accentMode);
      var colorRow = document.createElement('span');
      colorRow.className = 'asga-settings-colorrow';
      colorRow.hidden = true;
      var colorIn = document.createElement('input');
      colorIn.type = 'color';
      colorIn.id = 'asga-set-accentcolor';
      colorIn.className = 'asga-settings-color';
      colorIn.value = '#ff8c2f';
      colorIn.setAttribute('aria-label', 'Custom card accent color');
      colorRow.appendChild(colorIn);
      accentPair.appendChild(colorRow);
      els.accentColor = colorIn; els.colorRow = colorRow;
      els.cardCorner = addSettingsSelect(row2, 'asga-set-cardcorner', 'Status Label', CT_LABELS.map(function (c) { return { v: c[0], label: c[1] }; }));
      themeSettingsSelect(els.cardCorner);

      var row3 = addRow();
      els.names = addSettingsSelect(row3, 'asga-set-names', 'App Name Case', [
        { v: 'theme', label: 'Default' }, { v: 'author', label: 'Original' },
        { v: 'upper', label: 'ALL CAPS' }, { v: 'title', label: 'Title Case' }, { v: 'lower', label: 'lowercase' }
      ]);
      themeSettingsSelect(els.names);
      els.tsize = addSettingsSelect(row3, 'asga-set-tsize', 'App Name Size', CT_TSIZES.map(function (k) {
        return { v: k, label: k === 'md' ? 'Default' : k + ' px' };
      }));
      themeSettingsSelect(els.tsize);
      ctTsizeSel = els.tsize;
      var row4 = addRow();
      els.logos = addSettingsSelect(row4, 'asga-set-logos', 'App Logos', [
        { v: 'theme', label: 'Theme' }, { v: 'framed', label: 'Theme V2' }, { v: 'plain', label: 'Original' }
      ]);
      themeSettingsSelect(els.logos);
      els.buttons = addSettingsSelect(row4, 'asga-set-buttons', 'Button Style', [
        { v: 'tint', label: 'Tinted' }, { v: 'solid', label: 'Solid' }
      ]);
      var buttonsField = els.buttons.closest('.asga-settings-field');
      var logosField = els.logos.closest('.asga-settings-field');
      themeSettingsSelect(els.buttons);
      // Only the settings and choices that change something on this design.
      // Classic's own place for the label is beside the app name, a medal's
      // is its shaded corner.
      els.forDesign = function () {
        var st = els.cardStyle.value, cl = st === 'classic', medal = ctHasCorner(st);
        els.cardCorner.options[0].text = cl ? 'Inline Badge' : medal ? 'Shaded Corner' : 'Default';
        els.cardCorner.value = els.cardCorner.value; // the button repaints its text on a set
        ctOneOf(els.cardCorner, '', 'a', medal);
        ctOneOf(els.names, 'theme', CT_CAPS.test(st) ? 'author' : 'upper', false);
        ctOneOf(els.names, 'theme', CT_CAPS.test(st) ? 'upper' : 'author', true);
        buttonsField.hidden = !cl;
        logosField.hidden = cl;
        els.motion.parentNode.hidden = CT_STILL.test(st);
        if (CT_STILL.test(st)) document.getElementById('asga-set-motion-help').hidden = true;
      };
      els.menu = addSettingsSwitch(body, 'asga-set-menu', 'Side Menu Styling', 'theme', 'off',
        'Styles the left menu to match the card theme: its colors, and how the page you are on is marked. Off keeps the menu\u2019s plain look.');
      els.motion = addSettingsSwitch(body, 'asga-set-motion', 'Card Animations', 'on', 'off',
        'The card themes\u2019 hover effects: the lift, the medal spin, the shine and the moving invaders. Off keeps every card still.');
      buildAboutView(d);

      // Live preview: the grid behind the drawer follows every change, and
      // Apply saves it; closing with changes asks first (askSaveSettings).
      // SpaceinvaderOne green is that theme's color, so only its themes offer it
      els.siAccent = function () {
        var si = /^S[12]$/.test(els.cardStyle.value);
        var g = els.accentMode.querySelector('option[value="3fdc3f"]');
        if (g) g.hidden = !si;
        if (!si && els.accentMode.value === '3fdc3f') { els.accentMode.value = 'system'; els.accentMode.dispatchEvent(new Event('change')); }
      };
      els.cardStyle.addEventListener('change', function () {
        els.siAccent();
        els.forDesign();
        if (/^S[12]$/.test(els.cardStyle.value)) ctSiNote();
      });
      var preview = function () {
        colorRow.hidden = els.accentMode.value !== 'custom';
        colorIn.title = colorIn.value;
        var look = ctReadLook(els);
        ctSetLook(look.theme, look.accent);
        ctSetMotion(look.motion);
        ctSetNames(look.names);
        ctSetLogos(look.logos);
        ctSetButtons(look.buttons);
        ctSetTitleSize(look.tsize);
        menuStyle = ctMenuOr(els.menu.value);
        ctMarkMenu();
      };
      els.cardStyle.addEventListener('change', preview);
      els.cardCorner.addEventListener('change', els.forDesign);
      els.names.addEventListener('change', els.forDesign);
      els.cardCorner.addEventListener('change', preview);
      els.motion.addEventListener('change', preview);
      els.names.addEventListener('change', preview);
      els.logos.addEventListener('change', preview);
      els.buttons.addEventListener('change', preview);
      els.menu.addEventListener('change', preview);
      els.tsize.addEventListener('change', preview);
      els.cols.addEventListener('change', function () {
        cardsPerRow = colsOr(els.cols.value, cardsPerRow);
        fitColumns();
        fitTitles();
      });
      els.accentMode.addEventListener('change', function () {
        // Custom starts from the color last shown, so a preset can be fine-tuned
        var m = els.accentMode.value;
        if (m !== 'custom' && m !== 'system') colorIn.value = '#' + m;
        preview();
      });
      colorIn.addEventListener('input', preview);

      var foot = document.createElement('div');
      foot.className = 'asga-settings-foot';
      var actions = document.createElement('div');
      actions.className = 'asga-settings-actions';
      var applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'asga-settings-apply';
      applyBtn.textContent = 'Apply';
      applyBtn.addEventListener('click', function () { applySettingsPanel(function () { closeDrawer(settingsPanel, true); }); });
      var refreshBtn = document.createElement('button');
      refreshBtn.type = 'button';
      refreshBtn.className = 'asga-settings-refreshbtn';
      refreshBtn.textContent = 'Refresh Now';
      refreshBtn.addEventListener('click', refreshFromSettingsPanel);
      actions.appendChild(refreshBtn);
      actions.appendChild(applyBtn);
      var status = document.createElement('div');
      status.id = 'asga-set-status';
      status.className = 'asga-settings-status';
      status.setAttribute('role', 'status');
      actions.appendChild(status);
      foot.appendChild(actions);
      d.panel.appendChild(foot);

      d.els = els;
      d.form = body;
      d.applyBtn = applyBtn;
      settingsPanel = d;
      settingsLock(true);
      return settingsPanel;
    }

    // fills the form from settings.php's own response shape; called after
    // every GET (panel open) and every successful POST (apply / clear token),
    // so the form always shows exactly what is now on disk
    function fillSettingsForm(j) {
      settingsJ = j;
      var els = settingsPanel.els;
      els.service.value = (j.service === 'disabled') ? 'disabled' : 'enabled';
      els.notif.value = (j.notifications === 'disabled') ? 'disabled' : 'enabled';
      els.scanDays.value = j.scanDays || '1';
      // same validity test optFor() backs the saved-sort read with, so a
      // value this select doesn't recognize leaves the field as it was
      // rather than selecting nothing
      if (j.defaultSort && optFor(j.defaultSort).v === j.defaultSort) els.sort.value = j.defaultSort;
      els.cols.value = j.cardsPerRow ? String(j.cardsPerRow) : '5';
      fitColumns(); // labels the counts this window cannot show
      var lookAccent = ctAccentOr(j.cardAccent);
      var split = ctSplit(ctThemeOr(j.cardTheme));
      els.cardStyle.value = split[0];
      els.cardCorner.value = split[1];
      els.accentMode.value = ctAccentMode(lookAccent);
      if (lookAccent !== 'system') els.accentColor.value = '#' + lookAccent;
      els.colorRow.hidden = els.accentMode.value !== 'custom';
      if (els.siAccent) els.siAccent();
      savedTheme = ctThemeOr(j.cardTheme); savedAccent = lookAccent;
      els.hideXc.value = j.hideIncompatible ? 'yes' : 'no';
      els.hideLang.fill(j.languages, j.hideLanguages, j.langMode);
      els.motion.value = j.cardMotion === false ? 'off' : 'on';
      savedMotion = j.cardMotion !== false;
      els.names.value = ctNamesOr(j.cardNames);
      savedNames = ctNamesOr(j.cardNames);
      els.logos.value = ctLogosOr(j.cardLogos);
      savedLogos = ctLogosOr(j.cardLogos);
      els.buttons.value = ctButtonsOr(j.cardButtons);
      savedButtons = ctButtonsOr(j.cardButtons);
      els.menu.value = ctMenuOr(j.menuStyle);
      savedMenu = ctMenuOr(j.menuStyle);
      els.tsize.value = ctTitleSizeOr(j.titleSize);
      savedTitleSize = ctTitleSizeOr(j.titleSize);
      els.forDesign();
      els.accentColor.title = els.accentColor.value;
      els.dataDir.value = j.dataDir || '';
      // the token field is ALWAYS rendered empty: the endpoint never sends
      // the saved value back, and echoing whatever the user last typed here
      // across a reopen would be the one place this panel disagreed with the
      // settings page, which never does that either
      els.token.value = '';
      // the mask stands in for the saved token the way every other web app
      // shows a stored secret, so the field reads as populated and the user
      // can tell WHICH token is on file. It is a placeholder rather than a
      // value, so it clears itself the moment they start typing a new one,
      // and an empty box still means keep what is saved.
      els.token.placeholder = j.hasToken
        ? (j.tokenHint || 'A token is saved. Leave blank to keep it.')
        : '';
      els.token.title = j.hasToken
        ? 'A token is saved. Leave this box blank to keep it, or type a new one to replace it.'
        : '';
      els.clearWrap.style.display = j.hasToken ? '' : 'none';
      settingsPanel.base = settingsSnap();
      settingsLock(false);
    }
    // Until the saved values are in, the form shows defaults that belong to
    // nobody, and Apply would save them. Both wait for the first fill.
    function settingsLock(on) {
      settingsPanel.form.inert = on;
      settingsPanel.applyBtn.disabled = on;
    }

    // The settings are fetched before the drawer slides in, never after:
    // filling the form while it is on screen rewrote its labels, showed or
    // hid rows (the token's Clear button, the language list, the Loading
    // line) and moved the text under the reader's eye. The last answer is
    // kept, so a reopen paints the form at once and the fresh read only
    // touches it if something on disk changed. The first read is started
    // when the cursor reaches the button, so a click rarely waits; if the
    // server is slow the drawer opens after 600ms with what it has.
    var settingsJ = null, settingsReq = null;
    function settingsFetch() {
      if (!settingsReq) {
        settingsReq = fetch(PREFIX + 'settings.php?_=' + Date.now())
          .then(function (r) { return r.ok ? r.json() : null; })
          .catch(function () { return null; })
          .then(function (j) { settingsReq = null; return j; });
      }
      return settingsReq;
    }
    function openSettingsPanel(opener) {
      var d = ensureSettingsPanel(), shown = false, req = settingsFetch();
      var apply = function (j) {
        if (!j) { if (!settingsJ) setSettingsStatus('Could not load settings.'); return; }
        // base is set by the first fill. settingsJ alone does not say the form
        // was filled: the gear's hover handler sets it too, and a click before
        // that answer came left the form on its defaults.
        var same = d.base != null && settingsJ && JSON.stringify(j) === JSON.stringify(settingsJ);
        settingsJ = j;
        // a fresh read that matches what is shown changes nothing on screen,
        // and never overwrites what the reader has started to edit
        if (!same && (!shown || !settingsDirty())) fillSettingsForm(j);
        setSettingsStatus('');
      };
      var show = function () { if (shown) return; shown = true; openDrawer(d, opener); };
      if (settingsJ) { fillSettingsForm(settingsJ); show(); req.then(apply); return; }
      var late = setTimeout(function () { setSettingsStatus('Loading…'); show(); }, 600);
      req.then(function (j) { clearTimeout(late); apply(j); show(); });
    }

    // Unraid's webGui drops any POST that doesn't carry its CSRF token: the
    // request still answers HTTP 200, but with a zero-length body and
    // nothing saved, which is otherwise indistinguishable from success. The
    // token is exposed as window.csrf_token on every webGui page, including
    // this one. Form POSTs carry it in the body here; the JSON POSTs
    // (addeddate.php, scanpage.php) send it as the X-CSRF-Token header,
    // which the webGui's check reads too.
    function csrfBody(params) {
      if (window.csrf_token) params.set('csrf_token', window.csrf_token);
      return params.toString();
    }
    // POSTs params to settings.php and hands cb the parsed JSON, or null for
    // ANY failure: a network error, a non-2xx response, or a response body
    // that doesn't parse as JSON, which is exactly what the silent
    // empty-body CSRF failure above looks like. cb is always reached with
    // something, so a click handler never has to guard its own call, and a
    // bad body can never throw uncaught inside it.
    function postSettingsForm(params, cb) {
      fetch(PREFIX + 'settings.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: csrfBody(params),
        credentials: 'same-origin'
      })
        .then(function (r) { return r.ok ? r.text() : ''; })
        .then(function (txt) {
          var j = null;
          if (txt) { try { j = JSON.parse(txt); } catch (e) { j = null; } }
          cb(j);
        })
        .catch(function () { cb(null); });
    }

    function applySettingsPanel(onSaved) {
      var els = settingsPanel.els;
      setSettingsStatus('Applying…');
      var params = new URLSearchParams();
      params.set('SERVICE', els.service.value);
      params.set('NOTIFICATIONS', els.notif.value);
      // an empty TOKEN means "leave the saved token alone" on the server
      // side too, but it is left off the request entirely here rather than
      // relied on, so nothing is ever sent for a field the user didn't touch
      if (els.token.value) params.set('TOKEN', els.token.value);
      params.set('SCAN_DAYS', els.scanDays.value);
      params.set('DEFAULT_SORT', els.sort.value);
      params.set('CARDS_PER_ROW', els.cols.value);
      var look = ctReadLook(els);
      params.set('CARD_THEME', look.theme);
      params.set('CARD_ACCENT', look.accent);
      params.set('CARD_MOTION', look.motion ? 'on' : 'off');
      params.set('CARD_NAMES', look.names);
      params.set('CARD_LOGOS', look.logos);
      params.set('CARD_BUTTONS', look.buttons);
      params.set('MENU_STYLE', ctMenuOr(els.menu.value));
      params.set('TITLE_SIZE', look.tsize);
      params.set('HIDE_INCOMPATIBLE', els.hideXc.value);
      params.set('HIDE_LANGUAGES', els.hideLang.value);
      params.set('LANG_MODE', els.hideLang.mode);
      params.set('DATA_DIR', els.dataDir.value);
      postSettingsForm(params, function (j) {
        // an empty or unparsable body lands here as j === null, same as any
        // other failure, so a silently-dropped CSRF-less POST reads as an
        // error instead of a false "Settings applied."
        if (!j || !j.saved) { setSettingsStatus('Could not save settings. Try again.'); return; }
        fillSettingsForm(j);
        // the grid's own notion of the configured default follows the save
        // immediately, without reloading the page or touching whatever sort
        // the user is currently looking at
        if (j.defaultSort && optFor(j.defaultSort).v === j.defaultSort) defaultSort = j.defaultSort;
        // same immediate-effect contract for the column count: the grid
        // re-lays out right now, on whatever page is open, rather than
        // waiting for a reload to notice the save
        cardsPerRow = savedCols = colsOr(j.cardsPerRow, cardsPerRow);
        hideIncompatible = !!j.hideIncompatible;
        hideLangs = new Set(j.hideLanguages || []);
        langMode = j.langMode === 'only' ? 'only' : 'hide';
        // the previewed look is now the saved one
        savedTheme = j.cardTheme != null ? ctThemeOr(j.cardTheme) : look.theme;
        savedAccent = j.cardAccent != null ? ctAccentOr(j.cardAccent) : look.accent;
        cardTheme = savedTheme; cardAccent = savedAccent;
        savedMotion = j.cardMotion != null ? j.cardMotion !== false : look.motion;
        ctSetMotion(savedMotion);
        savedNames = j.cardNames != null ? ctNamesOr(j.cardNames) : look.names;
        ctSetNames(savedNames);
        savedLogos = j.cardLogos != null ? ctLogosOr(j.cardLogos) : look.logos;
        ctSetLogos(savedLogos);
        savedButtons = j.cardButtons != null ? ctButtonsOr(j.cardButtons) : look.buttons;
        ctSetButtons(savedButtons);
        savedMenu = menuStyle = j.menuStyle != null ? ctMenuOr(j.menuStyle) : ctMenuOr(els.menu.value);
        savedTitleSize = j.titleSize != null ? ctTitleSizeOr(j.titleSize) : look.tsize;
        ctSetTitleSize(savedTitleSize);
        ctMarkAll();
        // render redraws the list under the new filter; fitColumns and
        // fitTitles measure the tiles it drew, so it has to come first
        render();
        fitColumns();
        fitTitles();
        setSettingsStatus('Settings applied.');
        if (onSaved) onSaved();
      });
    }

    function clearSettingsToken() {
      setSettingsStatus('Clearing the saved token…');
      var params = new URLSearchParams();
      params.set('CLEAR_TOKEN', '1');
      postSettingsForm(params, function (j) {
        if (!j || !j.saved) { setSettingsStatus('Could not clear the token. Try again.'); return; }
        fillSettingsForm(j);
        setSettingsStatus('Token cleared.');
      });
    }

    function refreshFromSettingsPanel() {
      setSettingsStatus('Starting a scan…');
      var params = new URLSearchParams();
      params.set('action', 'refresh');
      postSettingsForm(params, function (j) {
        if (!j || !j.started) { setSettingsStatus('Could not start a scan. Try again.'); return; }
        setSettingsStatus('Scan started.');
        startPolling();   // same progress bar the toolbar's own refresh uses
      });
    }

    // "Updated 12 min ago" beside the refresh icon. The visible time is CA's
    // own feed sync, which is when the store last checked for new and updated
    // apps; the tooltip carries the star scan too, since that is what the icon
    // itself refreshes.
    function fmtAgo(ts) {
      var s = Math.max(0, Math.floor(Date.now() / 1000 - ts));
      if (s < 60) return 'just now';
      var m = Math.floor(s / 60);
      if (m < 60) return m + ' min ago';
      var h = Math.floor(m / 60);
      if (h < 24) return h + (h === 1 ? ' hour ago' : ' hours ago');
      var d = Math.floor(h / 24);
      return d + (d === 1 ? ' day ago' : ' days ago');
    }
    function updateStamp() {
      var el = document.getElementById('asga-updated');
      if (!el) return;
      if (!stamps.feed) { el.textContent = ''; el.title = ''; return; }
      el.textContent = 'Updated ' + fmtAgo(stamps.feed);
      var tip = 'App catalog synced ' + new Date(stamps.feed * 1000).toLocaleString();
      if (stamps.scan) tip += '\nGitHub stars scanned ' + new Date(stamps.scan * 1000).toLocaleString();
      el.title = tip;
    }

    // Whether the plugin itself has a newer release, checked once per page
    // load and read back by both the toolbar glyph below and the About
    // panel's version line. updateChecked is the guard: addSortBar() can be
    // re-entered whenever CA rebuilds its own toolbar (a category switch, a
    // view refresh), and a second call must not refire the request or blank
    // out an answer the first call already found.
    var updateChecked = false;
    function checkForUpdate() {
      if (updateChecked) return;
      updateChecked = true;
      fetch(PREFIX + 'latest.php?_=' + Date.now())
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          if (!j) return;
          updateInfo = j;
          // One class on the bar, because the glyph appearing and the two
          // controls beside it stepping out to make room are the same event.
          // Showing it on its own left its 44px slot standing empty on every
          // server that was already up to date, which is most of them.
          if (j.updateAvailable) {
            var bar = document.getElementById('asga-bar');
            if (bar) bar.classList.add('asga-has-update');
          }
        })
        // same silent-no-op contract as every other fetch in this file: a
        // dead endpoint just means the glyph stays hidden, never a broken page
        .catch(function () {});
    }

    // Records whatever runUpdateCheck or promptUpdate has to say and repaints
    // the panel body so it shows up as the status line renderAboutBody
    // appends beneath the version. Every message either of them shows goes
    // through here rather than writing into an element directly, since the
    // header button that starts a check lives outside the body renderAboutBody
    // rebuilds and has nowhere of its own to hold text.
    function setCheckStatus(text) {
      checkStatusText = text || '';
      if (aboutPanel) renderAboutBody();
    }

    // Guards runUpdateCheck against a second click landing while the first
    // one is still waiting on caPluginUpdateCheck's callback.
    var updateCheckRunning = false;

    // checkForUpdate() above runs once per page load and its answer is
    // cached server side for up to six hours, so it can only ever say what
    // was true earlier, never what is true right now. This is the button
    // that actually asks: it calls Community Applications' own
    // caPluginUpdateCheck with the literal plugin filename, the same
    // function the Apps page toolbar's own update glyph relies on, so this
    // plugin never has to know how to talk to GitHub or to Unraid's plugin
    // installer itself.
    // The button this drives now lives in the panel's header, built once by
    // ensureAboutPanel and never touched by renderAboutBody's rebuilds, so a
    // reference taken here at the start stays valid for the whole run. That
    // is simpler than the old body-row version of this button, which had to
    // be re-found after every repaint because renderAboutBody threw the old
    // one away and built a new one each time.
    function runUpdateCheck() {
      var btn = document.getElementById('asga-about-checkbtn');
      if (!btn) return;
      if (updateCheckRunning) return;
      updateCheckRunning = true;
      btn.classList.add('asga-spinning');
      btn.disabled = true;
      setCheckStatus('Checking...');
      // caPluginUpdateCheck belongs to Community Applications, loaded onto
      // the Apps page alongside this plugin rather than shipped inside it,
      // and this plugin must never assume another plugin's internals are
      // present: CA disabled, an older CA build, or a future rewrite that
      // renames the function should tell the reader the check could not run
      // rather than throw partway through a click.
      if (typeof window.caPluginUpdateCheck !== 'function') {
        updateCheckRunning = false;
        btn.classList.remove('asga-spinning');
        btn.disabled = false;
        setCheckStatus('The update check is not available on this server.');
        return;
      }
      window.caPluginUpdateCheck('modern.appstore.plg', { dontShow: true, element: false }, function (json) {
        updateCheckRunning = false;
        btn.classList.remove('asga-spinning');
        btn.disabled = false;
        var r;
        try { r = JSON.parse(json); } catch (e) { r = null; }
        if (!r) {
          setCheckStatus('The update check could not be completed.');
          return;
        }
        // Same shape latest.php already answers with, recorded here too so
        // the toolbar glyph and this panel's own version line agree with
        // what was just learned instead of waiting on the next page load.
        // Set before any setCheckStatus call below, since setCheckStatus is
        // what triggers the repaint and the repaint has to see this.
        updateInfo = { installed: r.installedVersion, latest: r.version, updateAvailable: !!r.updateAvailable };
        var bar = document.getElementById('asga-bar');
        if (bar) {
          if (updateInfo.updateAvailable) bar.classList.add('asga-has-update');
          else bar.classList.remove('asga-has-update');
        }
        if (!updateInfo.updateAvailable) {
          setCheckStatus('You are running the latest version, ' + r.version + '.');
          return;
        }
        setCheckStatus('');
        promptUpdate(r);
      });
    }

    // The confirm is this plugin's own dialog, so it reads like every other
    // prompt in this panel, but the update itself is handed to Unraid's own
    // ca_pluginUpdateInstall, which runs the same `plugin update` command the
    // Plugins page runs and shows Unraid's own progress window while it does.
    // Nothing here reimplements installing a plugin. promptUpdate is also
    // only ever reached from inside a check that just completed (see
    // runUpdateCheck above), which is what leaves the new package staged in
    // /tmp/plugins for that command to find; calling it on its own, without a
    // check having just run, is what Unraid's own install command reports as
    // "not installed".
    function promptUpdate(r) {
      if (typeof window.ca_pluginUpdateInstall !== 'function') {
        setCheckStatus('Version ' + r.version + ' is available. Update it from the Plugins page.');
        return;
      }
      attentionModal(
        'Version ' + r.version + ' is available. This server has ' + r.installedVersion + '.\n\n' +
        'Updating installs the new version now and replaces the plugin\'s files. Unraid shows its own progress window while it runs, and the Apps page reloads when it finishes.',
        function () {
          try { window.ca_pluginUpdateInstall('modern.appstore.plg'); } catch (e) {}
        },
        { title: 'Update Available', ok: 'Update', okClass: 'asga-modal-upd' }
      );
    }

    // GitHub view on/off, persisted. When off, we un-hide CA's own grid and let
    // the stock App Store view take over; when on, our grid drives the page.
    function isOn() { try { return localStorage.getItem('asga_view_off') !== '1'; } catch (e) { return true; } }
    function setOn(on) {
      try { localStorage.setItem('asga_view_off', on ? '0' : '1'); } catch (e) {}
      applyViewMode();
      if (on) { render(); }
      else if (!caSpecial) { // Previous Apps and Action Centre already show CA's own list
        // hand control back to CA: show its grid and load its All-Apps view fresh
        var all = document.querySelector('.caMenuItem.allApps');
        if (all) try { all.click(); } catch (e) {}
      }
    }
    function applyViewMode() {
      var persisted = isOn();
      var showOurs = persisted && !caSpecial;   // a CA special view temporarily wins
      // the menu and toolbar stay ours on those views too; only the grid gives
      // way to CA's list (asga-caview)
      document.body.classList.toggle('asga-active', persisted);
      document.body.classList.toggle('asga-caview', persisted && caSpecial);
      // the loader sets this on <html> before CA's markup is parsed, so its
      // stock controls never flash; keep the two in step when toggling live
      document.documentElement.classList.toggle('asga-pre', showOurs);
      syncScroll();
      var v = document.getElementById('asga-view'); if (v) v.style.display = showOurs ? '' : 'none';
      var sw = document.querySelector('.asga-sortwrap'); if (sw) sw.style.display = showOurs ? '' : 'none';
      var cb = document.getElementById('asga-toggle-cb'); if (cb) cb.checked = persisted;   // toggle reflects the persisted choice
    }

    // filter as the user types in CA's own search box (CA's hidden results are ignored)
    function applySearch(q) {
      if (!isOn()) return;
      q = q || '';
      if (q === view.q) return;
      if (caSpecial) { caSpecial = false; applyViewMode(); }   // leave a CA view when searching
      // CA disables its category menu for the duration of a search, so a search
      // there always spans the whole store. This does the same rather than
      // quietly searching inside whichever category was last opened.
      view.special = ''; view.cat = ''; view.catLabel = 'All Apps';
      view.q = q; view.page = 1; render();
    }
    function wireSearch() {
      var box = document.getElementById('searchBox');
      if (!box || box.__asgaWired) return;
      box.__asgaWired = true;
      // CA disables the box for as long as its feed check runs (behind the
      // Updating Content modal inject.css now hides). Our grid searches its own
      // list, so the box stays usable while the view is on.
      var live = function () { if (box.disabled && isOn()) box.disabled = false; };
      live();
      new MutationObserver(live).observe(box, { attributes: true, attributeFilter: ['disabled'] });
      var deb;
      box.addEventListener('input', function () {
        clearTimeout(deb);
        deb = setTimeout(function () { applySearch(box.value); }, 120);
      });
      // CA hangs an Awesomplete suggestion list on this box. Picking a
      // suggestion writes the whole name into the box without an input event,
      // so the grid stayed on the half typed before the pick ("unraid mod"
      // under a box reading "unraid modern app store"). The pick, Enter and a
      // plain change all read the box straight back.
      var now = function () { clearTimeout(deb); setTimeout(function () { applySearch(box.value); }, 0); };
      box.addEventListener('awesomplete-selectcomplete', now);
      box.addEventListener('change', now);
      box.addEventListener('keydown', function (e) { if (e.key === 'Enter') now(); });
      // CA's clear button empties the box with jQuery's .val(), which fires no
      // input event, so the grid stayed filtered on a query the user could no
      // longer see. The box is read back after CA's own handler has run.
      document.addEventListener('click', function (e) {
        if (!e.target || !e.target.closest) return;
        if (!e.target.closest('.searchSubmit, #searchButton')) return;
        setTimeout(function () { applySearch(box.value); }, 0);
      }, true);
      // Newer CA versions hide that box behind one of their own and run their
      // search as you type. While the store is on, the typing filters our grid
      // and stops there; CA copies #searchBox back into its box by itself.
      var inl = document.getElementById('caInlineSearchBox');
      if (!inl) return;
      var ideb, read = function (wait) {
        var v = inl.value.trim(), x = document.querySelector('.caInlineSearchClear');
        if (x) x.classList.toggle('ca_hide', !v);
        box.value = v;
        clearTimeout(ideb);
        ideb = setTimeout(function () { applySearch(v); }, wait);
      };
      inl.addEventListener('input', function (e) { if (isOn()) { e.stopPropagation(); read(120); } });
      ['keydown', 'keypress', 'keyup', 'change'].forEach(function (t) {
        inl.addEventListener(t, function (e) {
          if (!isOn() || (t !== 'change' && e.key !== 'Enter')) return;
          e.stopPropagation();
          read(0);
        });
      });
      document.addEventListener('awesomplete-selectcomplete', function (e) {
        if (e.target === inl && isOn()) { e.stopPropagation(); read(0); }
      }, true);
      document.addEventListener('click', function (e) {
        if (e.target && e.target.closest && e.target.closest('.caInlineSearchClear') && isOn()) setTimeout(function () { box.value = ''; applySearch(''); }, 0);
      }, true);
    }

    // CA's left menu never shows which entry you are looking at, so the grid
    // marks it itself. Pinned and Installed are our own views and match on their
    // data-category; everything else matches on the category we are filtered to,
    // and an unfiltered grid marks whichever entry means "all of it".
    function markCurrentCategory() {
      var items = document.querySelectorAll('.caMenuItem, .startupButton'), marked = false;
      for (var i = 0; i < items.length; i++) {
        var it = items[i], cat = it.getAttribute('data-category') || '';
        var on;
        if (caSpecial) { on = cat === caCat && !marked; marked = marked || on; }
        else if (view.special) on = (cat === (view.special === 'pinned' ? 'pinned_apps' : 'installed_apps'));
        else if (view.cat) on = (cat === view.cat);
        else on = it.classList.contains('allApps') || cat === 'All';
        it.classList.toggle('asga-menu-cur', !!on);
      }
      alignMenuGap();
    }
    // The gap between the menu's longest entry and the first card matches the
    // gap between the last card and the window's right edge. The menu column
    // hugs its longest entry and the content column's left padding takes up
    // the difference. Only while the two sit side by side; on a narrow window
    // CA stacks or hides the menu and its own layout stands.
    var menuGapRaf = 0, menuLate = false, menuFits = 0;
    function alignMenuGap() {
      if (menuGapRaf) return;
      menuGapRaf = requestAnimationFrame(function () {
        menuGapRaf = 0;
        syncScroll();
        var main = document.querySelector('.mainArea'), menu = document.querySelector('.menuItems');
        var grid = document.getElementById('asga-grid');
        if (!main || !menu || !grid) return;
        var tiles = grid.querySelectorAll('.asga-tile');
        var mb = menu.getBoundingClientRect(), t0 = tiles.length && grid.offsetParent && tiles[0].getBoundingClientRect();
        // Repositories and an empty result have no cards to line up with; the
        // menu keeps the place it already has, so it does not move between pages
        if (!t0 && mb.width && menu.style.width && window.innerWidth > 1024 && document.body.classList.contains('asga-active')) {
          // its rows still fit the window (Previous Apps opens two more)
          var sb0 = searchEdge();
          menuLate = pageY() !== 0;
          pinMenu(menu, sb0);
          return;
        }
        if (!document.body.classList.contains('asga-active') || !t0 || !mb.width || mb.right > t0.left + 1 || mb.bottom < t0.top) {
          // stacked or hidden menu (or the store is off): CA's own layout
          if (menu.style.width || main.style.paddingLeft || menu.style.marginTop) { menu.style.width = ''; menu.style.flexShrink = ''; main.style.paddingLeft = ''; menu.style.removeProperty('margin-top'); }
          var band = document.querySelector('.searchAreaHolder .searchArea');
          if (band && (band.style.marginLeft || band.style.marginRight)) { band.style.removeProperty('margin-left'); band.style.removeProperty('margin-right'); }
          return;
        }
        // Labels are measured unwrapped, to the end of their text (the
        // highlight's padding only shows on hover and the current page).
        // Nothing is written when the gaps already match, so the grid's own
        // resize handling never sets this off in a loop.
        // CA's menu is a flex item that gives way to the content column, so
        // it would squeeze back and wrap its longer labels; it holds its size
        watchMenuItems();
        var was = menu.style.width;
        // a short window's smaller text does not narrow the menu, so the cards
        // beside it are one width whatever the window's height
        var small = menu.classList.contains('asga-menu-small');
        if (small) menu.classList.remove('asga-menu-small');
        menu.style.flexShrink = '0';
        menu.style.width = 'max-content';
        var longest = 0;
        menu.querySelectorAll('.caMenu .caMenuItem, .caMenu .startupButton').forEach(function (e) {
          var r = e.getBoundingClientRect();
          if (r.width) longest = Math.max(longest, r.right - (parseFloat(getComputedStyle(e).paddingRight) || 0));
        });
        var fitN = Math.ceil(menu.getBoundingClientRect().width);
        // a styled menu is a panel, so the gap runs from its edge
        if (document.body.hasAttribute('data-asga-menu')) longest = menu.getBoundingClientRect().right;
        menu.style.width = was;
        if (small) menu.classList.add('asga-menu-small');
        if (!longest) return;
        // CA fills the category list in two passes, so the first fit sees a
        // shorter list. The fit never shrinks at one window size (and starts
        // from the last visit's), so the column does not jump when the rest
        // of the list lands.
        var gk = geoKey(), ml = menu.getBoundingClientRect().left;
        if (!menuFloor || menuFloor.k !== gk) menuFloor = { k: gk, w: 0, l: 0 };
        fitN = Math.max(fitN, menuFloor.w); longest = Math.max(longest, ml + menuFloor.l);
        menuFloor.w = fitN; menuFloor.l = longest - ml;
        var fit = fitN + 'px';
        if (was !== fit) menu.style.width = fit;
        // the grid can take back part of a padding change (its columns
        // re-fit), so the padding is nudged until the two gaps settle
        // Unraid's boxed width centers the page on a wide screen, so the gap
        // on the right runs to the page's edge, not the window's.
        var pageBox = document.getElementById('displaybox');
        var pageR = Math.min(document.documentElement.clientWidth, pageBox ? pageBox.getBoundingClientRect().right : Infinity);
        for (var k = 0; k < 4; k++) {
          var top = tiles[0].getBoundingClientRect().top, t1 = tiles[0].getBoundingClientRect().left, rr = 0;
          for (var i = 0; i < tiles.length && tiles[i].getBoundingClientRect().top === top; i++) rr = Math.max(rr, tiles[i].getBoundingClientRect().right);
          var miss = (t1 - longest) - (pageR - rr);
          if (Math.abs(miss) < 1) break;
          var pad = parseFloat(getComputedStyle(main).paddingLeft) || 0;
          main.style.paddingLeft = Math.max(0, pad - miss).toFixed(1) + 'px';
        }
        alignSearchBand(tiles);
        // a styled menu is a panel whose top edge sits level with the search
        // box's; the plain menu keeps Home on the search box's line
        var sb = searchEdge();
        // The search band is sticky, so once the page is scrolled its rect is
        // not where the menu should start: a theme picked from half way down
        // used to push the menu that far down the page. The offset is left as
        // it was and measured again on the way back to the top.
        menuLate = pageY() !== 0;
        pinMenu(menu, sb);
        if (menuLate) {
          // measured at the top
        } else if (document.body.hasAttribute('data-asga-menu') && sb && sb.getBoundingClientRect().height) {
          var d = sb.getBoundingClientRect().top - menu.getBoundingClientRect().top;
          if (Math.abs(d) >= 0.5) menu.style.setProperty('margin-top', 'calc(' + getComputedStyle(menu).marginTop + ' + ' + d.toFixed(1) + 'px)', 'important');
          // and its first label (Home) sits on the search box's text line
          var home = menu.querySelector('.startupButton');
          var first = menuFirstText(home && home.offsetHeight ? home : menu);
          if (first) {
            var rg = document.createRange(); rg.selectNodeContents(first);
            var fr = rg.getBoundingClientRect(), sr = sb.getBoundingClientRect();
            var dy = (sr.top + sr.height / 2) - (fr.top + fr.height / 2);
            if (fr.height && Math.abs(dy) >= 0.5) {
              var pt = parseFloat(getComputedStyle(menu).paddingTop) || 0;
              menu.style.setProperty('padding-top', Math.max(0, pt + dy).toFixed(1) + 'px', 'important');
            }
          }
        } else {
          if (menu.style.marginTop) menu.style.removeProperty('margin-top');
          if (menu.style.paddingTop) menu.style.removeProperty('padding-top');
        }
        // and the divider under Home runs along the search box's bottom edge
        var hr = menu.querySelector('.caMenu hr'), sbR = sb && sb.getBoundingClientRect();
        if (!menuLate && hr && hr.offsetWidth && sbR && sbR.height) {
          var dh = sbR.bottom - 1 - hr.getBoundingClientRect().top;
          if (Math.abs(dh) >= 0.5) hr.style.setProperty('margin-top', Math.max(0, (parseFloat(getComputedStyle(hr).marginTop) || 0) + dh).toFixed(1) + 'px', 'important');
        }
        // the heading lines up with the menu, so it follows the menu's final place
        alignHeading();
        // lining up Home changed the list's height, so the rows are fitted again
        var rowWas = menu.style.getPropertyValue('--asga-menu-row');
        pinMenu(menu, sb);
        if (menu.style.getPropertyValue('--asga-menu-row') !== rowWas && ++menuFits < 4) alignMenuGap(); else menuFits = 0;
        // a theme with a wider menu leaves the grid narrower than the width its
        // cards were scaled for, so they are scaled again
        if (grid.clientWidth && Math.abs(grid.clientWidth - fitW) >= 1 && ++fitAgain < 4) fitColumns(); else fitAgain = 0;
        geoSave(menu, main);
      });
    }
    // The menu is pinned on the search box's line and ends above the footer.
    // On a shorter window its rows close up (their text never touches) so the
    // whole list is on screen at once; past that point it scrolls by itself.
    function pinMenu(menu, sb) {
      var holder = document.querySelector('.searchAreaHolder'), foot = document.getElementById('footer');
      if (!holder || !sb || !sb.getBoundingClientRect().height) return;
      var hr = holder.getBoundingClientRect(), hs = getComputedStyle(holder), sr = sb.getBoundingClientRect();
      var top = (hs.position === 'sticky' ? parseFloat(hs.top) || 0 : hr.top) + (sr.top - hr.top);
      var end = foot && getComputedStyle(foot).position === 'fixed' ? foot.getBoundingClientRect().top : window.innerHeight;
      var put = function (k, v) { if (menu.style.getPropertyValue(k) !== v) menu.style.setProperty(k, v); };
      put('--asga-menu-top', Math.round(top) + 'px');
      // at rest the menu starts lower than its pinned place, so its room grows
      // as the page scrolls (roomMenu follows it)
      menuEnd = end - MENU_FOOT; menuTop = top;
      put('--asga-menu-max', Math.max(200, Math.floor(menuEnd - Math.max(top, menuLate ? top : sr.top))) + 'px');
      // the entries' own text size, or a smaller one on a short window
      var textSize = function (px) {
        menu.classList.toggle('asga-menu-small', !!px);
        if (px) put('--asga-menu-fs', px + 'px'); else menu.style.removeProperty('--asga-menu-fs');
      };
      // one whole-pixel height for every row, or 0 for the sheet's own
      var setRow = function (px) {
        menu.classList.toggle('asga-menu-fit', !!px);
        if (px) put('--asga-menu-row', px + 'px'); else menu.style.removeProperty('--asga-menu-row');
      };
      // no scroll bar unless the list really is taller than its room
      var bar = function () { put('--asga-menu-of', menu.scrollHeight - menu.clientHeight > 2 ? 'auto' : 'hidden'); fadeMenu(menu); };
      // below 1025 the menu scrolls along with the page, so it keeps its rows
      if (window.innerWidth <= 1024 && !scrollBox()) { setRow(0); spareRows(menu, 0); put('--asga-menu-of', 'hidden'); textSize(0); menuInk(menu, put, 0); return; }
      // scrolled: the rows are still fitted to the room the menu has at rest
      if (!menuLate) menuRest = sr.top;
      if (!menuRest) return bar();
      var rows = [].filter.call(menu.querySelectorAll('.caMenuItem'), function (e) { return e.offsetHeight && !e.querySelector('.caMenuItem'); }).length;
      if (!rows) return bar();
      var rowNow = menu.style.getPropertyValue('--asga-menu-row');
      var room = end - menuRest - MENU_FOOT;
      var full = function () {
        var last = 0, mt = menu.getBoundingClientRect().top - menu.scrollTop;
        menu.querySelectorAll('li').forEach(function (e) { last = Math.max(last, e.getBoundingClientRect().bottom - mt); });
        var cs = getComputedStyle(menu);
        return last + (parseFloat(cs.paddingBottom) || 0) + (parseFloat(cs.borderBottomWidth) || 0);
      };
      // nothing changed since the last fit: the rows stay as they are
      var key = function (p) { return [room, rows, p, full().toFixed(1)].join('|'); };
      if (key(rowNow) === menuFit) return bar();
      // always worked out from the open rows, so one list in one window has
      // one answer and two fits can never pull against each other
      // Every row is the same whole number of pixels high, the most that fits:
      // a browser puts letters on whole pixels, so fractions would come out as
      // gaps a pixel apart. The dividers, the version and the panel's foot
      // follow the rows (inject.css).
      var one = menu.querySelector('.caMenuItem.categoryMenu') || menu.querySelector('.caMenuItem');
      var slots = menuSlots(menu);
      spareRows(menu, 0);
      setRow(0); textSize(0);
      var cs1 = getComputedStyle(one), size = parseFloat(cs1.fontSize), open = Math.round(parseFloat(cs1.lineHeight) + 7), fit = open;
      var least = function () { return Math.round(size * 1.06); };
      var setFit = function (px) { fit = px; setRow(px); menuInk(menu, put, px); };
      setFit(open);
      for (var over = full() - room, t = 0; over > 0 && t < 12; t++, over = full() - room) {
        if (fit > least()) setFit(Math.max(least(), fit - Math.max(1, Math.floor(over / (slots.length + 2)))));
        // rows as tight as they go and still too tall: the text gets smaller,
        // down to 12px, so the list stays put instead of scrolling
        else if (size > 12) { size = Math.max(12, size - .5); textSize(size); setFit(least()); }
        else break;
      }
      // what is left is under a pixel a row; the rows from the top down take
      // one each, so the panel still reaches the footer
      if (fit < open) spareRows(menu, Math.max(0, Math.floor(room - full())));
      menuFit = key(fit + 'px');
      // CA may still be sliding entries open: one more look once that is over
      clearTimeout(menuSettle); menuSettle = setTimeout(alignMenuGap, 250);
      bar();
    }
    // the rows from Home's divider down, top to bottom: Home and its divider
    // keep their place
    function menuSlots(menu) {
      var slots = [].filter.call(menu.querySelectorAll('li'), function (e) { return e.offsetHeight && !e.querySelector('li'); })
        .sort(function (a, b) { return a.getBoundingClientRect().top - b.getBoundingClientRect().top; });
      while (slots.length && !(slots[0].firstElementChild && slots[0].firstElementChild.tagName === 'HR')) slots.shift();
      return slots;
    }
    // One spare pixel each for the first n of them. CA rebuilds its lists as
    // they load, so the pixels go back on before the new rows are painted.
    var menuSpare = 0, spareWatch = null;
    function spareRows(menu, n) {
      menuSpare = n;
      menuSlots(menu).forEach(function (e, i) { e.classList.toggle('asga-row-x', i < n); });
      if (spareWatch || !window.MutationObserver) return;
      spareWatch = new MutationObserver(function () { if (menuSpare) spareRows(menu, menuSpare); });
      spareWatch.observe(menu, { childList: true, subtree: true });
    }
    // space left between the panel and Unraid's footer
    var MENU_FOOT = 4;
    // How far a row's letters stand from the row's own top and bottom edge.
    // The style sheet takes these off every gap that is not between two rows
    // (dividers, version, the panel's foot), so the space from letters to a
    // line is the space from letters to letters, in any theme's type.
    function menuInk(menu, put, rowPx) {
      var row = menu.querySelector('.caMenuItem.categoryMenu') || menu.querySelector('.caMenuItem'), ver = menu.querySelector('#caInstalledVersion');
      headCtx = headCtx || document.createElement('canvas').getContext('2d');
      var ink = function (e) {
        var cs = getComputedStyle(e), line = parseFloat(cs.lineHeight);
        headCtx.font = cs.fontStyle + ' ' + cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
        var m = headCtx.measureText('H');
        if (!(line > 0) || typeof m.fontBoundingBoxAscent !== 'number') return null;
        var up = Math.round(m.fontBoundingBoxAscent), down = Math.round(m.fontBoundingBoxDescent), base = (line - up - down) / 2 + up;
        return [base - m.actualBoundingBoxAscent, line - base];
      };
      var a = row && ink(row), v = ver && ink(ver);
      // on whole-pixel rows a divider takes whole pixels too, so the rows
      // after it stay on the same footing as the rows before it
      if (a && rowPx) { var both = Math.round(a[0] + a[1]); a[0] = Math.round(a[0] * 2) / 2; a[1] = both - a[0]; }
      if (a) { put('--asga-ink-a', a[0].toFixed(2) + 'px'); put('--asga-ink-b', a[1].toFixed(2) + 'px'); }
      if (v) { put('--asga-ink-va', v[0].toFixed(2) + 'px'); put('--asga-ink-vb', v[1].toFixed(2) + 'px'); }
    }
    var menuEnd = 0, menuTop = 0, menuRest = 0, menuFit = '', menuSettle = 0, roomRaf = 0;
    function fadeMenu(menu) {
      menu.classList.toggle('asga-menu-more', menu.style.getPropertyValue('--asga-menu-of') === 'auto' && menu.scrollTop + menu.clientHeight < menu.scrollHeight - 4);
    }
    // narrow windows: the opened menu hangs under the toolbar, wherever the
    // page is scrolled to
    function drawerTop() {
      if (window.innerWidth > 1024) return;
      // newer CA versions open a drawer with its own close button at the top
      var shut = document.querySelector('.closeMenuButton'), band = document.querySelector('.searchAreaHolder');
      var over = !scrollBox() ? band : shut && shut.offsetHeight ? shut : null;
      if (over) document.body.style.setProperty('--asga-drawer-top', Math.max(8, Math.round(over.getBoundingClientRect().bottom + 6)) + 'px');
    }
    document.addEventListener('click', function (e) {
      if (!e.target || !e.target.closest || !e.target.closest('.mobileMenuButton')) return;
      drawerTop();
      setTimeout(drawerTop, 0); setTimeout(drawerTop, 300);
    }, true);
    // Only a list too tall for its room at rest has anything to follow here.
    function roomMenu() {
      if (roomRaf) return;
      roomRaf = requestAnimationFrame(function () {
        roomRaf = 0;
        var menu = document.querySelector('.menuItems');
        if (window.innerWidth <= 1024) { drawerTop(); return; }
        if (!menu || !menuEnd || !document.body.classList.contains('asga-active')) return;
        if (menu.scrollHeight - menu.clientHeight <= 2 && menu.style.getPropertyValue('--asga-menu-of') !== 'auto') return;
        menu.style.setProperty('--asga-menu-max', Math.max(200, Math.floor(menuEnd - Math.max(menuTop, menu.getBoundingClientRect().top))) + 'px');
        menu.style.setProperty('--asga-menu-of', menu.scrollHeight - menu.clientHeight > 2 ? 'auto' : 'hidden');
        fadeMenu(menu);
      });
    }
    // The settled layout (menu width, content padding, band margins, heading
    // offset) is kept per window width and menu style, and put back before
    // the first render, so a reload paints in its final place instead of
    // nudging into it as the menu and the grid are measured.
    var GEO_KEY = 'asga-geo-v4', menuFloor = null, geoLast = '';
    function geoKey() { return window.innerWidth + '|' + (document.body.getAttribute('data-asga-menu') || '') + '|' + (document.body.classList.contains('asga-active') ? 1 : 0); }
    function geoSave(menu, main) {
      if (pageY() !== 0) return;
      var band = document.querySelector('.searchAreaHolder .searchArea'), view = document.getElementById('asga-view');
      var g = { k: geoKey(), fw: menuFloor ? menuFloor.w : 0, fl: menuFloor ? menuFloor.l : 0, mw: menu.style.width, pl: main.style.paddingLeft,
        st: menu.style.getPropertyValue('--asga-menu-top'), mx: menu.style.getPropertyValue('--asga-menu-max'), rw: menu.style.getPropertyValue('--asga-menu-row'), rx: menuSpare, fs: menu.style.getPropertyValue('--asga-menu-fs'), ink: ['a', 'b', 'va', 'vb'].map(function (k) { return menu.style.getPropertyValue('--asga-ink-' + k); }),
        mt: menu.style.getPropertyValue('margin-top'), pt: menu.style.getPropertyValue('padding-top'),
        bl: band ? band.style.getPropertyValue('margin-left') : '', br: band ? band.style.getPropertyValue('margin-right') : '',
        vm: view ? view.style.marginTop : '', hm: (menu.querySelector('.caMenu hr') || { style: { getPropertyValue: function () { return ''; } } }).style.getPropertyValue('margin-top'), mh: menu.querySelector('#category_list li') ? Math.round(menu.getBoundingClientRect().height) : 0 };
      var str = JSON.stringify(g);
      if (str === geoLast) return;
      geoLast = str;
      try { localStorage.setItem(GEO_KEY, str); } catch (e) {}
    }
    var geoDone = false;
    function geoRestore() {
      if (geoDone) return;
      geoDone = true;
      var g = null;
      try { g = JSON.parse(localStorage.getItem(GEO_KEY) || 'null'); } catch (e) {}
      if (!g || g.k !== geoKey()) return;
      var main = document.querySelector('.mainArea'), menu = document.querySelector('.menuItems');
      var band = document.querySelector('.searchAreaHolder .searchArea'), view = document.getElementById('asga-view');
      if (!main || !menu) return;
      menuFloor = { k: g.k, w: g.fw || 0, l: g.fl || 0 };
      if (g.mw) { menu.style.flexShrink = '0'; menu.style.width = g.mw; }
      if (g.pl) main.style.paddingLeft = g.pl;
      if (g.mt) menu.style.setProperty('margin-top', g.mt, 'important');
      if (g.st) menu.style.setProperty('--asga-menu-top', g.st);
      if (g.mx) menu.style.setProperty('--asga-menu-max', g.mx);
      if (g.rw) { menu.style.setProperty('--asga-menu-row', g.rw); menu.classList.add('asga-menu-fit'); }
      if (g.rx) spareRows(menu, g.rx);
      if (g.ink) ['a', 'b', 'va', 'vb'].forEach(function (k, i) { if (g.ink[i]) menu.style.setProperty('--asga-ink-' + k, g.ink[i]); });
      if (g.fs) { menu.style.setProperty('--asga-menu-fs', g.fs); menu.classList.add('asga-menu-small'); }
      if (g.pt) menu.style.setProperty('padding-top', g.pt, 'important');
      if (band && g.bl) band.style.setProperty('margin-left', g.bl, 'important');
      if (band && g.br) band.style.setProperty('margin-right', g.br, 'important');
      if (view && g.vm) view.style.marginTop = g.vm;
      var hr = menu.querySelector('.caMenu hr');
      if (hr && g.hm) hr.style.setProperty('margin-top', g.hm, 'important');
      // the panel holds the full list's height until CA's categories land
      if (g.mh && document.body.hasAttribute('data-asga-menu')) {
        menu.style.minHeight = g.mh + 'px';
        var t0 = Date.now(), hold = setInterval(function () {
          if (document.querySelector('#category_list .caMenuItem[data-category]') || Date.now() - t0 > 90000) { clearInterval(hold); menu.style.minHeight = ''; }
        }, 400);
      }
    }
    // the first visible text node in the side menu (Home), for alignMenuGap
    function menuFirstText(menu) {
      var w = document.createTreeWalker(menu, NodeFilter.SHOW_TEXT, null), n;
      while ((n = w.nextNode())) {
        if (!n.nodeValue.trim() || !n.parentElement || !n.parentElement.getClientRects().length) continue;
        return n;
      }
      return null;
    }
    // The search band above the grid starts where the first card starts and
    // ends where the last one in the row ends, so the search box, Sort By and
    // the settings button line up with the cards under them.
    function alignSearchBand(tiles) {
      var band = document.querySelector('.searchAreaHolder .searchArea');
      if (!band) return;
      var top = tiles[0].getBoundingClientRect().top, l = tiles[0].getBoundingClientRect().left, rr = 0;
      for (var i = 0; i < tiles.length && tiles[i].getBoundingClientRect().top === top; i++) rr = Math.max(rr, tiles[i].getBoundingClientRect().right);
      for (var k = 0; k < 3; k++) {
        var bb = band.getBoundingClientRect(), cs = getComputedStyle(band);
        var dl = bb.left - l, dr = rr - bb.right;
        if (Math.abs(dl) < .1 && Math.abs(dr) < .1) break;
        // CA and the store's own sheet both set this margin !important
        band.style.setProperty('margin-left', ((parseFloat(cs.marginLeft) || 0) - dl).toFixed(2) + 'px', 'important');
        band.style.setProperty('margin-right', ((parseFloat(cs.marginRight) || 0) - dr).toFixed(2) + 'px', 'important');
      }
    }
    window.addEventListener('resize', alignMenuGap);
    document.addEventListener('scroll', function () { if (menuLate && pageY() === 0) alignMenuGap(); else roomMenu(); }, { passive: true, capture: true });
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(alignMenuGap);
    // A menu label changes width when a font arrives, the theme's caps go on,
    // or CA fills in its category list; each one has to re-fit the column.
    var menuRO = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(function () { alignMenuGap(); }) : null;
    function watchMenuItems() {
      if (!menuRO) return;
      // the lists too: CA adds the category entries after the page is up,
      // and a list that gains entries grows taller
      document.querySelectorAll('.menuItems, .menuItems .caMenu, #category_list, .menuItems .caMenu li.subCategory, .menuItems .caMenu .caMenuItem, .menuItems .caMenu .startupButton').forEach(function (e) {
        if (!e.__asgaRO) { e.__asgaRO = 1; menuRO.observe(e); }
      });
    }

    // left-menu category clicks filter our grid (capture phase, we don't stop CA)
    // CA fills its category menu from a file it rebuilds with every feed
    // download, through a request that queues behind its other work: the menu
    // stays empty for a long while, and during a rebuild CA answers "Category
    // list N/A". The last real list CA gave is kept and shown at once in the
    // meantime (its entries marked data-asga-cached), CA is asked again until
    // its own list lands, and that list replaces the copy and becomes the new one.
    var CAT_KEY = 'asga-cats-v1', catTries = 0, catTimer = 0;
    function catFill() {
      var ul = document.getElementById('category_list');
      if (!ul) return;
      if (!ul.__asgaCat) { ul.__asgaCat = 1; new MutationObserver(function () { try { catFill(); } catch (e) {} }).observe(ul, { childList: true }); }
      var real = ul.querySelector('.caMenuItem[data-category]'), ours = ul.querySelector('[data-asga-cached]');
      if (real && !ours) {
        clearTimeout(catTimer); catTimer = 0;
        var c = ul.cloneNode(true);
        c.querySelectorAll('.selectedMenu, .asga-menu-cur').forEach(function (e) { e.classList.remove('selectedMenu', 'asga-menu-cur'); });
        c.querySelectorAll('[style]').forEach(function (e) { e.removeAttribute('style'); });
        try { localStorage.setItem(CAT_KEY, c.innerHTML); } catch (e) {}
        return;
      }
      if (real) return;
      // empty, or CA's N/A stub: ask CA again shortly
      if (ul.textContent.trim() && !catTimer && catTries < 12 && typeof window.getCategories === 'function') {
        catTimer = setTimeout(function () { catTimer = 0; catTries++; try { window.getCategories(); } catch (e) {} }, 2500 + catTries * 1500);
      }
      var html = null;
      try { html = localStorage.getItem(CAT_KEY); } catch (e) {}
      if (!html) { if (ul.textContent.trim()) ul.textContent = ''; return; }
      ul.innerHTML = html;
      for (var i = 0; i < ul.children.length; i++) ul.children[i].setAttribute('data-asga-cached', '1');
      ul.querySelectorAll('.caMenuItem').forEach(function (e) { e.classList.add('caMenuEnabled'); e.classList.remove('caMenuDisabled'); });
      markCurrentCategory();
    }
    function wireCategories() {
      if (document.body.__asgaCatWired) return;
      document.body.__asgaCatWired = true;
      document.addEventListener('click', function (e) {
        var item = e.target.closest ? e.target.closest('.caMenuItem[data-category], .startupButton') : null;
        if (!item) return;
        var cat = item.getAttribute('data-category') || '';
        var label = (item.textContent || '').trim();
        var box = document.getElementById('searchBox');
        // Pinned + Installed: CA's own views are broken, so render them ourselves.
        if (cat === 'pinned_apps' || cat === 'installed_apps') {
          caSpecial = false; view.special = (cat === 'installed_apps') ? 'installed' : 'pinned';
          view.cat = ''; view.q = ''; if (box) box.value = ''; view.page = 1;
          loadViews(function () { applyViewMode(); render(); });
          return;
        }
        if (CA_SPECIAL.test(cat)) {
          // Previous Apps / Action Centre / Repositories: hand back to CA for now.
          caSpecial = true; caCat = cat; applyViewMode(); markCurrentCategory(); return;
        }
        // Home (startup screens) and All Apps both mean the full catalog for us.
        caSpecial = false; view.special = '';
        var homeLike = item.classList.contains('startupButton') || /^(onlynew|spotlight|top_trending|home)$/.test(cat);
        if (homeLike || cat === 'All' || cat === 'New' || cat === '' || item.classList.contains('allApps')) { view.cat = ''; view.catLabel = 'All Apps'; }
        else { view.cat = cat; view.catLabel = label || cat; }
        view.q = ''; if (box) box.value = '';
        view.page = 1;
        applyViewMode();
        setTimeout(render, 0);
      }, true);
    }

    // ---- no-token warning ----
    function showWarningIfNeeded() {
      var cfg = window.__modernAppStore || {};
      if (cfg.hasToken) return;
      if (document.querySelector('.ghstars-warning')) return;
      var main = document.querySelector('.mainArea');
      if (!main) return;
      var w = document.createElement('div');
      w.className = 'ghstars-warning';
      var msg = document.createElement('span');
      msg.innerHTML = '⚠ <b>Unraid Modern App Store:</b> no GitHub personal access token configured, so ' +
        'star counts are disabled. Add a token in <a href="' + (cfg.settingsUrl || '/Settings') +
        '">Settings → Unraid Modern App Store</a>.';
      var x = document.createElement('span');
      x.className = 'ghstars-warning-x'; x.title = 'Dismiss'; x.textContent = '✕';
      x.addEventListener('click', function () { w.parentNode && w.parentNode.removeChild(w); });
      w.appendChild(msg); w.appendChild(x);
      main.insertBefore(w, main.firstChild);
    }

    // ---- refresh + progress (thin top bar) ----
    // The icon offers the cheap option first: rescan what is on screen. A full
    // catalog scan is still there, with its own one-hour cooldown.
    // The icon doubles as the page-rescan's progress wheel: it spins from the
    // click until the request lands, since nothing else on screen moves.
    function setRefreshSpin(on) {
      var el = document.getElementById('asga-refresh');
      if (el) el.classList[on ? 'add' : 'remove']('asga-spinning');
    }
    // "Refresh this page" rescans the stars for what is on screen, and a scan
    // that finds every count unchanged (the normal outcome on a page looked at
    // recently) repaints identical numbers, so the only thing that moved was a
    // 14px icon in the corner. That reads as a dead button. The word beside the
    // icon says what is happening instead, then says what happened, then goes
    // back to being the catalog timestamp it normally is.
    var stampRestore = null;
    function scanStatus(msg, hold) {
      var el = document.getElementById('asga-updated');
      if (!el) return;
      clearTimeout(stampRestore);
      el.textContent = msg;
      el.title = '';
      if (!hold) stampRestore = setTimeout(updateStamp, 4000);
    }
    function onRefreshClick(e) {
      if (e) { e.stopPropagation(); e.preventDefault(); }
      var host = document.getElementById('asga-refresh');
      if (!host) return;
      var open = document.querySelector('.asga-refmenu');
      if (open) { open.remove(); return; }
      var menu = document.createElement('div');
      menu.className = 'asga-refmenu';
      menu.innerHTML = '<span class="asga-refitem" data-act="page">Refresh this page</span>' +
                       '<span class="asga-refitem" data-act="all">Refresh everything</span>';
      host.parentNode.insertBefore(menu, host.nextSibling);
      menu.addEventListener('click', function (ev) {
        var item = ev.target.closest ? ev.target.closest('.asga-refitem') : null;
        if (!item) return;
        menu.remove();
        if (item.getAttribute('data-act') === 'page') {
          setRefreshSpin(true);
          scanStatus('Refreshing this page…', true);
          scanVisible(true);
        }
        else refreshAll();
      });
      setTimeout(function () {
        document.addEventListener('click', function close(ev) {
          if (menu.contains(ev.target)) return;
          menu.remove();
          document.removeEventListener('click', close, true);
        }, true);
      }, 0);
    }
    function refreshAll() {
      if (!window.confirm('Fetch the latest GitHub star data for every app now? Allowed once an hour.')) return;
      fetch(PREFIX + 'refresh.php?_=' + Date.now()).then(function (r) { return r.ok ? r.json() : null; })
        .catch(function () { return null; })
        .then(function (res) {
          if (res && res.cooldown) {
            var m = Math.max(1, Math.ceil((res.next_allowed - Math.floor(Date.now() / 1000)) / 60));
            alert('Already refreshed recently. Next refresh allowed in about ' + m + ' minute(s).');
            return;
          }
          startPolling();
        });
    }
    function ensureTopBar() {
      var bar = document.getElementById('ghstars-topbar');
      if (bar) return bar;
      bar = document.createElement('div');
      bar.id = 'ghstars-topbar';
      bar.className = 'ghstars-topbar';
      bar.style.display = 'none';
      bar.innerHTML = '<div class="ghstars-topbar-fill"></div><span class="ghstars-topbar-label"></span><a class="ghstars-topbar-x" title="Cancel">✕</a>';
      document.body.appendChild(bar);
      bar.querySelector('.ghstars-topbar-x').addEventListener('click', function () {
        fetch(PREFIX + 'cancel.php?_=' + Date.now()).catch(function () {});
      });
      return bar;
    }
    function pollProgress() {
      fetch(PREFIX + 'progress.php?_=' + Date.now()).then(function (r) { return r.ok ? r.json() : null; })
        .then(function (p) {
          var bar = ensureTopBar();
          var stale = p && p.updated_at && (Math.floor(Date.now() / 1000) - p.updated_at) > 90;
          if (p && p.running && !stale) {
            wasRunning = true;
            bar.style.display = '';
            var pct = p.total > 0 ? Math.min(100, Math.round(p.done / p.total * 100)) : 3;
            bar.querySelector('.ghstars-topbar-fill').style.width = pct + '%';
            // a scan opens with a link-resolution pass (CA hides most project
            // URLs behind redirectors), which is slow enough to need its own label
            var what = p.phase === 'links' ? 'Resolving app links… ' : 'Pulling GitHub stars… ';
            bar.querySelector('.ghstars-topbar-label').textContent = what + (p.total > 0 ? (p.done + '/' + p.total) : 'starting…');
            setTimeout(pollProgress, 1200);
          } else {
            bar.style.display = 'none';
            if (wasRunning) { wasRunning = false; loadApps(function () { render(true); }); }
            polling = false;
          }
        }).catch(function () { polling = false; });
    }
    function startPolling() { if (polling) return; polling = true; pollProgress(); }
    function triggerNewScan() {
      fetch(PREFIX + 'newscan.php?_=' + Date.now())
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (res) { if (res && res.started) setTimeout(startPolling, 1000); })
        .catch(function () {});
    }

    // ---- lifecycle ----
    // CA keeps re-rendering its own (now hidden) grid; re-attach our UI if CA
    // rebuilt the toolbar, but the grid itself only re-renders on user actions.
    // CA opens an "Updating Content / Please Wait" modal on every Apps visit and
    // relies on its own render finishing to close it. Our grid replaces CA's
    // render, so that modal (and CA's spinner) can get stuck open. Close it.
    function dismissCaLoading() {
      if (!isOn()) return;
      if (document.querySelector('.updateContent-swal')) {
        try { if (typeof window.myCloseAlert === 'function') window.myCloseAlert(true); else if (window.swal && window.swal.close) window.swal.close(); } catch (e) {}
      }
    }

    // One themed tooltip for every title inside the plugin's own UI. The native
    // one waits over a second, renders in system chrome, and is easy to miss on
    // a grayed-out button, which is exactly where the reason matters. The title
    // moves to data-asga-tip on first hover so the native one never doubles up;
    // code that later rewrites .title is picked up on the next hover.
    function wireTips() {
      if (document.body.__asgaTips) return;
      document.body.__asgaTips = true;
      var tip = document.createElement('div');
      tip.className = 'asga-tip';
      tip.setAttribute('role', 'tooltip');
      document.body.appendChild(tip);
      var cur = null, timer = 0;
      var hide = function () { clearTimeout(timer); tip.classList.remove('asga-tip-on'); cur = null; };
      var show = function (el) {
        var text = el.getAttribute('data-asga-tip');
        if (!text || !document.contains(el)) return;
        tip.textContent = text;
        // measured at the left edge, so the last spot never squeezes its width
        tip.style.left = '0px'; tip.style.top = '0px';
        tip.classList.add('asga-tip-on');
        var r = el.getBoundingClientRect(), t = tip.getBoundingClientRect();
        var left = Math.max(8, Math.min(window.innerWidth - t.width - 8, r.left + r.width / 2 - t.width / 2));
        var top = r.top - t.height - 8;
        if (top < 8) top = r.bottom + 8;
        tip.style.left = left + 'px'; tip.style.top = top + 'px';
      };
      document.addEventListener('mouseover', function (e) {
        if (!isOn() || !e.target.closest) return;
        var el = e.target.closest('[title], [data-asga-tip]');
        if (!el || !el.closest('#asga-view, .asga-bar, .asga-drawer-panel, .asga-modal')) { if (cur) hide(); return; }
        // no hover notes on the cards: moving across the grid kept popping
        // them up; the native title is dropped too, so neither shows
        if (el.closest('.asga-tile')) { if (el.hasAttribute('title')) el.removeAttribute('title'); if (cur) hide(); return; }
        if (el.hasAttribute('title')) {
          if (el.title) el.setAttribute('data-asga-tip', el.title);
          el.removeAttribute('title');
        }
        if (el === cur) return;
        hide(); cur = el;
        timer = setTimeout(function () { show(el); }, 250);
      }, true);
      document.addEventListener('mouseout', function (e) {
        if (cur && (!e.relatedTarget || !cur.contains(e.relatedTarget))) hide();
      }, true);
      window.addEventListener('scroll', hide, true);
      document.addEventListener('mousedown', hide, true);
    }

    function attachUI() {
      catFill();
      addSortBar();
      wireSearch();
      wireCategories();
      wireTitleFit();
      wireLightbox();
      wireDescriptionTidy();
      wireDrawerDetails();
      wireLinks();
      wireRepoClick();
      wireFlashDismiss();
      showWarningIfNeeded();
      wireTips();
      applyViewMode();
      dismissCaLoading();
      if (isOn() && !document.getElementById('asga-view')) render();
    }

    // Our grid is up, so CA's own search box and left column can come back from
    // behind the loading modal. Called from render() rather than from attachUI,
    // because attachUI runs before the first paint and the point of the class is
    // that there is now something of ours to look at.
    // What's new: shown once, after the first paint that follows an upgrade.
    // Any way out (OK, the X, Escape, the backdrop) records WHATS_NEW_ID in
    // localStorage and it never shows again; the next announcement gets a
    // new id. It only opens over our own grid, so with the modern view off it
    // waits for the first visit that has one.
    var WHATS_NEW_ID = 'spaceinvaderone-themes';
    var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
      'August', 'September', 'October', 'November', 'December'];
    function showWhatsNew() {
      try { if (localStorage.getItem('asga_whatsnew') === WHATS_NEW_ID) return; } catch (e) { return; }
      if (!isOn() || !APPS.length || !document.getElementById('asga-grid')) return;
      // Our own listing wears every theme, so the cards differ only in their
      // design; the most starred app with an icon if it is not in the feed.
      var a = null;
      for (var i = 0; i < APPS.length; i++) if (APPS[i].n === 'Unraid Modern App Store') { a = APPS[i]; break; }
      if (!a) for (var k = 0; k < APPS.length; k++) {
        var c = APPS[k];
        if (c.ic && !c.xc && (!a || (c.s || 0) > (a.s || 0))) a = c;
      }
      if (!a) return;
      // the version line comes from about.php (the installed .plg); the
      // modal does not wait on it
      fetch(PREFIX + 'about.php?_=' + Date.now(), { credentials: 'same-origin' })
        .then(function (r) { return r.json(); })
        .then(function (j) { openWhatsNew(a, j && j.version); })
        .catch(function () { openWhatsNew(a, ''); });
    }
    function whatsNewDate(v) {
      var m = /^(\d{4})\.(\d{2})\.(\d{2})/.exec(v || '');
      return m ? MONTHS[+m[2] - 1] + ' ' + (+m[3]) + ', ' + m[1] : '';
    }
    // This release's announcement: one slide per new design, and the
    // SpaceinvaderOne slide shows both of his themes side by side with a
    // thank-you note. A slide with two cards picks the one "Use this theme"
    // applies by its switch or a click on the card.
    var WN_LEAD = 'Three new card themes: GitHub, and two made in tribute to SpaceinvaderOne. Have a look, and keep the one you like.';
    var WN_SLIDES = [
      { name: 'GitHub', keys: ['G'], labels: ['GitHub'] },
      { name: 'SpaceinvaderOne', keys: ['S1', 'S2'], labels: ['SpaceinvaderOne', 'SpaceinvaderOne V2'],
        note: 'Thanks, Ed. I broke my ankle playing sports and was stuck in bed for a few weeks when I discovered your YouTube channel back in 2015. I migrated my ESXi server over to Unraid and never looked back. Thank you for all the years of excellent videos and tutorials, and for being such a genuinely good guy.' }
    ];
    function openWhatsNew(a, version) {
      if (document.querySelector('.asga-wn')) return;
      var slides = WN_SLIDES, at = 0, saved = ctSplit(savedTheme);
      // the status label place saved for the current design rides along
      var lbl = ctHasCorner(saved[0]) ? '' : saved[1];
      var picks = slides.map(function (sl, j) { var i = sl.keys.indexOf(saved[0]); if (i >= 0) at = j; return i < 0 ? 0 : i; });
      var curKey = function () { return ctJoin(slides[at].keys[picks[at]], lbl); };

      var ov = document.createElement('div');
      ov.className = 'asga-modal-ov';
      var modal = document.createElement('div');
      modal.className = 'asga-modal asga-wn';
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.setAttribute('aria-labelledby', 'asga-wn-title');

      var header = document.createElement('div');
      header.className = 'asga-drawer-header';
      var title = document.createElement('h2');
      title.id = 'asga-wn-title';
      title.className = 'asga-drawer-title';
      title.textContent = "What's New";
      header.appendChild(title);
      if (version) {
        var ver = document.createElement('span');
        ver.className = 'asga-wn-ver';
        ver.innerHTML = 'Version <b></b>';
        ver.querySelector('b').textContent = version;
        var d = whatsNewDate(version);
        if (d) ver.appendChild(document.createTextNode(' · ' + d));
        header.appendChild(ver);
      }
      var xWrap = document.createElement('div');
      xWrap.className = 'asga-drawer-actions';
      var xBtn = document.createElement('button');
      xBtn.type = 'button';
      xBtn.className = 'asga-drawer-close';
      xBtn.title = 'Close';
      xBtn.setAttribute('aria-label', 'Close');
      xBtn.textContent = '✕';
      xWrap.appendChild(xBtn);
      header.appendChild(xWrap);
      modal.appendChild(header);

      var body = document.createElement('div');
      body.className = 'asga-wn-body';
      var lead = document.createElement('p');
      lead.className = 'asga-wn-lead';
      lead.textContent = WN_LEAD;
      body.appendChild(lead);
      // The one line that names what is on the slide: plain text for a single
      // card, and for two cards a switch that also picks which of them "Use
      // this theme" applies. Same height either way, so nothing below moves.
      var pickSw = document.createElement('div');
      pickSw.className = 'asga-wn-corner';
      pickSw.setAttribute('role', 'group');
      pickSw.setAttribute('aria-live', 'polite');
      pickSw.setAttribute('aria-label', 'Theme');
      body.appendChild(pickSw);

      var row = document.createElement('div');
      row.className = 'asga-wn-row';
      var prev = document.createElement('button');
      prev.type = 'button'; prev.className = 'asga-wn-arrow'; prev.textContent = '‹';
      prev.setAttribute('aria-label', 'Previous theme');
      var next = document.createElement('button');
      next.type = 'button'; next.className = 'asga-wn-arrow'; next.textContent = '›';
      next.setAttribute('aria-label', 'Next theme');
      // Every slide is built up front and stacked in one grid cell, so the
      // stage is the tallest slide's size and nothing moves between them.
      // Each card sits in a one-card grid of its own: a themed card lays out
      // on its grid's subgrid and takes its colors from that grid.
      var stage = document.createElement('div');
      stage.className = 'asga-wn-stage';
      var pages = slides.map(function (sl, j) {
        var pg = document.createElement('div');
        pg.className = 'asga-wn-page' + (sl.keys.length > 1 ? ' asga-wn-multi' : '') + (sl.keys.length > 2 ? ' asga-wn-n3' : '');
        var grids = sl.keys.map(function (k, n) {
          var g = document.createElement('div');
          g.className = 'asga-grid asga-grid-ct asga-wn-card';
          ctMarkGrid(g, k);
          g.appendChild(makeThemedTile(a, k));
          if (sl.keys.length > 1) {
            g.title = 'Pick ' + sl.labels[n];
            g.addEventListener('click', function (ev) { ev.preventDefault(); ev.stopPropagation(); picks[j] = n; go(at); }, true);
          }
          pg.appendChild(g);
          return g;
        });
        stage.appendChild(pg);
        return { el: pg, grids: grids };
      });
      row.appendChild(prev); row.appendChild(stage); row.appendChild(next);
      body.appendChild(row);
      // Every slide's note is stacked in one cell, the way the pages are, so
      // the modal is the same size on every slide and nothing jumps.
      var note = document.createElement('div');
      note.className = 'asga-wn-notes';
      var noteEls = slides.map(function (sl) {
        var p = document.createElement('p');
        p.className = 'asga-wn-note';
        p.textContent = sl.note || '';
        note.appendChild(p);
        return p;
      });
      body.appendChild(note);
      var dots = document.createElement('div');
      dots.className = 'asga-wn-dots';
      var dotEls = slides.map(function (sl, j) {
        var b = document.createElement('button');
        b.type = 'button';
        b.setAttribute('aria-label', sl.name);
        b.addEventListener('click', function () { go(j); });
        dots.appendChild(b);
        return b;
      });
      body.appendChild(dots);
      modal.appendChild(body);

      var foot = document.createElement('div');
      foot.className = 'asga-modal-actions asga-wn-foot';
      var hint = document.createElement('span');
      hint.className = 'asga-wn-hint';
      hint.innerHTML = '<span class="asga-wn-gear">' + document.getElementById('asga-settings').innerHTML + '</span>';
      hint.appendChild(document.createTextNode('Try it out any time by clicking the settings icon on the right.'));
      var useBtn = document.createElement('button');
      useBtn.type = 'button';
      useBtn.className = 'asga-modal-btn asga-modal-cancel asga-wn-use';
      var okBtn = document.createElement('button');
      okBtn.type = 'button';
      okBtn.className = 'asga-modal-btn asga-modal-ok';
      okBtn.textContent = 'OK';
      foot.appendChild(hint); foot.appendChild(useBtn); foot.appendChild(okBtn);
      modal.appendChild(foot);
      ov.appendChild(modal);

      var busy = false;
      function paintUse() {
        var inUse = curKey() === savedTheme;
        useBtn.textContent = busy ? 'Saving…' : inUse ? 'In Use' : 'Use This Theme';
        useBtn.disabled = busy || inUse;
      }
      function go(j) {
        // the slides run first to last, they do not wrap: the arrow with
        // nowhere to go is hidden (kept in the layout so nothing shifts)
        at = Math.max(0, Math.min(slides.length - 1, j));
        prev.classList.toggle('asga-wn-arrow-off', at === 0);
        next.classList.toggle('asga-wn-arrow-off', at === slides.length - 1);
        prev.disabled = at === 0;
        next.disabled = at === slides.length - 1;
        var sl = slides[at];
        pages.forEach(function (p, n) {
          p.el.classList.toggle('asga-wn-on', n === at);
          p.grids.forEach(function (g, m) { g.classList.toggle('asga-wn-pick', m === picks[n]); });
        });
        pickSw.textContent = '';
        if (sl.keys.length < 2) {
          var nm = document.createElement('span');
          nm.className = 'asga-wn-one';
          nm.textContent = sl.name;
          pickSw.appendChild(nm);
        } else sl.labels.forEach(function (lb, n) {
          var b = document.createElement('button');
          b.type = 'button';
          b.textContent = lb;
          var on = n === picks[at];
          b.classList.toggle('asga-wn-corner-on', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
          b.addEventListener('click', function () { picks[at] = n; go(at); });
          pickSw.appendChild(b);
        });
        noteEls.forEach(function (p, n) { p.classList.toggle('asga-wn-note-off', n !== at); });
        dotEls.forEach(function (b, n) { b.classList.toggle('asga-wn-dot-on', n === at); b.setAttribute('aria-current', n === at ? 'true' : 'false'); });
        paintUse();
      }
      prev.addEventListener('click', function () { go(at - 1); });
      next.addEventListener('click', function () { go(at + 1); });
      // Saves the card theme alone (settings.php keeps every field it is not
      // sent), then repaints the grid in it, the way the settings Apply does.
      useBtn.addEventListener('click', function () {
        var key = curKey(), st = ctSplit(key)[0];
        if (/^S[123]$/.test(st)) ctSiNote();
        busy = true; paintUse();
        var params = new URLSearchParams();
        params.set('CARD_THEME', key);
        postSettingsForm(params, function (j) {
          busy = false;
          if (!j || !j.saved) { paintUse(); useBtn.textContent = 'Could not save. Try again.'; return; }
          savedTheme = cardTheme = j.cardTheme != null ? ctThemeOr(j.cardTheme) : key;
          ctMarkAll();
          render(true);
          fitColumns();
          fitTitles();
          paintUse();
        });
      });
      var close = function () {
        try { localStorage.setItem('asga_whatsnew', WHATS_NEW_ID); } catch (e) {}
        ov.remove();
        document.removeEventListener('keydown', key, true);
      };
      var key = function (ev) {
        if (ev.key === 'Escape') { ev.stopImmediatePropagation(); close(); }
        else if (ev.key === 'ArrowLeft') go(at - 1);
        else if (ev.key === 'ArrowRight') go(at + 1);
      };
      okBtn.addEventListener('click', close);
      xBtn.addEventListener('click', close);
      ov.addEventListener('click', function (ev) { if (ev.target === ov) close(); });
      document.addEventListener('keydown', key, true);
      go(at);
      document.body.appendChild(ov);
      // each card is sized in its own grid, since App Name Size scales by
      // the design's own name size and the designs differ
      pages.forEach(function (p) { p.grids.forEach(function (g) { fitTitles(g); }); });
      try { okBtn.focus({ preventScroll: true }); } catch (e) { okBtn.focus(); }
    }

    function markReady() {
      document.documentElement.classList.add('asga-ready');
    }

    function start() {
      // A render that never happens must not leave the page stripped of CA's
      // chrome for good, so the same class lands on a timer whatever else does
      // or does not occur.
      setTimeout(markReady, 15000);
      // The loading box the loader put up (inject.css hides it at markReady).
      // Its second line names the step in flight; a slow first load is almost
      // always applist.php rebuilding its cached catalog after a feed or star
      // update, so that is what the late message says.
      var bootSub = document.querySelector('#asga-boot .asga-boot-sub');
      if (bootSub) {
        bootSub.textContent = 'Reading the app catalog…';
        setTimeout(function () {
          if (!document.documentElement.classList.contains('asga-ready'))
            bootSub.textContent = 'Still reading the app catalog. The first load after a catalog update takes longer.';
        }, 5000);
      }
      triggerNewScan();
      // Both answers before the first paint. The pin and installed sets used
      // to be fetched without waiting, so a card could be painted with Install
      // while the Installed set was still on the wire, and it stayed that way
      // until something else forced a render. The two requests still run side
      // by side; only the paint waits for the second of them.
      // The stored logo traces are a third answer: read back by the time
      // the grid is drawn, every logo paints with its card. They are almost
      // always in long before the other two; a slow store is given 400 ms.
      var need = 3;
      var go = function () { if (--need > 0) return; firstPaint(); };
      var neonIn = false, neonGo = function () { if (neonIn) return; neonIn = true; go(); };
      ctNeonReady.then(neonGo);
      setTimeout(neonGo, 400);
      loadViews(go);
      loadApps(go);
      function firstPaint() {
        // has to run after loadApps() lands: that's what carries the configured
        // default this falls back to, and it must run before attachUI()/render()
        // paint the sort menu and the first page
        initSort();    // restore last sort (or the configured default after 20 min)
        // attachUI() draws the grid when it builds the view; drawing it a
        // second time straight after doubled the first paint's cost
        var g0 = renderGen;
        attachUI();
        if (renderGen === g0) render();
        markReady();
        showWhatsNew();
        // CA fills its category menu (and un-dims the menu) only after its feed
        // check returns, seconds after our grid is up. The list comes from a file
        // CA already has on disk, so ask for it now; CA's own call later just
        // repaints the same list.
        if (feedReady && typeof window.getCategories === 'function') {
          try { window.getCategories(); } catch (e) {}
        }
        waitForFeed();   // no-op unless CA's catalog is still being downloaded
        watchFeedSync(); // no-op unless the catalog was already there to paint from
        var main = document.querySelector('.mainArea') || document.body;
        var pending = false;
        var mo = new MutationObserver(function () {
          if (pending) return;
          pending = true;
          setTimeout(function () { pending = false; attachUI(); }, 200);
        });
        mo.observe(main, { childList: true, subtree: true });
        startPolling();
      }
    }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  } catch (e) { /* never break CA */ }
})();
