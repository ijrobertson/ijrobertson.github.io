// Firebase Client for Lingua Bud
// Using ES modules from CDN for static hosting compatibility

import { initializeApp } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-app.js";
import { getAuth, setPersistence, browserLocalPersistence, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut as _signOut, onAuthStateChanged as _onAuthStateChanged, deleteUser, sendPasswordResetEmail, verifyPasswordResetCode, confirmPasswordReset, connectAuthEmulator } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-auth.js";
import { getFirestore, increment, doc, getDoc, getDocFromServer, getDocsFromServer, setDoc, deleteDoc, collection, collectionGroup, getDocs, addDoc, query, where, orderBy, limit, startAfter, onSnapshot, serverTimestamp, updateDoc, arrayUnion, arrayRemove, connectFirestoreEmulator, disableNetwork, enableNetwork } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-firestore.js";
import { getStorage, ref, uploadBytes, uploadBytesResumable, getDownloadURL, connectStorageEmulator } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-storage.js";
import { getFunctions, httpsCallable, connectFunctionsEmulator } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-functions.js";
import { getMessaging, getToken, deleteToken } from "https://www.gstatic.com/firebasejs/10.7.0/firebase-messaging.js";

// Firebase configuration
const firebaseConfig = {
  apiKey: "AIzaSyCQkMgY7a6t-qEcBiAO2tAhsdwbEIy9KKI",
  authDomain: "linguabud-9a942.firebaseapp.com",
  projectId: "linguabud-9a942",
  storageBucket: "linguabud-9a942.firebasestorage.app",
  messagingSenderId: "752734519356",
  appId: "1:752734519356:web:d85200d4c3dd6728e44339",
  measurementId: "G-2BEQ0MFFR6"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
const auth = getAuth(app);

// Keep users logged in across browser restarts unless they explicitly sign out
setPersistence(auth, browserLocalPersistence).catch(err => console.warn('Auth persistence error:', err));

const db = getFirestore(app);
const storage = getStorage(app);
const functions = getFunctions(app);

// Connect to Firebase Emulators for local development
// Check if running locally (localhost, 127.0.0.1, or private IP ranges)
const isLocal = location.hostname === 'localhost'
  || location.hostname === '127.0.0.1'
  || location.hostname.startsWith('192.168.')
  || location.hostname.startsWith('172.')
  || location.hostname.startsWith('10.');

if (isLocal) {
  // Use the same hostname as the web app to connect to emulators
  const emulatorHost = location.hostname;

  try {
    connectAuthEmulator(auth, `http://${emulatorHost}:9099`, { disableWarnings: true });
    connectFirestoreEmulator(db, emulatorHost, 8080);
    connectStorageEmulator(storage, emulatorHost, 9199);
    connectFunctionsEmulator(functions, emulatorHost, 5001);
    console.log(`🔧 Connected to Firebase Emulators at ${emulatorHost}`);
  } catch (error) {
    console.warn('Failed to connect to emulators:', error);
  }
}

// ── Sign-out clears the home-screen icon badge ──────────────────────────────
//
// Every page that lets a user log out already imports `signOut` from this
// shared module (rather than duplicating sign-out logic — see js/app-shell.js's
// `lb-logout` event), so wrapping it here is the one place that guarantees
// the previous user's unread-message badge doesn't linger on the icon after
// logout, without needing an edit to every one of those pages. Cleared
// *before* the underlying signOut() call (not deferred to whatever page loads
// next) so it isn't racing the page's own post-signOut redirect.
async function signOut(authInstance) {
  try {
    if (typeof navigator !== 'undefined' && 'clearAppBadge' in navigator) {
      await navigator.clearAppBadge();
    }
  } catch (e) {
    // Badge failures are cosmetic — never worth blocking sign-out over.
  }
  try { localStorage.removeItem('lb_ga_uid'); localStorage.removeItem('lb-account-type'); } catch (e) {} // lb-account-type: parent-account tab bar (2026-11-22)
  try { localStorage.removeItem('lb-shell-unread'); localStorage.removeItem('lb-shell-streak'); localStorage.removeItem('lb-shell-alerts'); } catch (e) {} // tab-bar caches
  try { localStorage.removeItem('lb_chat_users_v1'); localStorage.removeItem('lb_chat_list_v1'); localStorage.removeItem('lb_chat_msgs_v1'); } catch (e) {} // Messages' on-device copies (names, chat list, recent messages)
  return _signOut(authInstance);
}

// ── Mobile-safe onAuthStateChanged ──────────────────────────────────────────
//
// Problem: on mobile (iOS Safari, Chrome Android), Firebase can fire the raw
// onAuthStateChanged callback with null BEFORE it finishes reading the persisted
// auth token from IndexedDB. Pages that redirect unauthenticated users to login
// see this false null and redirect — even though the user is logged in.
//
// Fix strategy:
//  1. Register _onAuthStateChanged immediately so pages are never stuck forever.
//  2. If the first value is a real user (non-null), call the callback right away —
//     a logged-in result is never a false positive.
//  3. If the first value is null, hold it until authStateReady() settles (or a
//     5-second timeout fires). Only then forward null to the page, confirming the
//     user really is not logged in.
//  4. After the initial settle, all subsequent calls (sign-in / sign-out events)
//     pass through immediately — normal behaviour is restored.
//
const AUTH_READY_TIMEOUT_MS = 5000;

function onAuthStateChanged(authInstance, callback) {
  // Build a promise that resolves once Firebase has definitively read auth state
  // from storage, or after AUTH_READY_TIMEOUT_MS if it hangs (iOS IndexedDB issue).
  let readyPromise;
  try {
    const rawReady = (typeof authInstance.authStateReady === 'function')
      ? authInstance.authStateReady()
      : Promise.resolve();
    readyPromise = Promise.race([
      rawReady,
      new Promise(resolve => setTimeout(resolve, AUTH_READY_TIMEOUT_MS))
    ]);
  } catch(e) {
    readyPromise = Promise.resolve();
  }

  let authStateResolved = false;
  readyPromise
    .then(() => { authStateResolved = true; })
    .catch(() => { authStateResolved = true; });

  // lastUser tracks the most recent value so deferred null checks stay correct.
  let lastUser;

  const unsub = _onAuthStateChanged(authInstance, (user) => {
    lastUser = user;

    if (user !== null) {
      // Logged-in state is never a false positive — forward immediately.
      callback(user);
    } else if (authStateResolved) {
      // Auth state already settled — null means genuinely not logged in.
      callback(null);
    } else {
      // null arrived before storage read finished — wait for confirmation
      // before forwarding, to avoid false logouts on mobile.
      readyPromise
        .then(() => { if (lastUser === null) callback(null); })
        .catch(() => { if (lastUser === null) callback(null); });
    }
  });

  return unsub;
}

// ── Force a Firestore reconnect after the tab/app comes back from background ──
//
// Problem: on mobile (backgrounding the browser/PWA, locking the screen,
// switching wifi ↔ cellular), the WebChannel connection Firestore's SDK uses
// for onSnapshot listeners and in-flight writes can go stale without the SDK
// noticing — a send can sit "in flight" indefinitely, and a live listener
// stops receiving updates, until something forces a reconnect. This is why a
// chat message can look stuck (still showing "Sending...", or the sent text
// just not appearing) until the user manually leaves and reopens the
// conversation, which happens to force a fresh listener.
//
// Fix: cycle the network connection (drop + reconnect) whenever the page
// becomes visible again or the browser reports it's back online, so any
// writes/listeners silently stuck on a dead connection get flushed
// automatically instead of requiring a manual re-navigate.
let reconnectInFlight = false;
async function reconnectFirestore() {
  if (reconnectInFlight) return;
  reconnectInFlight = true;
  try {
    await disableNetwork(db);
    await enableNetwork(db);
  } catch (e) {
    // Non-critical — worst case the connection recovers on its own.
  } finally {
    reconnectInFlight = false;
  }
}

// ── Coming back to the app after time in the background (2026-11-30) ────
//
// Ian: "if you have the app open in the background for a while it won't load
// properly when you click back into it". On resume the page used to get only
// the reconnect above, so:
//   - most pages load their data once, so after hours away they showed
//     hours-old information (lessons, lists, profiles) as if it were current;
//   - if the connection didn't actually recover (common after iOS has frozen
//     the app for a long time), nothing noticed and nothing retried.
// Now, on every return:
//   1. Away 15 min or more on an app page → reload it straight away (a few
//      hundred ms from the service-worker cache), unless the person is in the
//      middle of something (typed text, an open dialog, a video call). Pages
//      can say where to come back to via window.__lbResumeUrl() (Messages
//      reopens the chat that was open).
//   2. Otherwise (away 30 s or more) → reconnect, then check a real server
//      round trip answers within 8 s; if it doesn't, reconnect once more and
//      re-check; still dead while online → reload (same safety rules).
// What happened is kept in localStorage and uploaded to fcmTokens/{uid}
// .resumeLog on the next healthy check, so a bad resume can be traced.
const RESUME_RELOAD_AFTER_MS = 15 * 60 * 1000;
const RESUME_CHECK_AFTER_MS = 30 * 1000;
const RESUME_PROBE_TIMEOUT_MS = 8000;
const RESUME_LOG_KEY = 'lb-resume-log';
let hiddenAt = (typeof document !== 'undefined' && document.visibilityState === 'hidden') ? Date.now() : 0;
let resumeBusy = false;

function withTimeoutMs(promise, ms) {
  let t;
  return Promise.race([promise, new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timeout')), ms); })])
    .finally(() => clearTimeout(t));
}

function logResume(entry) {
  try {
    const log = JSON.parse(localStorage.getItem(RESUME_LOG_KEY) || '[]');
    log.push({ at: new Date().toISOString(), page: location.pathname, standalone: isInstalledApp(), ...entry });
    localStorage.setItem(RESUME_LOG_KEY, JSON.stringify(log.slice(-20)));
  } catch (e) { /* diagnostics only */ }
}

async function uploadResumeLog() {
  try {
    const uid = auth.currentUser && auth.currentUser.uid;
    const raw = localStorage.getItem(RESUME_LOG_KEY);
    if (!uid || !raw || raw === '[]') return;
    await setDoc(doc(db, 'fcmTokens', uid), { resumeLog: JSON.parse(raw), resumeLogAt: serverTimestamp() }, { merge: true });
    localStorage.removeItem(RESUME_LOG_KEY);
  } catch (e) { /* try again next time */ }
}

// Somewhere the person would lose something if the page reloaded now.
function resumeReloadBlocked() {
  if (typeof window.__lbNoResumeReload === 'function' ? window.__lbNoResumeReload() : window.__lbNoResumeReload) return 'page';
  if (/^\/video-call/.test(location.pathname)) return 'video-call';
  if (!document.querySelector('lb-app-shell')) return 'not-app-page';
  if (document.querySelector('.modal.show, dialog[open], [aria-modal="true"]:not([hidden])')) return 'dialog';
  // Pages' own pop-ups (cancel lesson, homework, availability dates…): any
  // fixed-position element named *modal*/*sheet* that's on screen.
  for (const el of document.querySelectorAll('[class*="modal"], [class*="sheet"], [id*="modal"], [id*="Modal"]')) {
    const cs = getComputedStyle(el);
    if (cs.position === 'fixed' && cs.display !== 'none' && cs.visibility !== 'hidden' && el.getClientRects().length) return 'dialog';
  }
  for (const f of typedFields) {
    if (f.id === 'messageInput') continue; // Messages keeps its draft (restored after reload)
    if (f.isConnected && (f.isContentEditable ? f.textContent.trim() : f.value)) return 'typed-text';
  }
  return null;
}
// Fields the person typed into themselves (not ones a page filled in), e.g.
// a half-written review or profile edit. Messages' own draft is saved anyway.
const typedFields = new Set();
if (typeof document !== 'undefined') {
  document.addEventListener('input', (e) => {
    if (e.isTrusted && e.target && (e.target.matches?.('input, textarea') || e.target.isContentEditable)) typedFields.add(e.target);
  }, true);
}

async function reloadForResume(reason) {
  const blocked = resumeReloadBlocked();
  if (blocked) { logResume({ action: 'reload-skipped', reason, blocked }); return false; }
  // Never loop: at most one resume reload a minute.
  try {
    const last = Number(sessionStorage.getItem('lb-resume-reload-at') || 0);
    if (Date.now() - last < 60 * 1000) { logResume({ action: 'reload-skipped', reason, blocked: 'recent' }); return false; }
    sessionStorage.setItem('lb-resume-reload-at', String(Date.now()));
  } catch (e) {}
  logResume({ action: 'reload', reason });
  let target = location.href;
  try { target = (window.__lbResumeUrl && window.__lbResumeUrl()) || location.href; } catch (e) {}
  // If a new version of the app is waiting, js/app-shell.js reloads into it
  // on controllerchange — let that happen instead of reloading twice.
  try {
    const reg = await withTimeoutMs(navigator.serviceWorker.getRegistration(), 1500);
    if (reg) {
      await withTimeoutMs(reg.update(), 2500).catch(() => {});
      if (reg.installing || reg.waiting) {
        await new Promise((r) => setTimeout(r, 2500));
        if (window.__lbReloading) return true;
      }
    }
  } catch (e) {}
  if (window.__lbReloading) return true;
  window.__lbReloading = true;
  if (target !== location.href) location.replace(target); else location.reload();
  return true;
}

async function serverAnswers() {
  const user = auth.currentUser;
  if (!user) return true; // signed out: nothing of ours to check
  await withTimeoutMs((async () => {
    await user.getIdToken();
    await getDocFromServer(doc(db, 'fcmTokens', user.uid));
  })(), RESUME_PROBE_TIMEOUT_MS);
  return true;
}

async function onAppResume() {
  const away = hiddenAt ? Date.now() - hiddenAt : 0;
  hiddenAt = 0;
  if (resumeBusy) return;
  resumeBusy = true;
  const started = Date.now();
  try {
    if (away >= RESUME_RELOAD_AFTER_MS && navigator.onLine !== false) {
      if (await reloadForResume('away-' + Math.round(away / 60000) + 'min')) return;
    }
    const reconnecting = withTimeoutMs(reconnectFirestore(), 5000).catch(() => {});
    if (away < RESUME_CHECK_AFTER_MS || !auth.currentUser) return;
    await reconnecting; // checking mid-reconnect would always "fail" once
    try {
      await serverAnswers();
      uploadResumeLog();
      return;
    } catch (e1) {
      await withTimeoutMs((async () => { reconnectInFlight = false; await reconnectFirestore(); })(), 5000).catch(() => {});
      try {
        await serverAnswers();
        logResume({ action: 'recovered-after-reconnect', away, ms: Date.now() - started });
        uploadResumeLog();
        return;
      } catch (e2) {
        if (navigator.onLine === false) { logResume({ action: 'offline', away }); return; }
        await reloadForResume('no-server-answer');
      }
    }
  } finally {
    resumeBusy = false;
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
    onAppResume();
  });
  // A page restored from the back/forward cache never fired "hidden" in
  // this copy — count from when it was put away.
  window.addEventListener('pagehide', () => { hiddenAt = Date.now(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) onAppResume(); });
  window.addEventListener('online', reconnectFirestore);
}

// ── Last-active stamp ─────────────────────────────────────────────────────
//
// Records users/{uid}.lastActiveAt so the home page and connect.html can show
// the most recently active students first. Stamped when a signed-in user
// opens any page or returns to the tab, at most once per 15 minutes per
// browser to keep writes low. (Same as main's lib/firebaseClient.js.)
//
// updateDoc, never setDoc: accounts without a users doc (e.g. instructor-only)
// are skipped rather than given one, since creating a users doc fires the
// student welcome-email trigger.
const ACTIVE_STAMP_INTERVAL_MS = 15 * 60 * 1000;

async function stampLastActive() {
  const user = auth.currentUser;
  if (!user) return;
  const key = 'lb_lastActiveStamp_' + user.uid;
  try {
    if (Date.now() - Number(localStorage.getItem(key) || 0) < ACTIVE_STAMP_INTERVAL_MS) return;
    localStorage.setItem(key, String(Date.now()));
  } catch (_) { /* storage blocked — still stamp, just unthrottled */ }
  try {
    await updateDoc(doc(db, 'users', user.uid), { lastActiveAt: serverTimestamp() });
  } catch (_) {
    // No users doc yet (mid-signup / instructor-only) or offline — non-critical
  }
}

// ── Installed-app stamp (Admin → Analytics → Mobile App) ─────────────────
//
// When a signed-in person is using the INSTALLED app (home-screen / standalone,
// not a browser tab), records appInstalls/{uid} = { platform, firstOpenedAt,
// lastOpenedAt }. At most once per 6 hours per device. A separate collection
// (not users/{uid}) so instructor-only accounts are counted too, nothing is
// added to the publicly readable profile, and no profile trigger fires.
// firestore.rules: owner may write only these three fields; admins read.
const APP_STAMP_INTERVAL_MS = 6 * 60 * 60 * 1000;

function isInstalledApp() {
  try {
    return (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) || window.navigator.standalone === true;
  } catch (_) { return false; }
}

async function stampAppOpen() {
  const user = auth.currentUser;
  if (!user || typeof window === 'undefined' || !isInstalledApp()) return;
  const key = 'lb_appOpenStamp_' + user.uid;
  const firstKey = 'lb_appFirstStamped_' + user.uid;
  let knownFirst = false;
  try {
    if (Date.now() - Number(localStorage.getItem(key) || 0) < APP_STAMP_INTERVAL_MS) return;
    localStorage.setItem(key, String(Date.now()));
    knownFirst = localStorage.getItem(firstKey) === '1';
  } catch (_) { /* storage blocked — still stamp */ }
  try {
    const ua = navigator.userAgent || '';
    const platform = (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) ? 'ios'
                   : /Android/i.test(ua) ? 'android' : 'desktop';
    const ref = doc(db, 'appInstalls', user.uid);
    const data = { platform, lastOpenedAt: serverTimestamp() };
    if (!knownFirst) {
      const snap = await getDoc(ref);
      if (!snap.exists()) data.firstOpenedAt = serverTimestamp();
    }
    await setDoc(ref, data, { merge: true });
    try { localStorage.setItem(firstKey, '1'); } catch (_) {}
  } catch (_) {
    // Offline or rules not yet allowing it — non-critical, never affects the app
  }
}

// ── Daily usage record (Admin → App Analytics) ────────────────────────────
//
// One small doc per signed-in person per day: appUsage/{uid}_{YYYY-MM-DD}
// (their local date) = { uid, date, platform, installed, pages: {name: views},
// quizzes, adventures, lastAt }. Page views count each page open; quiz and
// adventure completions are added by trackUsage() from those pages. Only
// counts — no content of anything anyone wrote. Admin reads it to see who
// is active, which pages get used, quiz/Adventure use and daily streaks.
// firestore.rules: owner writes only their own doc and these fields.
const USAGE_PAGE_RE = /^[a-z0-9-]{1,40}$/;

function usageDocRef(uid) {
  // The person's own calendar day, so streaks follow their real days.
  const d = new Date();
  const date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  return { ref: doc(db, 'appUsage', uid + '_' + date), date };
}

function usagePlatform() {
  const ua = navigator.userAgent || '';
  return (/iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) ? 'ios'
       : /Android/i.test(ua) ? 'android' : 'desktop';
}

async function writeUsage(extra) {
  const user = auth.currentUser;
  if (!user || typeof window === 'undefined') return;
  try {
    const { ref, date } = usageDocRef(user.uid);
    const data = { uid: user.uid, date, platform: usagePlatform(), lastAt: serverTimestamp(), ...extra };
    if (isInstalledApp()) data.installed = true;
    await setDoc(ref, data, { merge: true });
  } catch (_) { /* offline / not allowed — never affects the app */ }
}

// Page view: once per page load, after sign-in is known.
let usagePageCounted = false;
function trackPageView() {
  if (usagePageCounted || typeof location === 'undefined') return;
  let name = location.pathname.replace(/^\/+|\/+$/g, '').replace(/\.html$/i, '').toLowerCase() || 'index';
  if (!USAGE_PAGE_RE.test(name)) return;
  usagePageCounted = true;
  writeUsage({ pages: { [name]: increment(1) } });
}

// Called by pages when something worth counting finishes ('quiz', 'adventure').
function trackUsage(kind) {
  if (kind === 'quiz' || kind === 'adventure') markActiveDay();
  if (kind === 'quiz') return writeUsage({ quizzes: increment(1) });
  if (kind === 'adventure') return writeUsage({ adventures: increment(1) });
}

// ── Streak activity (2026-11-18) ─────────────────────────────────────────────
// A streak day = a day with real learning: a finished quiz, Adventure or
// Culture Guide lesson, a saved word, or an attended lesson (home.html
// computeStreak). Quizzes/Adventures/Culture lessons mark the day on the
// person's own users/{uid}.activeDays map (private; not copied to
// publicUsers), and the header's remembered streak is bumped right away so
// the flame updates without a visit to Learn.
function localDayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
function localDayNum(d = new Date()) {
  return Math.floor((d.getTime() - d.getTimezoneOffset() * 60000) / 86400000);
}
function bumpStreakCache() {
  try {
    const today = localDayNum();
    const v = JSON.parse(localStorage.getItem('lb-shell-streak') || 'null');
    let n = 1;
    if (v && Number.isFinite(v.n)) {
      if (v.day === today) n = v.counted === false ? v.n + 1 : Math.max(v.n, 1); // counted/unknown: already includes today
      else if (v.day === today - 1 && v.counted === true) n = v.n + 1;          // yesterday was active: continue
    }
    localStorage.setItem('lb-shell-streak', JSON.stringify({ n, day: today, counted: true }));
    const shell = document.querySelector('lb-app-shell');
    if (shell) shell.setAttribute('streak', String(n));
    localStorage.setItem('lb-shell-streak', JSON.stringify({ n, day: today, counted: true }));
  } catch (e) {}
}
async function markActiveDay() {
  const user = auth.currentUser;
  if (!user) return;
  bumpStreakCache();
  try { await updateDoc(doc(db, 'users', user.uid), { [`activeDays.${localDayKey()}`]: true }); } catch (e) {}
}
if (typeof window !== 'undefined') window.lbMarkActiveDay = markActiveDay;
if (typeof window !== 'undefined') window.lbTrackUsage = trackUsage;

// Google Analytics (2026-11-17): tag signed-in visits with the account's
// uid (no name or email; Google doesn't allow personal data) so a person can
// be looked up in GA's User explorer and matched with the admin page.
function tagAnalyticsUser(user) {
  try { localStorage.setItem('lb_ga_uid', user.uid); } catch (e) {}  // read by each page's GA tag at load
  try { if (typeof window !== 'undefined' && typeof window.gtag === 'function') window.gtag('set', { user_id: user.uid }); } catch (e) {}
}
// Interface language on the profile (2026-11-18) so streak reminders are
// sent in it (functions/streakReminders.js). Only written when it changes.
function syncUiLang(user) {
  setTimeout(() => {
    try {
      const lang = (window.lbI18n && window.lbI18n.lang) || localStorage.getItem('lb-lang') || 'en';
      const mark = user.uid + ':' + lang;
      if (localStorage.getItem('lb_uilang_synced') === mark) return;
      updateDoc(doc(db, 'users', user.uid), { uiLang: lang })
        .then(() => { try { localStorage.setItem('lb_uilang_synced', mark); } catch (e) {} })
        .catch(() => {});
    } catch (e) {}
  }, 3000);
}
_onAuthStateChanged(auth, (user) => { if (user) { tagAnalyticsUser(user); stampLastActive(); stampAppOpen(); trackPageView(); syncUiLang(user); } });
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { stampLastActive(); stampAppOpen(); }
  });
}

// Export everything needed by other files
export {
  trackUsage,
  app,
  auth,
  db,
  storage,
  functions,
  // Lets a page nudge a stuck operation (e.g. a chat send stalled well past
  // when it should have resolved) into recovering immediately, instead of
  // only recovering passively on the next visibilitychange/online event.
  reconnectFirestore,
  // Not constructed here (getMessaging(app) can throw in unsupported browsers/
  // insecure contexts) — js/push-notifications.js calls getMessaging(app) itself,
  // lazily and inside a try/catch, so an unsupported browser only fails gracefully
  // within the push flow rather than breaking this shared, universally-imported module.
  getMessaging,
  getToken,
  deleteToken,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  onAuthStateChanged,
  deleteUser,
  doc,
  getDoc,
  getDocFromServer,
  getDocsFromServer,
  increment,
  setDoc,
  deleteDoc,
  collection,
  getDocs,
  addDoc,
  collectionGroup,
  query,
  where,
  orderBy,
  limit,
  startAfter,
  onSnapshot,
  serverTimestamp,
  updateDoc,
  arrayUnion,
  arrayRemove,
  ref,
  uploadBytes,
  uploadBytesResumable,
  getDownloadURL,
  httpsCallable,
  sendPasswordResetEmail,
  verifyPasswordResetCode,
  confirmPasswordReset
};
