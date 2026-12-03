# Lingua Bud — Architecture Reference

Deeper reference for CLAUDE.md. Verified against the repo on 2026-12-03; if code disagrees, trust the code and fix this file.

## Two products, one Firebase project
- **Marketplace** (this repo): static site at linguabud.com where students book paid lessons with instructors, plus free language resources.
- **Mobile/PWA app** at app.linguabud.com lives in a *separate* repo/branch. It shares this Firebase project (`linguabud-9a942`), Firestore rules and Cloud Functions. Recent commits say rules, `publicProfiles` and functions are "deployed from the app branch" — so changes to `firestore.rules` / `functions/` here may need mirroring there. Ask before diverging.

## Hosting
- Primary: GitHub Pages from `main` (CNAME `linguabud.com`, `.nojekyll`). Push = live.
- Secondary: Firebase Hosting (`npm run deploy:pwa`, serves `.`; cleanUrls, `.html` → 301 to extensionless). After deploy, `scripts/check-hosting-secrets.sh` confirms private files (functions/, rules, firebase.json) aren't served — keep `firebase.json` `hosting.ignore` intact.
- Internal links are extensionless (`href="learn-french"`, `/dashboard`); the legacy `New[Language]Page.html` files still exist but nav points to `learn-<language>`.

## Frontend conventions
- No build step. Bootstrap 4 + jQuery; most JS is inline per page.
- Firebase pages use `<script type="module">` importing from `lib/firebaseClient.js` (SDK 10.7.0 from gstatic CDN). It auto-connects to emulators on localhost, using the page's hostname.
- `lib/auth.js`: `fetchUserRole`, `redirectByRole`, `initAutoRedirect` (role cached in localStorage `user_role_cache`).
- `lib/guard.js`: `guardPage('instructor'|'student')` for protected pages; pages have an `#auth-loading` overlay.
- `js/`: `referral.js`, `profile-gate.js`, `messaging-access.js`, `message-banner.js`, `instructor-cards.js`, `avatar-resize.js` (profile photos shrunk to 640px before upload), `add-to-calendar.js`, `video-preview.js`. Video call UI is `video-call.html` + root `video-call.js` (Agora Web SDK).
- Tracking scripts load after page load (perf work, 135 pages); don't re-add them as render-blocking.
- Brand teal: `#20bcba`.

## Page families
| Kind | Files |
|---|---|
| Language hubs | `learn-<lang>.html` (french, spanish, portuguese, italian, german, russian, swedish, english) |
| Lessons | `<lang>-{airport,hotel,restaurant}-phrases`, `-daily-routine`, `-first-conversation`, `-resources`, `basic-<lang>-phrases`, `<lang>-alphabet` |
| Stories | `{aladdin,jack-and-the-beanstalk,king-midas,three-little-pigs,tortoise-and-the-hare,ugly-duckling}-in-<lang>` |
| Grammar | `ser-vs-estar`, `por-vs-para`, `lo-vs-le`, `french-accent-marks` |
| Marketplace | `instructors`, `instructor-profile`, `tutors`/`spanish-tutors`/`english-tutors`/`newtutors`, `become-an-instructor`, `instructor-apply`, `bookings`, `payment-success`, `payment-cancel`, `video-call` |
| Accounts | `login`, `reset-password`, `dashboard` (instructor), `student-dashboard`, `learner-profile`, `connect`, `friends`, `messages` |
| Admin / surveys | `admin`, `trial-survey`, `booking-survey`, `debug-email` |
| Legal | `privacy-policy`, `terms-conditions`, `refund-policy` |
Legacy/odd files: `French*.html`, `German*.html` etc. (old CamelCase lesson pages), `Resources2.html`, `landingpage.html`, `instructor_ian_jack.html`.

## Firestore collections (see `firestore.rules`, ~500 lines)
- Identity: `users` (private, owner+admin), `instructors` (private incl. payout details), `publicUsers` / `publicInstructors` (sanitized mirrors written by `syncPublicUser` / `syncPublicInstructor` in `functions/publicProfiles.js`), `admins/{uid}` (admin allowlist).
- Social: `conversations/{id}/messages`, `friendRequests`, `presence`, `userReports`.
- Booking: `instructor_availability`, `availability_overrides`, `bookings`, `bookedSlots` (public mirror via `syncBookedSlot`), `earnings`, `wise_payout_logs`, `reviews`, `trialSurveyResponses`, `bookingSurveyResponses`.
- Video: `video_calls/{channel}/presence`, `whiteboard/{channel}/{relay,textboard}`, `callDiagnostics`.
- Growth: `referralTokens`, `referrals`, `config/referralProgram`, `emailRecipients` (unsubscribe tokens), `emailLog`, `contactMessages`.
- App features: `notebook`, `fcmTokens`, `cultureProgress`, `adventureProgress`, `travelJourneys`, `quizProfiles`/`quizzes`/`quizAttempts`/`quizSchedules`, `homework`, `appInstalls`, `appUsage`, `platformStats`, `googleCalendarTokens`.
- Roles: `users.role` is `student` or `instructor`. Parent/guardian accounts are a student variant (excluded from Connect, messaging locked down).

## Cloud Functions (`functions/index.js`, Node 20, firebase-functions v2 + one v1 auth trigger)
- **Triggers**: message / booking / homework notification emails; `sendStudentWelcomeEmail`, `sendInstructorApplicationEmail`; `syncBookedSlot`, `createEarningsRecord`, `syncPublicUser/Instructor`; `onAuthUserDeleted`.
- **Callables**: Agora token; admin approve/decline/delete/ban/flag/refund; Stripe Connect onboarding and `createPaymentIntent`; `cancelBooking`; Wise payouts; reviews and surveys; referrals; Google Calendar OAuth; custom password reset.
- **HTTP**: `stripeWebhook`, `googleCalendarCallback`, `unsubscribeMarketing`.
- **Scheduled**: `sendLessonReminders` (every 10 min), `runWeeklyWisePayouts` (Sundays 00:00 UTC).
- Standalone scripts (run manually, not deployed): `backfill-*.js`, `send-*-campaign.js`, `send-student-bulk-email.js`, `gen-referral-emails.js`, `test-wise-payout.js`. Treat these as production-affecting; read before running.

## Money rules (constants near `index.js:1921`)
- Student pays lesson price + flat `$1` platform fee (`STUDENT_PLATFORM_FEE`, stored as `STUDENT_FEE_CENTS = 100`).
- Instructor commission 15% (`DEFAULT_COMMISSION_RATE`); first 50 approved instructors are "founding" at lifetime 10% (`FOUNDING_INSTRUCTOR_RATE`/`LIMIT`), assigned in a transaction at approval.
- Payouts: Stripe Connect (bank, standard schedule) or Wise (weekly Sunday batch). An instructor needs one before students can book.
- Referral program: 3-month relaunch, default end `2027-02-22`, cap 10 credits; configurable in `config/referralProgram`. Invite codes live at the payment step, not sign-up.

## Secrets & config
- Server secrets come from env/params: `RESEND_API_KEY`, `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_CONNECT_WEBHOOK_SECRET`, `WISE_API_KEY`, `WISE_PROFILE_ID`, `GOOGLE_CLIENT_ID/SECRET/REDIRECT_URI`, Agora app certificate. Never commit values; `.gitignore` blocks `.env*`, service-account JSON, `*.pem`.
- The Firebase web config in `lib/firebaseClient.js` is public by design.
- Email via Resend, from `@linguabud.com`; support address `support@linguabud.com`.
- Setup guides: `QUICK_START.md`, `EMAIL_NOTIFICATIONS_SETUP.md`, `AGORA_TOKEN_SETUP.md`, `AGORA_VIDEO_SETUP.md`, `functions/README.md` (parts predate later features and the `firebase functions:config` approach may be outdated).
