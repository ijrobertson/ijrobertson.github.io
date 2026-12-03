# Project Memory

Durable decisions, gotchas and working agreements. Append new entries at the top of the relevant section with a date; delete entries that stop being true. Keep it short.

## Working agreements
- Owner is **Ian**; commits reference "per Ian" for business decisions (referral dates, copy). Don't invent business terms (fees, dates, commission) — ask.
- Develop on the assigned feature branch; no PRs unless asked. `main` auto-deploys to GitHub Pages, so never push to it without being told.
- Commit messages in this repo are long, descriptive, plain-English single lines explaining the user-visible effect (and noting when server changes are mirrored from the app branch).

## Decisions
- 2026-11: Referral codes are intentionally not advertised with an example (too guessable) — removed the "ANTONIA" placeholder. Don't re-add example codes.
- 2026-11: Invite code box moved from sign-up to the payment step.
- 2026-11: `users` and `instructors` docs are owner+admin readable only; public pages must read `publicUsers` / `publicInstructors`. Add any new public field to the sync in `functions/publicProfiles.js`.
- Firebase config keys in `lib/firebaseClient.js` are public on purpose; security is Firestore/Storage rules.

## Gotchas
- **Nav is duplicated across ~140 HTML files.** Any nav/footer change is a bulk edit; use a scripted find-and-replace and spot-check `git diff --stat`. Verify with grep that every file got it.
- Links are extensionless (`learn-french`, `/dashboard`) because Firebase Hosting 301s `.html`; GitHub Pages serves both. Keep new links extensionless.
- CLAUDE.md's old page names (`New[Language]Page.html`) are legacy; real hubs are `learn-<lang>.html`.
- Rules and functions are shared with the app repo; a deploy from one can overwrite the other. Check `git log` for "mirrored from the app branch" before editing `firestore.rules` or `functions/`.
- Stripe amounts are cents. Booking `amount` includes the $1 student fee.
- Standalone scripts in `functions/` (campaign/bulk-email/backfill/Wise) hit production data and send real emails — never run without explicit go-ahead; use the `*-preview` scripts first.
- Image weight matters: images were recompressed (longest side ≤1600px, flags ≤800px). Don't add multi-MB images.
- Emulator data (`firebase-emulator-data/`) is gitignored; deleting it resets local state. Emulator ports: auth 9099, firestore 8080, storage 9199, functions 5001.
- `functions/README.md` and the setup `.md` files in the root are partly outdated (they describe only message emails).

## Open items / not yet verified
- No automated tests or CI in this repo; changes are checked manually (`npm run serve` + emulators).
- Unclear whether `functions/` or the app branch is the source of truth for deploys — confirm with Ian before a functions deploy.
