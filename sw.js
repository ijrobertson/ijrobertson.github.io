/*
  Lingua Bud — Site Service Worker (Phase 2, promoted from the /docs/ sandbox)
  See docs/PWA_PRD.md §12. Registered only from home.html, notebook.html,
  vocab-quiz.html, bookings.html, dashboard.html, student-dashboard.html,
  messages.html, instructors.html, instructor-profile.html, connect.html,
  friends.html, learner-profile.html for now — other pages get no
  <link rel=manifest> or registration script, so they can't trigger an install.

  Once this SW is active (scope "/"), it intercepts navigation to every page
  on the site, including ones that never registered it. The rules below are
  deliberately conservative so that's safe:

  1. Same-origin only. Every route below checks `url.origin === self.location.origin`
     before doing anything, so requests to Firebase/Firestore/Stripe/Agora/Google
     Fonts/GTM (all cross-origin) are never touched — they hit the network exactly
     as if this service worker didn't exist.
  2. Only GET requests are ever handled (Workbox's default; bookings/payments are
     POST-style callable functions to a different origin anyway, so this is a
     second, redundant safety net, not the only one).
  3. Nothing HTML is precache/cache-first anymore (see CACHE_VERSION history below
     for why) — every page, precached-install-target or not, goes through
     stale-while-revalidate on navigation: loads from the network like normal,
     quietly caches a copy, and self-heals to the latest version within one extra
     reload after any edit. No manual step required, unlike the old scheme.

  History: this used to precache the app-shell HTML pages cache-first, keyed on
  a manually-bumped CACHE_VERSION string — but that requires remembering to bump
  it on every edit to any of those pages, which failed twice in one week (2026-07-10)
  and left returning users on stale, sometimes badly-out-of-date versions with no
  way to self-correct. Precache is now reserved for icons/manifest.json only —
  install-critical, effectively-static assets where cache-first's offline-before-
  first-visit guarantee is worth keeping and the "remember to bump" risk is low
  because they almost never change.
*/

importScripts("https://storage.googleapis.com/workbox-cdn/releases/7.1.0/workbox-sw.js");

const CACHE_VERSION = "v6";
const SAME_ORIGIN = ({ url }) => url.origin === self.location.origin;

if (self.workbox) {
  workbox.core.setCacheNameDetails({ prefix: "linguabud" });

  // Cache-first: only truly static, install-critical assets — see history note above
  // for why HTML pages and app-shell.js/tokens.css were moved off this list.
  workbox.precaching.precacheAndRoute([
    { url: "/offline.html", revision: CACHE_VERSION }, // must stay precached — see setCatchHandler() below, which reads it via matchPrecache()
    { url: "/manifest.json", revision: CACHE_VERSION },
    { url: "/icons/icon-192.png", revision: CACHE_VERSION },
    { url: "/icons/icon-512.png", revision: CACHE_VERSION },
    { url: "/icons/icon-maskable-192.png", revision: CACHE_VERSION },
    { url: "/icons/icon-maskable-512.png", revision: CACHE_VERSION },
  ]);

  // Stale-while-revalidate for ANY same-origin page navigation. Loads from the
  // network like normal on first visit, quietly caches a copy, and any later
  // edit shows up within one extra reload — no manual versioning needed.
  //
  // Cache name bumped to v2 on 2026-07-23: this self-heal-in-one-extra-reload
  // behavior only applies per exact page — reopening the installed app and
  // checking, say, Messages does nothing for vocab-quiz.html's own cached
  // copy, which only revalidates on its own next visit. A round of testing
  // that revisited some pages but not others left those un-revisited ones
  // (vocab-quiz.html here) still serving a copy cached well before today's
  // edits. Renaming the bucket forces every page's cached copy to be treated
  // as gone, so the very next visit to any page gets the current version
  // immediately instead of needing a second visit to that specific page.
  //
  // Bumped again to v3 on 2026-07-29: several rounds of messages.html edits
  // landed in a row, and this "self-heals on the *next* visit" model doesn't
  // help at all when there never is a next *fetch* — an installed iOS PWA
  // that's merely backgrounded (not force-quit) is typically suspended and
  // resumed by the OS rather than actually reloaded, so no navigation (and
  // therefore no revalidation) happens for as long as iOS keeps it alive in
  // the background — which can be a long time. Renaming the bucket at least
  // guarantees the very next *real* fetch (fresh launch, hard refresh, or
  // whenever iOS eventually does suspend-and-relaunch it) gets the current
  // version immediately rather than needing yet another round-trip on top of
  // that wait.
  //
  // Bumped again to v4 on 2026-09-04: vocab-quiz.html's qsSaveBtn handler
  // was fixed (commit 3498b4f), but a report of the exact same bug persisting
  // after that fix/deploy was tracked to this same stale-copy behavior — an
  // already-installed PWA kept serving its pre-fix cached copy of
  // vocab-quiz.html indefinitely with no second visit to force revalidation.
  //
  // Bumped again to v5 on 2026-09-09: a full day of real page edits
  // (messages.html reply/scroll work, home.html) landed across several
  // sessions — bumping here means everyone gets today's fixes on their very
  // next visit instead of needing a second one to any specific changed page.
  //
  // Bumped again to v6 on 2026-09-10: messages.html's typed-text-hidden-
  // behind-the-keyboard regression fix — bumping here means the next launch
  // gets it immediately instead of needing an extra reload of this specific
  // page first.
  //
  // Bumped again to v7 on 2026-09-11: messages.html's mobile chat view now
  // takes over the full screen (visualViewport-synced .chat-panel, ported
  // from main's fix) so the back button stays visible while typing —
  // bumping here again for the same immediate-on-next-launch reason.
  //
  // Bumped to v8 on 2026-10-19: every app-shell page gained an early async
  // <script> for js/app-shell.js (tab bar renders with first paint) and the
  // tab bar gained the sliding glider.
  workbox.routing.registerRoute(
    ({ request, url }) => request.mode === "navigate" && SAME_ORIGIN({ url }),
    // v9 (same day): skeleton placeholders written into the main screens' HTML.
    // v10 (same day): every shell page loads js/page-transitions.js in <head>.
    // v11 (same day): messages.html long-press menus (edit/delete, mark unread).
    // v12 (2026-10-20): new earnings.html; dashboard.html becomes instructor Settings.
    // v13 (same day): instructor Calendar empty state + dashboard #availability anchor.
    // v14 (same day): connect.html orders by last active, photos only.
    // v15 (same day): connect.html shows everyone (photos first) + Windows flag font.
    // v16 (same day): adventure.html; connect.html uses shared js/flag-emoji.js.
    // v17 (same day): Learn page (home.html) gains the Adventures card + drawer row.
    // v18 (2026-10-21): faster tabs — Messages, Settings (both roles) and Connect.
    // v19: rollback of the v18 speed changes (Messages/Settings failed to load on iPhone).
    // v20 (2026-10-21): Instructors tab uses the main website's recommended order.
    // v21 (2026-11-03): video-call.html camera-off card + new asset versions (call reliability fixes).
    // v22 (same day): connect.html + index.html stop featuring a placeholder-photo account.
    // v23 (2026-11-06): messages.html voice notes send reliably in the installed iOS app.
    new workbox.strategies.StaleWhileRevalidate({ cacheName: "linguabud-pages-v93" })
  );

  // Cache-first for same-origin static assets (shared CSS/JS libraries, app-shell.js,
  // tokens.css, images, webfonts) — but bounded to 1 day, so even these self-heal
  // without a manual step if one of them changes (same history as above).
  //
  // Cache name bumped to v2 on 2026-07-22: lib/firebaseClient.js (a shared,
  // universally-imported script that lives in this exact cache bucket) gained
  // new named exports (app/getMessaging/getToken) for push notifications. A
  // client with the pre-change file still cached had every page that imports
  // the new js/push-notifications.js fail at module-resolution time with "does
  // not provide an export named ...", silently — since ES module import
  // failures are atomic, that took down each page's ENTIRE inline script,
  // including the auth listener that hides the "Loading your dashboard"
  // overlay, leaving it stuck forever instead of erroring visibly. The 24h
  // expiry would have self-healed this on its own, but renaming the cache
  // bucket here forces every client to treat all previously cached assets as
  // gone and refetch fresh immediately, rather than waiting out the window.
  //
  // Bumped again to v3 on 2026-07-23: js/app-shell.js (same cache bucket,
  // "script" destination) gained the messages-unread indicator. Anyone who'd
  // already loaded a page with the pre-change app-shell.js cached would keep
  // getting served that stale copy — silently missing the new attribute/CSS
  // entirely, with no visible error — for up to the 24h expiry. Same fix as
  // above: rename the bucket so every client refetches immediately.
  //
  // Bumped again to v4 on 2026-07-27: js/unread-messages.js (same bucket)
  // gained the app-icon Badging API calls — same staleness risk as above.
  //
  // Bumped again to v5 on 2026-09-03: lib/firebaseClient.js (same bucket)
  // gained the badge-clearing signOut() wrapper — same staleness risk again.
  //
  // Bumped again to v6 on 2026-09-09: this exact mistake happened AGAIN —
  // both lib/firebaseClient.js (gained startAfter, for messages.html's
  // pagination) and js/app-shell.js (gained prefetchSiblingTabs, and changed
  // every nav href from .html to the clean extensionless form) were edited
  // across two earlier sessions today without bumping this bucket. Neither
  // change is a hard break on its own, but per every entry above, "this
  // specific edit happens to be safe to leave stale" is exactly the
  // reasoning that keeps being wrong here — the rule going forward is
  // unconditional: touch anything in this bucket (style/script/image/font),
  // bump the version in the same commit, no exceptions for how small the
  // change looks. This is what a user-reported "the app is behaving
  // strangely / a feature isn't working" after a deploy should always
  // prompt checking first, before assuming a logic bug.
  //
  // Bumped again to v7 on 2026-09-11: happened yet again, same as the v6
  // note above — js/app-shell.js's own PAGES_CACHE_NAME constant (in its
  // prefetchSiblingTabs, which writes into the pages bucket by hardcoded
  // name) was left pointing at "linguabud-pages-v5" through two rounds of
  // this file's own pages-bucket bumps (v6, then v7) earlier in this same
  // session, immediately followed by a user report of quizzes/notebook
  // failing to load — this codebase's most well-established symptom of a
  // stale-cache mismatch (see this bucket's own v6 note and
  // feedback_linguabud_sw_cache_versioning memory). Fixed the constant and
  // bumped this bucket too, so every client drops whatever it has cached
  // and refetches app-shell.js/firebaseClient.js/etc. fresh immediately.
  //
  // Bumped again to v8 on 2026-09-14: the v7 fix above was verified correct
  // and deployed (live sw.js matched this repo byte-for-byte), yet the user
  // still reported quizzes/notebook broken three days later. Root cause this
  // time wasn't a version mismatch in the code at all — js/app-shell.js
  // gained active-update logic (visibilitychange/pageshow → registration.update(),
  // plus a controllerchange → reload) because nothing was forcing an already-
  // open, OS-suspended installed PWA to ever notice a new sw.js existed; see
  // that new block's own comment for the full explanation. Bumping here too
  // so that fix itself reaches existing installs as fast as possible.
  workbox.routing.registerRoute(
    ({ request, url }) =>
      SAME_ORIGIN({ url }) &&
      ["style", "script", "image", "font"].includes(request.destination),
    new workbox.strategies.CacheFirst({
      cacheName: "linguabud-assets-v116", // v116 (2026-12-09): js/referral.js promo code FREE (first lesson free), PAGES_CACHE_NAME sync (pages v93: promo code on instructors + instructor-profile payment step, bookings + earnings labels); v115 (2026-12-08): PAGES_CACHE_NAME sync (pages v92: parent/guardian sign-up box paused, "contact us" line instead); v114 (2026-11-30): returning to the app after time away (firebaseClient.js resume check + reload, app-shell.js update reload keeps your place), PAGES_CACHE_NAME sync (pages v91: Messages comes back to the open chat); v113 (2026-11-30): unread badge fixes (unread-messages.js recounts on return to the app, firebaseClient.js exports getDocsFromServer + increment), PAGES_CACHE_NAME sync (pages v90: messages.html atomic unread counts + chats on screen stay read); v112 (2026-11-23): js/referral.js invite code on the payment step, PAGES_CACHE_NAME sync (pages v89: invite code moved from sign-up to the payment step, Instructors list remembers filters + scroll); v111 (2026-11-23): PAGES_CACHE_NAME sync (pages v88: no example invite code on login + student-dashboard); v110 (2026-11-22): parent accounts (app-shell.js parent tab bar + first-visit reload fix, messaging-access.js, firebaseClient.js clears lb-account-type), PAGES_CACHE_NAME sync (pages v87: login, student-dashboard, connect, messages); v109 (2026-11-22): new js/referral.js (invite codes), PAGES_CACHE_NAME sync (pages v86: referral relaunch on login, instructor-profile, student-dashboard, dashboard); v108 (2026-11-22): PAGES_CACHE_NAME sync (pages v85: Stripe comment wording on instructors + instructor-profile); v107 (2026-11-22): new js/avatar-resize.js (profile photos shrunk before upload), PAGES_CACHE_NAME sync (pages v84: Stripe.js no longer render-blocking on instructors + instructor-profile); v106 (2026-11-22): firebaseClient.js sign-out clears Messages' on-device chat copies, PAGES_CACHE_NAME sync (pages v83: Messages paints the chat list + recent messages from the device straight away); v105 (2026-11-21): app-shell.js other-tab prefetch waits for page load + 3s, PAGES_CACHE_NAME sync (pages v82: tracking scripts load after the page, translations only for non-English, Firebase code preloaded); v104 (2026-11-21): PAGES_CACHE_NAME sync (pages v81: screen stays on while a voice note records); v103 (2026-11-20): PAGES_CACHE_NAME sync (pages v80: instructor Settings loads its data in parallel); v102 (2026-11-20): PAGES_CACHE_NAME sync (pages v79: week bar dates never touch Previous/Next on instructor-profile + instructors; free-trial lessons show 15 minutes on dashboard + student-dashboard); v101 (2026-11-19): new js/video-preview.js (Melissa preview at 2.1s), PAGES_CACHE_NAME sync (pages v78: instructors + instructor-profile); v100 (2026-11-19): new js/messaging-access.js (instructors + existing chats can message students not accepting new requests), i18n-strings.js profile sentence, PAGES_CACHE_NAME sync (pages v77: messages/learner-profile/connect); v99 (2026-11-19): PAGES_CACHE_NAME sync (pages v76: Calendar lesson cards show the other person's photo); v98 (2026-11-19): PAGES_CACHE_NAME sync (pages v75: Learn lesson card shows the instructor's photo for students); v97 (2026-11-19): PAGES_CACHE_NAME sync (pages v74: admin low-balance wording); v96 (2026-11-19): PAGES_CACHE_NAME sync (pages v73: admin Wise run summary); v95 (2026-11-19): new js/profile-gate.js (photo + bio needed before booking), i18n-strings.js pop-up text, PAGES_CACHE_NAME sync (pages v72: instructor-profile/instructors booking check, student Settings return-to-booking); v94 (2026-11-19): app-shell.js tab labels pin line-height 25px (Earnings tab bar was shorter); v93 (2026-11-19): night.css (Settings student-name link), PAGES_CACHE_NAME sync (pages v71: instructor Settings lesson cards link the student name to their profile); v92 (2026-11-19): night.css (instructor lesson card, Home student-name link), PAGES_CACHE_NAME sync (pages v70: Home student name links to profile, instructor Settings lesson buttons + month arrows fit on phones); v91 (2026-11-19): push-notifications.js + firebaseClient.js (deleteToken) replace a dead push token with a fresh one; v90 (2026-11-19): push-notifications.js saves a changed push token on every load; v89 (2026-11-19): push-notifications.js re-subscribes a lost push subscription + records pushStatus; v88 (2026-11-19): PAGES_CACHE_NAME sync (pages v69: Upcoming Lessons moves to the top of Learn while a lesson is booked); v87 (2026-11-18): friend-request alerts (app-shell.js red ring + badge, unread-messages.js watcher, push-notifications.js banner, i18n-strings.js, firebaseClient.js cache clear), PAGES_CACHE_NAME sync (pages v68); v86 (2026-11-18): app-shell.js solid white tab bar again + lighter translucent capsule; v85 (2026-11-18): app-shell.js glass tab bar + GPU-only spring slide; v84 (2026-11-18): push-notifications.js new in-app notification banner (showMessageBanner), i18n-strings.js "now", PAGES_CACHE_NAME sync (pages v67: Messages uses the banner); v83 (2026-11-18): PAGES_CACHE_NAME sync (pages v66: voice-note scrubbing + photo spacing); v82 (2026-11-18): PAGES_CACHE_NAME sync (pages v65: voice notes laid out left to right); v81 (2026-11-18): i18n-strings.js "Draft:", PAGES_CACHE_NAME sync (pages v64: message drafts); v80 (2026-11-18): American spelling "practice" (i18n-strings.js keys), PAGES_CACHE_NAME sync (pages v63: adventure/adventures/home/vocab-quiz text); v79 (2026-11-18): app-shell.js iOS home-screen app: edge swipe-back stays on tab pages; v78 (2026-11-18): PAGES_CACHE_NAME sync (pages v62: long IDs/links wrap inside chat bubbles); v77 (2026-11-18): i18n-strings.js "payment went through" message, PAGES_CACHE_NAME sync (pages v61: lesson time sent with payments, no second payment offered after a charge); v76 (2026-11-18): new js/add-to-calendar.js (pop-up after booking), i18n-strings.js pop-up text, PAGES_CACHE_NAME sync (pages v60); v75 (2026-11-18): PAGES_CACHE_NAME sync (pages v59: payment box as a stacked list, Apple Pay first); v74 (2026-11-18): firebaseClient.js saves the interface language (users.uiLang) for streak reminders; v73 (2026-11-18): streak counts quizzes/Adventures/Culture lessons (firebaseClient.js markActiveDay, culture-progress.js, save-word-widget.js), PAGES_CACHE_NAME sync (pages v58: home.html streak sources); v72 (2026-11-18): app-shell.js remembers the streak so every page shows it, firebaseClient.js clears it on sign-out; v71 (2026-11-18): save-word-widget.js menu-only on Messages + tap-a-word chips, i18n-strings.js hint, PAGES_CACHE_NAME sync (pages v57: bare-domain links, Save word in hold menu); v70 (2026-11-17): app-shell.js slider measures tab names only (badge span broke it) + remembered unread count, firebaseClient.js clears it on sign-out, PAGES_CACHE_NAME sync; v69 (2026-11-17): unread badge only from server answers + count on the Messages tab (app-shell.js, unread-messages.js), push-notifications.js token origin + push log upload, PAGES_CACHE_NAME sync; v68 (2026-11-17): lib/firebaseClient.js Google Analytics user_id, PAGES_CACHE_NAME sync (pages v54: GA4 tag on every app page); v67 (2026-11-17): PAGES_CACHE_NAME sync (pages v53: instructor Settings no longer writes Stripe status itself); v66 (2026-11-17): js/scripts.js stops quietly where morphext isn't loaded, PAGES_CACHE_NAME sync (pages v52: photo fallbacks in messages/friends); v65 (2026-11-17): video-call.js reads publicInstructors, PAGES_CACHE_NAME sync (pages v51: other people's profiles from publicUsers/publicInstructors); v64 (2026-11-16): push-notifications.js enable flow can no longer hang (time limits, clear outcome), i18n-strings.js outcome messages; v63 (2026-11-16): PAGES_CACHE_NAME sync (pages v50: chat stays on newest message when the keyboard opens); v62 (2026-11-16): i18n-strings.js new iPhone install steps (page menu → Share), PAGES_CACHE_NAME sync; v61 (2026-11-16): push-notifications.js instructor booking reminder, i18n-strings.js (reminder + booking notice), PAGES_CACHE_NAME sync; v60 (2026-11-16): js/save-word-widget.js input font 16px (stops iOS focus zoom), PAGES_CACHE_NAME sync; v59 (2026-11-15): lib/firebaseClient.js daily usage record (appUsage), js/adventures.js usage count, PAGES_CACHE_NAME sync; v58 (2026-11-15): PAGES_CACHE_NAME sync (pages v45: security escaping across profile/admin/booking pages); v57 (2026-11-15): PAGES_CACHE_NAME sync (pages v44: messages.html escaping fix); v56 (2026-11-15): i18n-strings.js chat search + Copy link, night.css, PAGES_CACHE_NAME sync; v55 (2026-11-15): new js/install-nudge.js, lib/firebaseClient.js installed-app stamp, i18n-strings.js reminder card, night.css, PAGES_CACHE_NAME sync; v54 (2026-11-15): i18n-strings.js install-page (get-app.html) strings, images/app-qr.svg; v53 (2026-11-15): Instructors header with lesson picture (i18n-strings.js, night.css, images/online_teacher.jpg + online_student.jpg), PAGES_CACHE_NAME sync; v52 (2026-11-14): i18n-strings.js "All Countries" / "Any Price" filter options; v51 (2026-11-14): i18n-strings.js Instructors header (how booking works), night.css, PAGES_CACHE_NAME sync; v50 (2026-11-14): i18n-strings.js chat load-error strings, night.css, PAGES_CACHE_NAME sync; v49 (2026-11-13): i18n-strings.js "Show the word", night.css, PAGES_CACHE_NAME sync; v48 (2026-11-13): i18n.js toEnglish() matches French thin spaces; v47 (2026-11-13): French interface (i18n.js fr, i18n-strings.js fr table), Arabic shown with the Egyptian flag; v46 (2026-11-13): Arabic interface (i18n.js RTL + plural forms, i18n-strings.js ar table, app-shell.js direction-aware header, new css/rtl.css), PAGES_CACHE_NAME sync; v45 (2026-11-13): adventures.js Spanish/Portuguese explanation overlays; v44 (2026-11-13): quiz question types (i18n-strings.js labels, PAGES_CACHE_NAME sync); v43 (2026-11-13): PAGES_CACHE_NAME sync (pages v35: vocab-quiz answer de-dup); v42 (2026-11-13): AI quizzes off — i18n-strings.js reminder text, PAGES_CACHE_NAME sync; v41 (2026-11-13): PAGES_CACHE_NAME sync in app-shell.js (pages v33: English word bank in vocab-quiz.html); v40 (2026-11-13): translations phase 2 batch C (instructor Settings, Calendar, Earnings); v39 (2026-11-13): translations phase 2 batch B (Friends, Instructors, instructor profile/booking), i18n.js word contexts; v38 (2026-11-13): translations phase 2 batch A (learning pages), i18n.js name rules; v37 (2026-11-12): interface language (new js/i18n.js + js/i18n-strings.js, app-shell.js language picker, flag-emoji.js on all shell pages); v36 (2026-11-12): night.css regenerated for the instructor Settings layout; v35 (2026-11-12): night.css regenerated for the new student Settings layout; page-transitions.js swallows skipped-transition rejections; v34 (2026-11-12): tab bar updates in place instead of rebuilding (lost taps), instant tab-to-tab switches (app-shell.js, page-transitions.js), PAGES_CACHE_NAME sync; v33 (2026-11-12): tab-bar capsule sized to each tab, symmetric at both screen edges (app-shell.js); v32 (2026-11-12): app-shell.js loads before first paint (tab bar no longer rises in during page change), label-width tabs + measured glider; v31 (2026-11-06): PAGES_CACHE_NAME sync in app-shell.js; v30 (2026-11-03): PAGES_CACHE_NAME sync in app-shell.js; v29 (2026-11-03): video-call.js/.css call reliability fixes (camera-off card, dropped-call notice, auto-rejoin, tab handover, muted hint); v28: tab-bar glider, one continuous slide (app-shell.js); v27: tokens.css overscroll-behavior (tab bar no longer bounces); v26: PAGES_CACHE_NAME sync in app-shell.js; v25: rollback of v24 (offline-cache change broke iPhone); v24: Firestore offline cache (lib/firebaseClient.js), Firebase preconnect (app-shell.js); v23: PAGES_CACHE_NAME sync in app-shell.js; v22: js/adventures.js, js/flag-emoji.js, tokens.css .flag-emoji, page-transitions depths; v21: video-call pre-join back/Not now buttons; v20: video-call.js/.css/.html synced with main (screen-share rewrite) + overlay layout; v19: video-call.js screen-share token uid; v18 (2026-10-20): video-call.js/.css auto-end forgotten calls; v17: webfonts/TwemojiCountryFlags.woff2; v16: lib/firebaseClient.js stamps users.lastActiveAt; v15: PAGES_CACHE_NAME sync in app-shell.js; v14: Earnings tab → earnings page (app-shell.js, page-transitions.js); v13: js/unread-messages.js counts chats marked unread; v12: press feedback (app-shell.js), directional slides (tokens.css + new js/page-transitions.js); v11: skeleton styles in css/tokens.css; v9 (2026-10-19): js/app-shell.js tab-bar glider; v10 same day: page transitions (css/tokens.css + app-shell parts)
      plugins: [new workbox.expiration.ExpirationPlugin({ maxAgeSeconds: 24 * 60 * 60, maxEntries: 200 })],
    })
  );

  // Firebase SDK (www.gstatic.com/firebasejs/<version>/…): every app page
  // loads ~190 KB of it (~740 KB unzipped). It was only ever held by the
  // browser's own HTTP cache, which iOS clears aggressively for home-screen
  // apps — so after a clear-out, the next tab opened had to download it all
  // again before anything could load. The URL contains the SDK version, so
  // its contents never change: safe to keep for good. Upgrading the SDK
  // changes the URLs, which simply fetches the new copies.
  workbox.routing.registerRoute(
    ({ url }) => url.origin === "https://www.gstatic.com" && /^\/firebasejs\/\d+\.\d+\.\d+\//.test(url.pathname),
    new workbox.strategies.CacheFirst({
      cacheName: "linguabud-firebase-sdk",
      plugins: [
        new workbox.cacheableResponse.CacheableResponsePlugin({ statuses: [200] }),
        new workbox.expiration.ExpirationPlugin({ maxEntries: 30 }),
      ],
    })
  );

  // Google Fonts (2026-11-19). Every app page's <head> loads its font
  // stylesheet from fonts.googleapis.com, which blocks the page's first
  // render; with cross-page View Transitions the old page stays frozen (taps
  // ignored) until the new one renders — on a stalled connection that was
  // ~a minute. Keep copies so changing pages never waits on Google:
  // stylesheets served from cache and refreshed in the background, font
  // files cached for a year (their URLs are versioned).
  workbox.routing.registerRoute(
    ({ url }) => url.origin === "https://fonts.googleapis.com",
    new workbox.strategies.StaleWhileRevalidate({
      cacheName: "linguabud-google-fonts-css",
      plugins: [new workbox.cacheableResponse.CacheableResponsePlugin({ statuses: [0, 200] })],
    })
  );
  workbox.routing.registerRoute(
    ({ url }) => url.origin === "https://fonts.gstatic.com",
    new workbox.strategies.CacheFirst({
      cacheName: "linguabud-google-fonts",
      plugins: [
        new workbox.cacheableResponse.CacheableResponsePlugin({ statuses: [0, 200] }),
        new workbox.expiration.ExpirationPlugin({ maxEntries: 40, maxAgeSeconds: 365 * 24 * 60 * 60 }),
      ],
    })
  );

  // Offline fallback: only for same-origin navigations with no network and no cache.
  workbox.routing.setCatchHandler(async ({ event }) => {
    if (event.request.mode === "navigate" && SAME_ORIGIN({ url: new URL(event.request.url) })) {
      const cached = await workbox.precaching.matchPrecache("/offline.html");
      if (cached) return cached;
    }
    return Response.error();
  });
} else {
  // eslint-disable-next-line no-console
  console.error("[linguabud-sw] Workbox failed to load from CDN — running with no caching.");
}

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    Promise.all([
      self.clients.claim(),
      // Drop orphaned asset/page caches left behind by the renames above —
      // otherwise they just sit in Cache Storage unused, taking up space.
      // (linguabud-pages-v2 was missing from this list until 2026-07-29 —
      // add any future superseded bucket name here too.)
      caches.delete("linguabud-assets"),
      caches.delete("linguabud-assets-v2"),
      caches.delete("linguabud-assets-v3"),
      caches.delete("linguabud-assets-v4"),
      caches.delete("linguabud-assets-v5"),
      caches.delete("linguabud-assets-v6"),
      caches.delete("linguabud-assets-v7"),
      caches.delete("linguabud-assets-v8"),
      caches.delete("linguabud-assets-v9"),
      caches.delete("linguabud-assets-v10"),
      caches.delete("linguabud-assets-v11"),
      caches.delete("linguabud-assets-v12"),
      caches.delete("linguabud-assets-v13"),
      caches.delete("linguabud-assets-v14"),
      caches.delete("linguabud-assets-v15"),
      caches.delete("linguabud-assets-v16"),
      caches.delete("linguabud-assets-v17"),
      caches.delete("linguabud-assets-v18"),
      caches.delete("linguabud-assets-v19"),
      caches.delete("linguabud-assets-v20"),
      caches.delete("linguabud-assets-v21"),
      caches.delete("linguabud-assets-v22"),
      caches.delete("linguabud-assets-v23"),
      caches.delete("linguabud-assets-v24"),
      caches.delete("linguabud-assets-v25"),
      caches.delete("linguabud-assets-v26"),
      caches.delete("linguabud-assets-v27"),
      caches.delete("linguabud-assets-v28"),
      caches.delete("linguabud-assets-v29"),
      caches.delete("linguabud-assets-v30"),
      caches.delete("linguabud-assets-v31"),
      caches.delete("linguabud-assets-v32"),
      caches.delete("linguabud-assets-v33"),
      caches.delete("linguabud-assets-v34"),
      caches.delete("linguabud-assets-v35"),
      caches.delete("linguabud-assets-v36"),
      caches.delete("linguabud-assets-v37"),
      caches.delete("linguabud-assets-v38"),
      caches.delete("linguabud-assets-v39"),
      caches.delete("linguabud-assets-v40"),
      caches.delete("linguabud-assets-v41"),
      caches.delete("linguabud-assets-v42"),
      caches.delete("linguabud-assets-v43"),
      caches.delete("linguabud-assets-v44"),
      caches.delete("linguabud-assets-v45"),
      caches.delete("linguabud-assets-v46"),
      caches.delete("linguabud-assets-v47"),
      caches.delete("linguabud-assets-v48"),
      caches.delete("linguabud-assets-v49"),
      caches.delete("linguabud-assets-v50"),
      caches.delete("linguabud-assets-v51"),
      caches.delete("linguabud-assets-v52"),
      caches.delete("linguabud-assets-v53"),
      caches.delete("linguabud-assets-v54"),
      caches.delete("linguabud-assets-v55"),
      caches.delete("linguabud-assets-v56"),
      caches.delete("linguabud-assets-v57"),
      caches.delete("linguabud-assets-v58"),
      caches.delete("linguabud-assets-v59"),
      caches.delete("linguabud-assets-v60"),
      caches.delete("linguabud-assets-v61"),
      caches.delete("linguabud-assets-v62"),
      caches.delete("linguabud-assets-v63"),
      caches.delete("linguabud-assets-v64"),
      caches.delete("linguabud-assets-v65"),
      caches.delete("linguabud-assets-v66"),
      caches.delete("linguabud-assets-v67"),
      caches.delete("linguabud-assets-v68"),
      caches.delete("linguabud-assets-v69"),
      caches.delete("linguabud-assets-v70"),
      caches.delete("linguabud-assets-v71"),
      caches.delete("linguabud-assets-v72"),
      caches.delete("linguabud-assets-v73"),
      caches.delete("linguabud-pages"),
      caches.delete("linguabud-pages-v2"),
      caches.delete("linguabud-pages-v3"),
      caches.delete("linguabud-pages-v4"),
      caches.delete("linguabud-pages-v5"),
      caches.delete("linguabud-pages-v6"),
      caches.delete("linguabud-pages-v7"),
      caches.delete("linguabud-pages-v8"),
      caches.delete("linguabud-pages-v9"),
      caches.delete("linguabud-pages-v10"),
      caches.delete("linguabud-pages-v11"),
      caches.delete("linguabud-pages-v12"),
      caches.delete("linguabud-pages-v13"),
      caches.delete("linguabud-pages-v14"),
      caches.delete("linguabud-pages-v15"),
      caches.delete("linguabud-pages-v16"),
      caches.delete("linguabud-pages-v17"),
      caches.delete("linguabud-pages-v18"),
      caches.delete("linguabud-pages-v19"),
      caches.delete("linguabud-pages-v20"),
      caches.delete("linguabud-pages-v21"),
      caches.delete("linguabud-pages-v22"),
      caches.delete("linguabud-pages-v23"),
      caches.delete("linguabud-pages-v24"),
      caches.delete("linguabud-pages-v25"),
      caches.delete("linguabud-pages-v26"),
      caches.delete("linguabud-pages-v27"),
      caches.delete("linguabud-pages-v28"),
      caches.delete("linguabud-pages-v29"),
      caches.delete("linguabud-pages-v30"),
      caches.delete("linguabud-pages-v31"),
      caches.delete("linguabud-pages-v32"),
      caches.delete("linguabud-pages-v33"),
      caches.delete("linguabud-pages-v34"),
      caches.delete("linguabud-pages-v35"),
      caches.delete("linguabud-pages-v36"),
      caches.delete("linguabud-pages-v37"),
      caches.delete("linguabud-pages-v38"),
      caches.delete("linguabud-pages-v39"),
      caches.delete("linguabud-pages-v40"),
      caches.delete("linguabud-pages-v41"),
      caches.delete("linguabud-pages-v42"),
      caches.delete("linguabud-pages-v43"),
      caches.delete("linguabud-pages-v44"),
      caches.delete("linguabud-pages-v45"),
      caches.delete("linguabud-pages-v46"),
      caches.delete("linguabud-pages-v47"),
      caches.delete("linguabud-pages-v48"),
      caches.delete("linguabud-pages-v49"),
      caches.delete("linguabud-pages-v50"),
      caches.delete("linguabud-pages-v51"),
      caches.delete("linguabud-pages-v52"),
      caches.delete("linguabud-pages-v53"),
      caches.delete("linguabud-pages-v54"),
      caches.delete("linguabud-pages-v55"),
      caches.delete("linguabud-pages-v56"),
      caches.delete("linguabud-pages-v57"),
    ])
  );
});

// ── Push notifications ───────────────────────────────────────────────────
// Raw Push API, not the Firebase Messaging SW SDK — see js/push-notifications.js
// for why (avoids a second copy of firebaseConfig in a different SDK flavor,
// and known foreground/background double-notification pitfalls when mixing
// `notification`+`data` payloads). The server always sends data-only FCM
// messages, so this handler is always the one in control of what's shown.
// Push delivery log (2026-11-17): the last 20 pushes this install received
// and what happened to the badge/notification, kept in Cache Storage. The
// app uploads it to fcmTokens/{uid}.pushLog on its next open
// (js/push-notifications.js), so a missing badge can be traced to "never
// arrived" vs "arrived but the badge call failed".
const PUSH_LOG_CACHE = "lb-push-log";
async function logPush(entry) {
  try {
    const cache = await caches.open(PUSH_LOG_CACHE);
    const old = await cache.match("/__push-log");
    const list = old ? await old.json() : [];
    list.push(Object.assign({ t: Date.now() }, entry));
    await cache.put("/__push-log", new Response(JSON.stringify(list.slice(-20)), { headers: { "Content-Type": "application/json" } }));
  } catch (e) {
    // Diagnostics only — never let this affect the notification itself.
  }
}

// Safari / iOS web apps (any WebKit browser that isn't Chrome/Edge/Firefox
// on a desktop OS): every push must show a notification — see the
// foreground branch in the push handler below.
const APPLE_WEBKIT = (() => {
  const ua = (self.navigator && self.navigator.userAgent) || "";
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && /Safari\//.test(ua) && !/Chrome|Chromium|Edg|Firefox/.test(ua));
})();

self.addEventListener("push", (event) => {
  if (!event.data) return;
  let raw;
  try {
    raw = event.data.json();
  } catch {
    return;
  }
  // Defensive: handle both "payload fields at top level" (the expected shape
  // for a data-only admin-SDK send) and "payload nested under .data" in case
  // that assumption is ever wrong for a given browser/FCM delivery path.
  // Kept as the whole object (not destructured to a fixed field list) so any
  // extra fields a sender adds later (e.g. conversationId) pass through to
  // the page without needing another service worker edit.
  const payload = raw.data || raw;

  // Everything below — including the Badging API call — must run inside
  // waitUntil. Without it, the browser is free to kill this service worker
  // the instant the handler returns, which can happen before an async
  // setAppBadge() call actually resolves, silently dropping the badge
  // update. This used to be a fire-and-forget call outside waitUntil, which
  // is why the icon badge only reliably updated once something *else* (e.g.
  // opening then leaving the app, which runs the foreground listener in
  // js/unread-messages.js) kept the page/worker alive long enough for it to
  // land.
  event.waitUntil(
    (async () => {
      // Home-screen icon badge (Badging API) — updates the OS-level number
      // badge on the installed PWA's icon even while the app is fully
      // closed, using the count the server already computed (see
      // computeUnreadBadgeCount in functions/index.js). Applied unconditionally,
      // even for a title-less "badge-only" push sent while the *visible*
      // notification itself is debounced (see functions/index.js's
      // sendMessageNotification) — otherwise several messages arriving in a
      // row within the debounce window would leave the badge stuck showing
      // a stale, too-low count. The foreground/app-open equivalent lives in
      // js/unread-messages.js, driven by a live Firestore listener instead.
      // The Badging API's setAppBadge()/clearAppBadge() are spec'd on the
      // Navigator/WorkerNavigator interfaces, NOT on ServiceWorkerRegistration
      // (confirmed against MDN's Badging API reference and WebKit's own
      // "Badging for Home Screen Web Apps" post, whose canonical example
      // calls `self.navigator.setAppBadge(...)` inside a push handler).
      // This previously called `self.registration.setAppBadge`, which simply
      // doesn't exist on that object in any spec-compliant browser — the
      // `"setAppBadge" in self.registration` feature-detect silently
      // evaluated to false, so the badge call never ran, while
      // showNotification() a few lines below it still fired normally. That's
      // exactly why the visible notification always showed up but the badge
      // only ever updated via the foreground path in js/unread-messages.js.
      // Earlier testing (Playwright + a vm.createContext-mocked `self`) never
      // caught this because the mock object supplied a `registration.setAppBadge`
      // stub that doesn't exist on a real ServiceWorkerRegistration — feature-detected,
      // silently a no-op on any browser that doesn't support the Badging API at all
      // (e.g. Firefox).
      if (payload.badgeCount !== undefined && "setAppBadge" in self.navigator) {
        const n = parseInt(payload.badgeCount, 10);
        if (!isNaN(n)) {
          try {
            if (n > 0) await self.navigator.setAppBadge(n);
            else await self.navigator.clearAppBadge();
            payload.__badge = "set:" + n;
          } catch (e) {
            // Badge failures are cosmetic — never worth surfacing to the user.
            payload.__badge = "error:" + ((e && e.name) || "unknown");
          }
        }
      }

      if (!payload.title) return; // defensive only — every real push type now always sends a title (see functions/index.js)

      const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const focused = clients.find((c) => c.focused);
      if (focused) {
        // Foreground: let the open page show its own in-app toast instead of
        // a redundant OS-level notification — see js/push-notifications.js.
        focused.postMessage({ type: "lb-push-foreground", payload });
        // Apple (2026-11-19): Safari/iOS counts a push that shows no
        // notification as "silent" and, after a few, cancels the app's push
        // subscription (Settings still says Allowed, but nothing arrives).
        // Chatting live in the app made exactly that happen. So on Apple we
        // still show the notification, then remove it a moment later: the
        // in-app banner is what the person sees.
        if (APPLE_WEBKIT) {
          const tag = (payload.conversationId ? `lb-conversation-${payload.conversationId}` : (payload.tag || "lb-push")) + "-fg";
          try {
            await self.registration.showNotification(payload.title, {
              body: payload.body, icon: "/icons/icon-192.png", badge: "/icons/icon-192.png",
              data: payload, tag, renotify: false, silent: true,
            });
            await new Promise((r) => setTimeout(r, 700));
            (await self.registration.getNotifications({ tag })).forEach((n) => n.close());
          } catch (e) { /* never break the in-app path */ }
        }
        await logPush({ badge: payload.__badge || ("setAppBadge" in self.navigator ? "no-count" : "unsupported"), shown: APPLE_WEBKIT ? "foreground+shown" : "foreground" });
        return;
      }
      await logPush({ badge: payload.__badge || ("setAppBadge" in self.navigator ? "no-count" : "unsupported"), shown: "notification" });
      await self.registration.showNotification(payload.title, {
        body: payload.body,
        icon: "/icons/icon-192.png",
        badge: "/icons/icon-192.png",
        // Keep the whole payload (not just .url) — conversationId etc. need
        // to survive into notificationclick below so it can deep-link
        // instead of just landing on the generic page.
        data: payload,
        // A stable tag per conversation (falling back to one shared tag for
        // non-conversation pushes) collapses rapid-fire notifications into a
        // single updating one instead of stacking a banner per message —
        // renotify:false keeps that update silent (no repeat alert/buzz).
        // This is what replaced the old debounce-the-notification approach:
        // that suppressed showNotification() outright for messages arriving
        // within 5 minutes of each other, which is exactly what iOS Safari
        // treats as a "silent push" and revokes the subscription over — see
        // functions/index.js's sendMessageNotification for the full story.
        // Booking pushes send their own per-booking tag so two bookings (or a
        // booking and a quiz reminder) never silently replace each other.
        tag: payload.conversationId ? `lb-conversation-${payload.conversationId}` : (payload.tag || "lb-push"),
        renotify: false,
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  let url = data.url || "/";
  // Message pushes carry a conversationId alongside url:'/messages' — fold it
  // in as a query param so the destination page knows which thread to open,
  // instead of just landing on the generic messages list.
  if (data.conversationId) {
    url += (url.includes("?") ? "&" : "?") + "conversationId=" + encodeURIComponent(data.conversationId);
  }
  // Scheduled quiz pushes (Phase 4) carry the first ready language alongside
  // url:'/vocab-quiz' — same folding pattern, so vocab-quiz.html can
  // pre-select it instead of landing on whatever language happened to be
  // selected last time.
  if (data.language) {
    url += (url.includes("?") ? "&" : "?") + "language=" + encodeURIComponent(data.language);
  }
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if (client.url.startsWith(self.location.origin) && "focus" in client) {
          if ("navigate" in client) client.navigate(url);
          return client.focus();
        }
      }
      return self.clients.openWindow(url);
    })
  );
});
