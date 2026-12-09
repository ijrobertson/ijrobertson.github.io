// "First lesson free" promotion (2026-12-09) — students enter the code FREE at
// checkout and their first lesson with an instructor costs them nothing.
//
// How it works
//   • Student side: checkFreeLessonCode (is the code usable by this student for
//     this instructor?) and bookFreeLesson (books the lesson with NO payment).
//   • One free lesson per student, ever. promoClaims/{studentUid} is the ledger:
//     it is created in the same transaction as the booking, so two taps / two
//     tabs cannot both succeed. The student's e-mail (gmail dots and +tags
//     removed) is stored as emailKey, so a second account on the same address
//     is refused too.
//   • The instructor is still paid their normal share (100% minus their
//     commission: 85% or 90% for founding instructors) and the platform keeps
//     nothing — no $1 fee. The pay is an earnings record (free_<bookingId>)
//     with freeLesson:true. Wise instructors: the weekly Wise run pays it (it
//     checks the record with unpayableFreeEarningReason below). Stripe
//     instructors: payFreeLessonStripePayouts sends a Stripe transfer from the
//     platform balance once the lesson is over.
//   • Cancelling follows the paid-lesson refund tiers: if a paid lesson would
//     have been fully refunded (instructor cancels, or student cancels > 24 h
//     ahead) the student's free credit comes back and the instructor is not
//     paid; late cancels keep the credit used and the instructor keeps their
//     share of the same percentage a paid lesson would (applyFreeLessonCancel).
//   • Campaign settings live in promoCampaigns/FREE (all optional, edit with the
//     Admin SDK / console): endDate (Timestamp), maxRedemptions (number),
//     enabled (false switches it off). `redeemed` is the running count.
//
// Nothing here touches Stripe PaymentIntents, the webhook or referral credits.

const admin = require('firebase-admin');
const { FieldValue } = require('firebase-admin/firestore');
const { Resend } = require('resend');

const PROMO_CODE = 'FREE';
// "Until January 31": the end of Jan 31 2027 in US Eastern time.
const DEFAULT_END_DATE = new Date('2027-02-01T05:00:00Z');
const DEFAULT_MAX_REDEMPTIONS = 200;
const DEFAULT_MIN_NOTICE_HOURS = 12;
const DEFAULT_COMMISSION_RATE = 0.15;
const ADMIN_EMAIL = 'ianjack1643@gmail.com';

let campaignCache = null;
async function getCampaign(db, { fresh = false } = {}) {
  if (!fresh && campaignCache && Date.now() - campaignCache.at < 30 * 1000) return campaignCache.value;
  let d = {};
  try {
    const snap = await db.collection('promoCampaigns').doc(PROMO_CODE).get();
    d = snap.exists ? snap.data() : {};
  } catch (err) {
    console.error('[FreeLesson] could not read promoCampaigns/FREE, using defaults:', err.message);
  }
  const endDate = d.endDate && typeof d.endDate.toDate === 'function' ? d.endDate.toDate() : DEFAULT_END_DATE;
  const maxRedemptions = Number.isInteger(d.maxRedemptions) && d.maxRedemptions >= 0 ? d.maxRedemptions : DEFAULT_MAX_REDEMPTIONS;
  const enabled = d.enabled !== false;
  const redeemed = Number.isInteger(d.redeemed) ? d.redeemed : 0;
  const value = { endDate, maxRedemptions, enabled, redeemed, active: enabled && Date.now() <= endDate.getTime() };
  campaignCache = { at: Date.now(), value };
  return value;
}
function resetCampaignCache() { campaignCache = null; }

// gmail ignores dots and +tags: ian.jack+x@gmail.com is ianjack@gmail.com
function emailKeyOf(email) {
  const e = String(email || '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1) return null;
  let local = e.slice(0, at).split('+')[0];
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local && domain ? `${local}@${domain}` : null;
}

function isPromoCode(code) {
  return String(code || '').trim().toUpperCase() === PROMO_CODE;
}

function instructorPayoutPath(instructor) {
  const wiseReady = instructor.payoutMethod === 'wise' && !!instructor.wiseEmail;
  const stripeCandidate = !!instructor.stripeAccountId && !wiseReady;
  return wiseReady ? 'wise' : (stripeCandidate ? 'stripe' : null);
}

const MESSAGES = {
  ended: 'This offer has ended.',
  full: 'Sorry, all of the free first lessons for this offer have been claimed.',
  already_used: "You've already used your free first lesson. Each student gets one.",
  had_lessons: 'The free first lesson is for students who have not booked a lesson yet.',
  instructor_unavailable: 'This instructor can’t take a free lesson right now. Please choose another instructor.',
  own_account: 'You can’t book a free lesson with yourself.',
};

/** Can this student use the free lesson with this instructor right now? */
async function checkEligibility(db, uid, instructorId, { campaign } = {}) {
  const c = campaign || await getCampaign(db);
  if (!c.active) return { ok: false, reason: 'ended' };
  if (uid === instructorId) return { ok: false, reason: 'own_account' };

  const claim = await db.collection('promoClaims').doc(uid).get();
  if (claim.exists && claim.data().status !== 'released') return { ok: false, reason: 'already_used' };

  // Same person, another account (same e-mail apart from dots/+tags)
  const userSnap = await db.collection('users').doc(uid).get();
  const emailKey = userSnap.exists ? emailKeyOf(userSnap.data().email) : null;
  if (emailKey) {
    const dup = await db.collection('promoClaims').where('emailKey', '==', emailKey).get();
    if (dup.docs.some(d => d.id !== uid && d.data().status !== 'released')) return { ok: false, reason: 'already_used' };
  }

  // "First lesson": no lesson booked before (15-minute free trials and
  // cancelled bookings don't count).
  const prior = await db.collection('bookings').where('studentId', '==', uid).get();
  if (prior.docs.some(d => { const b = d.data(); return b.status !== 'cancelled' && b.bookingType !== 'free_trial'; })) {
    return { ok: false, reason: 'had_lessons' };
  }

  if (c.redeemed >= c.maxRedemptions) {
    // The cached count can lag; confirm with a fresh read before refusing.
    const f = await getCampaign(db, { fresh: true });
    if (f.redeemed >= f.maxRedemptions) return { ok: false, reason: 'full' };
  }
  return { ok: true, emailKey, userData: userSnap.exists ? userSnap.data() : {} };
}

function fail(HttpsError, reason, extra) {
  return new HttpsError('failed-precondition', MESSAGES[reason] || 'This code can’t be used right now.', { reason, ...(extra || {}) });
}

/** Callable body: is FREE usable here? Never changes anything. */
async function checkFreeLessonCode(request, { HttpsError }) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  const db = admin.firestore();
  const { code, instructorId } = request.data || {};
  if (!isPromoCode(code)) return { valid: false, reason: 'unknown_code' };
  if (typeof instructorId !== 'string' || !instructorId) throw new HttpsError('invalid-argument', 'instructorId is required');
  const el = await checkEligibility(db, request.auth.uid, instructorId);
  if (!el.ok) return { valid: false, reason: el.reason, message: MESSAGES[el.reason] };
  const inst = await db.collection('instructors').doc(instructorId).get();
  if (!inst.exists || !instructorPayoutPath(inst.data()) || !(inst.data().price_per_lesson >= 5)) {
    return { valid: false, reason: 'instructor_unavailable', message: MESSAGES.instructor_unavailable };
  }
  const c = await getCampaign(db);
  return {
    valid: true,
    lessonAmountCents: Math.round(inst.data().price_per_lesson * 100),
    currency: String(inst.data().currency || 'USD').toUpperCase(),
    endsAt: c.endDate.toISOString(),
  };
}

/** Callable body: books the free lesson (no payment). */
async function bookFreeLesson(request, { HttpsError, getStripe }) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Please sign in first.');
  const db = admin.firestore();
  const uid = request.auth.uid;
  const { instructorId } = request.data || {};
  if (typeof instructorId !== 'string' || !instructorId) throw new HttpsError('invalid-argument', 'instructorId is required');

  const start = new Date(request.data.lessonStart || '');
  if (isNaN(start.getTime())) throw new HttpsError('invalid-argument', 'Please choose a lesson time.');

  const campaign = await getCampaign(db, { fresh: true });
  const el = await checkEligibility(db, uid, instructorId, { campaign });
  if (!el.ok) throw fail(HttpsError, el.reason);

  const instSnap = await db.collection('instructors').doc(instructorId).get();
  if (!instSnap.exists) throw new HttpsError('not-found', 'Instructor not found');
  const instructor = instSnap.data();
  const path = instructorPayoutPath(instructor);
  const price = instructor.price_per_lesson;
  if (!path || !(price >= 5)) throw fail(HttpsError, 'instructor_unavailable');
  if (path === 'stripe') {
    const account = await getStripe().accounts.retrieve(instructor.stripeAccountId);
    if (!(account.charges_enabled === true && account.payouts_enabled === true)) throw fail(HttpsError, 'instructor_unavailable');
  }

  // Lesson time: in the future by the instructor's minimum notice, and not on
  // top of one of their other lessons.
  const availSnap = await db.collection('instructor_availability').doc(instructorId).get();
  const avail = availSnap.exists ? availSnap.data() : {};
  const noticeH = Number(avail.minNoticeHours) > 0 ? Number(avail.minNoticeHours) : DEFAULT_MIN_NOTICE_HOURS;
  if (start.getTime() < Date.now() + noticeH * 3600000 - 60000) {
    throw new HttpsError('failed-precondition', `This instructor needs at least ${noticeH} hours’ notice. Please choose a later time.`, { reason: 'too_soon' });
  }
  if (start.getTime() > Date.now() + 400 * 86400000) throw new HttpsError('invalid-argument', 'That date is too far ahead.');
  const taken = await db.collection('bookedSlots').where('instructorId', '==', instructorId).get();
  const clash = taken.docs.some(d => {
    const s = d.data();
    const t = s.dateTime && s.dateTime.toDate ? s.dateTime.toDate().getTime() : null;
    const len = (s.durationMinutes || 60) * 60000;
    return t != null && start.getTime() < t + len && t < start.getTime() + 60 * 60000;
  });
  if (clash) throw new HttpsError('already-exists', 'Sorry, that time was just booked by someone else. Please choose another time.', { reason: 'slot_taken' });

  const tzOk = (tz) => { try { if (typeof tz === 'string' && tz && tz.length <= 60) { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } } catch (_) {} return null; };
  const user = el.userData || {};
  const currency = String(instructor.currency || 'USD').toLowerCase();
  const lessonAmountCents = Math.round(price * 100);
  const rate = typeof instructor.commissionRate === 'number' && instructor.commissionRate >= 0 && instructor.commissionRate <= 1
    ? instructor.commissionRate : DEFAULT_COMMISSION_RATE;
  const instructorEarningsCents = lessonAmountCents - Math.round(lessonAmountCents * rate);

  const bookingRef = db.collection('bookings').doc();
  const claimRef = db.collection('promoClaims').doc(uid);
  const campaignRef = db.collection('promoCampaigns').doc(PROMO_CODE);
  const earningRef = db.collection('earnings').doc(`free_${bookingRef.id}`);
  const FV = FieldValue;

  await db.runTransaction(async (tx) => {
    const [claimSnap, campSnap] = await Promise.all([tx.get(claimRef), tx.get(campaignRef)]);
    if (claimSnap.exists && claimSnap.data().status !== 'released') throw fail(HttpsError, 'already_used');
    const redeemed = campSnap.exists && Number.isInteger(campSnap.data().redeemed) ? campSnap.data().redeemed : 0;
    if (redeemed >= campaign.maxRedemptions) throw fail(HttpsError, 'full');

    tx.set(campaignRef, { redeemed: redeemed + 1, updatedAt: FV.serverTimestamp() }, { merge: true });
    tx.set(claimRef, {
      code: PROMO_CODE,
      studentId: uid,
      studentName: user.name || '',
      studentEmail: user.email || '',
      emailKey: el.emailKey || null,
      instructorId,
      instructorName: instructor.name || '',
      bookingId: bookingRef.id,
      lessonStart: start,
      status: 'booked',
      claimedAt: FV.serverTimestamp(),
      releasedAt: null,
    });
    tx.create(bookingRef, {
      instructorId,
      studentId: uid,
      dateTime: start,
      durationMinutes: 60,
      status: 'confirmed',
      instructorTimezone: tzOk(request.data.instructorTimezone) || tzOk(avail.timezone) || 'UTC',
      studentTimezone: tzOk(request.data.studentTimezone) || tzOk(user.timezone) || 'UTC',
      bookedAt: new Date(),
      instructorName: instructor.name || '',
      studentName: user.name || 'Student',
      paymentStatus: 'free',
      amount: 0,
      currency,
      freeLesson: true,
      promoCode: PROMO_CODE,
      instructorSeen: false,
      studentSeen: false,
    });
    // Same mirror syncBookedSlot writes, now, so the time can't be double-booked while that trigger catches up.
    tx.set(db.collection('bookedSlots').doc(bookingRef.id), {
      instructorId, dateTime: start, durationMinutes: 60, status: 'confirmed',
    });
    tx.create(earningRef, {
      instructorId,
      instructorName: instructor.name || '',
      bookingId: bookingRef.id,
      paymentIntentId: null,
      studentId: uid,
      lessonAmountCents,
      platformFeeCents: 0,
      instructorEarningsCents,
      commissionRate: rate,
      referralCreditApplied: false,
      freeLesson: true,
      promoCode: PROMO_CODE,
      payoutMethod: path,
      payoutStatus: 'pending',
      currency: currency.toUpperCase(),
      wiseEmail: path === 'wise' ? instructor.wiseEmail : null,
      createdAt: FV.serverTimestamp(),
      paidAt: null,
    });
  });
  resetCampaignCache();

  await db.collection('instructors').doc(instructorId).set({ lessonsCount: FV.increment(1) }, { merge: true })
    .catch(e => console.error('[FreeLesson] lessonsCount update failed:', e.message));
  console.log(`[FreeLesson] booked ${bookingRef.id}: student=${uid} instructor=${instructorId} pays instructor ${instructorEarningsCents}`);
  return { success: true, bookingId: bookingRef.id };
}

/**
 * cancelBooking calls this for a free-lesson booking. Settles the instructor's
 * pay and gives the credit back when a paid lesson would have been fully
 * refunded. Returns { creditRestored, instructorKeeps }.
 */
async function applyFreeLessonCancel(db, bookingId, booking, refundPercent) {
  const FV = FieldValue;
  const earningRef = db.collection('earnings').doc(`free_${bookingId}`);
  const out = { creditRestored: false, instructorKeeps: false };

  const e = await earningRef.get();
  if (e.exists && e.data().payoutStatus === 'pending') {
    if (refundPercent >= 100) {
      await earningRef.update({ payoutStatus: 'cancelled', cancelledAt: FV.serverTimestamp(), cancelReason: 'free lesson cancelled with full notice' });
    } else {
      const kept = Math.round((e.data().instructorEarningsCents || 0) * (100 - refundPercent) / 100);
      await earningRef.update({
        instructorEarningsCents: kept, retainedAfterCancel: true, partialRefund: refundPercent > 0,
        refundPercent, cancelReason: 'free lesson cancelled late',
      });
      out.instructorKeeps = kept > 0;
    }
  } else if (e.exists) {
    console.warn(`[FreeLesson] earning for cancelled booking ${bookingId} is already ${e.data().payoutStatus} — review by hand`);
  }

  if (refundPercent >= 100) {
    const claimRef = db.collection('promoClaims').doc(booking.studentId);
    const campaignRef = db.collection('promoCampaigns').doc(PROMO_CODE);
    await db.runTransaction(async (tx) => {
      const [c, camp] = await Promise.all([tx.get(claimRef), tx.get(campaignRef)]);
      if (!c.exists || c.data().bookingId !== bookingId || c.data().status === 'released') return;
      tx.update(claimRef, { status: 'released', releasedAt: FV.serverTimestamp() });
      const redeemed = camp.exists && Number.isInteger(camp.data().redeemed) ? camp.data().redeemed : 0;
      tx.set(campaignRef, { redeemed: Math.max(0, redeemed - 1) }, { merge: true });
      out.creditRestored = true;
    });
    resetCampaignCache();
  }
  return out;
}

/**
 * Why a pending free-lesson earning must not be paid yet (or null if fine).
 * The booking doc is written by the server only, but check it anyway.
 */
async function unpayableFreeEarningReason(db, earning) {
  if (!earning.bookingId) return 'no booking linked';
  const bookingSnap = await db.collection('bookings').doc(earning.bookingId).get();
  if (!bookingSnap.exists) return 'booking not found';
  const b = bookingSnap.data();
  if (b.freeLesson !== true) return 'booking is not a free lesson';
  if (b.instructorId !== earning.instructorId || b.studentId !== earning.studentId) return 'booking does not match';
  if (b.status === 'cancelled' && earning.retainedAfterCancel !== true) return 'lesson was cancelled';
  const claim = await db.collection('promoClaims').doc(earning.studentId).get();
  if (!claim.exists || claim.data().bookingId !== earning.bookingId) return 'no matching free-lesson claim';
  const start = b.dateTime && b.dateTime.toDate ? b.dateTime.toDate() : null;
  if (!start) return 'booking has no lesson time';
  if (start.getTime() + (b.durationMinutes || 60) * 60000 > Date.now()) return 'lesson has not happened yet';
  const maxCents = Math.round((earning.lessonAmountCents || 0));
  if (!(earning.instructorEarningsCents >= 0) || earning.instructorEarningsCents > maxCents) return 'earnings exceed the lesson price';
  return null;
}

/** Pays Stripe-instructor free-lesson earnings with a transfer from the platform balance. */
async function payFreeLessonStripePayouts(db, getStripe) {
  const snap = await db.collection('earnings')
    .where('freeLesson', '==', true)
    .where('payoutMethod', '==', 'stripe')
    .where('payoutStatus', '==', 'pending')
    .get();
  const results = [];
  for (const d of snap.docs) {
    const e = d.data();
    try {
      const reason = await unpayableFreeEarningReason(db, e);
      if (reason) { results.push([d.id, 'held: ' + reason]); continue; }
      if (!(e.instructorEarningsCents > 0)) {
        await d.ref.update({ payoutStatus: 'cancelled', cancelReason: 'nothing to pay' });
        results.push([d.id, 'nothing to pay']); continue;
      }
      const inst = await db.collection('instructors').doc(e.instructorId).get();
      const dest = inst.exists ? inst.data().stripeAccountId : null;
      if (!dest) { results.push([d.id, 'held: no Stripe account']); continue; }
      const transfer = await getStripe().transfers.create({
        amount: e.instructorEarningsCents,
        currency: String(e.currency || 'USD').toLowerCase(),
        destination: dest,
        description: 'Lingua Bud free first lesson (paid by Lingua Bud)',
        metadata: { earningId: d.id, bookingId: e.bookingId, instructorId: e.instructorId, freeLesson: 'true' },
      }, { idempotencyKey: `free-lesson-earning-${d.id}` });
      await d.ref.update({
        payoutStatus: 'paid', paidAt: FieldValue.serverTimestamp(),
        stripeTransferId: transfer.id, payoutError: null,
      });
      results.push([d.id, 'paid']);
    } catch (err) {
      const attempts = (e.payoutAttempts || 0) + 1;
      console.error(`[FreeLesson] Stripe payout for ${d.id} failed (attempt ${attempts}):`, err.message);
      const alertedAt = e.payoutAlertedAt && e.payoutAlertedAt.toMillis ? e.payoutAlertedAt.toMillis() : 0;
      const alertNow = Date.now() - alertedAt > 24 * 3600000;
      await d.ref.update({
        payoutAttempts: attempts, payoutError: String(err.message || err).slice(0, 300),
        ...(alertNow ? { payoutAlertedAt: FieldValue.serverTimestamp() } : {}),
      }).catch(() => {});
      if (alertNow) await alertAdmin(`Paying ${e.instructorName || e.instructorId} for a free first lesson failed: ${err.message}. If Stripe says the balance is too low, add funds to the Stripe balance; the payout is retried every hour.`);
      results.push([d.id, 'error']);
    }
  }
  return results;
}

async function alertAdmin(message) {
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: 'Lingua Bud <notifications@linguabud.com>',
      to: ADMIN_EMAIL,
      subject: 'Free-lesson payout needs attention',
      text: `${message}\n\n— Lingua Bud payouts`,
    });
  } catch (err) {
    console.error('[FreeLesson] admin email failed:', err.message);
  }
}

/** Admin callable body: campaign numbers + everyone who claimed. */
async function adminFreeLessonSummary(db) {
  const c = await getCampaign(db, { fresh: true });
  const claims = await db.collection('promoClaims').get();
  const rows = claims.docs.map(d => {
    const x = d.data();
    return {
      studentId: d.id, studentName: x.studentName || '', studentEmail: x.studentEmail || '',
      instructorName: x.instructorName || '', bookingId: x.bookingId || null, status: x.status || '',
      lessonStart: x.lessonStart && x.lessonStart.toDate ? x.lessonStart.toDate().toISOString() : null,
      claimedAt: x.claimedAt && x.claimedAt.toDate ? x.claimedAt.toDate().toISOString() : null,
    };
  }).sort((a, b) => String(b.claimedAt).localeCompare(String(a.claimedAt)));
  const earnings = await db.collection('earnings').where('freeLesson', '==', true).get();
  let owedCents = 0, paidCents = 0;
  earnings.docs.forEach(d => {
    const e = d.data();
    if (e.payoutStatus === 'pending') owedCents += e.instructorEarningsCents || 0;
    if (e.payoutStatus === 'paid') paidCents += e.instructorEarningsCents || 0;
  });
  return {
    endDate: c.endDate.toISOString(), maxRedemptions: c.maxRedemptions, enabled: c.enabled, redeemed: c.redeemed,
    claims: rows, instructorPayoutsOwedCents: owedCents, instructorPayoutsPaidCents: paidCents,
  };
}

module.exports = {
  PROMO_CODE, MESSAGES, emailKeyOf, isPromoCode, getCampaign, resetCampaignCache, checkEligibility,
  checkFreeLessonCode, bookFreeLesson, applyFreeLessonCancel, unpayableFreeEarningReason,
  payFreeLessonStripePayouts, adminFreeLessonSummary,
};
