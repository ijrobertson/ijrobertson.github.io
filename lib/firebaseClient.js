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

if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnectFirestore();
  });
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
