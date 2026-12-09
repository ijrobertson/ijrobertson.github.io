const { onDocumentCreated, onDocumentWritten } = require('firebase-functions/v2/firestore');
const admin = require('firebase-admin');
const { Resend } = require('resend');
const Stripe = require('stripe');
const { randomUUID, createHash } = require('crypto');
const { google } = require('googleapis');
const { processLessonReminders } = require('./lessonReminders');
const { processStreakReminders } = require('./streakReminders');
const { noteMissingBooking, processBookingRecovery } = require('./bookingRecovery');
const freeLesson = require('./freeLesson');

// Initialize Firebase Admin
admin.initializeApp();

function buildCalendarData(bookingId, startDate, durationMinutes, title, description) {
  const endDate = new Date(startDate.getTime() + durationMinutes * 60 * 1000);
  const toIcsDate = (d) => d.toISOString().replace(/[-:]/g, '').split('.')[0] + 'Z';
  const startIcs = toIcsDate(startDate);
  const endIcs = toIcsDate(endDate);
  const location = 'https://linguabud.com/video-call';
  const icsContent = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Lingua Bud//linguabud.com//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'BEGIN:VEVENT',
    `UID:${bookingId}@linguabud.com`,
    `DTSTART:${startIcs}`,
    `DTEND:${endIcs}`,
    `SUMMARY:${title}`,
    `DESCRIPTION:${description}`,
    `LOCATION:${location}`,
    'STATUS:CONFIRMED',
    'END:VEVENT',
    'END:VCALENDAR'
  ].join('\r\n');
  const googleCalendarUrl = `https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${startIcs}/${endIcs}&details=${encodeURIComponent(description)}&location=${encodeURIComponent(location)}`;
  return { icsContent, googleCalendarUrl };
}

// ── Google Calendar OAuth helpers ──────────────────────────────────────────

function buildGoogleOAuth2Client() {
  return new google.auth.OAuth2(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    // Set GOOGLE_REDIRECT_URI in Firebase env to:
    // https://us-central1-linguabud-9a942.cloudfunctions.net/googleCalendarCallback
    process.env.GOOGLE_REDIRECT_URI
  );
}

// OAuth tokens live in googleCalendarTokens/{instructorId}, which Firestore
// rules close to all clients. They used to sit on the public instructors doc,
// where anyone could read them; the instructors doc now only carries
// googleCalendar: { connected, connectedAt } for the dashboard.
function googleCalendarTokensRef(instructorId) {
  return admin.firestore().collection('googleCalendarTokens').doc(instructorId);
}

/**
 * The instructor's Google Calendar tokens, or null if not connected. Tokens
 * still on the public instructors doc from before the move are migrated on
 * first use.
 */
async function getGoogleCalendarTokens(instructorId) {
  const privateSnap = await googleCalendarTokensRef(instructorId).get();
  if (privateSnap.exists && privateSnap.data().refreshToken) return privateSnap.data();

  const instructorRef = admin.firestore().collection('instructors').doc(instructorId);
  const legacy = (await instructorRef.get()).data()?.googleCalendar;
  if (!legacy?.connected || !legacy?.refreshToken) return null;
  const tokens = {
    accessToken:  legacy.accessToken || null,
    refreshToken: legacy.refreshToken,
    tokenExpiry:  legacy.tokenExpiry || null,
    connectedAt:  legacy.connectedAt || admin.firestore.FieldValue.serverTimestamp()
  };
  await googleCalendarTokensRef(instructorId).set(tokens, { merge: true });
  await instructorRef.update({ googleCalendar: { connected: true, connectedAt: tokens.connectedAt } });
  return tokens;
}

/**
 * Creates a Google Calendar event for a booking on the instructor's connected calendar.
 * Non-fatal — logs errors rather than throwing so booking flow is never blocked.
 */
async function syncBookingToGoogleCalendar(instructorId, booking, bookingId) {
  try {
    const gcal = await getGoogleCalendarTokens(instructorId);
    if (!gcal?.refreshToken) return;

    const oauth2Client = buildGoogleOAuth2Client();
    oauth2Client.setCredentials({
      access_token: gcal.accessToken,
      refresh_token: gcal.refreshToken,
      expiry_date: gcal.tokenExpiry
    });

    // Persist any refreshed tokens back to Firestore automatically
    oauth2Client.on('tokens', async (tokens) => {
      const update = { accessToken: tokens.access_token };
      if (tokens.refresh_token) update.refreshToken = tokens.refresh_token;
      if (tokens.expiry_date) update.tokenExpiry = tokens.expiry_date;
      await googleCalendarTokensRef(instructorId).set(update, { merge: true });
    });

    const calendar = google.calendar({ version: 'v3', auth: oauth2Client });
    const startDate = booking.dateTime?.toDate ? booking.dateTime.toDate() : new Date(booking.dateTime);
    const durationMs = (booking.durationMinutes || (booking.bookingType === 'free_trial' ? 15 : 60)) * 60 * 1000;
    const endDate = new Date(startDate.getTime() + durationMs);
    const studentName = booking.studentName || 'Student';
    const isFreeTrial = booking.bookingType === 'free_trial';

    await calendar.events.insert({
      calendarId: 'primary',
      resource: {
        summary: isFreeTrial ? `Free Trial with ${studentName}` : `Lesson with ${studentName}`,
        description: `Lingua Bud lesson. Join at: https://linguabud.com/video-call`,
        start: { dateTime: startDate.toISOString() },
        end: { dateTime: endDate.toISOString() },
        extendedProperties: {
          private: { linguaBudBookingId: bookingId }
        }
      }
    });

    console.log(`[GCal] Event created for instructor ${instructorId}, booking ${bookingId}`);
  } catch (err) {
    console.error(`[GCal] Failed to create event for booking ${bookingId}:`, err.message);
  }
}

/**
 * Sends a data-only FCM push to every device registered for a user, and
 * prunes any token the send reports as dead. Data-only (no top-level
 * `notification` block) so the service worker's own `push` handler is
 * always the one in control — see sw.js.
 *
 * Used by both the message-push branch below and the daily reminder
 * scheduled function. Never throws — a push failure should never break
 * whatever triggered it. `data` values must all be strings (FCM requirement)
 * — extra fields beyond title/body/url (e.g. conversationId, so the client
 * can suppress a foreground toast for a conversation already open) pass
 * straight through without needing a service worker change.
 */
async function sendPushToUser(db, uid, data) {
  const tokenDoc = await db.collection('fcmTokens').doc(uid).get();
  if (!tokenDoc.exists) {
    console.log(`[Push] No fcmTokens doc for ${uid} — device never registered a token.`);
    return { sent: false, reason: 'no-token-doc' };
  }

  const tokens = Object.keys(tokenDoc.data().tokens || {});
  if (tokens.length === 0) {
    console.log(`[Push] fcmTokens doc for ${uid} exists but has zero tokens.`);
    return { sent: false, reason: 'no-tokens' };
  }

  const response = await admin.messaging().sendEachForMulticast({
    tokens,
    data,
    // Without an explicit Urgency, FCM sends web push at "normal" priority —
    // which iOS Safari is free to defer, sometimes by minutes, especially in
    // Low Power Mode or on a weak connection, before it wakes the service
    // worker to run the push handler at all. Every push this app sends is a
    // "someone is waiting on you right now" event (a chat message), so it
    // should always ask for immediate, high-priority delivery. TTL matches
    // FCM's own default (4 weeks) — only Urgency was missing.
    webpush: { headers: { Urgency: 'high', TTL: '2419200' } },
  });
  console.log(`[Push] Sent to ${uid}: ${response.successCount}/${tokens.length} succeeded.`,
    response.failureCount > 0 ? response.responses.map(r => r.error?.code).filter(Boolean) : '');

  // Prune any token FCM reports as no-longer-valid, so the map doesn't
  // accumulate dead entries (device replaced, browser data cleared, etc).
  // Dot-notation string field path (not a FieldPath object — that constructor
  // threw under the Functions emulator's runtime for reasons that didn't
  // reproduce in a plain node script, and importing firebase-admin/firestore
  // to get a fresh FieldPath turned out to conflict with the emulator's own
  // admin.firestore patching, breaking unrelated serverTimestamp() calls
  // elsewhere in this file). Safe here specifically because FCM web push
  // registration tokens are base64url (A-Z a-z 0-9 - _) and never contain a
  // literal "." that would be misread as a path separator.
  const deletions = [];
  response.responses.forEach((res, i) => {
    const code = res.error?.code;
    if (code === 'messaging/registration-token-not-registered' || code === 'messaging/invalid-argument') {
      deletions.push(
        db.collection('fcmTokens').doc(uid).update({
          [`tokens.${tokens[i]}`]: admin.firestore.FieldValue.delete(),
        })
      );
    }
  });
  if (deletions.length > 0) await Promise.all(deletions);

  return { sent: response.successCount > 0, successCount: response.successCount, failureCount: response.failureCount };
}

/**
 * Total unread-message count across every conversation a user is in, for the
 * PWA's home-screen icon badge (see js/unread-messages.js for the live,
 * app-open version of this same count; this is the app-closed version, sent
 * alongside the push payload so sw.js can badge the icon without the app
 * needing to be open — see sw.js's push handler).
 *
 * The sender's app adds 1 to unreadCount in a second write just after the
 * message doc is created (same write that sets lastMessageTime). This
 * function usually runs AFTER that write has landed, so it must not blindly
 * add 1 on top (2026-11-30: it did, so every push badged one too many, and the
 * badge stayed too high until the app was next opened). Every count is read
 * fresh here; 1 is added only when this conversation's lastMessageTime is
 * still older than the message, i.e. the sender's write hasn't landed yet.
 */
function toMillis(t) {
  if (!t) return 0;
  if (typeof t.toMillis === 'function') return t.toMillis();
  if (t instanceof Date) return t.getTime();
  const n = new Date(t).getTime();
  return isNaN(n) ? 0 : n;
}

async function computeUnreadBadgeCount(db, recipientId, currentConversationId, message) {
  const snap = await db.collection('conversations')
    .where('participants', 'array-contains', recipientId)
    .get();
  let total = 0;
  let sawCurrent = false;
  snap.forEach((docSnap) => {
    const c = docSnap.data();
    let n = (c.unreadCount && c.unreadCount[recipientId]) || 0;
    if (docSnap.id === currentConversationId) {
      sawCurrent = true;
      if (toMillis(c.lastMessageTime) < toMillis(message && message.timestamp)) n += 1; // sender's +1 not in yet
    }
    if (n > 0) total += n;
    else if (c.markedUnread && c.markedUnread[recipientId] === true) total += 1; // same rule as the app
  });
  if (!sawCurrent) total += 1;
  return total;
}

// ── Message emails (sent a few minutes late, only if still unread) ────────────
// sendMessageNotification queues each new message here instead of emailing at
// once; sendPendingMessageEmails then sends ONE email per conversation for
// whatever is still unread when the oldest queued message is
// MESSAGE_EMAIL_DELAY_MS old, or nothing if the recipient already read it.
// Anything that can't be checked counts as unread, so emails still go out.

const MESSAGE_EMAIL_DELAY_MS = 5 * 60 * 1000;
const MESSAGE_EMAIL_MAX_ATTEMPTS = 5;

function pendingMessageEmailRef(recipientId, conversationId) {
  return admin.firestore().collection('pendingMessageEmails').doc(`${recipientId}_${conversationId}`);
}

async function queueMessageEmail(recipientId, conversationId, messageId) {
  const ref = pendingMessageEmailRef(recipientId, conversationId);
  await admin.firestore().runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      tx.update(ref, { messageIds: admin.firestore.FieldValue.arrayUnion(messageId) });
    } else {
      tx.set(ref, { recipientId, conversationId, messageIds: [messageId], dueAt: Date.now() + MESSAGE_EMAIL_DELAY_MS, attempts: 0 });
    }
  });
}

/** Same preview text the push notification uses (audio/image have no text). */
function messagePreviewText(message) {
  const raw = message.type === 'image' ? (message.text || '📷 Photo')
            : message.type === 'audio' ? '🎤 Audio message'
            : (message.text || '');
  return raw.length > 100 ? raw.substring(0, 100) + '...' : raw;
}

/** The "New message from …" email (or "N new messages from …"). */
async function sendMessageEmail({ resend, recipient, recipientId, senderName, senderId, conversationId, messageId, messagePreview, unreadCount }) {
  const emailResult = await resend.emails.send({
    from: 'Lingua Bud <notifications@linguabud.com>',
    to: recipient.email,
    subject: unreadCount > 1 ? `${unreadCount} new messages from ${senderName}` : `New message from ${senderName}`,
    html: `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1.0">
          <title>New Message on Lingua Bud</title>
        </head>
        <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
          <table role="presentation" style="width: 100%; border-collapse: collapse;">
            <tr>
              <td align="center" style="padding: 40px 0;">
                <table role="presentation" style="width: 600px; border-collapse: collapse; background-color: #ffffff; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
                  <!-- Header -->
                  <tr>
                    <td style="padding: 40px 40px 20px 40px; text-align: center; background-color: #20bcba;">
                      <h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: bold;">Lingua Bud</h1>
                    </td>
                  </tr>

                  <!-- Content -->
                  <tr>
                    <td style="padding: 40px;">
                      <h2 style="margin: 0 0 20px 0; color: #333333; font-size: 24px;">New Message from ${senderName}</h2>

                      <p style="margin: 0 0 20px 0; color: #666666; font-size: 16px; line-height: 1.5;">
                        ${unreadCount > 1 ? `You have ${unreadCount} unread messages on Lingua Bud. The latest:` : 'You have received a new message on Lingua Bud:'}
                      </p>

                      <div style="background-color: #f8f9fa; border-left: 4px solid #20bcba; padding: 20px; margin: 20px 0;">
                        <p style="margin: 0; color: #333333; font-size: 16px; line-height: 1.6; font-style: italic;">
                          "${messagePreview}"
                        </p>
                      </div>

                      <p style="margin: 30px 0 20px 0;">
                        <a href="https://linguabud.com/messages"
                           style="display: inline-block; padding: 14px 32px; background-color: #20bcba; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 16px; font-weight: bold;">
                          View Message
                        </a>
                      </p>

                      <p style="margin: 30px 0 0 0; color: #999999; font-size: 14px; line-height: 1.5;">
                        Don't want to receive these emails? You can turn off email notifications in your
                        <a href="https://linguabud.com/student-dashboard" style="color: #20bcba; text-decoration: none;">dashboard settings</a>.
                      </p>
                    </td>
                  </tr>

                  <!-- Footer -->
                  <tr>
                    <td style="padding: 30px 40px; background-color: #f8f9fa; border-top: 1px solid #e9ecef;">
                      <p style="margin: 0; color: #999999; font-size: 12px; line-height: 1.5; text-align: center;">
                        © 2026 Lingua Bud. Connect with language partners worldwide.
                      </p>
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </body>
      </html>
    `,
    text: `
${unreadCount > 1 ? `${unreadCount} new messages from ${senderName}` : `New message from ${senderName}`}

"${messagePreview}"

View your message at: https://linguabud.com/messages

Don't want to receive these emails? Turn off notifications in your dashboard: https://linguabud.com/student-dashboard

© 2026 Lingua Bud
    `.trim()
  });

  console.log('Email sent successfully:', emailResult);

  // Check if email was actually sent successfully
  if (emailResult.error) {
    console.error('Resend API error:', emailResult.error);

    // Log error to Firestore
    await admin.firestore().collection('emailLog').add({
      recipientId: recipientId,
      recipientEmail: recipient.email,
      senderId: senderId,
      conversationId: conversationId,
      messageId: messageId,
      error: emailResult.error.message,
      errorCode: emailResult.error.statusCode,
      // Plain Date, not FieldValue.serverTimestamp() — see the push-code
      // comment above for why that sentinel is unreliable specifically in
      // this function's emulator context. Discovered here because a
      // Resend validation error (e.g. a test @example.com recipient)
      // used to hit this exact line and throw, which crashed the whole
      // function invocation instead of just failing the email — killing
      // that message's badge/push update too, not just its email.
      sentAt: new Date(),
      status: 'failed'
    });

    return null;
  }

  // Optional: Log the email send to Firestore for tracking
  await admin.firestore().collection('emailLog').add({
    recipientId: recipientId,
    recipientEmail: recipient.email,
    senderId: senderId,
    conversationId: conversationId,
    messageId: messageId,
    unreadCount: unreadCount,
    emailId: emailResult.data?.id,
    sentAt: new Date(),
    status: 'sent'
  });

  return emailResult;
}

/**
 * Sends the email for one queued conversation if any of its queued messages
 * is still unread, then clears the messages it covered (newer ones that
 * arrived meanwhile stay queued for another round).
 */
async function processPendingMessageEmail(db, queueSnap) {
  const { recipientId, conversationId, messageIds = [] } = queueSnap.data();
  const convRef = db.collection('conversations').doc(conversationId);
  const [convSnap, ...messageSnaps] = await Promise.all([
    convRef.get(),
    ...messageIds.map(id => convRef.collection('messages').doc(id).get())
  ]);

  // Unread = the recipient's app hasn't marked it read. A missing `read`
  // field (older app versions) counts as unread, so the email still goes out.
  const unread = messageSnaps
    .filter(m => m.exists && m.data().senderId !== recipientId && m.data().read !== true && m.data().deleted !== true)
    .map(m => ({ id: m.id, ...m.data() }))
    .sort((a, b) => (a.timestamp?.toMillis?.() || 0) - (b.timestamp?.toMillis?.() || 0));

  if (unread.length && convSnap.exists) {
    const [instructorSnap, userSnap] = await Promise.all([
      db.collection('instructors').doc(recipientId).get(),
      db.collection('users').doc(recipientId).get()
    ]);
    const recipient = instructorSnap.exists ? instructorSnap.data() : (userSnap.exists ? userSnap.data() : null);
    // Same checks as before the email was queued — the preference may have changed since
    if (recipient && recipient.emailNotifications !== false && recipient.email) {
      const latest = unread[unread.length - 1];
      await sendMessageEmail({
        resend: new Resend(process.env.RESEND_API_KEY),
        recipient, recipientId,
        senderName: convSnap.data().participantDetails?.[latest.senderId]?.name || 'A Lingua Bud user',
        senderId: latest.senderId, conversationId, messageId: latest.id,
        messagePreview: messagePreviewText(latest), unreadCount: unread.length
      });
    }
  } else if (!unread.length) {
    console.log(`[MessageEmail] ${recipientId} read ${conversationId} in time — no email`);
  }

  await db.runTransaction(async (tx) => {
    const fresh = await tx.get(queueSnap.ref);
    if (!fresh.exists) return;
    const remaining = (fresh.data().messageIds || []).filter(id => !messageIds.includes(id));
    if (remaining.length) tx.update(queueSnap.ref, { messageIds: remaining, dueAt: Date.now() + MESSAGE_EMAIL_DELAY_MS, attempts: 0 });
    else tx.delete(queueSnap.ref);
  });
}

async function processPendingMessageEmails(db) {
  const due = await db.collection('pendingMessageEmails').where('dueAt', '<=', Date.now()).limit(200).get();
  for (const queueSnap of due.docs) {
    try {
      await processPendingMessageEmail(db, queueSnap);
    } catch (err) {
      // Retry a few times a minute apart, then give up (and log it) rather than loop forever
      const attempts = (queueSnap.data().attempts || 0) + 1;
      console.error(`[MessageEmail] ${queueSnap.id} attempt ${attempts} failed:`, err.message);
      if (attempts >= MESSAGE_EMAIL_MAX_ATTEMPTS) {
        await queueSnap.ref.delete().catch(() => {});
        await db.collection('emailLog').add({ queueId: queueSnap.id, error: err.message, sentAt: new Date(), status: 'failed' }).catch(() => {});
      } else {
        await queueSnap.ref.update({ attempts, dueAt: Date.now() + 60 * 1000 }).catch(() => {});
      }
    }
  }
}

/**
 * Cloud Function that triggers when a new message is added to a conversation
 * Sends a push right away, and queues the email (see queueMessageEmail)
 */
exports.sendMessageNotification = onDocumentCreated(
  'conversations/{conversationId}/messages/{messageId}',
  async (event) => {
    try {
      // Initialize Resend with API key from environment variable
      const resend = new Resend(process.env.RESEND_API_KEY);

      const snap = event.data;
      if (!snap) {
        console.log('No data in event');
        return null;
      }

      const message = snap.data();
      const conversationId = event.params.conversationId;

      // Banned senders and the new-chat limit: block before any push/email
      const gate = await gateIncomingMessage(admin.firestore(), conversationId, snap);
      if (gate.blocked) {
        console.log(`[ChatLimit] blocked message ${snap.id} from ${message.senderId} (${gate.reason})`);
        return null;
      }

      // Multi-photo sends: only the first image of a batch notifies (push and
      // email). The client tags the 2nd+ images with batchIndex > 0.
      if (message.batchIndex > 0) {
        console.log('Skipping notification for non-first image in a multi-photo send');
        return null;
      }

      // Get conversation details to find the recipient
      const conversationRef = admin.firestore().collection('conversations').doc(conversationId);
      const conversationSnap = await conversationRef.get();

      if (!conversationSnap.exists) {
        console.log('Conversation not found:', conversationId);
        return null;
      }

      const conversation = conversationSnap.data();
      const participants = conversation.participants || [];

      // Find the recipient (the participant who is NOT the sender)
      const recipientId = participants.find(id => id !== message.senderId);

      if (!recipientId) {
        console.log('No recipient found for message');
        return null;
      }

      // Get recipient's user data from BOTH users and instructors collections
      // Prefer instructors collection if user is in both
      const recipientUserRef = admin.firestore().collection('users').doc(recipientId);
      const recipientInstructorRef = admin.firestore().collection('instructors').doc(recipientId);

      const [recipientUserSnap, recipientInstructorSnap] = await Promise.all([
        recipientUserRef.get(),
        recipientInstructorRef.get()
      ]);

      let recipient = null;
      if (recipientInstructorSnap.exists) {
        recipient = recipientInstructorSnap.data();
        console.log('Found recipient in instructors collection');
      } else if (recipientUserSnap.exists) {
        recipient = recipientUserSnap.data();
        console.log('Found recipient in users collection');
      }

      if (!recipient) {
        console.log('Recipient not found in either collection:', recipientId);
        return null;
      }

      // Get sender's name from conversation participant details
      const senderName = conversation.participantDetails?.[message.senderId]?.name || 'A Lingua Bud user';

      // Truncate message for preview (max 100 characters) — shared by both
      // the email body and the push notification body below. Non-text message
      // types (audio, image) may not set `text`, so message.text.length would
      // throw and silently kill the notification for every one of those.
      const rawPreview = message.type === 'image' ? (message.text || '📷 Photo')
                        : message.type === 'audio' ? '🎤 Audio message'
                        : (message.text || '');
      const messagePreview = rawPreview.length > 100
        ? rawPreview.substring(0, 100) + '...'
        : rawPreview;

      // ── Push notification ─────────────────────────────────────────────────
      // Independent of the email branch below: gated on its own preference
      // field, in its own try/catch, so neither channel's failure (or a
      // recipient having one channel disabled) affects the other, or the
      // message write itself.
      try {
        const pushEnabled = recipient.messagePushEnabled === true;
        if (pushEnabled) {
          // Every push MUST result in a visible notification. This used to
          // gate title/body (whether sw.js shows an OS notification) behind
          // a 5-minute per-thread debounce, to avoid a notification per
          // rapid-fire message — but iOS Safari treats any push that doesn't
          // call showNotification() as a "silent" push, and revokes the push
          // subscription entirely after a few of those. That's why the
          // background badge (and eventually ALL background push for that
          // recipient) would silently stop working after a couple of quick
          // messages in the same conversation: the very "fix" meant to
          // reduce notification spam was killing push delivery on iOS. Now
          // every message always sends a real title/body; sw.js collapses
          // rapid messages from the same conversation into one *updating*
          // notification via a stable per-conversation `tag` (+ renotify:
          // false) instead of suppressing it outright, so there's still no
          // spam and no silent-push violation.
          const badgeCount = await computeUnreadBadgeCount(admin.firestore(), recipientId, conversationId, message);
          await sendPushToUser(admin.firestore(), recipientId, {
            url: '/messages',
            conversationId,
            badgeCount: String(badgeCount), // FCM data values must be strings
            title: `${senderName} sent you a message`,
            body: messagePreview,
          });
        }
      } catch (pushError) {
        console.error('Error sending push notification:', pushError);
        // Don't throw — a push failure must not affect the email branch or the message write.
      }

      // Check if recipient has email notifications enabled (default to true)
      const emailNotificationsEnabled = recipient.emailNotifications !== false;

      if (!emailNotificationsEnabled) {
        console.log('Email notifications disabled for user:', recipientId);
        return null;
      }

      if (!recipient.email) {
        console.log('Recipient has no email address:', recipientId);
        return null;
      }

      // Email later, and only if the message is still unread by then: someone
      // chatting live shouldn't get an email for every message. The queued
      // email is sent by sendPendingMessageEmails. If queueing fails, email
      // right away as before, so nobody misses a message.
      try {
        await queueMessageEmail(recipientId, conversationId, event.params.messageId);
        return null;
      } catch (queueError) {
        console.error('Could not queue message email, sending it now:', queueError);
      }

      return sendMessageEmail({
        resend, recipient, recipientId, senderName,
        senderId: message.senderId, conversationId,
        messageId: event.params.messageId, messagePreview, unreadCount: 1
      });

    } catch (error) {
      console.error('Error sending email notification:', error);

      // Log error to Firestore for debugging
      await admin.firestore().collection('emailLog').add({
        error: error.message,
        conversationId: event.params.conversationId,
        messageId: event.params.messageId,
        sentAt: new Date(),
        status: 'failed'
      });

      // Don't throw - we don't want to fail the message send if email fails
      return null;
    }
  });

/**
 * Friend request push (2026-11-18): "<name> sent you a friend request" to
 * the recipient's devices; tap opens /friends. One per sender→recipient
 * while a request is pending (repeat requests don't re-notify).
 */
exports.sendFriendRequestNotification = onDocumentCreated('friendRequests/{requestId}', async (event) => {
  try {
    const r = event.data && event.data.data();
    if (!r || r.status !== 'pending' || !r.toId || !r.fromId || r.toId === r.fromId) return null;
    const db = admin.firestore();
    const earlier = await db.collection('friendRequests')
      .where('fromId', '==', r.fromId).where('toId', '==', r.toId).get();
    if (earlier.docs.some((d) => d.id !== event.params.requestId && d.data().status === 'pending')) return null;
    let name = String(r.fromName || '').trim();
    if (!name) {
      const pu = await db.collection('publicUsers').doc(r.fromId).get();
      name = (pu.exists && pu.data().name) || 'Someone';
    }
    await sendPushToUser(db, r.toId, {
      url: '/friends',
      title: `${name.slice(0, 60)} sent you a friend request`,
      body: 'Tap to accept or decline.',
      fromUid: r.fromId,
    });
  } catch (err) {
    console.error('[FriendRequestPush] failed:', err.message);
  }
  return null;
});

/**
 * Sends an email to the instructor when a student books and pays for a lesson
 */
exports.sendBookingNotification = onDocumentCreated(
  'bookings/{bookingId}',
  async (event) => {
    try {
      const booking = event.data.data();
      const { instructorId, studentId, dateTime, amount, currency } = booking;
      const bookingType = booking.bookingType || 'lesson';
      const lessonDurationMinutes = booking.durationMinutes || 60;

      if (!instructorId) return null;

      const resend = new Resend(process.env.RESEND_API_KEY);

      // Get instructor's profile and email
      const instructorSnap = await admin.firestore().collection('instructors').doc(instructorId).get();
      if (!instructorSnap.exists || !instructorSnap.data().email) {
        console.log('Instructor not found or has no email:', instructorId);
        return null;
      }
      const instructor = instructorSnap.data();

      // Get student's real name and email
      let studentName = booking.studentName || 'A student';
      let studentEmail = null;
      if (studentId) {
        const studentSnap = await admin.firestore().collection('users').doc(studentId).get();
        if (studentSnap.exists) {
          if (studentSnap.data().name) studentName = studentSnap.data().name;
          studentEmail = studentSnap.data().email || null;
        }
      }

      // Format lesson date and time in the instructor's timezone (stored at booking time)
      const lessonDate = dateTime?.toDate ? dateTime.toDate() : new Date(dateTime);
      const instructorTz = booking.instructorTimezone || 'UTC';
      const formattedDate = lessonDate.toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        timeZone: instructorTz
      });
      const formattedTime = lessonDate.toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
        timeZone: instructorTz
      });

      // Format student-facing date/time in the student's timezone
      const studentTz = booking.studentTimezone || instructorTz;
      const studentFormattedDate = lessonDate.toLocaleDateString('en-US', {
        weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
        timeZone: studentTz
      });
      const studentFormattedTime = lessonDate.toLocaleTimeString('en-US', {
        hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
        timeZone: studentTz
      });

      // Format payment amount (only relevant for paid lessons)
      const amountStr = amount ? `$${(amount / 100).toFixed(2)} ${(currency || 'USD').toUpperCase()}` : '';
      // Free first lesson (code FREE): the student pays nothing and the instructor is paid in full by Lingua Bud.
      const isFreeLesson = booking.freeLesson === true;
      const instructorPayLine = isFreeLesson ? 'Free first lesson (Lingua Bud promotion): you will still be paid your full rate by Lingua Bud after the lesson' : (amountStr ? `${amountStr} (confirmed)` : '');
      const studentPayLine = isFreeLesson ? 'Free first lesson 🎉' : amountStr;

      // Phone/app notification to the instructor (only reaches devices where
      // they turned notifications on). Own try/catch: a push failure must
      // never stop the emails below.
      try {
        const shortDate = lessonDate.toLocaleDateString('en-US', {
          weekday: 'short', month: 'short', day: 'numeric', timeZone: instructorTz
        });
        const shortTime = lessonDate.toLocaleTimeString('en-US', {
          hour: 'numeric', minute: '2-digit', timeZone: instructorTz
        });
        const isTrial = bookingType === 'free_trial';
        await sendPushToUser(admin.firestore(), instructorId, {
          url: '/bookings',
          tag: `lb-booking-${event.params.bookingId}`,
          title: isTrial ? 'New free trial booked' : 'New lesson booked',
          body: `${studentName} booked ${isTrial ? 'a free trial' : 'a lesson'} for ${shortDate} at ${shortTime}`,
        });
      } catch (pushError) {
        console.error('Error sending booking push notification:', pushError);
      }

      // Calendar invite data (Google Calendar URL + .ics attachment)
      const trialInstructorCalendar = buildCalendarData(
        event.params.bookingId, lessonDate, 15,
        `Free Trial Lesson with ${studentName}`,
        `Free 15-minute trial lesson with ${studentName}. Join at: https://linguabud.com/video-call`
      );
      const trialStudentCalendar = buildCalendarData(
        event.params.bookingId, lessonDate, 15,
        `Free Trial Lesson with ${instructor.name || 'Your Instructor'}`,
        `Free 15-minute trial lesson with ${instructor.name || 'your instructor'}. Join at: https://linguabud.com/video-call`
      );
      const instructorCalendar = buildCalendarData(
        event.params.bookingId, lessonDate, lessonDurationMinutes,
        `Language Lesson with ${studentName}`,
        `Lingua Bud language lesson with ${studentName}. Join at: https://linguabud.com/video-call`
      );
      const studentCalendar = buildCalendarData(
        event.params.bookingId, lessonDate, lessonDurationMinutes,
        `Language Lesson with ${instructor.name || 'Instructor'}`,
        `Lingua Bud language lesson with ${instructor.name || 'your instructor'}. Join at: https://linguabud.com/video-call`
      );

      // ── Free trial: send trial-specific emails and return early ──────────
      if (bookingType === 'free_trial') {
        const trialInstructorResult = await resend.emails.send({
          from: 'Lingua Bud <notifications@linguabud.com>',
          to: instructor.email,
          subject: `Free 15-Minute Trial Booked: ${studentName} on ${formattedDate}`,
          html: `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Free Trial Lesson Booked</title>
              </head>
              <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
                <table role="presentation" style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td align="center" style="padding: 40px 0;">
                      <table role="presentation" style="width: 600px; border-collapse: collapse; background-color: #ffffff; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
                        <!-- Header -->
                        <tr>
                          <td style="padding: 40px 40px 20px 40px; text-align: center; background-color: #20bcba;">
                            <h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: bold;">Lingua Bud</h1>
                            <p style="margin: 8px 0 0; color: rgba(255,255,255,0.85); font-size: 14px;">Language Learning Platform</p>
                          </td>
                        </tr>

                        <!-- Content -->
                        <tr>
                          <td style="padding: 40px;">
                            <h2 style="margin: 0 0 10px 0; color: #333333; font-size: 24px;">Free Trial Lesson Scheduled</h2>
                            <p style="margin: 0 0 24px 0; color: #666666; font-size: 16px; line-height: 1.6;">
                              Hi ${instructor.name || 'Instructor'},<br><br>
                              A student has scheduled a <strong>free 15-minute trial lesson</strong> with you. This is a no-obligation introduction — please join the video call at the scheduled time to give them a warm welcome and a taste of your teaching style.
                            </p>

                            <!-- Trial Details Card -->
                            <div style="background-color: #f8f9fa; border-radius: 8px; padding: 24px; margin: 0 0 28px 0; border-left: 4px solid #20bcba;">
                              <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                <strong>Student:</strong> ${studentName}
                              </p>
                              <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                <strong>Date:</strong> ${formattedDate}
                              </p>
                              <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                <strong>Time:</strong> ${formattedTime}
                              </p>
                              <p style="margin: 0; color: #333333; font-size: 16px;">
                                <strong>Duration:</strong> 15 minutes (Free Trial)
                              </p>
                            </div>

                            <!-- Tips box -->
                            <div style="background-color: #fff8e1; border-radius: 8px; padding: 20px; margin: 0 0 28px 0; border-left: 4px solid #f9a825;">
                              <p style="margin: 0 0 8px 0; color: #5d4037; font-size: 15px; font-weight: bold;">Tips for a great free trial</p>
                              <ul style="margin: 0; padding-left: 20px; color: #666666; font-size: 14px; line-height: 1.8;">
                                <li>Greet the student and briefly introduce yourself.</li>
                                <li>Ask about their language goals and current level.</li>
                                <li>Give a short demonstration of your teaching approach.</li>
                                <li>Let them know how to book a full lesson afterward.</li>
                              </ul>
                            </div>

                            <!-- Add to Calendar -->
                            <div style="background-color: #f0fdf9; border-radius: 8px; padding: 20px; margin: 0 0 28px 0; text-align: center; border: 1px solid #c3e6e5;">
                              <p style="margin: 0 0 12px 0; color: #333333; font-size: 15px; font-weight: bold;">Add to your calendar</p>
                              <a href="${trialInstructorCalendar.googleCalendarUrl}" target="_blank"
                                 style="display: inline-block; padding: 10px 22px; background-color: #4285f4; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 14px; font-weight: bold;">
                                Add to Google Calendar
                              </a>
                              <p style="margin: 12px 0 0; color: #777777; font-size: 13px; line-height: 1.5;">A calendar file (.ics) is also attached — open it to add to Outlook, Apple Calendar, or any other app.</p>
                            </div>

                            <p style="margin: 0 0 30px 0; text-align: center;">
                              <a href="https://linguabud.com/bookings"
                                 style="display: inline-block; padding: 14px 36px; background-color: #20bcba; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 16px; font-weight: bold;">
                                View Upcoming Trial
                              </a>
                            </p>

                            <p style="margin: 0; color: #999999; font-size: 14px; line-height: 1.5;">
                              Questions? Contact us at <a href="mailto:support@linguabud.com" style="color: #20bcba; text-decoration: none;">support@linguabud.com</a>
                            </p>
                          </td>
                        </tr>

                        <!-- Footer / Signature -->
                        <tr>
                          <td style="padding: 30px 40px; background-color: #f8f9fa; border-top: 1px solid #e9ecef; text-align: center;">
                            <p style="margin: 0 0 6px; color: #333333; font-size: 14px; font-weight: bold;">Lingua Bud</p>
                            <p style="margin: 0 0 4px; color: #999999; font-size: 12px;">Connect with language partners worldwide.</p>
                            <p style="margin: 0; color: #999999; font-size: 12px;">© 2026 Lingua Bud &nbsp;|&nbsp; <a href="https://linguabud.com" style="color: #20bcba; text-decoration: none;">linguabud.com</a></p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
              </body>
            </html>
          `,
          text: `
Free Trial Lesson Scheduled

Hi ${instructor.name || 'Instructor'},

${studentName} has scheduled a free 15-minute trial lesson with you.

Student: ${studentName}
Date: ${formattedDate}
Time: ${formattedTime}
Duration: 15 minutes (Free Trial)

Please join the video call at the scheduled time.

Add to Google Calendar: ${trialInstructorCalendar.googleCalendarUrl}
(A .ics calendar file is also attached — open it to add to Outlook, Apple Calendar, or any other app)

View the trial on your dashboard: https://linguabud.com/bookings

Questions? Email support@linguabud.com

Lingua Bud | linguabud.com
© 2026 Lingua Bud
          `.trim(),
          attachments: [
            {
              filename: 'trial-lesson.ics',
              content: Buffer.from(trialInstructorCalendar.icsContent).toString('base64'),
            }
          ]
        });

        if (trialInstructorResult.error) {
          console.error('Resend API error (trial instructor):', trialInstructorResult.error);
        } else {
          await admin.firestore().collection('emailLog').add({
            type: 'freeTrialNotificationInstructor',
            instructorId,
            studentId,
            bookingId: event.params.bookingId,
            instructorEmail: instructor.email,
            emailId: trialInstructorResult.data?.id,
            sentAt: admin.firestore.FieldValue.serverTimestamp(),
            status: 'sent'
          });
          console.log('Free trial notification sent to instructor:', instructor.email);
        }

        // Send confirmation email to student
        if (studentEmail) {
          const trialStudentResult = await resend.emails.send({
            from: 'Lingua Bud <notifications@linguabud.com>',
            to: studentEmail,
            subject: `Your Free 15-Minute Trial is Confirmed with ${instructor.name || 'your instructor'} on ${studentFormattedDate}`,
            html: `
              <!DOCTYPE html>
              <html>
                <head>
                  <meta charset="utf-8">
                  <meta name="viewport" content="width=device-width, initial-scale=1.0">
                  <title>Free Trial Confirmed</title>
                </head>
                <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
                  <table role="presentation" style="width: 100%; border-collapse: collapse;">
                    <tr>
                      <td align="center" style="padding: 40px 0;">
                        <table role="presentation" style="width: 600px; border-collapse: collapse; background-color: #ffffff; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
                          <!-- Header -->
                          <tr>
                            <td style="padding: 40px 40px 20px 40px; text-align: center; background-color: #20bcba;">
                              <h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: bold;">Lingua Bud</h1>
                              <p style="margin: 8px 0 0; color: rgba(255,255,255,0.85); font-size: 14px;">Language Learning Platform</p>
                            </td>
                          </tr>

                          <!-- Content -->
                          <tr>
                            <td style="padding: 40px;">
                              <h2 style="margin: 0 0 10px 0; color: #333333; font-size: 24px;">Your Free Trial is Confirmed!</h2>
                              <p style="margin: 0 0 24px 0; color: #666666; font-size: 16px; line-height: 1.6;">
                                Hi ${studentName},<br><br>
                                Great news! Your <strong>free 15-minute trial lesson</strong> with <strong>${instructor.name || 'your instructor'}</strong> has been confirmed. There is no charge for this trial — it is a complimentary session to help you decide if this instructor is the right fit for your language learning journey.
                              </p>

                              <!-- Trial Details Card -->
                              <div style="background-color: #f8f9fa; border-radius: 8px; padding: 24px; margin: 0 0 28px 0; border-left: 4px solid #20bcba;">
                                <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                  <strong>Instructor:</strong> ${instructor.name || 'Your Instructor'}
                                </p>
                                <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                  <strong>Date:</strong> ${studentFormattedDate}
                                </p>
                                <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                  <strong>Time:</strong> ${studentFormattedTime}
                                </p>
                                <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                  <strong>Duration:</strong> 15 minutes
                                </p>
                                <p style="margin: 0; color: #2e7d32; font-size: 16px; font-weight: bold;">
                                  <strong>Cost:</strong> FREE
                                </p>
                              </div>

                              <!-- What to expect -->
                              <div style="background-color: #e8f8f7; border-radius: 8px; padding: 20px; margin: 0 0 28px 0;">
                                <p style="margin: 0 0 10px 0; color: #113448; font-size: 15px; font-weight: bold;">What to expect from your free trial</p>
                                <ul style="margin: 0; padding-left: 20px; color: #555555; font-size: 14px; line-height: 1.8;">
                                  <li>Meet your instructor and introduce yourself.</li>
                                  <li>Share your language learning goals and current level.</li>
                                  <li>Experience your instructor's teaching style first-hand.</li>
                                  <li>Decide if you'd like to continue with full lessons — no pressure!</li>
                                </ul>
                              </div>

                              <!-- Add to Calendar -->
                              <div style="background-color: #f0fdf9; border-radius: 8px; padding: 20px; margin: 0 0 28px 0; text-align: center; border: 1px solid #c3e6e5;">
                                <p style="margin: 0 0 12px 0; color: #333333; font-size: 15px; font-weight: bold;">Add to your calendar</p>
                                <a href="${trialStudentCalendar.googleCalendarUrl}" target="_blank"
                                   style="display: inline-block; padding: 10px 22px; background-color: #4285f4; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 14px; font-weight: bold;">
                                  Add to Google Calendar
                                </a>
                                <p style="margin: 12px 0 0; color: #777777; font-size: 13px; line-height: 1.5;">A calendar file (.ics) is also attached — open it to add to Outlook, Apple Calendar, or any other app.</p>
                              </div>

                              <p style="margin: 0 0 30px 0; text-align: center;">
                                <a href="https://linguabud.com/bookings"
                                   style="display: inline-block; padding: 14px 36px; background-color: #20bcba; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 16px; font-weight: bold;">
                                  View My Trial Booking
                                </a>
                              </p>

                              <p style="margin: 0; color: #999999; font-size: 14px; line-height: 1.5;">
                                Questions? Contact us at <a href="mailto:support@linguabud.com" style="color: #20bcba; text-decoration: none;">support@linguabud.com</a>
                              </p>
                            </td>
                          </tr>

                          <!-- Footer / Signature -->
                          <tr>
                            <td style="padding: 30px 40px; background-color: #f8f9fa; border-top: 1px solid #e9ecef; text-align: center;">
                              <p style="margin: 0 0 6px; color: #333333; font-size: 14px; font-weight: bold;">Lingua Bud</p>
                              <p style="margin: 0 0 4px; color: #999999; font-size: 12px;">Connect with language partners worldwide.</p>
                              <p style="margin: 0; color: #999999; font-size: 12px;">© 2026 Lingua Bud &nbsp;|&nbsp; <a href="https://linguabud.com" style="color: #20bcba; text-decoration: none;">linguabud.com</a></p>
                            </td>
                          </tr>
                        </table>
                      </td>
                    </tr>
                  </table>
                </body>
              </html>
            `,
            text: `
Your Free Trial is Confirmed!

Hi ${studentName},

Your free 15-minute trial lesson with ${instructor.name || 'your instructor'} has been confirmed. There is no charge for this session.

Instructor: ${instructor.name || 'Your Instructor'}
Date: ${studentFormattedDate}
Time: ${studentFormattedTime}
Duration: 15 minutes
Cost: FREE

What to expect:
- Meet your instructor and share your language goals.
- Experience their teaching style in a relaxed, no-pressure session.
- After your trial, decide if you'd like to continue with full lessons.

Add to Google Calendar: ${trialStudentCalendar.googleCalendarUrl}
(A .ics calendar file is also attached — open it to add to Outlook, Apple Calendar, or any other app)

View your booking: https://linguabud.com/bookings

Questions? Email support@linguabud.com

Lingua Bud | linguabud.com
© 2026 Lingua Bud
            `.trim(),
            attachments: [
              {
                filename: 'trial-lesson.ics',
                content: Buffer.from(trialStudentCalendar.icsContent).toString('base64'),
              }
            ]
          });

          if (trialStudentResult.error) {
            console.error('Resend API error (trial student):', trialStudentResult.error);
          } else {
            await admin.firestore().collection('emailLog').add({
              type: 'freeTrialConfirmationStudent',
              instructorId,
              studentId,
              bookingId: event.params.bookingId,
              studentEmail,
              emailId: trialStudentResult.data?.id,
              sentAt: admin.firestore.FieldValue.serverTimestamp(),
              status: 'sent'
            });
            console.log('Free trial confirmation sent to student:', studentEmail);
          }
        }

        // Sync to instructor's Google Calendar if connected
        await syncBookingToGoogleCalendar(instructorId, booking, event.params.bookingId);

        return trialInstructorResult;
      }
      // ── End free trial branch ────────────────────────────────────────────

      const emailResult = await resend.emails.send({
        from: 'Lingua Bud <notifications@linguabud.com>',
        to: instructor.email,
        subject: `New lesson booked: ${studentName} on ${formattedDate}`,
        html: `
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1.0">
              <title>New Lesson Booking</title>
            </head>
            <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
              <table role="presentation" style="width: 100%; border-collapse: collapse;">
                <tr>
                  <td align="center" style="padding: 40px 0;">
                    <table role="presentation" style="width: 600px; border-collapse: collapse; background-color: #ffffff; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
                      <!-- Header -->
                      <tr>
                        <td style="padding: 40px 40px 20px 40px; text-align: center; background-color: #20bcba;">
                          <h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: bold;">Lingua Bud</h1>
                        </td>
                      </tr>

                      <!-- Content -->
                      <tr>
                        <td style="padding: 40px;">
                          <h2 style="margin: 0 0 10px 0; color: #333333; font-size: 24px;">New Lesson Booked!</h2>
                          <p style="margin: 0 0 24px 0; color: #666666; font-size: 16px; line-height: 1.5;">
                            Hi ${instructor.name || 'Instructor'},<br><br>
                            Great news — <strong>${studentName}</strong> has booked a lesson with you and payment has been confirmed.
                          </p>

                          <!-- Lesson Details Card -->
                          <div style="background-color: #f8f9fa; border-radius: 8px; padding: 24px; margin: 0 0 28px 0; border-left: 4px solid #20bcba;">
                            <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                              <strong>Student:</strong> ${studentName}
                            </p>
                            <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                              <strong>Date:</strong> ${formattedDate}
                            </p>
                            <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                              <strong>Time:</strong> ${formattedTime}
                            </p>
                            ${instructorPayLine ? `<p style="margin: 0; color: #333333; font-size: 16px;">
                              <strong>Payment:</strong> ${instructorPayLine}
                            </p>` : ''}
                          </div>

                          <p style="margin: 0 0 24px 0; color: #666666; font-size: 16px; line-height: 1.5;">
                            View this lesson in your Activity page and join the video call when it's time to start.
                          </p>

                          <!-- Add to Calendar -->
                          <div style="background-color: #f0fdf9; border-radius: 8px; padding: 20px; margin: 0 0 28px 0; text-align: center; border: 1px solid #c3e6e5;">
                            <p style="margin: 0 0 12px 0; color: #333333; font-size: 15px; font-weight: bold;">Add to your calendar</p>
                            <a href="${instructorCalendar.googleCalendarUrl}" target="_blank"
                               style="display: inline-block; padding: 10px 22px; background-color: #4285f4; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 14px; font-weight: bold;">
                              Add to Google Calendar
                            </a>
                            <p style="margin: 12px 0 0; color: #777777; font-size: 13px; line-height: 1.5;">A calendar file (.ics) is also attached — open it to add to Outlook, Apple Calendar, or any other app.</p>
                          </div>

                          <p style="margin: 0 0 30px 0; text-align: center;">
                            <a href="https://linguabud.com/bookings"
                               style="display: inline-block; padding: 14px 36px; background-color: #20bcba; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 16px; font-weight: bold;">
                              View Upcoming Lesson
                            </a>
                          </p>

                          <p style="margin: 0; color: #999999; font-size: 14px; line-height: 1.5;">
                            Questions? Contact us at <a href="mailto:support@linguabud.com" style="color: #20bcba; text-decoration: none;">support@linguabud.com</a>
                          </p>
                        </td>
                      </tr>

                      <!-- Footer -->
                      <tr>
                        <td style="padding: 30px 40px; background-color: #f8f9fa; border-top: 1px solid #e9ecef;">
                          <p style="margin: 0; color: #999999; font-size: 12px; line-height: 1.5; text-align: center;">
                            © 2026 Lingua Bud. Connect with language partners worldwide.
                          </p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </body>
          </html>
        `,
        text: `
New Lesson Booked!

Hi ${instructor.name || 'Instructor'},

${studentName} has booked a lesson with you and payment has been confirmed.

Student: ${studentName}
Date: ${formattedDate}
Time: ${formattedTime}
${instructorPayLine ? `Payment: ${instructorPayLine}` : ''}

Add to Google Calendar: ${instructorCalendar.googleCalendarUrl}
(A .ics calendar file is also attached — open it to add to Outlook, Apple Calendar, or any other app)

View your upcoming lesson: https://linguabud.com/bookings

© 2026 Lingua Bud
        `.trim(),
        attachments: [
          {
            filename: 'lesson.ics',
            content: Buffer.from(instructorCalendar.icsContent).toString('base64'),
          }
        ]
      });

      if (emailResult.error) {
        console.error('Resend API error:', emailResult.error);
        return null;
      }

      await admin.firestore().collection('emailLog').add({
        type: 'bookingNotification',
        instructorId,
        studentId,
        bookingId: event.params.bookingId,
        instructorEmail: instructor.email,
        emailId: emailResult.data?.id,
        sentAt: admin.firestore.FieldValue.serverTimestamp(),
        status: 'sent'
      });

      console.log('Booking notification sent to instructor:', instructor.email);

      // Send confirmation email to student
      if (studentEmail) {
        const studentEmailResult = await resend.emails.send({
          from: 'Lingua Bud <notifications@linguabud.com>',
          to: studentEmail,
          subject: `Lesson confirmed with ${instructor.name || 'your instructor'} on ${formattedDate}`,
          html: `
            <!DOCTYPE html>
            <html>
              <head>
                <meta charset="utf-8">
                <meta name="viewport" content="width=device-width, initial-scale=1.0">
                <title>Lesson Booking Confirmed</title>
              </head>
              <body style="margin: 0; padding: 0; font-family: Arial, sans-serif; background-color: #f4f4f4;">
                <table role="presentation" style="width: 100%; border-collapse: collapse;">
                  <tr>
                    <td align="center" style="padding: 40px 0;">
                      <table role="presentation" style="width: 600px; border-collapse: collapse; background-color: #ffffff; box-shadow: 0 2px 8px rgba(0,0,0,0.1);">
                        <!-- Header -->
                        <tr>
                          <td style="padding: 40px 40px 20px 40px; text-align: center; background-color: #20bcba;">
                            <h1 style="margin: 0; color: #ffffff; font-size: 28px; font-weight: bold;">Lingua Bud</h1>
                          </td>
                        </tr>

                        <!-- Content -->
                        <tr>
                          <td style="padding: 40px;">
                            <h2 style="margin: 0 0 10px 0; color: #333333; font-size: 24px;">Your Lesson is Confirmed!</h2>
                            <p style="margin: 0 0 24px 0; color: #666666; font-size: 16px; line-height: 1.5;">
                              Hi ${studentName},<br><br>
                              Your lesson with <strong>${instructor.name || 'your instructor'}</strong> has been confirmed and your payment has been processed. We look forward to seeing you learn!
                            </p>

                            <!-- Lesson Details Card -->
                            <div style="background-color: #f8f9fa; border-radius: 8px; padding: 24px; margin: 0 0 28px 0; border-left: 4px solid #20bcba;">
                              <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                <strong>Instructor:</strong> ${instructor.name || 'Your Instructor'}
                              </p>
                              <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                <strong>Date:</strong> ${formattedDate}
                              </p>
                              <p style="margin: 0 0 10px 0; color: #333333; font-size: 16px;">
                                <strong>Time:</strong> ${formattedTime}
                              </p>
                              ${studentPayLine ? `<p style="margin: 0; color: #333333; font-size: 16px;">
                                <strong>${isFreeLesson ? 'Price' : 'Amount Paid'}:</strong> ${studentPayLine}
                              </p>` : ''}
                            </div>

                            <p style="margin: 0 0 24px 0; color: #666666; font-size: 16px; line-height: 1.5;">
                              You can view your upcoming lesson and join the video call when it's time on your Activity page.
                            </p>

                            <!-- Add to Calendar -->
                            <div style="background-color: #f0fdf9; border-radius: 8px; padding: 20px; margin: 0 0 28px 0; text-align: center; border: 1px solid #c3e6e5;">
                              <p style="margin: 0 0 12px 0; color: #333333; font-size: 15px; font-weight: bold;">Add to your calendar</p>
                              <a href="${studentCalendar.googleCalendarUrl}" target="_blank"
                                 style="display: inline-block; padding: 10px 22px; background-color: #4285f4; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 14px; font-weight: bold;">
                                Add to Google Calendar
                              </a>
                              <p style="margin: 12px 0 0; color: #777777; font-size: 13px; line-height: 1.5;">A calendar file (.ics) is also attached — open it to add to Outlook, Apple Calendar, or any other app.</p>
                            </div>

                            <p style="margin: 0 0 30px 0; text-align: center;">
                              <a href="https://linguabud.com/bookings"
                                 style="display: inline-block; padding: 14px 36px; background-color: #20bcba; color: #ffffff; text-decoration: none; border-radius: 4px; font-size: 16px; font-weight: bold;">
                                View My Booking
                              </a>
                            </p>

                            <p style="margin: 0; color: #999999; font-size: 14px; line-height: 1.5;">
                              Questions? Contact us at <a href="mailto:support@linguabud.com" style="color: #20bcba; text-decoration: none;">support@linguabud.com</a>
                            </p>
                          </td>
                        </tr>

                        <!-- Footer -->
                        <tr>
                          <td style="padding: 30px 40px; background-color: #f8f9fa; border-top: 1px solid #e9ecef;">
                            <p style="margin: 0; color: #999999; font-size: 12px; line-height: 1.5; text-align: center;">
                              © 2026 Lingua Bud. Connect with language partners worldwide.
                            </p>
                          </td>
                        </tr>
                      </table>
                    </td>
                  </tr>
                </table>
              </body>
            </html>
          `,
          text: `
Your Lesson is Confirmed!

Hi ${studentName},

Your lesson with ${instructor.name || 'your instructor'} has been confirmed and your payment has been processed.

Instructor: ${instructor.name || 'Your Instructor'}
Date: ${formattedDate}
Time: ${formattedTime}
${studentPayLine ? `${isFreeLesson ? 'Price' : 'Amount Paid'}: ${studentPayLine}` : ''}

Add to Google Calendar: ${studentCalendar.googleCalendarUrl}
(A .ics calendar file is also attached — open it to add to Outlook, Apple Calendar, or any other app)

View your booking: https://linguabud.com/bookings

Questions? Email support@linguabud.com

© 2026 Lingua Bud
          `.trim(),
          attachments: [
            {
              filename: 'lesson.ics',
              content: Buffer.from(studentCalendar.icsContent).toString('base64'),
            }
          ]
        });

        if (studentEmailResult.error) {
          console.error('Resend API error (student confirmation):', studentEmailResult.error);
        } else {
          await admin.firestore().collection('emailLog').add({
            type: 'bookingConfirmationStudent',
            instructorId,
            studentId,
            bookingId: event.params.bookingId,
            studentEmail,
            emailId: studentEmailResult.data?.id,
            sentAt: admin.firestore.FieldValue.serverTimestamp(),
            status: 'sent'
          });
          console.log('Booking confirmation sent to student:', studentEmail);
        }
      }

      // Sync to instructor's Google Calendar if connected
      await syncBookingToGoogleCalendar(instructorId, booking, event.params.bookingId);

      return emailResult;

    } catch (error) {
      console.error('Error sending booking notification:', error);
      return null;
    }
  }
);

/**
 * Generates an Agora RTC token for video calling
 * Called from the client when a user wants to join a video call
 */
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { onSchedule } = require('firebase-functions/v2/scheduler');
const { RtcTokenBuilder, RtcRole } = require('agora-token');
const functions = require('firebase-functions');

exports.generateAgoraToken = onCall(async (request) => {
  // Every token is billable Agora minutes, so only signed-in users may mint one
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'You must be signed in to join a video call');
  }

  try {
    // Get channel name and UID from request
    const { channelName, uid } = request.data;

    if (!channelName) {
      throw new HttpsError('invalid-argument', 'Channel name is required');
    }

    // Agora credentials - support both process.env and legacy functions.config()
    const appId = process.env.AGORA_APP_ID ||
                  functions.config().agora?.app_id ||
                  'dfd628e44de640e3b7717f422d1dc3e7';

    const appCertificate = process.env.AGORA_APP_CERTIFICATE ||
                          functions.config().agora?.app_certificate;

    if (!appCertificate) {
      console.error('Agora App Certificate not found. Checked process.env.AGORA_APP_CERTIFICATE and functions.config().agora.app_certificate');
      throw new HttpsError(
        'failed-precondition',
        'Agora App Certificate not configured. Please set AGORA_APP_CERTIFICATE in environment variables.'
      );
    }

    console.log('Using Agora App ID:', appId);
    console.log('App Certificate configured:', appCertificate ? 'Yes' : 'No');

    // Token configuration
    const role = RtcRole.PUBLISHER; // Allow both publishing and subscribing
    // Short-lived on purpose: video-call.js renews it while the page is alive, so a
    // frozen/abandoned tab gets disconnected by Agora (and stops billing) within 3h
    const expirationTimeInSeconds = 3600 * 3; // 3 hours
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;

    // Use provided UID or 0 for auto-assignment
    const userUid = uid || 0;

    // Build the token
    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      userUid,
      role,
      privilegeExpiredTs,
      privilegeExpiredTs
    );

    console.log('Generated Agora token for channel:', channelName, 'UID:', userUid);

    return {
      token: token,
      uid: userUid,
      appId: appId,
      expiresAt: privilegeExpiredTs
    };

  } catch (error) {
    console.error('Error generating Agora token:', error);
    throw new HttpsError('internal', error.message);
  }
});

// ═══════════════════════════════════════════════════════════════════════
// PERSONALIZED AI QUIZ GENERATION (Phase 2 of the quiz-personalization
// project — Phase 1 was the quizProfiles/{uid} data model + Quiz
// Preferences UI on vocab-quiz.html). Takes the learner's quizProfiles
// entry for the language they picked (level/interests/goals) and generates
// a fresh 10-question quiz via the Anthropic API, forced into a strict
// JSON schema via tool use so there's never prose to parse. Validated
// server-side before being handed back; on any failure this returns
// { ok: false } rather than throwing, so the client can fall back to the
// existing static word-pool quiz instead of showing anything broken. The
// API key never leaves this Cloud Function — the client only ever calls
// this callable, matching the ANTHROPIC_API_KEY-in-functions/.env
// convention already used for RESEND_API_KEY/STRIPE_SECRET_KEY/etc.
// ═══════════════════════════════════════════════════════════════════════
const Anthropic = require('@anthropic-ai/sdk');

const QUIZ_QUESTION_TYPES = ['multiple_choice', 'translation', 'vocabulary', 'fill_in_blank', 'grammar'];
// Matches quizProfiles' SELF_LEVEL_OPTIONS scale exactly (vocab-quiz.html) —
// kept as one shared 5-tier scale end to end (learner self-assessment →
// prompt → per-question difficulty → quizAttempts history) rather than
// collapsing to a coarser 3-tier scale partway through, which is what
// silently threw away "absolute_beginner" as a distinct, much stricter tier
// before this fix (see LEVEL_GUIDANCE below).
const QUIZ_DIFFICULTIES = ['absolute_beginner', 'beginner', 'intermediate', 'advanced_intermediate', 'advanced'];
const QUIZ_QUESTION_COUNT = 10;
// The difficulty pills on vocab-quiz.html (its "alphabet" pill never reaches
// AI generation). A pill is the learner's explicit choice for this quiz, so it
// wins over the level saved in Quiz Preferences.
const QUIZ_PICKER_LEVELS = ['beginner', 'intermediate', 'advanced'];
// Most fill_in_blank/grammar questions allowed per quiz. Enforced in
// isValidQuizQuestions as well as asked for in the prompt. Zero at beginner
// tiers: real test quizzes in these types marked wrong answers as correct
// ("la agua"), while word and phrase meaning questions stayed accurate.
const MAX_SENTENCE_QUESTIONS = { absolute_beginner: 0, beginner: 0 };

function pickerLevelFor(level) {
  if (level === 'absolute_beginner') return 'beginner';
  if (level === 'advanced_intermediate') return 'advanced';
  return level;
}

// Keeps the saved finer tier when it sits inside the chosen pill, e.g. an
// absolute beginner choosing Beginner stays absolute_beginner.
function resolveQuizLevel(requestedLevel, profileLevel) {
  if (!QUIZ_PICKER_LEVELS.includes(requestedLevel)) return profileLevel;
  return pickerLevelFor(profileLevel) === requestedLevel ? profileLevel : requestedLevel;
}

// Languages whose native script isn't Latin — an absolute-beginner learner of
// one of these can plausibly not read the script AT ALL yet, which a generic
// "keep it simple" instruction doesn't capture (see LEVEL_GUIDANCE.absolute_beginner).
const NON_LATIN_SCRIPT_LANGUAGES = ['Russian', 'Arabic', 'Chinese', 'Greek'];
// Concrete, non-negotiable calibration per level — deliberately spelled out
// rather than trusting a single adjective like "beginner" to carry enough
// meaning on its own. Found via real feedback: an "absolute beginner" Arabic
// quiz was asking the learner to read/complete full Arabic sentences, which
// is not usable for someone who can't yet read the alphabet.
const LEVEL_GUIDANCE = {
  absolute_beginner: (language) => `This learner is an ABSOLUTE BEGINNER in ${language} — assume they know close to nothing yet.
- Use ONLY single high-frequency words or very short 2-3 word phrases. NEVER a full sentence to read, translate, or complete.
- Do not use the fill_in_blank or grammar question types for this learner — both require reading a full sentence, which is not appropriate here. Use only multiple_choice, translation, and vocabulary.
- Every answer option must also be short (a word or a few words), never a full sentence.`,
  beginner: (language) => `This learner is a BEGINNER in ${language}, CEFR level A1: picture someone in their first few months of study. A question that feels too easy is fine; one that feels too hard is a failure. When in doubt, choose the easier option.
- Vocabulary: only the most common everyday words and set phrases (greetings, numbers, family, food, time, places, the most basic verbs and adjectives).
- Any ${language} sentence must be 6 words or fewer, one clause, present tense.
- Do not use the fill_in_blank or grammar question types. Use only multiple_choice, translation, and vocabulary, always about what a word or short phrase means. Never ask which form is grammatically correct.
- Any ${language} you show must avoid: past or future tenses, the subjunctive, conditional or imperative, the passive, reflexive constructions, relative or subordinate clauses, idioms, and literary vocabulary. Set phrases like greetings are fine.
- Do not use grammar terminology in any prompt or option.
- Wrong answer options must be simple words at this same level.`,
  intermediate: (language) => `This learner is INTERMEDIATE in ${language}.
- Use a wider range of everyday vocabulary and moderately varied grammar. Natural short sentences are appropriate for every question type.`,
  advanced_intermediate: (language) => `This learner is ADVANCED INTERMEDIATE in ${language}.
- Use natural, idiomatic phrasing and moderately complex grammar. Full, natural sentences are expected.`,
  advanced: (language) => `This learner is ADVANCED in ${language}.
- Use natural, idiomatic, near-native phrasing, nuanced vocabulary, and more complex grammar structures.`,
};
// Cost guardrail (Step 14 of the plan: avoid generating quizzes nobody
// takes) — a generous daily cap per user, cheap to check via the composite
// index on quizzes' (userId, createdAt).
const MAX_AI_QUIZZES_PER_USER_PER_DAY = 15;

// Pilot allowlist for PWA quiz push notifications — per Ian's 2026-09-04
// direction, only a small fraction of students currently have access to the
// PWA at all (pwa-ios-test is a preview channel, not linked from the live
// site), so everyone else should not have daily quiz notifications sent to
// them for now. Gates both quiz-notification paths (sendScheduledQuizNotifications
// and the older sendDailyReminders, now also quiz-copy per that same session)
// — does NOT restrict on-demand quiz-taking for anyone who does reach the
// PWA, only the automatic daily push. Remove this gate (and the two checks
// that reference it) once the PWA is generally available.
const PWA_QUIZ_NOTIFICATION_ALLOWLIST = new Set([
  '24RtkWWM0NfDjIwGncFiclltJw93', // Ian Robertson
]);

const QUIZ_TOOL = {
  name: 'generate_quiz',
  description: 'Return a personalized language-learning quiz as strict structured data.',
  input_schema: {
    type: 'object',
    properties: {
      questions: {
        type: 'array',
        minItems: QUIZ_QUESTION_COUNT,
        maxItems: QUIZ_QUESTION_COUNT,
        items: {
          type: 'object',
          properties: {
            type: { type: 'string', enum: QUIZ_QUESTION_TYPES },
            prompt: { type: 'string', description: 'The question text shown to the learner (in English, except the target-language term/sentence being tested).' },
            options: { type: 'array', items: { type: 'string' }, minItems: 3, maxItems: 4, description: 'Answer choices. Exactly one must exactly equal correctAnswer.' },
            correctAnswer: { type: 'string', description: 'Must exactly equal one of the strings in options.' },
            explanation: { type: 'string', description: 'ONE short sentence (aim for under 15 words) explaining the correct answer — shown to the learner after they answer, right or wrong. Output cost matters here, so be concise; do not restate the question.' },
            difficulty: { type: 'string', enum: QUIZ_DIFFICULTIES },
            targetVocabulary: { type: 'array', items: { type: 'string' }, description: 'The specific target-language word(s)/phrase(s) this question tests.' },
            topic: { type: 'string', description: 'A short topic label, e.g. "travel", "food", "everyday conversation".' },
          },
          required: ['type', 'prompt', 'options', 'correctAnswer', 'explanation', 'difficulty', 'targetVocabulary', 'topic'],
        },
      },
    },
    required: ['questions'],
  },
};

function buildQuizSystemPrompt(language, level) {
  const isNonLatinScript = NON_LATIN_SCRIPT_LANGUAGES.includes(language);
  const levelGuidance = (LEVEL_GUIDANCE[level] || LEVEL_GUIDANCE.beginner)(language);

  return `You are an expert ${language} language teacher writing a short practice quiz for one specific learner.

LEARNER LEVEL — read this closely, it is the most important calibration in this whole prompt:
${levelGuidance}
${isNonLatinScript ? `\n${language} does not use the Latin alphabet. Unless the learner is intermediate level or higher, always pair any ${language}-script text in a prompt or option with its Latin-script transliteration in parentheses, e.g. "مرحبا (marhaban)" — never require the learner to read unfamiliar script completely unaided.\n` : ''}
Question types you may use, always as multiple choice (3-4 options, exactly one correct) so every question is gradable automatically without any free-form judgment:
- multiple_choice: a general question about the language with several answer choices.
- translation: show a word or short phrase and ask the learner to pick its correct translation.
- vocabulary: show a ${language} word or phrase and ask what it means.
- fill_in_blank: a natural ${language} sentence with one word replaced by "___", asking which option correctly completes it.
- grammar: present a sentence or phrase with a grammar choice, asking the learner to pick the grammatically correct option.
(The level guidance above may restrict which of these types are appropriate — follow it.)

Quality bar for every question:
- Grammatically correct and natural for a native ${language} speaker — never stilted or literally translated.
- Genuinely useful in real-world situations, not obscure or trivia-like.
- Distractor options must be plausible, not silly or obviously wrong.
- Exactly one option may be correct. For fill_in_blank and grammar, check every option in the sentence: if more than one would make sense, rewrite the question so the sentence or prompt decides the answer.
- A blank must replace a word that really belongs in that ${language} sentence. Never build a blank around a word ${language} leaves out, such as a present-tense "to be" in languages that omit it.
- Vary the topics and question types across the quiz — do not repeat the same word or pattern twice within one quiz.
- Keep every explanation to ONE short sentence, under 15 words. This is a real cost constraint, not just a style preference — do not write two-sentence or restate-the-question explanations.
- If the learner's recent history below lists topics they've already covered, favor different ones today. If it lists vocabulary or grammar they've struggled with, weave a couple of those back in naturally (spaced review), but the quiz should still feel fresh overall — not a retest.

Call the generate_quiz tool exactly once with exactly ${QUIZ_QUESTION_COUNT} questions. Do not include any text outside the tool call.`;
}

function buildQuizUserPrompt({ language, level, interests, goals, recentTopics, recentMissedVocab, recentMissedGrammarTopics }) {
  const lines = [
    `Target language: ${language}`,
    `Learner's level: ${level}`,
    `Learner's interests: ${interests}`,
    `Learner's goals: ${goals}`,
  ];
  if (recentTopics.length > 0) {
    lines.push(`Topics recently covered — vary away from these where reasonable, don't just repeat the same ones again: ${recentTopics.join(', ')}`);
  }
  if (recentMissedVocab.length > 0) {
    lines.push(`Vocabulary/phrases this learner has gotten wrong recently — naturally work a few of these back in for review where it fits (don't force all of them, and don't make the whole quiz about them): ${recentMissedVocab.join(', ')}`);
  }
  if (recentMissedGrammarTopics.length > 0) {
    lines.push(`Grammar points this learner has struggled with recently — consider revisiting one with a fresh example: ${recentMissedGrammarTopics.join(', ')}`);
  }
  lines.push(`Generate a ${QUIZ_QUESTION_COUNT}-question quiz personalized to this learner.`);
  return lines.join('\n');
}

// Server-side validation of the AI's tool-use output — every field checked,
// including that correctAnswer is genuinely one of the offered options (the
// single most important gradability guarantee). Never trust this blindly.
function isValidQuizQuestions(questions, level) {
  if (!Array.isArray(questions) || questions.length !== QUIZ_QUESTION_COUNT) return false;
  const maxSentenceQuestions = MAX_SENTENCE_QUESTIONS[level] ?? QUIZ_QUESTION_COUNT;
  if (questions.filter((q) => ['fill_in_blank', 'grammar'].includes(q?.type)).length > maxSentenceQuestions) return false;
  return questions.every((q) => {
    if (!q || typeof q !== 'object') return false;
    if (!QUIZ_QUESTION_TYPES.includes(q.type)) return false;
    if (typeof q.prompt !== 'string' || !q.prompt.trim()) return false;
    if (!Array.isArray(q.options) || q.options.length < 3 || q.options.length > 4) return false;
    if (!q.options.every((o) => typeof o === 'string' && o.trim())) return false;
    if (typeof q.correctAnswer !== 'string' || !q.options.includes(q.correctAnswer)) return false;
    if (typeof q.explanation !== 'string' || !q.explanation.trim()) return false;
    if (!QUIZ_DIFFICULTIES.includes(q.difficulty)) return false;
    if (!Array.isArray(q.targetVocabulary) || !q.targetVocabulary.every((v) => typeof v === 'string')) return false;
    if (typeof q.topic !== 'string' || !q.topic.trim()) return false;
    return true;
  });
}

async function callAnthropicForQuiz(systemPrompt, userPrompt) {
  const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  // Cost-efficient tier by default for this well-scoped structured-JSON task;
  // overridable without a code change if quality ever needs a stronger model.
  const model = process.env.ANTHROPIC_QUIZ_MODEL || 'claude-haiku-4-5-20251001';
  const response = await anthropic.messages.create({
    model,
    max_tokens: 4096,
    system: systemPrompt,
    messages: [{ role: 'user', content: userPrompt }],
    tools: [QUIZ_TOOL],
    tool_choice: { type: 'tool', name: 'generate_quiz' },
  });
  const toolUse = response.content.find((c) => c.type === 'tool_use' && c.name === 'generate_quiz');
  return toolUse?.input?.questions || null;
}

/**
 * Core generation logic, shared by the on-demand callable (generatePersonalizedQuiz)
 * and the scheduled pre-generation function (Phase 4, sendScheduledQuizNotifications)
 * — same rate limit, same profile/history lookup, same AI call+validate+retry,
 * same quizzes/{id} write, just parameterized by `source` so each caller's docs
 * are distinguishable. Never throws — always returns { ok, ... }.
 */
async function generateAndStoreQuiz(db, uid, language, source, requestedLevel) {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);
  const todaysQuizzesSnap = await db.collection('quizzes')
    .where('userId', '==', uid)
    .where('createdAt', '>=', startOfToday)
    .get();
  if (todaysQuizzesSnap.size >= MAX_AI_QUIZZES_PER_USER_PER_DAY) {
    return { ok: false, reason: 'rate_limited' };
  }

  const profileDocSnap = await db.collection('quizProfiles').doc(uid).get();
  const profile = (profileDocSnap.exists ? profileDocSnap.data() : {})[language] || null;

  const level = resolveQuizLevel(requestedLevel, profile?.effectiveLevel || profile?.selfAssessedLevel || 'beginner');
  const interests = (profile?.interests && profile.interests.length) ? profile.interests.join(', ') : 'general everyday topics';
  const goalsList = [...(profile?.goals || []), profile?.goalsOther].filter(Boolean);
  const goals = goalsList.length ? goalsList.join(', ') : 'general fluency';

  // Phase 3: recent attempt history feeds naturally back into generation —
  // avoid repeating recently-covered topics, and re-surface vocab/grammar the
  // learner has struggled with. Capped small (last 5 attempts, capped list
  // lengths) to keep the prompt compact; this is context for the AI to weave
  // in tastefully, not a mandatory checklist.
  const recentAttemptsSnap = await db.collection('quizAttempts')
    .where('userId', '==', uid)
    .where('language', '==', language)
    .orderBy('completedAt', 'desc')
    .limit(5)
    .get();
  const recentTopics = new Set();
  const recentMissedVocab = new Set();
  const recentMissedGrammarTopics = new Set();
  recentAttemptsSnap.forEach((d) => {
    const a = d.data();
    (a.topics || []).forEach((t) => recentTopics.add(t));
    // Misses from a harder quiz aren't review material at this level: they'd
    // pull advanced grammar straight back into a beginner quiz.
    if (QUIZ_DIFFICULTIES.indexOf(a.difficulty) > QUIZ_DIFFICULTIES.indexOf(level)) return;
    (a.missedVocab || []).forEach((v) => recentMissedVocab.add(v));
    (a.missedGrammarTopics || []).forEach((t) => recentMissedGrammarTopics.add(t));
  });

  const systemPrompt = buildQuizSystemPrompt(language, level);
  const userPrompt = buildQuizUserPrompt({
    language, level, interests, goals,
    recentTopics: [...recentTopics].slice(0, 10),
    recentMissedVocab: [...recentMissedVocab].slice(0, 15),
    recentMissedGrammarTopics: [...recentMissedGrammarTopics].slice(0, 5),
  });

  let questions = null;
  try {
    questions = await callAnthropicForQuiz(systemPrompt, userPrompt);
    if (!isValidQuizQuestions(questions, level)) {
      console.warn('[AI Quiz] First attempt failed validation, retrying once for', uid, language);
      questions = await callAnthropicForQuiz(
        systemPrompt + '\n\nIMPORTANT: Your previous response did not exactly match the required schema. Follow it precisely this time — exactly 10 questions, each with every required field, and correctAnswer must exactly equal one of the strings in options, and follow the level guidance limits on fill_in_blank and grammar questions.',
        userPrompt
      );
    }
  } catch (e) {
    console.error('[AI Quiz] Generation error for', uid, language, ':', e);
    return { ok: false, reason: 'generation_error' };
  }

  if (!isValidQuizQuestions(questions, level)) {
    console.error('[AI Quiz] Invalid quiz structure after retry for', uid, language);
    return { ok: false, reason: 'invalid_structure' };
  }

  const quizRef = await db.collection('quizzes').add({
    userId: uid,
    language,
    questions,
    status: 'ready',
    source,
    level,
    // What vocab-quiz.html's findReadyQuiz matches against the chosen pill.
    pickerLevel: pickerLevelFor(level),
    profileSnapshot: profile ? {
      selfAssessedLevel: profile.selfAssessedLevel || null,
      effectiveLevel: profile.effectiveLevel || null,
      interests: profile.interests || [],
      goals: profile.goals || [],
    } : null,
    // Plain Date, not FieldValue.serverTimestamp() — see sendMessageNotification's
    // push-timestamp comment for why that sentinel is best avoided in this
    // codebase's emulator/runtime, and this doc's createdAt is also queried
    // (the rate-limit check above), so it needs to be reliably present.
    createdAt: new Date(),
  });

  return { ok: true, quizId: quizRef.id, questions, level };
}

// AI quizzes are switched off (2026-11-13, Ian: cost + slow loading). The app
// no longer calls this, but older app copies still cached on phones might:
// answering { ok: false } makes them fall back to a free word-bank practice
// round (vocab-quiz.html already handles that) without calling the AI.
const AI_QUIZ_GENERATION_ENABLED = false;

exports.generatePersonalizedQuiz = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');
  if (!AI_QUIZ_GENERATION_ENABLED) return { ok: false, reason: 'ai_quizzes_disabled' };
  const uid = request.auth.uid;
  const language = (request.data?.language || '').trim();
  if (!language) throw new HttpsError('invalid-argument', 'language is required');

  return generateAndStoreQuiz(admin.firestore(), uid, language, 'on-demand', request.data?.level);
});

/**
 * Handles contact form submissions from the home page
 * Sends an email via Resend to the site owner
 */
exports.sendContactEmail = onCall(async (request) => {

  const { name, email, message } = request.data;

  if (!name || !email || !message) {
    throw new HttpsError('invalid-argument', 'Name, email, and message are required');
  }

  const resend = new Resend(process.env.RESEND_API_KEY);

  const result = await resend.emails.send({
    from: 'Lingua Bud <notifications@linguabud.com>',
    to: 'support@linguabud.com',
    reply_to: email,
    subject: `Contact Form: Message from ${name}`,
    html: `
      <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
        <div style="background: #20bcba; color: white; padding: 20px 30px; border-radius: 4px 4px 0 0;">
          <h2 style="margin: 0;">New Contact Form Submission</h2>
        </div>
        <div style="background: white; padding: 30px; border: 1px solid #e9ecef; border-top: none; border-radius: 0 0 4px 4px;">
          <p><strong>From:</strong> ${name}</p>
          <p><strong>Reply to:</strong> <a href="mailto:${email}">${email}</a></p>
          <p><strong>Message:</strong></p>
          <div style="background: #f8f9fa; border-left: 4px solid #20bcba; padding: 15px; white-space: pre-wrap;">${message}</div>
          <p style="color: #999; font-size: 12px; margin-top: 20px;">Sent via Lingua Bud contact form</p>
        </div>
      </div>
    `,
    text: `New Contact Form Submission\n\nFrom: ${name}\nReply to: ${email}\n\nMessage:\n${message}`
  });

  if (result.error) {
    console.error('Resend error:', result.error);
    throw new HttpsError('internal', 'Failed to send email');
  }

  // Log to Firestore so the admin dashboard can display contact messages
  try {
    await admin.firestore().collection('contactMessages').add({
      name,
      email,
      message,
      receivedAt: admin.firestore.FieldValue.serverTimestamp(),
      read: false
    });
  } catch (logErr) {
    console.error('Failed to log contact message to Firestore:', logErr);
  }

  return { success: true };
});

// ── Admin Functions ────────────────────────────────────────────────────────

/**
 * Helper: verify the calling user is an admin
 */
async function assertAdmin(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');
  const snap = await admin.firestore().collection('admins').doc(request.auth.uid).get();
  if (!snap.exists) throw new HttpsError('permission-denied', 'Admin access required');
}

/**
 * Approve a pending instructor application
 */
exports.adminApproveInstructor = onCall(async (request) => {
  await assertAdmin(request);
  const { instructorId, personalMessage } = request.data;
  if (!instructorId) throw new HttpsError('invalid-argument', 'instructorId required');

  const db = admin.firestore();
  const instructorRef = db.collection('instructors').doc(instructorId);
  const userRef = db.collection('users').doc(instructorId);
  const statsRef = db.collection('platformStats').doc('global');

  // Use a transaction to atomically determine founding instructor status
  const { isFoundingInstructor, commissionRate } = await db.runTransaction(async (tx) => {
    const statsSnap = await tx.get(statsRef);
    const currentCount = statsSnap.exists ? (statsSnap.data().foundingInstructorCount || 0) : 0;

    let isFoundingInstructor = false;
    let commissionRate = DEFAULT_COMMISSION_RATE;

    if (currentCount < FOUNDING_INSTRUCTOR_LIMIT) {
      isFoundingInstructor = true;
      commissionRate = FOUNDING_INSTRUCTOR_RATE;
      tx.set(statsRef, {
        foundingInstructorCount: admin.firestore.FieldValue.increment(1)
      }, { merge: true });
    }

    tx.update(instructorRef, {
      status: 'approved',
      isApproved: true,
      approvedAt: admin.firestore.FieldValue.serverTimestamp(),
      approvedBy: request.auth.uid,
      commissionRate,
      isFoundingInstructor
    });

    tx.set(userRef, {
      role: 'instructor',
      status: 'approved',
      isApproved: true,
      commissionRate,
      isFoundingInstructor
    }, { merge: true });

    return { isFoundingInstructor, commissionRate };
  });

  // Notify instructor by email
  try {
    const snap = await admin.firestore().collection('instructors').doc(instructorId).get();
    if (snap.exists && snap.data().email) {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const keepPercent = Math.round((1 - commissionRate) * 100);
      const foundingBadge = isFoundingInstructor
        ? `<div style="background:#fff8e1;border:1px solid #ffe082;border-radius:4px;padding:12px 16px;margin:16px 0;">
             <strong style="color:#f59e0b;">&#9733; Founding Instructor</strong>
             <p style="margin:6px 0 0;">You are one of our first ${FOUNDING_INSTRUCTOR_LIMIT} approved instructors and have been granted a <strong>lifetime ${FOUNDING_INSTRUCTOR_RATE * 100}% commission rate</strong>. You keep ${keepPercent}% of every lesson — forever.</p>
           </div>`
        : `<p>You keep <strong>${keepPercent}% of every lesson</strong> you complete on Lingua Bud.</p>`;

      const personalNoteHtml = personalMessage
        ? `<div style="background:#f0fffe;border-left:4px solid #20bcba;border-radius:4px;padding:14px 18px;margin:20px 0;">
             <p style="margin:0;font-size:15px;color:#333;line-height:1.6;">${personalMessage.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</p>
           </div>`
        : '';
      const personalNoteText = personalMessage ? `\n${personalMessage}\n` : '';

      await resend.emails.send({
        from: 'Lingua Bud <notifications@linguabud.com>',
        to: snap.data().email,
        bcc: 'ianjack1643@gmail.com',
        subject: 'Welcome to Lingua Bud — You\'re approved as an instructor!',
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f4f7f6;">
            <!-- Header -->
            <div style="background:#20bcba;padding:32px;text-align:center;border-radius:8px 8px 0 0;">
              <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:48px;margin-bottom:12px;" />
              <h1 style="margin:0;color:white;font-size:24px;font-weight:700;">You're approved — welcome aboard!</h1>
            </div>

            <!-- Body -->
            <div style="background:white;padding:36px 40px;border-left:1px solid #e0e0e0;border-right:1px solid #e0e0e0;">
              <p style="font-size:16px;color:#333;margin-top:0;">Hi ${snap.data().name || 'there'},</p>
              <p style="font-size:15px;color:#444;line-height:1.6;">
                We're thrilled to welcome you to the Lingua Bud instructor community! Your application has been reviewed and <strong style="color:#20bcba;">approved</strong>. Your profile is now live and students can start booking lessons with you.
              </p>

              ${personalNoteHtml}

              ${foundingBadge}

              <!-- Divider -->
              <hr style="border:none;border-top:1px solid #eee;margin:28px 0;" />

              <!-- Getting Started Steps -->
              <h2 style="font-size:17px;color:#113448;margin-bottom:16px;">Getting started — 3 simple steps</h2>

              <!-- Step 1 -->
              ${emailStepHtml(1, 'Complete your instructor profile', `<p style="margin:4px 0 0;color:#555;font-size:14px;line-height:1.5;">
                    Head to your <a href="https://linguabud.com/dashboard" style="color:#20bcba;">Dashboard</a> and make sure your bio, languages, availability, and profile photo are up to date. A complete profile helps students find and choose you with confidence.
                  </p>`, 20)}

              <!-- Step 2 -->
              ${emailStepHtml(2, 'Connect a payment method to receive payouts', `<p style="margin:4px 0 0;color:#555;font-size:14px;line-height:1.5;">
                    Lingua Bud supports two payout options — choose the one that works best for you:
                  </p>
                  <ul style="margin:8px 0 0;padding-left:18px;color:#555;font-size:14px;line-height:1.7;">
                    <li><strong>Stripe Connect</strong> — Connect your Stripe account directly from your Dashboard. Payouts go straight to your linked bank account on Stripe's standard schedule. Best for instructors in the US, UK, EU, Canada, and Australia.</li>
                    <li style="margin-top:6px;"><strong>Wise</strong> — Enter your Wise email address in your Dashboard settings. Lingua Bud will send your earnings to your Wise account in weekly batches every Sunday. Best for instructors in countries not fully supported by Stripe.</li>
                  </ul>
                  <p style="margin:8px 0 0;color:#555;font-size:14px;line-height:1.5;">
                    You must complete at least one of these steps before students can book lessons with you.
                  </p>`, 20)}

              <!-- Step 3 -->
              ${emailStepHtml(3, 'Check your Bookings tab for upcoming lessons', `<p style="margin:4px 0 0;color:#555;font-size:14px;line-height:1.5;">
                    Once students start booking with you, all upcoming and past lessons will appear in the <strong>Bookings</strong> tab on your Dashboard. You'll receive an email notification each time a new lesson is booked, so keep an eye on your inbox!
                  </p>`, 8)}

              <hr style="border:none;border-top:1px solid #eee;margin:28px 0;" />

              <!-- Get the app -->
              ${welcomeAppSectionHtml('instructor')}

              <!-- Tips -->
              <h2 style="font-size:17px;color:#113448;margin-bottom:12px;">A few tips for a great start</h2>
              <ul style="color:#555;font-size:14px;line-height:1.8;padding-left:20px;margin:0;">
                <li>Set a competitive lesson rate to attract your first students — you can always adjust it later from your Dashboard.</li>
                <li>Write a warm, detailed bio that highlights your teaching experience and the languages you specialise in.</li>
                <li>Respond to student messages promptly — quick responses lead to more bookings.</li>
                <li>After each lesson, encourage students to leave a review. Reviews build trust and help your profile stand out.</li>
              </ul>

              <hr style="border:none;border-top:1px solid #eee;margin:28px 0;" />

              <!-- CTA Buttons -->
              <div style="text-align:center;margin-bottom:8px;">
                <a href="https://linguabud.com/dashboard"
                   style="display:inline-block;background:#20bcba;color:white;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;margin:6px 8px;">
                  Go to My Dashboard
                </a>
                <a href="https://linguabud.com/bookings"
                   style="display:inline-block;background:#113448;color:white;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;margin:6px 8px;">
                  View My Bookings
                </a>
              </div>
            </div>

            <!-- Footer / Signature -->
            <div style="background:#113448;border:1px solid #0a2235;border-top:none;border-radius:0 0 8px 8px;padding:24px 40px;text-align:center;">
              <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:32px;margin-bottom:10px;" />
              <p style="margin:0;font-size:13px;color:#ffffff;line-height:1.6;">
                The Lingua Bud Team<br />
                <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a> &nbsp;|&nbsp;
                <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;">support@linguabud.com</a>
              </p>
              <p style="margin:10px 0 0;font-size:11px;color:#aaaaaa;">
                You're receiving this email because you applied to become an instructor on Lingua Bud.
              </p>
            </div>
          </div>
        `,
        text: `Hi ${snap.data().name || 'there'},\n\nWelcome to Lingua Bud — your instructor application has been approved!\n\n${isFoundingInstructor ? `FOUNDING INSTRUCTOR: You have a lifetime ${FOUNDING_INSTRUCTOR_RATE * 100}% commission rate — you keep ${keepPercent}% of every lesson, forever.\n\n` : `You keep ${keepPercent}% of every lesson you complete on Lingua Bud.\n\n`}${personalNoteText}GETTING STARTED\n\n1. Complete your profile\nMake sure your bio, languages, availability, and profile photo are up to date on your Dashboard.\n\n2. Connect a payment method to receive payouts\nLingua Bud supports two options:\n  - Stripe Connect: Go to your Dashboard and click "Connect with Stripe". Payouts go straight to your bank account on Stripe's standard schedule.\n  - Wise: Enter your Wise email in your Dashboard settings. Earnings are paid out weekly every Sunday.\nYou must complete at least one option before students can book with you.\n\n3. Check your Bookings tab\nAll upcoming and past lessons appear in the Bookings tab. You'll get an email each time a new lesson is booked.\n\nGET THE APP\nLingua Bud also has a mobile app for iPhone and Android. Get notified the moment a student books a lesson or sends you a message, check your schedule, and teach your lessons right from your phone. No app store needed: open https://app.linguabud.com on your phone and add it to your home screen in a few taps.\n\nDashboard: https://linguabud.com/dashboard\nBookings: https://linguabud.com/bookings\n\nTIPS\n- Set a competitive lesson rate to attract your first students.\n- Write a warm, detailed bio highlighting your teaching experience.\n- Respond to student messages quickly — it leads to more bookings.\n- Encourage students to leave reviews after each lesson.\n\nQuestions? Email us at support@linguabud.com\n\n— The Lingua Bud Team\nlinguabud.com | support@linguabud.com`
      });
    }
  } catch (e) {
    console.error('Failed to send approval email:', e);
  }

  return { success: true };
});

/**
 * Decline a pending instructor application
 */
exports.adminDeclineInstructor = onCall(async (request) => {
  await assertAdmin(request);
  const { instructorId, personalMessage } = request.data;
  if (!instructorId) throw new HttpsError('invalid-argument', 'instructorId required');

  const db = admin.firestore();
  const bucket = admin.storage().bucket();

  // Read the document first — we need name/email for the notification before we delete it
  const snap = await db.collection('instructors').doc(instructorId).get();
  if (!snap.exists) throw new HttpsError('not-found', 'Instructor document not found');
  const instructorData = snap.data();

  // ── 1. Send decline email ────────────────────────────────────────────────
  if (instructorData.email) {
    try {
      const resend = new Resend(process.env.RESEND_API_KEY);
      const personalNoteHtml = personalMessage
        ? `<div style="background:#f0fffe;border-left:4px solid #20bcba;border-radius:4px;padding:14px 18px;margin:20px 0;">
             <p style="margin:0;font-size:15px;color:#333;line-height:1.6;">${personalMessage.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}</p>
           </div>`
        : '';
      const personalNoteText = personalMessage ? `\n${personalMessage}\n` : '';
      await resend.emails.send({
        from: 'Lingua Bud <notifications@linguabud.com>',
        to: instructorData.email,
        subject: 'An update on your Lingua Bud instructor application',
        html: `
          <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#f4f7f6;">
            <!-- Header -->
            <div style="background:#113448;padding:32px;text-align:center;border-radius:8px 8px 0 0;">
              <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:48px;margin-bottom:12px;" />
              <h1 style="margin:0;color:white;font-size:22px;font-weight:700;">An update on your application</h1>
            </div>

            <!-- Body -->
            <div style="background:white;padding:36px 40px;border-left:1px solid #e0e0e0;border-right:1px solid #e0e0e0;">
              <p style="font-size:16px;color:#333;margin-top:0;">Hi ${instructorData.name || 'there'},</p>
              <p style="font-size:15px;color:#444;line-height:1.6;">
                Thank you for taking the time to apply to become an instructor on Lingua Bud. We genuinely appreciate your interest in joining our community and the effort you put into your application.
              </p>
              <p style="font-size:15px;color:#444;line-height:1.6;">
                After carefully reviewing your application, we are unfortunately <strong>unable to approve your profile at this time</strong>. This is not a permanent decision — we review applications on a rolling basis, and our requirements may evolve as the platform grows.
              </p>

              ${personalNoteHtml}

              <hr style="border:none;border-top:1px solid #eee;margin:28px 0;" />

              <!-- What to do next -->
              <h2 style="font-size:17px;color:#113448;margin-bottom:12px;">What can I do next?</h2>
              <ul style="color:#555;font-size:14px;line-height:1.8;padding-left:20px;margin:0;">
                <li><strong>Request feedback</strong> — we're happy to give you specific guidance on what we'd like to see. Just email us at <a href="mailto:support@linguabud.com" style="color:#20bcba;">support@linguabud.com</a>.</li>
                <li><strong>Reapply in the future</strong> — once you have addressed any feedback, you are welcome to submit a new application. We'd love to reconsider.</li>
                <li><strong>Explore Lingua Bud as a learner</strong> — in the meantime, you're welcome to use the platform to take lessons, connect with other language enthusiasts, and access our free learning resources.</li>
              </ul>

              <hr style="border:none;border-top:1px solid #eee;margin:28px 0;" />

              <p style="font-size:15px;color:#444;line-height:1.6;">
                We know this isn't the news you were hoping for, and we're sorry for that. If you have any questions at all, please don't hesitate to get in touch — we're always happy to help.
              </p>

              <!-- CTA -->
              <div style="text-align:center;margin-top:28px;">
                <a href="mailto:support@linguabud.com"
                   style="display:inline-block;background:#20bcba;color:white;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;">
                  Contact Us
                </a>
              </div>
            </div>

            <!-- Footer / Signature -->
            <div style="background:#113448;border:1px solid #0a2235;border-top:none;border-radius:0 0 8px 8px;padding:24px 40px;text-align:center;">
              <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:32px;margin-bottom:10px;" />
              <p style="margin:0;font-size:13px;color:#ffffff;line-height:1.6;">
                The Lingua Bud Team<br />
                <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a> &nbsp;|&nbsp;
                <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;">support@linguabud.com</a>
              </p>
              <p style="margin:10px 0 0;font-size:11px;color:#aaaaaa;">
                You're receiving this email because you applied to become an instructor on Lingua Bud.
              </p>
            </div>
          </div>
        `,
        text: `Hi ${instructorData.name || 'there'},\n\nThank you for applying to become an instructor on Lingua Bud. We appreciate your interest and the effort you put into your application.\n\nAfter carefully reviewing your application, we are unfortunately unable to approve your profile at this time. This is not a permanent decision — we review applications on a rolling basis.\n${personalNoteText}\nWHAT CAN I DO NEXT?\n\n- Request feedback: Email us at support@linguabud.com and we'll give you specific guidance.\n- Reapply in the future: Once you've addressed any feedback, you're welcome to submit a new application.\n- Explore Lingua Bud as a learner: You can still use the platform to take lessons and access our free learning resources.\n\nWe're sorry this wasn't the news you were hoping for. Please don't hesitate to reach out with any questions.\n\n— The Lingua Bud Team\nlinguabud.com | support@linguabud.com`
      });
    } catch (e) {
      console.error('Failed to send decline email:', e);
      // Continue with cleanup even if email fails
    }
  }

  // ── 2. Delete Storage files (avatar + intro video) ───────────────────────
  // Errors here are non-fatal — the files may not exist if the applicant
  // didn't upload them, so we log and continue rather than throwing.
  await Promise.allSettled([
    bucket.file(`avatars/${instructorId}`).delete(),
    bucket.file(`instructor_videos/${instructorId}`).delete()
  ]).then(results => {
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        const paths = [`avatars/${instructorId}`, `instructor_videos/${instructorId}`];
        // code 404 means the file simply didn't exist — not an error worth logging as such
        if (r.reason?.code !== 404) {
          console.warn(`Could not delete Storage file ${paths[i]}:`, r.reason?.message);
        }
      }
    });
  });

  // ── 3. Delete the instructors Firestore document ─────────────────────────
  await db.collection('instructors').doc(instructorId).delete();

  // ── 4. Clear the application flag on the users document ──────────────────
  // This lets the Connect page show them normally again and ensures instructor-apply
  // presents a clean blank form if they choose to reapply.
  await db.collection('users').doc(instructorId).set(
    { hasInstructorApplication: false },
    { merge: true }
  );

  return { success: true };
});

/**
 * Permanently delete a user account (Auth + Firestore)
 */
exports.adminDeleteUser = onCall(async (request) => {
  await assertAdmin(request);
  const { userId } = request.data;
  if (!userId) throw new HttpsError('invalid-argument', 'userId required');

  const db = admin.firestore();

  // Capture profile data before deletion for audit log
  const [userSnap, instrSnap] = await Promise.all([
    db.collection('users').doc(userId).get(),
    db.collection('instructors').doc(userId).get(),
  ]);
  const userData  = userSnap.exists  ? userSnap.data()  : null;
  const instrData = instrSnap.exists ? instrSnap.data() : null;
  await db.collection('deleted_accounts').add({
    userId,
    name:      instrData?.name  || userData?.name  || null,
    email:     instrData?.email || userData?.email || null,
    role:      instrData ? (userData ? 'both' : 'instructor') : 'student',
    deletedBy: 'admin',
    deletedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  // Delete from Firebase Auth
  try {
    await admin.auth().deleteUser(userId);
  } catch (e) {
    if (e.code !== 'auth/user-not-found') throw e;
  }

  // Delete Firestore profile documents
  const batch = db.batch();
  batch.delete(db.collection('users').doc(userId));
  batch.delete(db.collection('instructors').doc(userId));
  batch.delete(db.collection('instructor_availability').doc(userId));
  await batch.commit();

  return { success: true };
});

/**
 * Self-service account deletion: logs to deleted_accounts, cleans up Firestore.
 * Client still calls deleteUser() to remove the Firebase Auth entry.
 */
exports.deleteOwnAccount = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Login required');
  const uid = request.auth.uid;
  const db  = admin.firestore();

  const [userSnap, instrSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('instructors').doc(uid).get(),
  ]);
  const userData  = userSnap.exists  ? userSnap.data()  : null;
  const instrData = instrSnap.exists ? instrSnap.data() : null;
  await db.collection('deleted_accounts').add({
    userId:    uid,
    name:      instrData?.name  || userData?.name  || null,
    email:     instrData?.email || userData?.email || null,
    role:      instrData ? (userData ? 'both' : 'instructor') : 'student',
    deletedBy: 'self',
    deletedAt: admin.firestore.FieldValue.serverTimestamp(),
  });

  const batch = db.batch();
  batch.delete(db.collection('users').doc(uid));
  batch.delete(db.collection('instructors').doc(uid));
  batch.delete(db.collection('instructor_availability').doc(uid));
  await batch.commit();

  return { success: true };
});

/**
 * Returns the deleted_accounts audit log for the admin panel.
 */
exports.adminGetDeletedAccounts = onCall(async (request) => {
  await assertAdmin(request);
  const db   = admin.firestore();
  const snap = await db.collection('deleted_accounts')
    .orderBy('deletedAt', 'desc')
    .limit(200)
    .get();
  return {
    accounts: snap.docs.map(d => ({
      id: d.id,
      ...d.data(),
      deletedAt: d.data().deletedAt?.toDate?.()?.toISOString() || null,
    })),
  };
});

// ── Spam protection: banned senders + new-chat limit ──────────────────────
// Added 2026-11-11 after a scam account messaged 72 people within an hour
// of signing up. Firestore rules can't count, so this runs server-side from
// sendMessageNotification BEFORE any push/email goes out, and deletes the
// message if it's blocked (the queued-email processor skips deleted messages).
//
// "New chat" = a conversation where the other person hasn't sent anything
// yet. Each one counts once per rolling 24h against the sender; replying to
// someone who has messaged you never counts. Admins are exempt.
// Historic peak for a real user was 17 in a day; the scam account hit 72.
const { FieldValue: BanFieldValue } = require('firebase-admin/firestore');
const NEW_CHAT_LIMIT = 20;
const NEW_CHAT_WINDOW_MS = 24 * 60 * 60 * 1000;

async function deleteBlockedMessage(convRef, msgSnap) {
  await msgSnap.ref.delete().catch(() => {});
  // If that was the only message, drop the now-empty conversation too so it
  // doesn't sit in the recipient's inbox with the blocked text as lastMessage.
  const rest = await convRef.collection('messages').limit(1).get();
  if (rest.empty) await convRef.delete().catch(() => {});
}

/** Returns { blocked: boolean, reason?: string } for a newly created message. */
async function gateIncomingMessage(db, conversationId, msgSnap) {
  const message = msgSnap.data() || {};
  const senderId = message.senderId;
  if (!senderId) return { blocked: false };
  const convRef = db.collection('conversations').doc(conversationId);

  // 1. Banned sender. Their ID token can outlive the ban by up to an hour,
  //    so a write can still land after adminBanUser disables the login.
  const [banSnap, adminSnap, convSnap] = await Promise.all([
    db.collection('banned_users').doc(senderId).get(),
    db.collection('admins').doc(senderId).get(),
    convRef.get(),
  ]);
  if (banSnap.exists) {
    await deleteBlockedMessage(convRef, msgSnap);
    return { blocked: true, reason: 'banned' };
  }
  if (adminSnap.exists || !convSnap.exists) return { blocked: false };

  // 2. New-chat limit. Has the other person ever replied here?
  const others = (convSnap.data().participants || []).filter(id => id !== senderId);
  for (const otherId of others) {
    const replied = await convRef.collection('messages').where('senderId', '==', otherId).limit(1).get();
    if (!replied.empty) return { blocked: false };
  }

  const limitRef = db.collection('chatLimits').doc(senderId);
  const now = Date.now();
  const result = await db.runTransaction(async (tx) => {
    const s = await tx.get(limitRef);
    // chats: { conversationId: firstCountedAtMs }, pruned to the window
    const chats = {};
    for (const [cid, t] of Object.entries((s.exists && s.data().chats) || {})) {
      if (now - t < NEW_CHAT_WINDOW_MS) chats[cid] = t;
    }
    if (chats[conversationId]) { tx.set(limitRef, { chats }); return { allowed: true }; }
    const count = Object.keys(chats).length;
    if (count >= NEW_CHAT_LIMIT) {
      tx.set(limitRef, { chats, blockedCount: BanFieldValue.increment(1), lastBlockedAt: now }, { merge: true });
      return { allowed: false, resetAt: Math.min(...Object.values(chats)) + NEW_CHAT_WINDOW_MS };
    }
    chats[conversationId] = now;
    tx.set(limitRef, { chats }, { merge: true });
    return { allowed: true };
  });
  if (result.allowed) return { blocked: false };

  await deleteBlockedMessage(convRef, msgSnap);
  // Flag for admin review (shows in the admin panel's Flagged tab) and tell
  // the sender's app when they can start new chats again.
  const update = {
    flagged: true,
    flaggedAt: BanFieldValue.serverTimestamp(),
    flagReason: `Hit the new-chat limit (${NEW_CHAT_LIMIT} unanswered chats in 24h)`,
    newChatLimitUntil: new Date(result.resetAt),
  };
  for (const col of ['users', 'instructors']) {
    const ref = db.collection(col).doc(senderId);
    if ((await ref.get()).exists) await ref.update(update).catch(e => console.error('[ChatLimit] flag failed', col, e.message));
  }
  return { blocked: true, reason: 'new-chat-limit' };
}

/**
 * Ban a user: disables their login (which keeps the email reserved, so it
 * can't be used to sign up again), signs them out everywhere, deletes every
 * conversation they're in plus any queued message emails, deletes their
 * profile, and records the ban. extraEmails (e.g. an address the scammer
 * asked people to contact) get disabled placeholder logins so they can't
 * sign up either; an address already used by another account is left alone.
 */
exports.adminBanUser = onCall({ timeoutSeconds: 300 }, async (request) => {
  await assertAdmin(request);
  const { userId, reason = '', extraEmails = [] } = request.data || {};
  if (!userId || typeof userId !== 'string') throw new HttpsError('invalid-argument', 'userId required');
  if (userId === request.auth.uid) throw new HttpsError('failed-precondition', "You can't ban yourself");
  if (!Array.isArray(extraEmails) || extraEmails.length > 5) throw new HttpsError('invalid-argument', 'extraEmails must be a list of up to 5 addresses');

  const db = admin.firestore();
  if ((await db.collection('admins').doc(userId).get()).exists) throw new HttpsError('failed-precondition', "Admins can't be banned");

  const [userSnap, instrSnap] = await Promise.all([
    db.collection('users').doc(userId).get(),
    db.collection('instructors').doc(userId).get(),
  ]);
  const userData  = userSnap.exists  ? userSnap.data()  : null;
  const instrData = instrSnap.exists ? instrSnap.data() : null;
  let authUser = null;
  try { authUser = await admin.auth().getUser(userId); }
  catch (e) { if (e.code !== 'auth/user-not-found') throw e; }

  const email = (authUser?.email || instrData?.email || userData?.email || '').trim().toLowerCase() || null;
  const name  = instrData?.name || userData?.name || authUser?.displayName || null;
  const cleanExtra = [...new Set(extraEmails.map(e => String(e).trim().toLowerCase()).filter(Boolean))]
    .filter(e => e !== email);
  for (const e of cleanExtra) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpsError('invalid-argument', `Not a valid email: ${e}`);
  }

  // 1. Ban record first, so gateIncomingMessage blocks anything they send mid-cleanup
  const banRef = db.collection('banned_users').doc(userId);
  await banRef.set({
    userId, email, name, reason: String(reason).slice(0, 500), extraEmails: cleanExtra,
    role: instrData ? (userData ? 'both' : 'instructor') : 'student',
    bannedBy: request.auth.uid,
    bannedAt: BanFieldValue.serverTimestamp(),
  });

  // 2. Lock the login. Disabling (not deleting) keeps the email taken.
  const reserved = [];
  const skipped = [];
  if (authUser) {
    await admin.auth().updateUser(userId, { disabled: true });
    await admin.auth().revokeRefreshTokens(userId);
    if (email) reserved.push(email);
  } else if (email) {
    cleanExtra.unshift(email); // account already deleted: reserve its email with a placeholder
  }
  for (const e of cleanExtra) {
    try {
      await admin.auth().createUser({
        email: e, disabled: true, displayName: 'BANNED',
        password: require('crypto').randomBytes(24).toString('base64'),
      });
      reserved.push(e);
    } catch (err) {
      if (err.code === 'auth/email-already-exists') skipped.push(e);
      else throw err;
    }
  }

  // 3. Conversations (+ messages) and any emails still queued for them
  const convs = await db.collection('conversations').where('participants', 'array-contains', userId).get();
  for (const c of convs.docs) {
    const queued = await db.collection('pendingMessageEmails').where('conversationId', '==', c.id).get();
    await Promise.all(queued.docs.map(q => q.ref.delete()));
    await db.recursiveDelete(c.ref);
  }

  // 4. Profile + audit log (same shape adminDeleteUser writes)
  await db.collection('deleted_accounts').add({
    userId, name, email,
    role: instrData ? (userData ? 'both' : 'instructor') : 'student',
    deletedBy: 'admin-ban',
    deletedAt: BanFieldValue.serverTimestamp(),
  });
  const batch = db.batch();
  batch.delete(db.collection('users').doc(userId));
  batch.delete(db.collection('instructors').doc(userId));
  batch.delete(db.collection('instructor_availability').doc(userId));
  batch.delete(db.collection('chatLimits').doc(userId));
  await batch.commit();

  await banRef.update({ conversationsDeleted: convs.size, emailsReserved: reserved, emailsSkipped: skipped });
  return { success: true, conversationsDeleted: convs.size, emailsReserved: reserved, emailsSkipped: skipped };
});

/**
 * Set or clear the flagged status on a user or instructor
 */
exports.adminFlagUser = onCall(async (request) => {
  await assertAdmin(request);
  const { userId, userCollection, flagged } = request.data;
  if (!userId || !userCollection) throw new HttpsError('invalid-argument', 'userId and userCollection required');

  const update = flagged
    ? { flagged: true, flaggedAt: admin.firestore.FieldValue.serverTimestamp() }
    : { flagged: false, flaggedAt: null };

  await admin.firestore().collection(userCollection).doc(userId).update(update);
  return { success: true };
});

/**
 * Mark a contact message as read
 */
exports.adminMarkMessageRead = onCall(async (request) => {
  await assertAdmin(request);
  const { messageId } = request.data;
  if (!messageId) throw new HttpsError('invalid-argument', 'messageId required');

  await admin.firestore().collection('contactMessages').doc(messageId).update({ read: true });
  return { success: true };
});

/**
 * Admin-only: issue (or re-issue) a Stripe refund for a cancelled booking
 * whose automatic refund failed. Idempotent — will error if a refund already exists.
 */
exports.adminIssueRefund = onCall(async (request) => {
  await assertAdmin(request);
  const { bookingId } = request.data;
  if (!bookingId) throw new HttpsError('invalid-argument', 'bookingId required');

  const db = admin.firestore();
  const bookingRef = db.collection('bookings').doc(bookingId);
  const bookingSnap = await bookingRef.get();
  if (!bookingSnap.exists) throw new HttpsError('not-found', 'Booking not found');

  const booking = bookingSnap.data();
  if (!booking.paymentIntentId) {
    throw new HttpsError('failed-precondition', 'No Stripe payment intent on this booking');
  }
  if (booking.stripeRefundId) {
    throw new HttpsError('failed-precondition', `Refund already issued: ${booking.stripeRefundId}`);
  }
  if (booking.paymentStatus !== 'paid') {
    throw new HttpsError('failed-precondition', `Payment status is "${booking.paymentStatus}", not paid`);
  }

  const earningsSnap = await db.collection('earnings')
    .where('bookingId', '==', bookingId)
    .limit(1)
    .get();
  const payoutMethod = !earningsSnap.empty
    ? (earningsSnap.docs[0].data().payoutMethod || 'stripe')
    : 'stripe';
  const isWisePayout = payoutMethod === 'wise';

  const stripe = getStripe();

  // For full refunds pass no amount (Stripe refunds the remaining charge);
  // for partial use the stored intended amount.
  const refundAmountParam = booking.refundPercent === 100
    ? undefined
    : (booking.refundAmountCents || undefined);

  const refund = await stripe.refunds.create({
    payment_intent: booking.paymentIntentId,
    ...(refundAmountParam && { amount: refundAmountParam }),
    ...(!isWisePayout && { refund_application_fee: true, reverse_transfer: true }),
  });

  console.log(`[adminIssueRefund] Refund ${refund.id} issued for booking ${bookingId} by admin ${request.auth.uid}`);

  await bookingRef.update({
    stripeRefundId:     refund.id,
    refundAmountCents:  refund.amount,
    refundError:        admin.firestore.FieldValue.delete(),
    adminRefundedAt:    admin.firestore.FieldValue.serverTimestamp(),
    adminRefundedBy:    request.auth.uid,
  });

  return { success: true, refundId: refund.id, amount: refund.amount };
});

// ── Stripe Connect Integration ─────────────────────────────────────────────

const STUDENT_PLATFORM_FEE = 1.00; // flat $1 fee added to every transaction
const DEFAULT_COMMISSION_RATE = 0.15; // 15% commission for standard instructors
const FOUNDING_INSTRUCTOR_RATE = 0.10; // 10% lifetime commission for first 50 instructors
const FOUNDING_INSTRUCTOR_LIMIT = 50;

// ── Referral Program ────────────────────────────────────────────────────────
// Instructors keep 100% of the first paid lesson from each new student they
// bring (no commission; the platform keeps only the $1 student fee), up to a
// cap per instructor. First run 2026-05-06 → 2026-11-06; relaunched 2026-11-22.
//
// The end date and cap can be changed WITHOUT a deploy by creating/editing the
// Firestore doc config/referralProgram:
//   { endDate: <timestamp>, maxCreditsPerInstructor: <number> }
// (either field optional; missing fields use the defaults below). Read by the
// server only — clients see the values through getOrCreateReferralToken.
const REFERRAL_DEFAULT_END_DATE = new Date('2027-02-22T00:00:00Z'); // relaunch 2026-11-22 + 3 months (Ian)
const REFERRAL_DEFAULT_MAX_CREDITS = 10;
let referralProgramCache = null; // { at, value } — re-read at most once a minute
async function getReferralProgram(db) {
  if (referralProgramCache && Date.now() - referralProgramCache.at < 60 * 1000) return referralProgramCache.value;
  let endDate = REFERRAL_DEFAULT_END_DATE;
  let maxCredits = REFERRAL_DEFAULT_MAX_CREDITS;
  try {
    const snap = await db.collection('config').doc('referralProgram').get();
    const d = snap.exists ? snap.data() : {};
    if (d.endDate && typeof d.endDate.toDate === 'function') endDate = d.endDate.toDate();
    if (Number.isInteger(d.maxCreditsPerInstructor) && d.maxCreditsPerInstructor >= 0) maxCredits = d.maxCreditsPerInstructor;
  } catch (err) {
    console.error('[Referral] Could not read config/referralProgram, using defaults:', err.message);
  }
  const value = { endDate, maxCredits, active: Date.now() <= endDate.getTime() };
  referralProgramCache = { at: Date.now(), value };
  return value;
}

function getStripe() {
  return Stripe(process.env.STRIPE_SECRET_KEY);
}

// ── Country name → ISO 3166-1 alpha-2 code ─────────────────────────────────
// Instructors submit their country as a full English name (e.g. "France").
// Stripe's API requires a 2-letter ISO code (e.g. "FR").
// This map covers every country in the app's selection list plus common aliases.
const COUNTRY_NAME_TO_ISO = {
  // A
  'Afghanistan':'AF','Albania':'AL','Algeria':'DZ','Andorra':'AD','Angola':'AO',
  'Argentina':'AR','Armenia':'AM','Australia':'AU','Austria':'AT','Azerbaijan':'AZ',
  // B
  'Bahamas':'BS','Bahrain':'BH','Bangladesh':'BD','Barbados':'BB','Belarus':'BY',
  'Belgium':'BE','Belize':'BZ','Benin':'BJ','Bhutan':'BT','Bolivia':'BO',
  'Bosnia and Herzegovina':'BA','Bosnia':'BA','Botswana':'BW','Brazil':'BR',
  'Brunei':'BN','Bulgaria':'BG','Burkina Faso':'BF','Burundi':'BI',
  // C
  'Cambodia':'KH','Cameroon':'CM','Canada':'CA','Cape Verde':'CV',
  'Central African Republic':'CF','Chad':'TD','Chile':'CL','China':'CN',
  'Colombia':'CO','Comoros':'KM','Congo (Brazzaville)':'CG','Congo (Kinshasa)':'CD',
  'Costa Rica':'CR','Croatia':'HR','Cuba':'CU','Cyprus':'CY','Czech Republic':'CZ',
  'Czechia':'CZ',
  // D
  'Denmark':'DK','Djibouti':'DJ','Dominica':'DM','Dominican Republic':'DO',
  // E
  'East Timor':'TL','Timor-Leste':'TL','Ecuador':'EC','Egypt':'EG',
  'El Salvador':'SV','Equatorial Guinea':'GQ','Eritrea':'ER','Estonia':'EE',
  'Eswatini':'SZ','Swaziland':'SZ','Ethiopia':'ET',
  // F
  'Fiji':'FJ','Finland':'FI','France':'FR',
  // G
  'Gabon':'GA','Gambia':'GM','Georgia':'GE','Germany':'DE','Ghana':'GH',
  'Greece':'GR','Grenada':'GD','Guatemala':'GT','Guinea':'GN',
  'Guinea-Bissau':'GW','Guyana':'GY',
  // H
  'Haiti':'HT','Honduras':'HN','Hungary':'HU',
  // I
  'Iceland':'IS','India':'IN','Indonesia':'ID','Iran':'IR','Iraq':'IQ',
  'Ireland':'IE','Israel':'IL','Italy':'IT','Ivory Coast':'CI',
  "Côte d'Ivoire":'CI',
  // J
  'Jamaica':'JM','Japan':'JP','Jordan':'JO',
  // K
  'Kazakhstan':'KZ','Kenya':'KE','Kiribati':'KI','Kuwait':'KW','Kyrgyzstan':'KG',
  // L
  'Laos':'LA','Latvia':'LV','Lebanon':'LB','Lesotho':'LS','Liberia':'LR',
  'Libya':'LY','Liechtenstein':'LI','Lithuania':'LT','Luxembourg':'LU',
  // M
  'Madagascar':'MG','Malawi':'MW','Malaysia':'MY','Maldives':'MV','Mali':'ML',
  'Malta':'MT','Marshall Islands':'MH','Mauritania':'MR','Mauritius':'MU',
  'Mexico':'MX','Micronesia':'FM','Moldova':'MD','Monaco':'MC','Mongolia':'MN',
  'Montenegro':'ME','Morocco':'MA','Mozambique':'MZ','Myanmar':'MM','Burma':'MM',
  // N
  'Namibia':'NA','Nauru':'NR','Nepal':'NP','Netherlands':'NL','New Zealand':'NZ',
  'Nicaragua':'NI','Niger':'NE','Nigeria':'NG','North Korea':'KP',
  'North Macedonia':'MK','Macedonia':'MK','Norway':'NO',
  // O
  'Oman':'OM',
  // P
  'Pakistan':'PK','Palau':'PW','Palestine':'PS','Panama':'PA',
  'Papua New Guinea':'PG','Paraguay':'PY','Peru':'PE','Philippines':'PH',
  'Poland':'PL','Portugal':'PT','Puerto Rico':'PR',
  // Q
  'Qatar':'QA',
  // R
  'Romania':'RO','Russia':'RU','Rwanda':'RW',
  // S
  'Saint Kitts and Nevis':'KN','Saint Lucia':'LC','Saint Vincent':'VC',
  'Saint Vincent and the Grenadines':'VC',
  'Samoa':'WS','San Marino':'SM','Saudi Arabia':'SA','Senegal':'SN',
  'Serbia':'RS','Seychelles':'SC','Sierra Leone':'SL','Singapore':'SG',
  'Slovakia':'SK','Slovenia':'SI','Solomon Islands':'SB','Somalia':'SO',
  'South Africa':'ZA','South Korea':'KR','Korea':'KR','South Sudan':'SS',
  'Spain':'ES','Sri Lanka':'LK','Sudan':'SD','Suriname':'SR','Sweden':'SE',
  'Switzerland':'CH','Syria':'SY',
  'São Tomé and Príncipe':'ST','Sao Tome and Principe':'ST',
  // T
  'Taiwan':'TW','Tajikistan':'TJ','Tanzania':'TZ','Thailand':'TH','Togo':'TG',
  'Tonga':'TO','Trinidad and Tobago':'TT','Tunisia':'TN','Turkey':'TR',
  'Türkiye':'TR','Turkmenistan':'TM','Tuvalu':'TV',
  // U
  'Uganda':'UG','Ukraine':'UA','United Arab Emirates':'AE','UAE':'AE',
  'United Kingdom':'GB','UK':'GB','United States':'US','USA':'US',
  'Uruguay':'UY','Uzbekistan':'UZ',
  // V
  'Vanuatu':'VU','Vatican City':'VA','Venezuela':'VE','Vietnam':'VN',
  // Y
  'Yemen':'YE',
  // Z
  'Zambia':'ZM','Zimbabwe':'ZW'
};

/**
 * Converts an instructor's country value to a Stripe-compatible ISO 3166-1
 * alpha-2 code.  Handles three input forms:
 *   - Already a 2-letter code ("FR", "US")       → returned as-is (uppercased)
 *   - Full English country name ("France")        → looked up in map
 *   - Null / undefined / unrecognised             → falls back to 'US' with warning
 */
function resolveStripeCountry(rawCountry) {
  if (!rawCountry || typeof rawCountry !== 'string') {
    console.warn('[Stripe] No country provided — defaulting to US');
    return 'US';
  }
  const trimmed = rawCountry.trim();

  // Already a 2-letter ISO code
  if (/^[A-Za-z]{2}$/.test(trimmed)) {
    return trimmed.toUpperCase();
  }

  const iso = COUNTRY_NAME_TO_ISO[trimmed];
  if (iso) return iso;

  // Case-insensitive fallback
  const lower = trimmed.toLowerCase();
  const fallback = Object.entries(COUNTRY_NAME_TO_ISO)
    .find(([name]) => name.toLowerCase() === lower);
  if (fallback) return fallback[1];

  console.warn(`[Stripe] Unrecognised country "${trimmed}" — defaulting to US`);
  return 'US';
}

/**
 * Creates a Stripe Express Connect account for an approved instructor.
 * Only runs if:  role === 'instructor', isApproved === true, stripeAccountId is null.
 * Returns { stripeAccountId }.
 */
exports.createStripeAccount = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be logged in');
  }

  const uid = request.auth.uid;
  const stripe = getStripe();
  const db = admin.firestore();

  const instructorRef = db.collection('instructors').doc(uid);
  const instructorSnap = await instructorRef.get();

  if (!instructorSnap.exists) {
    throw new HttpsError('not-found', 'Instructor profile not found');
  }

  const data = instructorSnap.data();

  // Enforce approval gate
  if (data.status !== 'approved' && data.isApproved !== true) {
    throw new HttpsError('permission-denied', 'Your instructor application has not been approved yet');
  }

  const currentMode = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'test';
  const existingAccountId = data.stripeAccountId;
  const existingMode = data.stripeMode || (existingAccountId ? 'test' : null);

  // Reuse existing account if same environment
  if (existingAccountId && existingMode === currentMode) {
    return { stripeAccountId: existingAccountId };
  }

  // Create new Stripe Express account
  // native_country is stored as a full name ("France"); resolve to ISO code ("FR").
  const instructorEmail = data.email || null;
  const rawCountry = request.data?.country || data.native_country || data.country;
  const countryCode = resolveStripeCountry(rawCountry);
  console.log(`[Stripe] createStripeAccount: uid=${uid} rawCountry="${rawCountry}" → ISO="${countryCode}"`);

  const account = await stripe.accounts.create({
    type: 'express',
    country: countryCode,
    ...(instructorEmail ? { email: instructorEmail } : {}),
    capabilities: {
      card_payments: { requested: true },
      transfers: { requested: true }
    },
    metadata: { firebaseUid: uid, mode: currentMode, nativeCountry: rawCountry || '' }
  });

  const stripeAccountId = account.id;

  const updateData = {
    stripeAccountId,
    stripeMode: currentMode,
    stripeOnboardingComplete: false,
    chargesEnabled: false,
    payoutsEnabled: false
  };

  // Preserve the old account ID under a mode-specific key
  if (existingAccountId && existingMode && existingMode !== currentMode) {
    updateData[`stripeAccountId_${existingMode}`] = existingAccountId;
  }

  await instructorRef.set(updateData, { merge: true });

  return { stripeAccountId };
});

/**
 * Generates a Stripe onboarding link for an instructor who already has a Stripe account.
 * Returns { url }.
 */
exports.createOnboardingLink = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be logged in');
  }

  const uid = request.auth.uid;
  const stripe = getStripe();

  const instructorSnap = await admin.firestore().collection('instructors').doc(uid).get();

  if (!instructorSnap.exists) {
    throw new HttpsError('not-found', 'Instructor profile not found');
  }

  const data = instructorSnap.data();

  // Enforce approval gate
  if (data.status !== 'approved' && data.isApproved !== true) {
    throw new HttpsError('permission-denied', 'Your instructor application has not been approved yet');
  }

  const stripeAccountId = data.stripeAccountId;
  if (!stripeAccountId) {
    throw new HttpsError('failed-precondition', 'No Stripe account found. Please create one first.');
  }

  const accountLink = await stripe.accountLinks.create({
    account: stripeAccountId,
    refresh_url: 'https://linguabud.com/dashboard?stripe=refresh',
    return_url: 'https://linguabud.com/dashboard?stripe=success',
    type: 'account_onboarding'
  });

  return { url: accountLink.url };
});

/**
 * Creates (or retrieves) a Stripe Express Connect account for an instructor
 * and returns an onboarding URL.
 * Kept for backwards compatibility — new code should use createStripeAccount + createOnboardingLink.
 */
exports.createStripeConnectAccount = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be logged in');
  }

  const uid = request.auth.uid;
  const stripe = getStripe();

  const instructorRef = admin.firestore().collection('instructors').doc(uid);
  const instructorSnap = await instructorRef.get();

  if (!instructorSnap.exists) {
    throw new HttpsError('not-found', 'Instructor profile not found');
  }

  const existingData = instructorSnap.data();

  // Enforce approval gate
  if (existingData.status !== 'approved' && existingData.isApproved !== true) {
    throw new HttpsError('permission-denied', 'Your instructor application has not been approved yet');
  }

  // Determine which Stripe environment is active from the secret key prefix
  const currentMode = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'test';

  const existingAccountId = existingData.stripeAccountId;
  // Accounts created before mode tracking was added are treated as test accounts
  const existingMode = existingData.stripeMode || (existingAccountId ? 'test' : null);

  let stripeAccountId;

  if (existingAccountId && existingMode === currentMode) {
    // Same mode — reuse the existing account, just generate a fresh onboarding link
    stripeAccountId = existingAccountId;
  } else {
    // Need a new account: either first-time setup, or instructor transitioning test → live.
    // Pass the instructor's country (as ISO code) and email so Stripe pre-fills the form
    // and applies the correct payment methods for their region.
    const rawCountry  = existingData.native_country || existingData.country;
    const countryCode = resolveStripeCountry(rawCountry);
    const email       = existingData.email || null;
    console.log(`[Stripe] createStripeConnectAccount: uid=${uid} rawCountry="${rawCountry}" → ISO="${countryCode}"`);

    const account = await stripe.accounts.create({
      type: 'express',
      country: countryCode,
      ...(email ? { email } : {}),
      capabilities: {
        card_payments: { requested: true },
        transfers:     { requested: true }
      },
      metadata: { firebaseUid: uid, mode: currentMode, nativeCountry: rawCountry || '' }
    });
    stripeAccountId = account.id;

    const updateData = {
      stripeAccountId,
      stripeMode: currentMode,
      stripeOnboardingComplete: false,
      chargesEnabled: false,
      payoutsEnabled: false
    };

    // Preserve the old account ID under a mode-specific key so it is never lost
    if (existingAccountId && existingMode && existingMode !== currentMode) {
      updateData[`stripeAccountId_${existingMode}`] = existingAccountId;
    }

    await instructorRef.set(updateData, { merge: true });
  }

  // Generate an account onboarding link
  const accountLink = await stripe.accountLinks.create({
    account: stripeAccountId,
    refresh_url: 'https://linguabud.com/dashboard?stripe=refresh',
    return_url: 'https://linguabud.com/dashboard?stripe=success',
    type: 'account_onboarding'
  });

  return { url: accountLink.url };
});

/**
 * Returns the Stripe Express dashboard login link for a connected instructor.
 * Also returns chargesEnabled so the dashboard can update onboarding status.
 */
exports.getStripeConnectDashboard = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be logged in');
  }

  const uid = request.auth.uid;
  const stripe = getStripe();

  const instructorSnap = await admin.firestore().collection('instructors').doc(uid).get();

  if (!instructorSnap.exists || !instructorSnap.data().stripeAccountId) {
    throw new HttpsError('not-found', 'No Stripe account found. Please connect first.');
  }

  const data = instructorSnap.data();
  const stripeAccountId = data.stripeAccountId;

  const currentMode = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'test';
  const storedMode  = data.stripeMode || 'test'; // no stripeMode = legacy test account

  // Always try to retrieve the account first.
  // This handles cases where stripeMode in Firestore is stale or was never set
  // (e.g. instructor connected in live mode but stripeMode field is null).
  let account;
  try {
    account = await stripe.accounts.retrieve(stripeAccountId);
  } catch (err) {
    if (err.code === 'resource_missing') {
      // Account ID doesn't exist in the current Stripe environment.
      // This is a genuine mode mismatch — instructor must reconnect.
      return { needsLiveModeReconnect: true, chargesEnabled: false, loginUrl: null };
    }
    throw err;
  }

  // Account was retrieved successfully. Sync authoritative Stripe values to Firestore.
  // This fixes existing instructors who may be missing payoutsEnabled or payoutMethod.
  const syncUpdate = {
    chargesEnabled:           account.charges_enabled === true,
    payoutsEnabled:           account.payouts_enabled === true,
    stripeOnboardingComplete: account.details_submitted === true,
    ...(storedMode !== currentMode ? { stripeMode: currentMode } : {})
  };
  // Only set payoutMethod to 'stripe' when the account is fully ready (avoid
  // overwriting a valid 'wise' selection if someone had both set up).
  if (account.charges_enabled && account.payouts_enabled && data.payoutMethod !== 'wise') {
    syncUpdate.payoutMethod = 'stripe';
  }
  await admin.firestore().collection('instructors').doc(uid).update(syncUpdate);

  let loginUrl = null;
  if (account.charges_enabled) {
    const loginLink = await stripe.accounts.createLoginLink(stripeAccountId);
    loginUrl = loginLink.url;
  }

  return {
    loginUrl,
    chargesEnabled: account.charges_enabled,
    payoutsEnabled: account.payouts_enabled,
    stripeAccountId,
    needsLiveModeReconnect: false
  };
});

/**
 * Saves a Wise email address as the instructor's payout method.
 * Sets payoutMethod = 'wise', wiseEmail, and stripeOnboardingComplete = true (UI flag).
 */
exports.saveWisePayoutMethod = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be logged in');
  }

  const uid = request.auth.uid;
  const { wiseEmail } = request.data;

  if (!wiseEmail || typeof wiseEmail !== 'string') {
    throw new HttpsError('invalid-argument', 'wiseEmail is required');
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(wiseEmail.trim())) {
    throw new HttpsError('invalid-argument', 'Please enter a valid email address');
  }

  const db = admin.firestore();
  const instructorRef = db.collection('instructors').doc(uid);
  const instructorSnap = await instructorRef.get();

  if (!instructorSnap.exists) {
    throw new HttpsError('not-found', 'Instructor profile not found');
  }

  const data = instructorSnap.data();
  if (data.status !== 'approved' && data.isApproved !== true) {
    throw new HttpsError('permission-denied', 'Your instructor application has not been approved yet');
  }

  await instructorRef.set({
    payoutMethod: 'wise',
    wiseEmail: wiseEmail.trim(),
    stripeOnboardingComplete: true  // UI flag — allows dashboard to proceed
  }, { merge: true });

  return { success: true };
});

/**
 * Creates a Stripe PaymentIntent for a student booking a lesson.
 *
 * For Stripe instructors: funds are directed to the instructor's Connect account
 * via transfer_data. Platform fee = commissionRate + flat $1 student fee.
 *
 * For Wise instructors: full payment goes to the platform account. The admin
 * manually sends the instructor's net earnings via Wise. A pendingWisePayout
 * record is written to Firestore for admin tracking.
 *
 * Commission: 10% for first 50 founding instructors, 15% for all others.
 * Student platform fee: flat $1 on every booking.
 */
exports.createPaymentIntent = onCall(async (request) => {
  if (!request.auth) {
    throw new HttpsError('unauthenticated', 'Must be logged in');
  }

  const { instructorId, idempotencyKey } = request.data;
  const uid = request.auth.uid;

  // Lesson time (2026-11-18): kept on the payment so the lesson can still be
  // booked if the student's browser never saves the booking — see
  // bookingRecovery.js. Optional: older pages don't send it.
  const lessonMeta = {};
  {
    const ls = request.data.lessonStart ? new Date(request.data.lessonStart) : null;
    if (ls && !isNaN(ls.getTime()) && ls.getTime() > Date.now() - 86400000 && ls.getTime() < Date.now() + 400 * 86400000) {
      lessonMeta.lessonStart = ls.toISOString();
      for (const k of ['instructorTimezone', 'studentTimezone']) {
        const v = request.data[k];
        if (typeof v === 'string' && v && v.length <= 60) lessonMeta[k] = v;
      }
    }
  }

  if (!instructorId) {
    throw new HttpsError('invalid-argument', 'instructorId is required');
  }

  const stripe = getStripe();
  const db = admin.firestore();

  const instructorSnap = await db.collection('instructors').doc(instructorId).get();

  if (!instructorSnap.exists) {
    throw new HttpsError('not-found', 'Instructor not found');
  }

  const instructor = instructorSnap.data();
  const { price_per_lesson, currency, stripeAccountId, payoutMethod, wiseEmail } = instructor;

  // Wise-ready: explicit Wise payout method with a valid email
  const wiseReady = payoutMethod === 'wise' && wiseEmail;

  // Stripe candidate: has a Stripe account ID (Firestore cached flags are secondary —
  // the authoritative check is done against the Stripe API below to handle cases where
  // chargesEnabled / payoutsEnabled haven't been synced to Firestore yet).
  const stripeCandidate = !!stripeAccountId && !wiseReady;

  if (!stripeCandidate && !wiseReady) {
    throw new HttpsError('failed-precondition', 'This instructor is not yet able to receive payments.');
  }

  if (!price_per_lesson || price_per_lesson < 5) {
    throw new HttpsError('failed-precondition', 'Instructor lesson price must be at least $5');
  }

  // Use instructor's individual commission rate (set at approval time)
  const commissionRate = typeof instructor.commissionRate === 'number'
    ? instructor.commissionRate
    : DEFAULT_COMMISSION_RATE;

  const lessonAmountCents  = Math.round(price_per_lesson * 100);
  const studentFeeCents    = Math.round(STUDENT_PLATFORM_FEE * 100); // flat $1
  const totalChargeCents   = lessonAmountCents + studentFeeCents;
  const commissionCents    = Math.round(lessonAmountCents * commissionRate);
  const applicationFeeAmountCents = commissionCents + studentFeeCents;
  const normalizedCurrency = (currency || 'USD').toLowerCase();
  const stripeOptions      = idempotencyKey ? { idempotencyKey } : {};

  // ── Referral Credit Check ────────────────────────────────────────────────
  // If the student was referred by this specific instructor, and the referral
  // credit has not yet been used, waive the commission for this lesson
  // (platform keeps only the flat $1 student fee).
  let referralDocId          = null;
  let referralCreditApplied  = false;

  const referralProgram = await getReferralProgram(db);
  if (referralProgram.active) {
    try {
      const studentUserSnap = await db.collection('users').doc(uid).get();
      const referredByInstructorId = studentUserSnap.exists
        ? (studentUserSnap.data().referredByInstructorId || null)
        : null;

      if (referredByInstructorId === instructorId) {
        // This student+instructor pair's referral, if still usable
        const pairSnap = await db.collection('referrals')
          .where('instructorId', '==', instructorId)
          .where('studentId',    '==', uid)
          .get();
        const usable = pairSnap.docs.find(d => ['pending', 'locked'].includes(d.data().status));

        // A referral still 'locked' to an earlier payment the student never
        // finished (went back and picked another time, re-opened the payment
        // step after entering an invite code, closed the window) used to keep
        // the waiver forever. If that payment was never paid, cancel it so it
        // can't be paid later, and move the waiver to this payment (2026-11-23).
        let staleLockPiId = null;
        if (usable && usable.data().status === 'locked' && usable.data().lockedPaymentIntentId) {
          const oldPiId = usable.data().lockedPaymentIntentId;
          try {
            const oldPi = await stripe.paymentIntents.retrieve(oldPiId);
            if (oldPi.status === 'canceled') {
              staleLockPiId = oldPiId;
            } else if (['requires_payment_method', 'requires_confirmation'].includes(oldPi.status)) {
              const cancelled = await stripe.paymentIntents.cancel(oldPiId);
              if (cancelled.status === 'canceled') staleLockPiId = oldPiId;
            }
          } catch (e) {
            console.error(`[Referral] Could not check earlier payment ${oldPiId}:`, e.message);
          }
        }

        const referralSnap = { empty: !usable || (usable.data().status === 'locked' && !staleLockPiId), docs: usable ? [usable] : [] };
        if (!referralSnap.empty) {
          // Verify instructor hasn't hit their 10-credit cap
          const creditedSnap = await db.collection('referrals')
            .where('instructorId', '==', instructorId)
            .where('status',       '==', 'credited')
            .get();

          if (creditedSnap.size < referralProgram.maxCredits) {
            // Atomically lock the referral to prevent double-application on
            // concurrent payment attempts for the same student+instructor pair.
            const referralRef = referralSnap.docs[0].ref;
            const locked = await db.runTransaction(async (tx) => {
              const freshSnap = await tx.get(referralRef);
              if (!freshSnap.exists) return false;
              const fresh = freshSnap.data();
              const free = fresh.status === 'pending'
                || (staleLockPiId && fresh.status === 'locked' && fresh.lockedPaymentIntentId === staleLockPiId);
              if (!free) return false;
              tx.update(referralRef, {
                status:   'locked',
                lockedAt: admin.firestore.FieldValue.serverTimestamp()
              });
              return true;
            });

            if (locked) {
              referralDocId         = referralSnap.docs[0].id;
              referralCreditApplied = true;
              console.log(`[Referral] Credit locked: referralId=${referralDocId} instructor=${instructorId} student=${uid}`);
            }
          }
        }
      }
    } catch (referralErr) {
      // Non-fatal — proceed with normal commission if referral check fails
      console.error('[Referral] Check failed, using normal commission:', referralErr.message);
      referralCreditApplied = false;
      referralDocId         = null;
    }
  }

  // When referral credit applies, waive commission; platform keeps only the $1 fee
  const effectiveApplicationFeeAmountCents = referralCreditApplied
    ? studentFeeCents
    : applicationFeeAmountCents;

  // Determine the definitive payout path
  let stripeReady   = false;
  let paymentIntent;

  if (stripeCandidate) {
    // Authoritative Stripe check — never trust only the Firestore cache for payment routing
    const account = await stripe.accounts.retrieve(stripeAccountId);
    stripeReady = account.charges_enabled === true && account.payouts_enabled === true;

    if (!stripeReady) {
      // Unlock the referral before throwing so it doesn't stay stuck in 'locked'
      if (referralDocId) {
        await db.collection('referrals').doc(referralDocId).update({
          status: 'pending', lockedAt: null, lockedPaymentIntentId: null
        }).catch(() => {});
      }
      throw new HttpsError('failed-precondition', 'This instructor is not yet able to receive payments.');
    }

    // Back-fill Firestore so the UI and future checks stay in sync
    await db.collection('instructors').doc(instructorId).update({
      chargesEnabled: true,
      payoutsEnabled: true,
      payoutMethod:   'stripe'
    });

    paymentIntent = await stripe.paymentIntents.create({
      amount: totalChargeCents,
      currency: normalizedCurrency,
      application_fee_amount: effectiveApplicationFeeAmountCents,
      transfer_data: { destination: stripeAccountId },
      automatic_payment_methods: { enabled: true },
      metadata: {
        instructorId,
        studentId:              uid,
        payoutMethod:           'stripe',
        ...lessonMeta,
        lessonAmount:           String(lessonAmountCents),
        studentPlatformFee:     String(studentFeeCents),
        commissionRate:         String(commissionRate),
        isFoundingInstructor:   String(!!instructor.isFoundingInstructor),
        referralCreditApplied:  String(referralCreditApplied),
        ...(referralDocId && { referralDocId, referralInstructorId: instructorId, referralStudentId: uid })
      }
    }, stripeOptions);
  } else {
    // Wise instructor: full payment collected by platform, admin pays manually via Wise
    const netInstructorCents = referralCreditApplied
      ? lessonAmountCents                      // full amount — no commission waived
      : lessonAmountCents - commissionCents;

    paymentIntent = await stripe.paymentIntents.create({
      amount: totalChargeCents,
      currency: normalizedCurrency,
      automatic_payment_methods: { enabled: true },
      metadata: {
        instructorId,
        studentId:                uid,
        payoutMethod:             'wise',
        ...lessonMeta,
        wiseEmail,
        lessonAmount:             String(lessonAmountCents),
        studentPlatformFee:       String(studentFeeCents),
        commissionRate:           String(commissionRate),
        netInstructorPayoutCents: String(netInstructorCents),
        isFoundingInstructor:     String(!!instructor.isFoundingInstructor),
        referralCreditApplied:    String(referralCreditApplied),
        ...(referralDocId && { referralDocId, referralInstructorId: instructorId, referralStudentId: uid })
      }
    }, stripeOptions);

    // Earnings record is created by the createEarningsRecord Firestore trigger
    // when the booking document is confirmed in Firestore.
  }

  // Store the PI ID on the locked referral so the webhook can verify the match
  if (referralDocId) {
    await db.collection('referrals').doc(referralDocId).update({
      lockedPaymentIntentId: paymentIntent.id,
      lockedAt: admin.firestore.FieldValue.serverTimestamp()
    }).catch(e => console.error('[Referral] Failed to store PI ID on referral:', e.message));
  }

  return {
    clientSecret:          paymentIntent.client_secret,
    paymentIntentId:       paymentIntent.id,
    amount:                totalChargeCents,
    lessonAmount:          lessonAmountCents,
    studentPlatformFee:    studentFeeCents,
    currency:              normalizedCurrency,
    platformFee:           effectiveApplicationFeeAmountCents,
    payoutMethod:          stripeReady ? 'stripe' : 'wise',
    referralCreditApplied,
    ...(referralDocId && { referralDocId })
  };
});

/**
 * Cancels a booking, issues a Stripe refund per the cancellation policy,
 * and sends email notifications to both parties.
 * Can be called by either the student or the instructor on the booking.
 *
 * Refund policy:
 *   Instructor cancels             → 100% refund always
 *   Student cancels >24h before    → 100% refund
 *   Student cancels 12–24h before  → 50% refund
 *   Student cancels <12h before    → no refund
 */
exports.cancelBooking = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');

  const { bookingId } = request.data;
  if (!bookingId) throw new HttpsError('invalid-argument', 'bookingId is required');

  const uid = request.auth.uid;
  const bookingRef = admin.firestore().collection('bookings').doc(bookingId);
  const bookingSnap = await bookingRef.get();

  if (!bookingSnap.exists) throw new HttpsError('not-found', 'Booking not found');
  const booking = bookingSnap.data();

  if (booking.studentId !== uid && booking.instructorId !== uid) {
    throw new HttpsError('permission-denied', 'Not authorized to cancel this booking');
  }
  if (booking.status === 'cancelled') {
    throw new HttpsError('failed-precondition', 'Booking is already cancelled');
  }

  const cancelledBy = booking.studentId === uid ? 'student' : 'instructor';

  // ── Determine refund percentage ──────────────────────────────────────────
  const lessonDate = booking.dateTime?.toDate ? booking.dateTime.toDate() : new Date(booking.dateTime);
  const now = new Date();
  const hoursUntilLesson = (lessonDate.getTime() - now.getTime()) / (1000 * 60 * 60);

  let refundPercent = 0;
  let refundLabel = '';

  if (cancelledBy === 'instructor') {
    refundPercent = 100;
    refundLabel = 'Full refund (instructor cancellation)';
  } else if (hoursUntilLesson > 24) {
    refundPercent = 100;
    refundLabel = 'Full refund (cancelled more than 24 hours before lesson)';
  } else if (hoursUntilLesson > 12) {
    refundPercent = 50;
    refundLabel = '50% refund (cancelled 12–24 hours before lesson)';
  } else {
    refundPercent = 0;
    refundLabel = 'No refund (cancelled less than 12 hours before lesson)';
  }

  // ── Determine payout method from the earnings record (authoritative) ────
  // Earnings are written at booking-time so they reflect the method used for
  // that specific payment, even if the instructor has since switched methods.
  const db = admin.firestore();
  const earningsForBookingSnap = await db.collection('earnings')
    .where('bookingId', '==', bookingId)
    .limit(1)
    .get();
  const bookingPayoutMethod = !earningsForBookingSnap.empty
    ? (earningsForBookingSnap.docs[0].data().payoutMethod || 'stripe')
    : 'stripe';
  const isWisePayout = bookingPayoutMethod === 'wise';

  // ── Process Stripe refund if payment was made ────────────────────────────
  let stripeRefundId = null;
  let refundAmountCents = 0;
  let refundError = null;

  if (refundPercent > 0 && booking.paymentIntentId && booking.paymentStatus === 'paid') {
    try {
      const stripe = getStripe();
      // A faked booking could point at someone else's payment — refund only a
      // payment Stripe confirms was made for this booking's student + instructor.
      const pi = await getVerifiedPaymentIntent(booking);
      if (!pi) throw new Error('Payment could not be verified with Stripe');
      refundAmountCents = refundPercent === 100
        ? pi.amount
        : Math.round(pi.amount * refundPercent / 100);

      const refund = await stripe.refunds.create({
        payment_intent: pi.id,
        ...(refundPercent < 100 && { amount: refundAmountCents }),
        // Wise bookings have no application fee or connected-account transfer,
        // so both refund_application_fee and reverse_transfer must be omitted.
        ...(!isWisePayout && { refund_application_fee: true, reverse_transfer: true }),
      });
      stripeRefundId = refund.id;
      console.log(`Refund created: ${refund.id} — ${refundPercent}% of ${booking.amount} ${booking.currency}`);
    } catch (refundErr) {
      console.error('Stripe refund error:', refundErr);
      refundError = refundErr.message || 'Unknown Stripe error';
      // Don't block the cancellation — admin can retry via adminIssueRefund
    }
  }

  // ── Cancel or adjust Wise earnings still awaiting payout ────────────────
  // If the Wise payout has already been sent (payoutStatus = 'paid' / 'processing'),
  // we cannot auto-reverse it — the admin must handle that manually.
  if (isWisePayout && refundPercent > 0 && !earningsForBookingSnap.empty && booking.freeLesson !== true) {
    try {
      const nowTs = admin.firestore.FieldValue.serverTimestamp();
      const pendingEarnings = earningsForBookingSnap.docs.filter(
        d => d.data().payoutStatus === 'pending'
      );
      if (pendingEarnings.length > 0) {
        const earningsBatch = db.batch();
        pendingEarnings.forEach(docSnap => {
          if (refundPercent === 100) {
            // Full refund → instructor receives nothing; cancel the payout record
            earningsBatch.update(docSnap.ref, {
              payoutStatus: 'cancelled',
              cancelledAt:  nowTs,
              cancelReason: refundLabel
            });
          } else {
            // Partial refund (50%) → instructor receives their share of the
            // non-refunded portion. The $1 student platform fee is non-refundable.
            const orig = docSnap.data().instructorEarningsCents || 0;
            const retainFraction = (100 - refundPercent) / 100;
            earningsBatch.update(docSnap.ref, {
              instructorEarningsCents: Math.round(orig * retainFraction),
              partialRefund:           true,
              refundPercent,
              cancelReason:            refundLabel
            });
          }
        });
        await earningsBatch.commit();
        console.log(`Updated ${pendingEarnings.length} Wise earnings record(s) for cancelled booking ${bookingId}`);
      } else {
        // Earnings already paid/failed — log for admin awareness
        console.warn(`[cancelBooking] Wise earnings for booking ${bookingId} are not in 'pending' state — manual review may be needed`);
      }
    } catch (earningsErr) {
      console.error('Error updating Wise earnings on cancellation:', earningsErr);
      // Non-fatal — booking cancellation still proceeds
    }
  }

  // Helper: format cents to display amount (e.g. 5000 USD → "$50.00")
  const formatCurrency = (cents, currency) => {
    if (!cents || !currency) return null;
    return (cents / 100).toLocaleString('en-US', { style: 'currency', currency: currency.toUpperCase() });
  };
  const refundAmountStr = formatCurrency(refundAmountCents, booking.currency);
  const isFreeBooking = booking.freeLesson === true;

  // Free first lesson (code FREE): no payment to refund; settle the instructor's
  // pay and give the student's free credit back when a paid lesson would have
  // been fully refunded.
  let freeCancel = null;
  if (booking.freeLesson === true) {
    refundLabel = refundPercent >= 100
      ? 'Free first lesson cancelled in time: your free lesson is restored'
      : 'Free first lesson cancelled late: your free lesson is used';
    try {
      freeCancel = await freeLesson.applyFreeLessonCancel(admin.firestore(), bookingId, booking, refundPercent);
    } catch (freeErr) {
      console.error('[FreeLesson] cancel handling failed:', freeErr);
    }
  }

  await bookingRef.update({
    status: 'cancelled',
    cancelledAt: admin.firestore.FieldValue.serverTimestamp(),
    cancelledBy,
    refundPercent,
    refundLabel,
    refundAmountCents,
    ...(stripeRefundId && { stripeRefundId }),
    ...(refundError && { refundError }),
  });

  // Format lesson date/time for emails (lessonDate already declared above for refund calc)
  const tz = booking.instructorTimezone || 'UTC';
  const formattedDate = lessonDate.toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: tz
  });
  const formattedTime = lessonDate.toLocaleTimeString('en-US', {
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short', timeZone: tz
  });

  const resend = new Resend(process.env.RESEND_API_KEY);

  const emailHeader = `
    <tr>
      <td style="padding: 36px 40px 20px 40px; text-align: center; background-color: #113448;">
        <h1 style="margin: 0; color: #ffffff; font-size: 26px; font-weight: bold;">Lingua Bud</h1>
      </td>
    </tr>`;
  const emailFooter = `
    <tr>
      <td style="padding: 24px 40px; background-color: #f8f9fa; border-top: 1px solid #e9ecef;">
        <p style="margin: 0; color: #999999; font-size: 12px; text-align: center;">
          © 2026 Lingua Bud. Connect with language partners worldwide.<br>
          Questions? <a href="mailto:support@linguabud.com" style="color: #20bcba;">support@linguabud.com</a>
        </p>
      </td>
    </tr>`;

  // Look up student's real name (stored booking.studentName may be an email for older bookings)
  const studentProfileSnap = await admin.firestore().collection('users').doc(booking.studentId).get();
  const studentDisplayName = (studentProfileSnap.exists && studentProfileSnap.data().name)
    ? studentProfileSnap.data().name
    : (booking.studentName && !booking.studentName.includes('@') ? booking.studentName : 'A student');

  try {
    if (cancelledBy === 'student') {
      // Notify instructor that student cancelled
      const instructorSnap = await admin.firestore().collection('instructors').doc(booking.instructorId).get();
      if (instructorSnap.exists && instructorSnap.data().email) {
        const instructor = instructorSnap.data();
        const studentName = studentDisplayName;
        await resend.emails.send({
          from: 'Lingua Bud <notifications@linguabud.com>',
          to: instructor.email,
          subject: `Lesson cancelled by ${studentName}`,
          html: `
            <!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
            <body style="margin:0;padding:0;font-family:Arial,sans-serif;background-color:#f4f4f4;">
              <table role="presentation" style="width:100%;border-collapse:collapse;">
                <tr><td align="center" style="padding:40px 0;">
                  <table role="presentation" style="width:600px;border-collapse:collapse;background-color:#ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
                    ${emailHeader}
                    <tr><td style="padding:40px;">
                      <h2 style="margin:0 0 16px;color:#333;font-size:22px;">Lesson Cancellation Notice</h2>
                      <p style="margin:0 0 20px;color:#666;font-size:16px;line-height:1.6;">
                        Hi ${instructor.name || 'Instructor'},<br><br>
                        <strong>${studentName}</strong> has cancelled their upcoming lesson with you.
                      </p>
                      <div style="background:#f8f9fa;border-left:4px solid #20bcba;border-radius:6px;padding:20px;margin:0 0 24px;">
                        <p style="margin:0 0 8px;color:#333;font-size:15px;"><strong>Student:</strong> ${studentName}</p>
                        <p style="margin:0 0 8px;color:#333;font-size:15px;"><strong>Date:</strong> ${formattedDate}</p>
                        <p style="margin:0 0 8px;color:#333;font-size:15px;"><strong>Time:</strong> ${formattedTime}</p>
                        <p style="margin:0;color:#333;font-size:15px;"><strong>Refund:</strong> ${refundLabel}</p>
                      </div>
                      <p style="margin:0 0 28px;color:#666;font-size:15px;line-height:1.6;">
                        This time slot is now available for other students to book. Visit your dashboard to review your schedule.
                      </p>
                      <p style="margin:0 0 28px;text-align:center;">
                        <a href="https://linguabud.com/dashboard" style="display:inline-block;padding:13px 32px;background-color:#20bcba;color:#fff;text-decoration:none;border-radius:4px;font-size:15px;font-weight:bold;">
                          Go to Dashboard
                        </a>
                      </p>
                    </td></tr>
                    ${emailFooter}
                  </table>
                </td></tr>
              </table>
            </body></html>
          `,
          text: `Hi ${instructor.name || 'Instructor'},\n\n${studentName} has cancelled their lesson with you.\n\nDate: ${formattedDate}\nTime: ${formattedTime}\nRefund: ${refundLabel}\n\nThis slot is now available for other students.\n\nDashboard: https://linguabud.com/dashboard\n\n© 2026 Lingua Bud`
        });
        console.log('Cancellation email sent to instructor:', instructor.email);
      }

      // Also notify student of their refund status (reuse already-fetched profile)
      if (studentProfileSnap.exists && studentProfileSnap.data().email) {
        const student = studentProfileSnap.data();
        const refundNote = isFreeBooking
          ? (refundPercent >= 100
              ? `No payment was charged. Your <strong>free first lesson has been restored</strong>: enter the code FREE when you book again.`
              : `No payment was charged. Because this was cancelled less than 24 hours before the lesson, your free first lesson counts as used.`)
          : refundPercent === 0
          ? `Per our <a href="https://linguabud.com/refund-policy" style="color:#20bcba;">cancellation policy</a>, no refund is issued for cancellations within 12 hours of the lesson.`
          : `<strong>${refundPercent === 100 ? 'A full refund' : 'A 50% refund'}${refundAmountStr ? ` of ${refundAmountStr}` : ''}</strong> has been issued to your original payment method and should appear within 5–10 business days.`;
        const refundNotePlain = isFreeBooking
          ? (refundPercent >= 100
              ? 'No payment was charged. Your free first lesson has been restored: enter the code FREE when you book again.'
              : 'No payment was charged. Because this was cancelled less than 24 hours before the lesson, your free first lesson counts as used.')
          : refundPercent === 0
          ? 'Per our cancellation policy, no refund is issued for cancellations within 12 hours of the lesson.'
          : `${refundPercent === 100 ? 'A full refund' : 'A 50% refund'}${refundAmountStr ? ` of ${refundAmountStr}` : ''} has been issued to your original payment method and should appear within 5–10 business days.`;
        await resend.emails.send({
          from: 'Lingua Bud <notifications@linguabud.com>',
          to: student.email,
          subject: 'Your lesson has been cancelled',
          html: `
            <!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
            <body style="margin:0;padding:0;font-family:Arial,sans-serif;background-color:#f4f4f4;">
              <table role="presentation" style="width:100%;border-collapse:collapse;">
                <tr><td align="center" style="padding:40px 0;">
                  <table role="presentation" style="width:600px;border-collapse:collapse;background-color:#ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
                    ${emailHeader}
                    <tr><td style="padding:40px;">
                      <h2 style="margin:0 0 16px;color:#333;font-size:22px;">Lesson Cancellation Confirmed</h2>
                      <p style="margin:0 0 20px;color:#666;font-size:16px;line-height:1.6;">
                        Hi ${student.name || 'there'},<br><br>
                        Your lesson has been successfully cancelled.
                      </p>
                      <div style="background:#f8f9fa;border-left:4px solid #20bcba;border-radius:6px;padding:20px;margin:0 0 24px;">
                        <p style="margin:0 0 8px;color:#333;font-size:15px;"><strong>Date:</strong> ${formattedDate}</p>
                        <p style="margin:0;color:#333;font-size:15px;"><strong>Time:</strong> ${formattedTime}</p>
                      </div>
                      <p style="margin:0 0 28px;color:#666;font-size:15px;line-height:1.6;">${refundNote}</p>
                      <p style="margin:0 0 28px;text-align:center;">
                        <a href="https://linguabud.com/instructors" style="display:inline-block;padding:13px 32px;background-color:#20bcba;color:#fff;text-decoration:none;border-radius:4px;font-size:15px;font-weight:bold;">
                          Find Another Instructor
                        </a>
                      </p>
                    </td></tr>
                    ${emailFooter}
                  </table>
                </td></tr>
              </table>
            </body></html>
          `,
          text: `Hi ${student.name || 'there'},\n\nYour lesson has been cancelled.\n\nDate: ${formattedDate}\nTime: ${formattedTime}\n\n${refundNotePlain}\n\nFind another instructor: https://linguabud.com/instructors\n\n© 2026 Lingua Bud`
        });
      }
    } else {
      // Notify student that instructor cancelled — always full refund (reuse already-fetched profile)
      if (studentProfileSnap.exists && studentProfileSnap.data().email) {
        const student = studentProfileSnap.data();
        const instructorSnap = await admin.firestore().collection('instructors').doc(booking.instructorId).get();
        const instructorName = instructorSnap.exists ? (instructorSnap.data().name || 'Your instructor') : 'Your instructor';
        const refundNote = isFreeBooking
          ? `No payment was charged. Your <strong>free first lesson has been restored</strong>: enter the code FREE when you book again.`
          : stripeRefundId
          ? `A <strong>full refund${refundAmountStr ? ` of ${refundAmountStr}` : ''}</strong> has been issued to your original payment method and should appear within 5–10 business days.`
          : booking.paymentStatus === 'paid'
            ? `A full refund will be processed to your original payment method within 5–10 business days.`
            : `No payment was charged for this lesson.`;
        const refundNotePlain = isFreeBooking
          ? 'No payment was charged. Your free first lesson has been restored: enter the code FREE when you book again.'
          : stripeRefundId
          ? `A full refund${refundAmountStr ? ` of ${refundAmountStr}` : ''} has been issued to your original payment method and should appear within 5–10 business days.`
          : booking.paymentStatus === 'paid'
            ? `A full refund will be processed to your original payment method within 5–10 business days.`
            : `No payment was charged for this lesson.`;
        await resend.emails.send({
          from: 'Lingua Bud <notifications@linguabud.com>',
          to: student.email,
          subject: `Your lesson with ${instructorName} has been cancelled`,
          html: `
            <!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
            <body style="margin:0;padding:0;font-family:Arial,sans-serif;background-color:#f4f4f4;">
              <table role="presentation" style="width:100%;border-collapse:collapse;">
                <tr><td align="center" style="padding:40px 0;">
                  <table role="presentation" style="width:600px;border-collapse:collapse;background-color:#ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
                    ${emailHeader}
                    <tr><td style="padding:40px;">
                      <h2 style="margin:0 0 16px;color:#333;font-size:22px;">Lesson Cancellation Notice</h2>
                      <p style="margin:0 0 20px;color:#666;font-size:16px;line-height:1.6;">
                        Hi ${student.name || 'there'},<br><br>
                        We're sorry to let you know that <strong>${instructorName}</strong> has cancelled your upcoming lesson.
                      </p>
                      <div style="background:#f8f9fa;border-left:4px solid #20bcba;border-radius:6px;padding:20px;margin:0 0 24px;">
                        <p style="margin:0 0 8px;color:#333;font-size:15px;"><strong>Instructor:</strong> ${instructorName}</p>
                        <p style="margin:0 0 8px;color:#333;font-size:15px;"><strong>Date:</strong> ${formattedDate}</p>
                        <p style="margin:0;color:#333;font-size:15px;"><strong>Time:</strong> ${formattedTime}</p>
                      </div>
                      <p style="margin:0 0 28px;color:#666;font-size:15px;line-height:1.6;">${refundNote}</p>
                      <p style="margin:0 0 28px;color:#666;font-size:15px;line-height:1.6;">
                        We apologize for the inconvenience. Please browse our other available instructors to rebook your lesson.
                      </p>
                      <p style="margin:0 0 28px;text-align:center;">
                        <a href="https://linguabud.com/instructors" style="display:inline-block;padding:13px 32px;background-color:#20bcba;color:#fff;text-decoration:none;border-radius:4px;font-size:15px;font-weight:bold;">
                          Find Another Instructor
                        </a>
                      </p>
                    </td></tr>
                    ${emailFooter}
                  </table>
                </td></tr>
              </table>
            </body></html>
          `,
          text: `Hi ${student.name || 'there'},\n\n${instructorName} has cancelled your upcoming lesson.\n\nDate: ${formattedDate}\nTime: ${formattedTime}\n\n${refundNotePlain}\n\nFind another instructor: https://linguabud.com/instructors\n\n© 2026 Lingua Bud`
        });
        console.log('Cancellation email sent to student:', student.email);
      }
    }
  } catch (emailErr) {
    console.error('Error sending cancellation email:', emailErr);
    // Don't fail the cancellation if email fails
  }

  return { success: true, cancelledBy, refundPercent, refundLabel, refundAmountCents };
});

/**
 * Submits a student review for a completed lesson.
 * Atomically writes the review and updates instructor averageRating + reviewCount.
 */
const REVIEW_YES_NO_FIELDS = ['lessonStructure', 'clarity', 'engagement', 'progress', 'wouldRecommend'];

/**
 * The student's most recent finished, non-cancelled lesson with this
 * instructor that hasn't been reviewed yet (the post-call rating popup
 * knows the instructor but not the booking). Null if there isn't one.
 */
async function findReviewableBookingId(studentId, instructorId) {
  const db = admin.firestore();
  const snap = await db.collection('bookings')
    .where('studentId', '==', studentId)
    .where('instructorId', '==', instructorId)
    .get();
  const cutoff = Date.now() - 55 * 60 * 1000;
  const candidates = snap.docs
    .filter(d => d.data().status !== 'cancelled' && d.data().dateTime?.toDate?.().getTime() <= cutoff)
    .sort((a, b) => b.data().dateTime.toMillis() - a.data().dateTime.toMillis());
  for (const d of candidates) {
    const reviewed = await db.collection('reviews').where('bookingId', '==', d.id).limit(1).get();
    if (reviewed.empty) return d.id;
  }
  return null;
}

exports.submitReview = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');

  const { rating, review, instructorId } = request.data;
  if (!rating || !Number.isInteger(rating) || rating < 1 || rating > 5)
    throw new HttpsError('invalid-argument', 'Rating must be an integer 1–5');
  if (review !== undefined && review !== null && (typeof review !== 'string' || review.length > 2000))
    throw new HttpsError('invalid-argument', 'Review must be under 2000 characters');
  const answers = {};
  for (const f of REVIEW_YES_NO_FIELDS) {
    const v = request.data[f];
    if (v !== undefined && v !== null && typeof v !== 'boolean') throw new HttpsError('invalid-argument', `${f} must be true/false`);
    if (typeof v === 'boolean') answers[f] = v;
  }

  const studentId = request.auth.uid;

  // Reviews must be tied to a real lesson: either the booking the student
  // picked on the Bookings page, or their latest finished lesson with this
  // instructor (post-call popup). Clients can no longer write reviews directly.
  let bookingId = request.data.bookingId;
  if (!bookingId && typeof instructorId === 'string' && instructorId) {
    bookingId = await findReviewableBookingId(studentId, instructorId);
    if (!bookingId) throw new HttpsError('failed-precondition', 'You can review this lesson from your Bookings page once it has finished.');
  }
  if (!bookingId) throw new HttpsError('invalid-argument', 'bookingId is required');

  // Verify booking exists and belongs to this student
  const bookingRef = admin.firestore().collection('bookings').doc(bookingId);
  const bookingSnap = await bookingRef.get();
  if (!bookingSnap.exists) throw new HttpsError('not-found', 'Booking not found');
  const booking = bookingSnap.data();
  if (booking.studentId !== studentId) throw new HttpsError('permission-denied', 'Not your booking');
  if (booking.status === 'cancelled') throw new HttpsError('failed-precondition', 'This lesson was cancelled');

  // Verify lesson has ended (lesson start + 55 min)
  const lessonTime = booking.dateTime.toDate();
  if (new Date() < new Date(lessonTime.getTime() + 55 * 60 * 1000))
    throw new HttpsError('failed-precondition', 'Lesson has not ended yet');

  // Prevent duplicate reviews
  const existing = await admin.firestore().collection('reviews')
    .where('bookingId', '==', bookingId).limit(1).get();
  if (!existing.empty) throw new HttpsError('already-exists', 'You have already reviewed this lesson');

  // Get student's display name
  const studentSnap = await admin.firestore().collection('users').doc(studentId).get();
  const studentName = studentSnap.exists ? (studentSnap.data().name || 'Student') : 'Student';

  // Atomic transaction: write review + update instructor averageRating & reviewCount
  const instructorRef = admin.firestore().collection('instructors').doc(booking.instructorId);
  await admin.firestore().runTransaction(async (tx) => {
    const instSnap = await tx.get(instructorRef);
    if (!instSnap.exists) throw new HttpsError('not-found', 'Instructor profile not found');
    const inst = instSnap.data();
    const count = inst.reviewCount || 0;
    const avg = inst.averageRating || 0;
    const newCount = count + 1;
    const newAvg = Math.round(((avg * count) + rating) / newCount * 10) / 10;

    tx.set(admin.firestore().collection('reviews').doc(), {
      bookingId,
      instructorId: booking.instructorId,
      studentId,
      studentName,
      rating,
      review: (review || '').trim(),
      ...answers,
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    tx.set(instructorRef, { averageRating: newAvg, reviewCount: newCount }, { merge: true });
  });

  return { success: true };
});

// ── Stripe Config & Webhooks ────────────────────────────────────────────────

/**
 * Returns the Stripe publishable key to the frontend.
 * Keeps the key out of HTML source; switching test↔live is a single .env change.
 */
exports.getStripeConfig = onCall(async (_request) => {
  const publishableKey = process.env.STRIPE_PUBLISHABLE_KEY;
  if (!publishableKey) {
    throw new HttpsError('internal', 'Stripe publishable key not configured');
  }
  // `mode` lets the frontend detect test→live transitions without extra calls
  const mode = process.env.STRIPE_SECRET_KEY?.startsWith('sk_live_') ? 'live' : 'test';
  return { publishableKey, mode };
});

/**
 * Sends the payment setup reminder email to all approved instructors who have
 * not yet connected a payment method (neither Stripe nor Wise).
 * Admin-only callable.
 */
exports.notifyApprovedInstructorsStripe = onCall(async (request) => {
  await assertAdmin(request);

  const db = admin.firestore();
  const resend = new Resend(process.env.RESEND_API_KEY);

  // Find all approved instructors without any connected payment method
  const snap = await db.collection('instructors')
    .where('status', '==', 'approved')
    .get();

  const targets = snap.docs.filter(d => {
    const data = d.data();
    const hasStripe = data.chargesEnabled === true && data.payoutsEnabled === true;
    const hasWise   = data.payoutMethod === 'wise' && data.wiseEmail;
    return !hasStripe && !hasWise && data.email;
  });

  if (targets.length === 0) {
    return { sent: 0, message: 'All approved instructors have completed Stripe onboarding.' };
  }

  let sent = 0;
  const errors = [];

  for (const d of targets) {
    const data = d.data();
    const firstName = (data.name || 'Instructor').split(' ')[0];

    try {
      await resend.emails.send({
        from: 'Ian at Lingua Bud <ian@linguabud.com>',
        to: data.email,
        subject: 'Action Required: Start Receiving Students on Lingua Bud',
        html: `
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="utf-8">
              <meta name="viewport" content="width=device-width, initial-scale=1.0">
            </head>
            <body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f7f6;">
              <table role="presentation" style="width:100%;border-collapse:collapse;">
                <tr>
                  <td align="center" style="padding:40px 0;">
                    <table role="presentation" style="width:600px;border-collapse:collapse;background:#ffffff;box-shadow:0 2px 8px rgba(0,0,0,0.1);border-radius:8px;overflow:hidden;">
                      <!-- Header -->
                      <tr>
                        <td style="padding:32px;text-align:center;background:#20bcba;">
                          <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:48px;margin-bottom:12px;" />
                          <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700;">Action Required: Connect a Payment Method</h1>
                        </td>
                      </tr>
                      <!-- Body -->
                      <tr>
                        <td style="padding:36px 40px;">
                          <p style="font-size:16px;color:#333;margin-top:0;">Hi ${firstName},</p>
                          <p style="font-size:15px;color:#444;line-height:1.7;">
                            You're officially approved as an instructor on Lingua Bud — welcome aboard!
                          </p>
                          <p style="font-size:15px;color:#444;line-height:1.7;">
                            To begin receiving students and getting paid for your lessons, you need to connect a payment method from your Dashboard. We support two options:
                          </p>
                          <!-- Option A: Stripe -->
                          <div style="background:#f0fffe;border-left:4px solid #20bcba;border-radius:4px;padding:16px 20px;margin:20px 0;">
                            <p style="margin:0 0 6px;font-size:15px;color:#113448;font-weight:bold;">Option A — Stripe Connect</p>
                            <p style="margin:0;font-size:14px;color:#444;line-height:1.6;">
                              Connect your Stripe account directly from your Dashboard. Payouts go straight to your linked bank account on Stripe's standard schedule. Best for instructors in the US, UK, EU, Canada, and Australia.
                            </p>
                            <ol style="margin:10px 0 0;padding-left:18px;color:#444;font-size:14px;line-height:1.8;">
                              <li>Log into your <a href="https://linguabud.com/dashboard" style="color:#20bcba;">Dashboard</a></li>
                              <li>Click <strong>"Connect with Stripe"</strong></li>
                              <li>Follow the quick setup steps (~2–3 minutes)</li>
                            </ol>
                          </div>
                          <!-- Option B: Wise -->
                          <div style="background:#f0fffe;border-left:4px solid #20bcba;border-radius:4px;padding:16px 20px;margin:20px 0;">
                            <p style="margin:0 0 6px;font-size:15px;color:#113448;font-weight:bold;">Option B — Wise</p>
                            <p style="margin:0;font-size:14px;color:#444;line-height:1.6;">
                              If Stripe is not available in your country, you can receive payouts via <strong>Wise</strong>. Simply enter your Wise email address in your Dashboard settings. Lingua Bud will batch your earnings and send a single weekly transfer every Sunday.
                            </p>
                            <ol style="margin:10px 0 0;padding-left:18px;color:#444;font-size:14px;line-height:1.8;">
                              <li>Log into your <a href="https://linguabud.com/dashboard" style="color:#20bcba;">Dashboard</a></li>
                              <li>Select <strong>"Use Wise instead"</strong> in the Payments section</li>
                              <li>Enter your Wise account email address</li>
                            </ol>
                          </div>
                          <div style="background:#fff3cd;border:1px solid #ffc107;border-radius:6px;padding:14px 18px;margin:20px 0;">
                            <p style="margin:0;font-size:14px;color:#664d03;line-height:1.6;">
                              <strong>Important:</strong> Your profile will not be fully active, and students will not be able to book lessons with you until at least one payment method is connected.
                            </p>
                          </div>
                          <p style="margin:30px 0 20px 0;">
                            <a href="https://linguabud.com/dashboard"
                               style="display:inline-block;padding:14px 32px;background:#20bcba;color:#ffffff;text-decoration:none;border-radius:4px;font-size:16px;font-weight:bold;">
                              Go to My Dashboard
                            </a>
                          </p>
                          <p style="font-size:14px;color:#666;line-height:1.6;">
                            If you run into any issues, feel free to reply to this email and I'll personally help you get set up.
                          </p>
                          <p style="font-size:15px;color:#333;margin-top:32px;">
                            Looking forward to seeing you start teaching!<br><br>
                            Best,<br>
                            <strong>Ian</strong><br>
                            Founder, Lingua Bud
                          </p>
                        </td>
                      </tr>
                      <!-- Footer -->
                      <tr>
                        <td style="padding:24px 40px;background:#f8f9fa;border-top:1px solid #e9ecef;text-align:center;">
                          <p style="margin:0;color:#999;font-size:12px;">© 2026 Lingua Bud. Connect with language partners worldwide.</p>
                        </td>
                      </tr>
                    </table>
                  </td>
                </tr>
              </table>
            </body>
          </html>
        `,
        text: `
Hi ${firstName},

You're officially approved as an instructor on Lingua Bud — welcome aboard!

To begin receiving students and getting paid for your lessons, you need to connect a payment method from your Dashboard. We support two options:

OPTION A — Stripe Connect
Connect your Stripe account directly from your Dashboard. Payouts go straight to your linked bank account on Stripe's standard schedule. Best for instructors in the US, UK, EU, Canada, and Australia.
1. Log into your Dashboard: https://linguabud.com/dashboard
2. Click "Connect with Stripe"
3. Follow the quick setup steps (~2–3 minutes)

OPTION B — Wise
If Stripe is not available in your country, you can receive payouts via Wise. Simply enter your Wise email address in your Dashboard settings. Lingua Bud will batch your earnings and send a single weekly transfer every Sunday.
1. Log into your Dashboard: https://linguabud.com/dashboard
2. Select "Use Wise instead" in the Payments section
3. Enter your Wise account email address

Important: Your profile will not be fully active, and students will not be able to book lessons with you until at least one payment method is connected.

If you run into any issues, feel free to reply to this email and I'll personally help you get set up.

Looking forward to seeing you start teaching!

Best,
Ian
Founder, Lingua Bud
        `.trim()
      });
      sent++;
    } catch (err) {
      console.error(`Failed to send onboarding email to ${data.email}:`, err.message);
      errors.push({ email: data.email, error: err.message });
    }
  }

  return { sent, total: targets.length, errors };
});

/**
 * Stripe webhook endpoint — receives events from Stripe and keeps Firestore in sync.
 *
 * Register this URL in Stripe Dashboard → Developers → Webhooks:
 *   https://us-central1-<YOUR_PROJECT_ID>.cloudfunctions.net/stripeWebhook
 *
 * Two Stripe webhook destinations point to this same URL:
 *   Destination 1 — "Your Account"            → STRIPE_WEBHOOK_SECRET
 *     events: payment_intent.succeeded, payment_intent.payment_failed, charge.refunded
 *   Destination 2 — "Connected and v2 Accounts" → STRIPE_CONNECT_WEBHOOK_SECRET
 *     events: account.updated
 *
 * Register at: Stripe Dashboard → Developers → Webhooks → Add Destination
 * URL: https://us-central1-<YOUR_PROJECT_ID>.cloudfunctions.net/stripeWebhook
 */
exports.stripeWebhook = onRequest({ cors: false }, async (req, res) => {
  if (req.method !== 'POST') {
    res.status(405).send('Method Not Allowed');
    return;
  }

  const sig = req.headers['stripe-signature'];
  const stripe = getStripe();

  // Try each configured secret in turn — the one that matches will verify cleanly.
  // This handles both the "Your Account" destination and the "Connected accounts"
  // destination, which Stripe signs with different secrets.
  const secrets = [
    process.env.STRIPE_WEBHOOK_SECRET,
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET
  ].filter(Boolean);

  if (secrets.length === 0) {
    console.error('No Stripe webhook secrets configured (STRIPE_WEBHOOK_SECRET / STRIPE_CONNECT_WEBHOOK_SECRET)');
    res.status(500).send('Webhook secrets not configured');
    return;
  }

  let event;
  for (const secret of secrets) {
    try {
      event = stripe.webhooks.constructEvent(req.rawBody, sig, secret);
      break; // verified — stop trying
    } catch (_) {
      // wrong secret for this delivery — try the next one
    }
  }

  if (!event) {
    console.error('Stripe webhook signature verification failed for all configured secrets');
    res.status(400).send('Webhook signature verification failed');
    return;
  }

  const db = admin.firestore();

  try {
    switch (event.type) {

      // ── Payment confirmed server-side ────────────────────────────────────
      case 'payment_intent.succeeded': {
        const pi = event.data.object;
        console.log(`payment_intent.succeeded: ${pi.id}`);
        const bookingsSnap = await db.collection('bookings')
          .where('paymentIntentId', '==', pi.id)
          .limit(1)
          .get();
        if (!bookingsSnap.empty) {
          await bookingsSnap.docs[0].ref.update({
            paymentStatus: 'paid',
            webhookConfirmedAt: admin.firestore.FieldValue.serverTimestamp()
          });
          console.log(`Booking ${bookingsSnap.docs[0].id} confirmed via webhook`);
        } else {
          // Redirect-based payment: booking not yet created client-side.
          // Metadata holds instructorId + studentId for manual recovery if needed.
          console.warn(`No booking found for paymentIntentId ${pi.id}. Metadata:`, pi.metadata);
          // Usually the browser saves it a moment later; if not, the lesson is
          // booked by recoverMissingBookings (bookingRecovery.js).
          try { await noteMissingBooking(pi); } catch (e) { console.error('[BookingRecovery] could not note missing booking:', e.message); }
        }

        // ── Mark referral as credited when the associated payment succeeds ──
        if (pi.metadata.referralCreditApplied === 'true' && pi.metadata.referralDocId) {
          try {
            const referralRef = db.collection('referrals').doc(pi.metadata.referralDocId);
            const bookingId   = bookingsSnap.empty ? null : bookingsSnap.docs[0].id;
            await db.runTransaction(async (tx) => {
              const snap = await tx.get(referralRef);
              if (!snap.exists) return;
              const currentStatus = snap.data().status;
              // Accept 'locked' (normal path) or 'pending' (unlocked after a failed
              // retry, then the same PI succeeded on re-attempt). Never double-credit.
              if (currentStatus === 'credited') return;
              tx.update(referralRef, {
                status:                'credited',
                creditedAt:            admin.firestore.FieldValue.serverTimestamp(),
                creditUsedOnBookingId: bookingId
              });
            });
            console.log(`[Referral] Credited: referralId=${pi.metadata.referralDocId}`);
          } catch (refErr) {
            console.error('[Referral] Failed to mark referral credited:', refErr);
          }
        }
        break;
      }

      // ── Payment failed ───────────────────────────────────────────────────
      case 'payment_intent.payment_failed': {
        const pi = event.data.object;
        console.log(`payment_intent.payment_failed: ${pi.id}`);
        const bookingsSnap = await db.collection('bookings')
          .where('paymentIntentId', '==', pi.id)
          .limit(1)
          .get();
        if (!bookingsSnap.empty) {
          await bookingsSnap.docs[0].ref.update({
            paymentStatus: 'failed',
            webhookFailedAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }

        // ── Unlock referral so the student can try paying again ──────────
        if (pi.metadata.referralCreditApplied === 'true' && pi.metadata.referralDocId) {
          try {
            const referralRef = db.collection('referrals').doc(pi.metadata.referralDocId);
            await db.runTransaction(async (tx) => {
              const snap = await tx.get(referralRef);
              if (!snap.exists || snap.data().status !== 'locked') return;
              tx.update(referralRef, {
                status:               'pending',
                lockedAt:             null,
                lockedPaymentIntentId: null
              });
            });
            console.log(`[Referral] Unlocked after payment failure: referralId=${pi.metadata.referralDocId}`);
          } catch (refErr) {
            console.error('[Referral] Failed to unlock referral after payment failure:', refErr);
          }
        }
        break;
      }

      // ── Instructor Stripe account updated (onboarding progress) ──────────
      case 'account.updated': {
        const account = event.data.object;
        console.log(`account.updated: ${account.id}, charges_enabled=${account.charges_enabled}`);
        const instructorsSnap = await db.collection('instructors')
          .where('stripeAccountId', '==', account.id)
          .limit(1)
          .get();
        if (!instructorsSnap.empty) {
          await instructorsSnap.docs[0].ref.update({
            chargesEnabled:           account.charges_enabled === true,
            payoutsEnabled:           account.payouts_enabled === true,
            stripeOnboardingComplete: account.details_submitted === true,
            stripeDetailsSubmitted:   account.details_submitted === true,
            stripeAccountUpdatedAt:   admin.firestore.FieldValue.serverTimestamp()
          });
          console.log(`Instructor ${instructorsSnap.docs[0].id} Stripe status updated`);
        }
        break;
      }

      // ── Refund processed ─────────────────────────────────────────────────
      case 'charge.refunded': {
        const charge = event.data.object;
        const piId = charge.payment_intent;
        if (piId) {
          const bookingsSnap = await db.collection('bookings')
            .where('paymentIntentId', '==', piId)
            .limit(1)
            .get();
          if (!bookingsSnap.empty) {
            await bookingsSnap.docs[0].ref.update({
              paymentStatus: 'refunded',
              webhookRefundedAt: admin.firestore.FieldValue.serverTimestamp()
            });
          }
        }
        break;
      }

      default:
        console.log(`Unhandled Stripe event type: ${event.type}`);
    }

    // Append all events to an audit log for debugging and compliance
    await db.collection('stripeEvents').add({
      eventId:     event.id,
      type:        event.type,
      livemode:    event.livemode,
      processedAt: admin.firestore.FieldValue.serverTimestamp()
    });

  } catch (handlerErr) {
    // Return 200 anyway so Stripe does not retry indefinitely
    console.error(`Error handling Stripe event ${event.type}:`, handlerErr);
  }

  res.json({ received: true });
});

// ── Earnings Tracking ───────────────────────────────────────────────────────

const STUDENT_FEE_CENTS = 100; // $1 flat fee stored in booking.amount

/**
 * Confirms a booking's payment with Stripe rather than trusting the booking
 * doc, which the student's own browser writes (and so could fake: any
 * paymentStatus, amount or someone else's paymentIntentId). Returns the
 * PaymentIntent only if it succeeded and createPaymentIntent made it for this
 * exact student + instructor; otherwise null.
 */
async function getVerifiedPaymentIntent(booking) {
  if (!booking || typeof booking.paymentIntentId !== 'string' || !booking.paymentIntentId) return null;
  try {
    const pi = await getStripe().paymentIntents.retrieve(booking.paymentIntentId);
    const meta = pi.metadata || {};
    if (pi.status !== 'succeeded') return null;
    if (meta.studentId !== booking.studentId || meta.instructorId !== booking.instructorId) return null;
    return pi;
  } catch (err) {
    console.error(`[Payment] Could not verify ${booking.paymentIntentId}:`, err.message);
    return null;
  }
}

/**
 * Why a pending Wise earning must not be paid out yet, or null if it's fine.
 * Re-checks the booking's payment with Stripe at payout time, which also
 * covers earnings created before createEarningsRecord verified payments.
 */
async function unpayableEarningReason(db, earning, seenPaymentIntents) {
  // Free first lessons (code FREE) have no student payment: checked against
  // the booking + promo claim instead (freeLesson.js).
  if (earning.freeLesson === true) return freeLesson.unpayableFreeEarningReason(db, earning);
  if (!earning.bookingId) return 'no booking linked';
  const bookingSnap = await db.collection('bookings').doc(earning.bookingId).get();
  if (!bookingSnap.exists) return 'booking not found';
  const booking = bookingSnap.data();
  if (booking.instructorId !== earning.instructorId) return 'booking is for a different instructor';

  // Pay only for lessons that are over (2026-11-19): the weekly run used to
  // pay for lessons still days away, so a later cancellation refunded the
  // student from the platform's pocket after the instructor was already paid.
  // Applies to late-cancel compensation too (paid after the slot passes).
  const lessonStart = booking.dateTime && booking.dateTime.toDate ? booking.dateTime.toDate() : null;
  if (!lessonStart) return 'booking has no lesson time';
  const lessonEndMs = lessonStart.getTime() + (booking.durationMinutes || 60) * 60000;
  if (lessonEndMs > Date.now()) return 'lesson has not happened yet';

  const pi = await getVerifiedPaymentIntent(booking);
  if (!pi) return 'payment could not be verified with Stripe';
  if (earning.paymentIntentId && earning.paymentIntentId !== pi.id) return 'payment does not match booking';
  if ((earning.instructorEarningsCents || 0) > pi.amount) return 'earnings exceed the amount paid';

  if (seenPaymentIntents.has(pi.id)) return 'payment already counted for another lesson';
  seenPaymentIntents.add(pi.id);
  const sharing = await db.collection('bookings').where('paymentIntentId', '==', pi.id).limit(2).get();
  if (sharing.size > 1) return 'payment is attached to more than one booking';
  return null;
}

/**
 * Firestore trigger: creates an earnings record whenever a booking is confirmed.
 * For Stripe instructors → payoutStatus = 'paid' (funds go automatically via Connect).
 * For Wise instructors  → payoutStatus = 'pending' (admin pays manually).
 */
/**
 * Keeps bookedSlots/{bookingId} = { instructorId, dateTime, durationMinutes }
 * in step with confirmed bookings. Booking pages read this public, minimal
 * mirror to grey out taken slots, so the bookings themselves (student names,
 * payments) only need to be readable by the two people involved.
 */
exports.syncBookedSlot = onDocumentWritten('bookings/{bookingId}', async (event) => {
  const after = event.data?.after?.exists ? event.data.after.data() : null;
  const slotRef = admin.firestore().collection('bookedSlots').doc(event.params.bookingId);
  if (!after || after.status !== 'confirmed' || !after.instructorId || !after.dateTime) {
    await slotRef.delete();
    return null;
  }
  await slotRef.set({
    instructorId:    after.instructorId,
    dateTime:        after.dateTime,
    durationMinutes: after.durationMinutes || 60,
    status:          'confirmed'
  });
  return null;
});

exports.createEarningsRecord = onDocumentCreated('bookings/{bookingId}', async (event) => {
  try {
    const booking = event.data.data();
    const bookingId = event.params.bookingId;

    if (booking.paymentStatus !== 'paid') return null;

    const db = admin.firestore();

    // The booking doc comes from the student's browser, so check the payment
    // with Stripe and take every amount from the PaymentIntent (written by
    // createPaymentIntent), never from the booking.
    const pi = await getVerifiedPaymentIntent(booking);
    if (!pi) {
      console.warn(`[Earnings] Booking ${bookingId}: payment not verified with Stripe — no earnings recorded`);
      return null;
    }
    const earlier = await db.collection('earnings').where('paymentIntentId', '==', pi.id).limit(1).get();
    if (!earlier.empty) {
      console.warn(`[Earnings] Booking ${bookingId}: ${pi.id} already has an earnings record — skipping`);
      return null;
    }

    const instructorSnap = await db.collection('instructors').doc(booking.instructorId).get();
    if (!instructorSnap.exists) return null;

    const instructor = instructorSnap.data();
    const meta = pi.metadata || {};
    const metaRate = Number(meta.commissionRate);
    const commissionRate = Number.isFinite(metaRate) && metaRate >= 0 && metaRate <= 1
      ? metaRate
      : DEFAULT_COMMISSION_RATE;
    const payoutMethod = meta.payoutMethod === 'wise' ? 'wise' : 'stripe';
    const wiseEmail    = meta.wiseEmail || instructor.wiseEmail || null;

    // pi.amount = lessonAmountCents + $1 student fee
    const metaLesson = Number(meta.lessonAmount);
    const lessonAmountCents = Number.isInteger(metaLesson) && metaLesson > 0 && metaLesson <= pi.amount
      ? metaLesson
      : pi.amount - STUDENT_FEE_CENTS;

    // Referral credit: instructor keeps 100% of the lesson amount; platform keeps only $1
    const referralCreditApplied  = meta.referralCreditApplied === 'true';
    const effectiveCommissionCents = referralCreditApplied
      ? 0
      : Math.round(lessonAmountCents * commissionRate);
    const platformFeeCents        = effectiveCommissionCents + STUDENT_FEE_CENTS;
    const instructorEarningsCents = lessonAmountCents - effectiveCommissionCents;

    const now = admin.firestore.FieldValue.serverTimestamp();

    // Stripe: paid immediately via Connect; Wise: pending manual payout
    const payoutStatus = payoutMethod === 'wise' ? 'pending' : 'paid';

    // Doc id per PaymentIntent: a second booking reusing the same payment
    // fails here instead of creating a second earnings record.
    await db.collection('earnings').doc(`pi_${pi.id}`).create({
      instructorId:           booking.instructorId,
      instructorName:         instructor.name || '',
      bookingId,
      paymentIntentId:        pi.id,
      studentId:              booking.studentId || '',
      lessonAmountCents,
      platformFeeCents,
      instructorEarningsCents,
      commissionRate:         referralCreditApplied ? 0 : commissionRate,
      referralCreditApplied,
      payoutMethod,
      payoutStatus,
      currency:               (pi.currency || 'USD').toUpperCase(),
      wiseEmail:              payoutMethod === 'wise' ? wiseEmail : null,
      createdAt:              now,
      paidAt:                 payoutMethod === 'wise' ? null : now
    });

    await db.collection('instructors').doc(booking.instructorId).set(
      { lessonsCount: admin.firestore.FieldValue.increment(1) },
      { merge: true }
    );

    return null;
  } catch (err) {
    console.error('createEarningsRecord error:', err);
    return null;
  }
});

/**
 * Marks all pending Wise earnings for an instructor as paid.
 * Admin-only callable. Called from the admin dashboard after the admin
 * has manually sent the payout via Wise.
 */
exports.markWisePayoutsPaid = onCall(async (request) => {
  await assertAdmin(request);

  const { instructorId, externalPaymentNote } = request.data;
  if (!instructorId) throw new HttpsError('invalid-argument', 'instructorId is required');

  const db  = admin.firestore();
  const now = admin.firestore.FieldValue.serverTimestamp();

  const snap = await db.collection('earnings')
    .where('instructorId', '==', instructorId)
    .where('payoutStatus', '==', 'pending')
    .get();

  if (snap.empty) return { count: 0 };

  const update = { payoutStatus: 'paid', paidAt: now };
  if (externalPaymentNote) update.externalPaymentNote = externalPaymentNote;

  const batch = db.batch();
  snap.docs.forEach(d => batch.update(d.ref, update));
  await batch.commit();

  return { count: snap.size };
});

// ── Wise API Automated Payouts ──────────────────────────────────────────────
//
// SETUP — add these two lines to functions/.env:
//
//   WISE_API_KEY=<your Wise API token>
//   WISE_PROFILE_ID=<your Wise profile ID (numeric)>
//
// How to get them:
//   1. Log in to wise.com → Settings → API tokens → Create a token
//      (enable "Full access" for transfers, or at minimum: Recipient Accounts,
//      Quotes, Transfers, Funding)
//   2. Your profile ID: Settings → API tokens → click any token → Profile ID
//      is shown at the top, e.g.  12345678
//
// LIVE API endpoint (no sandbox — real money):
//   https://api.wise.com

const WISE_API_BASE = 'https://api.wise.com';

function getWiseApiKey() {
  const key = process.env.WISE_API_KEY;
  if (!key) throw new Error('WISE_API_KEY is not set in functions/.env');
  return key;
}

function getWiseProfileId() {
  const id = process.env.WISE_PROFILE_ID;
  if (!id) throw new Error('WISE_PROFILE_ID is not set in functions/.env');
  return id;
}

/** Low-level Wise API request helper. Throws on non-2xx responses. */
async function wiseRequest(method, path, body) {
  const url  = `${WISE_API_BASE}${path}`;
  const opts = {
    method,
    headers: {
      'Authorization': `Bearer ${getWiseApiKey()}`,
      'Content-Type':  'application/json',
    },
    ...(body ? { body: JSON.stringify(body) } : {})
  };
  const res  = await fetch(url, opts);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) {
    throw new Error(`Wise ${method} ${path} → HTTP ${res.status}: ${text.substring(0, 400)}`);
  }
  return json;
}

/** Step 1 — Create an email-type recipient account on Wise. */
async function createWiseRecipient(profileId, instructorName, wiseEmail, currency) {
  return wiseRequest('POST', '/v1/accounts', {
    profile:           parseInt(profileId, 10),
    accountHolderName: instructorName || 'Instructor',
    currency:          currency.toUpperCase(),
    type:              'email',
    details:           { email: wiseEmail }
  });
}

/** Every payout is paid from the platform's USD balance (2026-11-19, Ian's
 *  choice): only one balance needs topping up. EUR/GBP instructors still
 *  receive exactly their amount; Wise converts and its fee comes out of the
 *  USD balance on top. */
const WISE_SOURCE_CURRENCY = 'USD';

/** Step 2 — Create a fixed-rate quote from the USD balance.
 *  targetAmount ensures the instructor receives exactly the promised amount
 *  in their currency; Wise fees (and conversion, for non-USD) are charged to
 *  the platform's USD balance on top of that. */
async function createWiseQuote(profileId, currency, amountDecimal) {
  return wiseRequest('POST', '/v1/quotes', {
    profile:      parseInt(profileId, 10),
    source:       WISE_SOURCE_CURRENCY,
    target:       currency.toUpperCase(),
    rateType:     'FIXED',
    targetAmount: amountDecimal,
    type:         'BALANCE_PAYOUT'
  });
}

/** Step 3 — Create a transfer tying the quote to the recipient. */
async function createWiseTransfer(targetAccountId, quoteUuid, customerTransactionId, reference) {
  return wiseRequest('POST', '/v1/transfers', {
    targetAccount:         targetAccountId,
    quoteUuid,
    customerTransactionId,
    // Wise only allows [a-zA-Z0-9- ] in the reference field
    details: { reference: (reference || 'Lingua Bud lesson payout').replace(/[^a-zA-Z0-9\- ]/g, '').substring(0, 140) }
  });
}

/** Step 4 — Fund the transfer from the platform's Wise balance.
 *  v1 payments endpoint was deprecated (HTTP 410); v3 is the current standard. */
async function fundWiseTransfer(transferId) {
  const profileId = getWiseProfileId();
  return wiseRequest('POST', `/v3/profiles/${profileId}/transfers/${transferId}/payments`, { type: 'BALANCE' });
}

/**
 * Core Wise payout processor.
 * - Queries all earnings where payoutMethod='wise' and payoutStatus='pending'
 * - Batches by instructor (one transfer per instructor per run)
 * - Creates recipient → quote → transfer → funds it
 * - Updates Firestore and writes an audit log to wise_payout_logs
 *
 * The $1 student platform fee is already deducted before earnings are stored;
 * instructorEarningsCents reflects the instructor's net amount after commission.
 *
 * Refund handling: cancelBooking sets payoutStatus='cancelled' (full refund) or
 * reduces instructorEarningsCents (partial refund) BEFORE this runs, so we
 * never pay out for cancelled lessons.
 */
/** Per currency, how much the payouts need vs. what the Wise balance holds.
 *  Returns only currencies that are short. If the balance can't be read, the
 *  run goes ahead as before (the funding step itself still guards). */
async function wiseBalanceShortfalls(profileId, groups) {
  const needed = {};
  for (const g of groups) {
    if (!g.wiseEmail || g.totalCents < 50) continue;
    needed[g.currency] = (needed[g.currency] || 0) + g.totalCents;
  }
  if (!Object.keys(needed).length) return {};
  let balances;
  try {
    balances = await wiseRequest('GET', `/v4/profiles/${profileId}/balances?types=STANDARD`);
  } catch (err) {
    console.warn('[Wise] Balance check failed, continuing without it:', err.message);
    return {};
  }
  const have = {};
  (Array.isArray(balances) ? balances : []).forEach(b => {
    if (b && b.currency && b.amount) have[b.currency.toUpperCase()] = Math.round(Number(b.amount.value) * 100);
  });
  // Everything is paid from USD: add up what each currency costs in USD.
  let usdCents = 0;
  for (const [cur, cents] of Object.entries(needed)) {
    if (cur === WISE_SOURCE_CURRENCY) { usdCents += cents; continue; }
    let rate;
    try {
      const rates = await wiseRequest('GET', `/v1/rates?source=${encodeURIComponent(cur)}&target=${WISE_SOURCE_CURRENCY}`);
      rate = Number(Array.isArray(rates) && rates[0] && rates[0].rate);
    } catch (err) {
      console.warn(`[Wise] Rate ${cur}->USD failed, continuing without the balance check:`, err.message);
      return {};
    }
    if (!(rate > 0)) return {};
    usdCents += Math.ceil(cents * rate * 1.02); // + margin for rate movement
  }
  // Wise's own fee comes out of the balance on top of each transfer (about
  // $0.55-0.65 per transfer, checked 2026-11-19): allow $1 per instructor + 1%.
  const transferCount = groups.filter(g => g.wiseEmail && g.totalCents >= 50).length;
  const neededWithFees = usdCents + transferCount * 100 + Math.ceil(usdCents * 0.01);
  const haveUsd = have[WISE_SOURCE_CURRENCY] || 0;
  return haveUsd < neededWithFees
    ? { [WISE_SOURCE_CURRENCY]: { neededCents: neededWithFees, haveCents: haveUsd } }
    : {};
}

async function sendWiseLowBalanceAlert(shortfalls) {
  try {
    const lines = Object.entries(shortfalls).map(([cur, x]) =>
      `${cur}: payouts need about ${(x.neededCents / 100).toFixed(2)}, Wise holds ${(x.haveCents / 100).toFixed(2)} — add at least ${((x.neededCents - x.haveCents) / 100).toFixed(2)}`);
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: 'Lingua Bud <notifications@linguabud.com>',
      to: 'ianjack1643@gmail.com',
      subject: 'Action needed: top up Wise so instructors can be paid',
      text: `This week's Wise payouts were NOT sent because the Wise balance is too low.\n\n${lines.join('\n')}\n\nNothing was marked failed: the earnings are still pending. After topping up Wise, open the Admin page and press "Run Wise Payouts Now" (or wait for next Sunday's run).\n\n— Lingua Bud payouts`,
    });
  } catch (err) {
    console.error('[Wise] Low-balance alert email failed:', err.message);
  }
}

async function processWisePayouts(db) {
  const profileId = getWiseProfileId();
  const now       = admin.firestore.FieldValue.serverTimestamp();
  const results   = { processed: 0, failed: 0, skipped: 0, details: [] };

  // Query pending Wise earnings
  const pendingSnap = await db.collection('earnings')
    .where('payoutMethod',  '==', 'wise')
    .where('payoutStatus', '==', 'pending')
    .get();

  if (pendingSnap.empty) {
    console.log('[Wise] No pending earnings — nothing to do');
    return results;
  }
  console.log(`[Wise] ${pendingSnap.size} pending earning(s) found`);

  // Only pay earnings whose booking payment checks out with Stripe. Anything
  // else stays pending and shows up in the run details for an admin to review.
  const payableDocs = [];
  const seenPaymentIntents = new Set();
  for (const docSnap of pendingSnap.docs) {
    const reason = await unpayableEarningReason(db, docSnap.data(), seenPaymentIntents);
    if (reason) {
      console.warn(`[Wise] Holding earning ${docSnap.id}: ${reason}`);
      results.skipped++;
      results.details.push({ instructorId: docSnap.data().instructorId, earningId: docSnap.id, status: 'held', reason });
    } else {
      payableDocs.push(docSnap);
    }
  }

  // Group by instructor
  const byInstructor = {};
  payableDocs.forEach(docSnap => {
    const e = docSnap.data();
    if (!byInstructor[e.instructorId]) {
      byInstructor[e.instructorId] = {
        instructorId:   e.instructorId,
        instructorName: e.instructorName || e.instructorId,
        wiseEmail:      e.wiseEmail || null,
        currency:       (e.currency || 'USD').toUpperCase(),
        docs:           [],
        totalCents:     0
      };
    }
    byInstructor[e.instructorId].docs.push(docSnap);
    byInstructor[e.instructorId].totalCents += (e.instructorEarningsCents || 0);
  });

  // Wise balance check (2026-11-19). Student payments land in Stripe and go
  // to the platform's bank, not Wise, so the Wise balance has to be topped up
  // by hand. If it can't cover a currency's payouts, send none in that
  // currency: they stay 'pending' for the next run (instead of 'failed', which
  // is never retried) and the admin gets an email with the amount to add.
  const shortfalls = await wiseBalanceShortfalls(profileId, Object.values(byInstructor));
  for (const cur of Object.keys(shortfalls)) {
    for (const group of Object.values(byInstructor)) {
      // All payouts come from the USD balance, so a USD shortfall holds all of them.
      if (cur !== WISE_SOURCE_CURRENCY && group.currency !== cur) continue;
      results.skipped++;
      results.details.push({ instructorId: group.instructorId, status: 'held', reason: `Wise ${cur} balance too low`, totalCents: group.totalCents });
      delete byInstructor[group.instructorId];
    }
  }
  if (Object.keys(shortfalls).length) {
    results.lowBalance = shortfalls; // shown on the Admin page after a manual run
    await sendWiseLowBalanceAlert(shortfalls);
  }

  for (const group of Object.values(byInstructor)) {
    const { instructorId, instructorName, wiseEmail, currency, docs, totalCents } = group;
    const earningIds = docs.map(d => d.id);

    // Guard: must have an email and a non-trivial amount
    if (!wiseEmail) {
      console.warn(`[Wise] ${instructorId} — no wiseEmail, skipping`);
      results.skipped++;
      results.details.push({ instructorId, status: 'skipped', reason: 'missing wiseEmail' });
      continue;
    }
    if (totalCents < 50) {
      console.warn(`[Wise] ${instructorId} — ${totalCents} cents below minimum, skipping`);
      results.skipped++;
      results.details.push({ instructorId, status: 'skipped', reason: 'below $0.50 minimum', totalCents });
      continue;
    }

    // Guard: instructors who can't receive Wise (e.g. Ecuador) are paid manually
    // (PayPal) by an admin, then settled via Mark as Paid — leave them pending.
    // A failed lookup falls through to the normal Wise payout.
    let manualPayout = null;
    try {
      const instructorDoc = await db.collection('instructors').doc(instructorId).get();
      manualPayout = instructorDoc.exists ? (instructorDoc.data().manualPayout || null) : null;
    } catch (err) {
      console.warn(`[Wise] ${instructorId} — manualPayout lookup failed, paying normally:`, err.message);
    }
    if (manualPayout) {
      console.log(`[Wise] ${instructorId} — manualPayout=${manualPayout}, skipping`);
      results.skipped++;
      results.details.push({ instructorId, status: 'skipped', reason: `manual payout (${manualPayout})` });
      continue;
    }

    const amountDecimal         = totalCents / 100;
    // Wise requires customerTransactionId to be a valid UUID v4
    const customerTransactionId = randomUUID();

    let recipientId = null;
    let quoteId     = null;
    let transferId  = null;

    try {
      // 1. Recipient
      console.log(`[Wise] Creating recipient: ${instructorId} → ${wiseEmail}`);
      const recipient = await createWiseRecipient(profileId, instructorName, wiseEmail, currency);
      recipientId = recipient.id;

      // 2. Quote
      console.log(`[Wise] Quoting ${amountDecimal} ${currency}`);
      const quote = await createWiseQuote(profileId, currency, amountDecimal);
      quoteId = quote.uuid || String(quote.id);

      // 3. Transfer
      const lessonWord = docs.length === 1 ? 'lesson' : 'lessons';
      console.log(`[Wise] Creating transfer ${customerTransactionId}`);
      const transfer = await createWiseTransfer(
        recipientId,
        quoteId,
        customerTransactionId,
        `Lingua Bud earnings — ${docs.length} ${lessonWord}`
      );
      transferId = transfer.id;

      // 4. Fund
      console.log(`[Wise] Funding transfer ${transferId}`);
      const payment = await fundWiseTransfer(transferId);
      console.log(`[Wise] Transfer ${transferId} funded — Wise status: ${payment.status}`);

      // 5. Mark earnings paid
      const successBatch = db.batch();
      docs.forEach(docSnap => {
        successBatch.update(docSnap.ref, {
          payoutStatus:      'paid',
          paidAt:            now,
          wiseTransferId:    transferId,
          wiseRecipientId:   recipientId,
          wiseQuoteId:       quoteId,
          wiseCustomerTxnId: customerTransactionId,
          wisePaymentStatus: payment.status || null,
          payoutProcessedAt: now
        });
      });
      await successBatch.commit();

      // 6. Audit log
      await db.collection('wise_payout_logs').add({
        instructorId,
        instructorName,
        wiseEmail,
        currency,
        amountCents:       totalCents,
        amountDecimal,
        lessonCount:       docs.length,
        earningIds,
        wiseTransferId:    transferId,
        wiseRecipientId:   recipientId,
        wiseQuoteId:       quoteId,
        wiseCustomerTxnId: customerTransactionId,
        wisePaymentStatus: payment.status || null,
        status:            'success',
        createdAt:         now
      });

      console.log(`[Wise] ✅ ${instructorId} — ${amountDecimal} ${currency} — transfer ${transferId}`);
      results.processed++;
      results.details.push({ instructorId, status: 'success', wiseTransferId: transferId, amountCents: totalCents });

    } catch (err) {
      console.error(`[Wise] ❌ ${instructorId}:`, err.message);

      // Mark earnings failed (don't retry automatically)
      const failBatch = db.batch();
      docs.forEach(docSnap => {
        failBatch.update(docSnap.ref, {
          payoutStatus:    'failed',
          payoutError:     err.message.substring(0, 500),
          payoutFailedAt:  now,
          ...(recipientId && { wiseRecipientId: recipientId }),
          ...(quoteId     && { wiseQuoteId:     quoteId }),
          ...(transferId  && { wiseTransferId:  transferId })
        });
      });
      await failBatch.commit();

      // Audit log (failure)
      await db.collection('wise_payout_logs').add({
        instructorId,
        instructorName,
        wiseEmail:    wiseEmail || null,
        currency,
        amountCents:  totalCents,
        lessonCount:  docs.length,
        earningIds,
        status:       'failed',
        error:        err.message.substring(0, 500),
        ...(recipientId && { wiseRecipientId: recipientId }),
        ...(quoteId     && { wiseQuoteId:     quoteId }),
        ...(transferId  && { wiseTransferId:  transferId }),
        createdAt:    now
      });

      results.failed++;
      results.details.push({ instructorId, status: 'failed', error: err.message });
    }
  }

  return results;
}

/**
 * Scheduled Cloud Function — runs every Sunday at 00:00 UTC.
 * Batches all pending Wise earnings and sends one transfer per instructor.
 */
exports.runWeeklyWisePayouts = onSchedule('0 0 * * 0', async () => {
  console.log('[Wise] runWeeklyWisePayouts: weekly run starting');
  const db = admin.firestore();
  try {
    const results = await processWisePayouts(db);
    console.log('[Wise] runWeeklyWisePayouts complete:', JSON.stringify(results));
  } catch (err) {
    console.error('[Wise] runWeeklyWisePayouts fatal error:', err.message);
  }
});

/**
 * Admin callable — manually trigger Wise payouts from the admin panel.
 * Returns the same summary object as the scheduled run.
 */
exports.runWisePayouts = onCall(async (request) => {
  await assertAdmin(request);
  console.log('[Wise] runWisePayouts: admin-triggered run');
  const db = admin.firestore();
  try {
    const results = await processWisePayouts(db);
    return results;
  } catch (err) {
    console.error('[Wise] runWisePayouts error:', err.message);
    throw new HttpsError('internal', `Wise payout run failed: ${err.message}`);
  }
});

// ── Daily Practice Reminder ──────────────────────────────────────────────────

/**
 * Sends a "time to practice" push to every user opted into daily reminders.
 * Single fixed send time for all users (no per-user timezone handling —
 * see docs/PWA_PRD.md §13, flagged as a known v1 limitation).
 */
async function processDailyReminders(db) {
  const results = { processed: 0, skipped: 0, failed: 0, details: [] };
  const snap = await db.collection('users').where('dailyReminderEnabled', '==', true).get();

  for (const docSnap of snap.docs) {
    const uid = docSnap.id;
    try {
      if (!PWA_QUIZ_NOTIFICATION_ALLOWLIST.has(uid)) {
        results.skipped++;
        results.details.push({ uid, status: 'skipped', reason: 'not_in_pwa_pilot_allowlist' });
        continue;
      }

      // Points at the quiz (not notebook review) per Ian's 2026-09-04
      // direction. Note this is a separate, simpler mechanism from
      // quizSchedules/sendScheduledQuizNotifications (fixed 15:00 UTC for
      // everyone, no personalization/timezone-awareness, its own
      // dailyReminderEnabled toggle) — a user with both enabled could get two
      // similar-in-spirit pings on the same day. Left as-is rather than
      // deduping against the newer system, since that wasn't asked for and
      // risks silently suppressing a notification someone explicitly opted
      // into via this toggle.
      const result = await sendPushToUser(db, uid, {
        title: 'Time to practice!',
        body: 'Take a quick language quiz to keep your streak going.',
        url: '/vocab-quiz',
      });
      if (result.sent) results.processed++;
      else results.skipped++;
      results.details.push({ uid, ...result });
    } catch (err) {
      results.failed++;
      results.details.push({ uid, status: 'failed', error: err.message });
    }
  }

  return results;
}

/**
 * Scheduled Cloud Function — runs daily at 15:00 UTC.
 */
// Streak reminders (2026-11-18): runs hourly; each student gets at most one
// a day, around 7 pm their time, only if they haven't practised yet — see
// functions/streakReminders.js. (Was one fixed 15:00 UTC message for a
// small pilot allowlist.)
exports.sendDailyReminders = onSchedule('0 * * * *', async () => {
  console.log('[Push] sendDailyReminders: hourly streak-reminder run starting');
  const db = admin.firestore();
  try {
    const results = await processStreakReminders(db, (uid, data) => sendPushToUser(db, uid, data));
    console.log('[Push] sendDailyReminders complete:', JSON.stringify(results));
  } catch (err) {
    console.error('[Push] sendDailyReminders fatal error:', err.message);
  }
});

/**
 * Admin callable — manually trigger daily reminders (the Functions emulator
 * never fires onSchedule on a wall clock, so this is also how it gets tested
 * locally). Returns the same summary object as the scheduled run.
 */
exports.runDailyRemindersNow = onCall(async (request) => {
  await assertAdmin(request);
  console.log('[Push] runDailyRemindersNow: admin-triggered run');
  const db = admin.firestore();
  try {
    // Optional { dryRun: true, at: ISO time } to preview who would get what.
    const at = request.data && request.data.at ? new Date(request.data.at) : new Date();
    return await processStreakReminders(db, (uid, data) => sendPushToUser(db, uid, data), { now: at, dryRun: !!(request.data && request.data.dryRun) });
  } catch (err) {
    console.error('[Push] runDailyRemindersNow error:', err.message);
    throw new HttpsError('internal', `Daily reminder run failed: ${err.message}`);
  }
});

// ── Scheduled Personalized Quiz Notifications (Phase 4) ─────────────────────
//
// Design (agreed with Ian before building):
//  - Runs every 20 minutes (not once a day like sendDailyReminders above),
//    since each user has their own preferred local time via quizSchedules —
//    a single fixed UTC cron can't hit everyone's local time. Each tick,
//    every enabled schedule is checked against its owner's CURRENT local
//    time (via users/{uid}.timezone, already used elsewhere for lesson
//    display) and only fires when "now" falls inside that user's next
//    20-minute window after their preferredTime — a "digest tick" pattern.
//  - Quizzes are generated HERE, right before the notification is sent —
//    not far in advance (staleness/wasted-cost risk if never opened) and
//    not on-tap (adds latency at the exact moment a notification promised
//    something ready). generateAndStoreQuiz writes source:'scheduled'
//    quizzes/{id} docs the same way generatePersonalizedQuiz's on-demand
//    ones do; vocab-quiz.html's findReadyQuiz() picks these up instead of
//    generating a duplicate when the learner actually taps through.
//  - Multiple languages scheduled for the same day/user → ONE consolidated
//    notification listing all of them, not one push per language (agreed
//    UX reasoning: avoids notification spam, cheaper, still fully
//    actionable via the language picker already on vocab-quiz.html).
//  - lastSentDateKey (the user's own local YYYY-MM-DD) guards against
//    double-sends across overlapping ticks or a retried run.

function getLocalTimeParts(timezone) {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone || 'UTC',
      // hourCycle explicitly forced to 'h23' (strict 0-23) — and hour12 is
      // deliberately NOT set alongside it. When both are present, hour12
      // silently overrides hourCycle (a real Intl API footgun, confirmed by
      // testing directly), so hour12:false alone still let en-US's default
      // hourCycle report the hour right after midnight as "24" instead of
      // "0" — which silently broke the time-window match for anyone whose
      // preferred time fell near midnight in their own timezone (found via
      // a real production account tracing this exact symptom, 2026-09-04).
      hourCycle: 'h23', hour: '2-digit', minute: '2-digit', weekday: 'long',
      year: 'numeric', month: '2-digit', day: '2-digit',
    });
    const parts = fmt.formatToParts(new Date());
    const get = (type) => parts.find((p) => p.type === type)?.value;
    return {
      hour: parseInt(get('hour'), 10),
      minute: parseInt(get('minute'), 10),
      weekday: (get('weekday') || '').toLowerCase(),
      dateKey: `${get('year')}-${get('month')}-${get('day')}`,
    };
  } catch (e) {
    return null; // unknown/invalid IANA timezone string
  }
}

const QUIZ_SCHEDULE_TICK_MINUTES = 20;
const QUIZ_SCHEDULE_DAYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
const DEFAULT_QUIZ_SCHEDULE_TIME = '09:00';

/**
 * Daily quiz reminders are opt-OUT by default (Ian's call, 2026-09-04) rather
 * than opt-in — every learner with at least one language set gets a default
 * schedule (every day, all their languages, 09:00 local) unless they've
 * explicitly customized or disabled it via My Quiz Schedule, in which case
 * this never touches their doc again.
 *
 * Runs once, guarded by systemFlags/quizScheduleDefaultBackfill — cheap after
 * the first real tick ever runs it (a single doc read short-circuits every
 * later tick), so this doesn't turn into a full users-collection scan every
 * 20 minutes forever. Existing users get covered by this one-time pass;
 * users who sign up (or add a language) afterward get a default schedule
 * lazily the first time they open vocab-quiz.html (see its init()) — so
 * between the two, nobody needs this backfill to run again.
 */
async function ensureDefaultQuizSchedulesBackfillOnce(db) {
  const flagRef = db.collection('systemFlags').doc('quizScheduleDefaultBackfill');
  const flagSnap = await flagRef.get();
  if (flagSnap.exists) return;

  const usersSnap = await db.collection('users').get();
  let created = 0;
  for (const userDoc of usersSnap.docs) {
    const languages = (userDoc.data().languages_learning || []).filter(Boolean);
    if (languages.length === 0) continue;

    const scheduleRef = db.collection('quizSchedules').doc(userDoc.id);
    const scheduleSnap = await scheduleRef.get();
    if (scheduleSnap.exists) continue; // never override an existing doc, even a disabled one

    const days = {};
    QUIZ_SCHEDULE_DAYS.forEach((d) => { days[d] = [...languages]; });
    await scheduleRef.set({
      enabled: true,
      preferredTime: DEFAULT_QUIZ_SCHEDULE_TIME,
      days,
      autoCreated: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    created++;
  }

  await flagRef.set({ completedAt: new Date(), usersScanned: usersSnap.size, schedulesCreated: created });
  console.log('[Quiz Schedule] One-time default backfill complete:', JSON.stringify({ usersScanned: usersSnap.size, schedulesCreated: created }));
}

async function processScheduledQuizNotifications(db) {
  await ensureDefaultQuizSchedulesBackfillOnce(db);

  const results = { sent: 0, skipped: 0, failed: 0, details: [] };
  const schedulesSnap = await db.collection('quizSchedules').where('enabled', '==', true).get();

  for (const scheduleDoc of schedulesSnap.docs) {
    const uid = scheduleDoc.id;
    const schedule = scheduleDoc.data();
    try {
      if (!PWA_QUIZ_NOTIFICATION_ALLOWLIST.has(uid)) {
        results.skipped++;
        results.details.push({ uid, status: 'skipped', reason: 'not_in_pwa_pilot_allowlist' });
        continue;
      }

      const userSnap = await db.collection('users').doc(uid).get();
      const rawTimezone = userSnap.exists ? userSnap.data().timezone : null;
      const timezone = rawTimezone || 'UTC';
      const local = getLocalTimeParts(timezone);
      if (!local) {
        results.skipped++;
        results.details.push({ uid, status: 'skipped', reason: 'invalid_timezone', timezone });
        continue;
      }

      if (schedule.lastSentDateKey === local.dateKey) {
        results.skipped++;
        results.details.push({ uid, status: 'skipped', reason: 'already_sent_today', lastSentDateKey: schedule.lastSentDateKey, localDateKey: local.dateKey });
        continue;
      }

      const languagesToday = (schedule.days || {})[local.weekday] || [];
      if (languagesToday.length === 0) {
        results.skipped++;
        results.details.push({ uid, status: 'skipped', reason: 'no_languages_today', localWeekday: local.weekday, days: schedule.days || {}, timezoneUsed: timezone, timezoneWasSet: !!rawTimezone });
        continue;
      }

      const [prefHour, prefMinute] = (schedule.preferredTime || '08:00').split(':').map((n) => parseInt(n, 10));
      const nowMinutes = local.hour * 60 + local.minute;
      const prefMinutes = (prefHour || 0) * 60 + (prefMinute || 0);
      if (nowMinutes < prefMinutes || nowMinutes >= prefMinutes + QUIZ_SCHEDULE_TICK_MINUTES) {
        results.skipped++;
        results.details.push({ uid, status: 'skipped', reason: 'outside_time_window', preferredTime: schedule.preferredTime, localHour: local.hour, localMinute: local.minute, timezoneUsed: timezone, timezoneWasSet: !!rawTimezone });
        continue;
      }

      // AI quiz generation is switched off (2026-11-13, Ian: cost + slow
      // loading). The app's quizzes now come from the word banks in
      // data/vocab/, so the daily reminder no longer pre-generates anything —
      // it just invites the learner to practise. Set to true to restore the
      // old behaviour (one AI quiz per scheduled language, every day).
      const PREGENERATE_AI_QUIZZES = false;
      const readyLanguages = [];
      if (PREGENERATE_AI_QUIZZES) {
        for (const language of languagesToday) {
          const result = await generateAndStoreQuiz(db, uid, language, 'scheduled');
          if (result.ok) readyLanguages.push(language);
        }
        if (readyLanguages.length === 0) { results.failed++; results.details.push({ uid, status: 'generation_failed' }); continue; }
      } else {
        readyLanguages.push(...languagesToday);
      }

      const title = PREGENERATE_AI_QUIZZES
        ? (readyLanguages.length === 1 ? `Your ${readyLanguages[0]} quiz is ready!` : `${readyLanguages.length} quizzes ready today!`)
        : (readyLanguages.length === 1 ? `Time for your ${readyLanguages[0]} quiz!` : 'Time for your daily quiz!');
      const body = PREGENERATE_AI_QUIZZES
        ? (readyLanguages.length === 1
          ? `Tap to start your personalized ${readyLanguages[0]} practice.`
          : `${readyLanguages.join(' & ')} — tap to choose which to start with.`)
        : (readyLanguages.length === 1
          ? 'Tap for a quick practice round.'
          : `${readyLanguages.join(' & ')} — tap for a quick practice round.`);

      await sendPushToUser(db, uid, {
        title,
        body,
        url: '/vocab-quiz',
        language: readyLanguages[0], // for sw.js's notificationclick deep-link — see the conversationId-folding pattern it already uses
      });

      await scheduleDoc.ref.update({ lastSentDateKey: local.dateKey, lastSentAt: new Date() });
      results.sent++;
      results.details.push({ uid, status: 'sent', languages: readyLanguages });
    } catch (err) {
      results.failed++;
      results.details.push({ uid, status: 'failed', error: err.message });
    }
  }

  return results;
}

exports.sendScheduledQuizNotifications = onSchedule('*/20 * * * *', async () => {
  console.log('[Quiz Schedule] sendScheduledQuizNotifications: tick starting');
  const db = admin.firestore();
  try {
    const results = await processScheduledQuizNotifications(db);
    console.log('[Quiz Schedule] tick complete:', JSON.stringify(results));
  } catch (err) {
    console.error('[Quiz Schedule] tick fatal error:', err.message);
  }
});

/**
 * Admin callable — manually trigger a scheduled-quiz-notification tick (the
 * Functions emulator never fires onSchedule on a wall clock, so this is also
 * how it gets tested locally, same pattern as runDailyRemindersNow above).
 */
exports.runScheduledQuizNotificationsNow = onCall(async (request) => {
  await assertAdmin(request);
  console.log('[Quiz Schedule] runScheduledQuizNotificationsNow: admin-triggered tick');
  const db = admin.firestore();
  try {
    return await processScheduledQuizNotifications(db);
  } catch (err) {
    console.error('[Quiz Schedule] runScheduledQuizNotificationsNow error:', err.message);
    throw new HttpsError('internal', `Scheduled quiz notification run failed: ${err.message}`);
  }
});

// ── Lesson Reminder Emails ──────────────────────────────────────────────────
//
// Emails both the student and the instructor about 24 hours before a lesson
// and again about 1 hour before. Logic and templates live in
// lessonReminders.js; each send is recorded on the booking (remindersSent) so
// nobody gets a second copy, and cancelled lessons or ones booked with less
// notice than the reminder's lead time are skipped.

/**
 * Scheduled Cloud Function — runs every 10 minutes.
 */
exports.sendLessonReminders = onSchedule('*/10 * * * *', async () => {
  console.log('[Lesson Reminder] sendLessonReminders: tick starting');
  const db = admin.firestore();
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    const results = await processLessonReminders(db, resend);
    console.log('[Lesson Reminder] tick complete:', JSON.stringify(results));
  } catch (err) {
    console.error('[Lesson Reminder] tick fatal error:', err.message);
  }
});

/**
 * Admin callable — manually trigger a lesson-reminder tick (the Functions
 * emulator never fires onSchedule on a wall clock, same pattern as
 * runDailyRemindersNow above). Pass { dryRun: true } to see what would be
 * sent without sending or marking anything.
 */
exports.runLessonRemindersNow = onCall(async (request) => {
  await assertAdmin(request);
  console.log('[Lesson Reminder] runLessonRemindersNow: admin-triggered tick');
  const db = admin.firestore();
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    return await processLessonReminders(db, resend, { dryRun: !!request.data?.dryRun });
  } catch (err) {
    console.error('[Lesson Reminder] runLessonRemindersNow error:', err.message);
    throw new HttpsError('internal', `Lesson reminder run failed: ${err.message}`);
  }
});

// ── Referral Program Functions ──────────────────────────────────────────────

// Short, typeable invite code for an instructor ("ANTONIA", "ANTONIA2", …),
// built from their first name. Stored in referralTokens/{CODE} next to the
// older 16-hex link tokens (which keep working), so one lookup serves both.
function referralCodeBase(name) {
  const first = String(name || '').trim().split(/\s+/)[0] || '';
  const letters = first.normalize('NFD').replace(/[̀-ͯ]/g, '').toUpperCase().replace(/[^A-Z]/g, '');
  return (letters.length >= 3 ? letters : 'TEACHER').slice(0, 10);
}

async function ensureReferralCode(db, uid, data) {
  if (data.referralCode) return data.referralCode;
  const base = referralCodeBase(data.name);
  return db.runTransaction(async (tx) => {
    // Reads first (transaction rule), then one write set.
    for (let n = 1; n <= 99; n++) {
      const code = n === 1 ? base : `${base}${n}`;
      const ref = db.collection('referralTokens').doc(code);
      const snap = await tx.get(ref);
      if (snap.exists && snap.data().instructorId !== uid) continue; // taken by someone else
      if (!snap.exists) tx.set(ref, { instructorId: uid, kind: 'code', createdAt: admin.firestore.FieldValue.serverTimestamp() });
      tx.update(db.collection('instructors').doc(uid), { referralCode: code });
      return code;
    }
    throw new HttpsError('resource-exhausted', 'Could not create an invite code');
  });
}

/**
 * Returns (or creates) the approved instructor's referral link + invite code,
 * plus the program's current terms for the dashboard.
 * Link: https://linguabud.com/instructor-profile?id=UID&ref=CODE
 */
exports.getOrCreateReferralToken = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');

  const uid = request.auth.uid;
  const db  = admin.firestore();

  const instructorSnap = await db.collection('instructors').doc(uid).get();
  if (!instructorSnap.exists) throw new HttpsError('not-found', 'Instructor profile not found');

  const data = instructorSnap.data();
  if (data.status !== 'approved' && data.isApproved !== true) {
    throw new HttpsError('permission-denied', 'Only approved instructors can use the referral program');
  }

  // Older random token (kept so links shared during the first run still work)
  let token = data.referralToken || null;
  if (!token) {
    token = randomUUID().replace(/-/g, '').substring(0, 16);
    const batch = db.batch();
    batch.update(db.collection('instructors').doc(uid), { referralToken: token });
    batch.set(db.collection('referralTokens').doc(token), {
      instructorId: uid,
      createdAt:    admin.firestore.FieldValue.serverTimestamp()
    });
    await batch.commit();
    console.log(`[Referral] Token created for instructor ${uid}: ${token}`);
  }

  const code = await ensureReferralCode(db, uid, data);
  const program = await getReferralProgram(db);
  return {
    token,
    code,
    referralUrl: `https://linguabud.com/instructor-profile?id=${uid}&ref=${code}`,
    program: {
      active:     program.active,
      endDate:    program.endDate.toISOString(),
      maxCredits: program.maxCredits
    }
  };
});

/**
 * Links a student to the instructor who invited them, from a referral link
 * (referralToken) or a typed invite code (referralCode).
 * Called after sign-up, when a signed-in student opens an invite link, and
 * from the student's Settings ("Have an invite code?").
 *
 * Guards (all server-side):
 *  - The token/code must exist and belong to an approved instructor
 *  - No self-referral, and instructor accounts can't be referred
 *  - Program must be active (config/referralProgram or the defaults)
 *  - A student can be referred only once, ever (first referral wins; a
 *    deterministic doc id stops two simultaneous calls creating two)
 *  - Only students who have never had a paid lesson on Lingua Bud
 *  - Instructor must be under their credited-referral cap
 * Returns { success, reason?, instructorId?, instructorName? }.
 */
exports.registerReferral = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');

  const raw = (request.data && (request.data.referralToken || request.data.referralCode)) || '';
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 64) {
    throw new HttpsError('invalid-argument', 'An invite code is required');
  }

  const studentId = request.auth.uid;
  const db        = admin.firestore();

  // Resolve link token (exact) or typed code (case/space-insensitive) → instructor
  const exact = raw.trim();
  let tokenSnap = /^[A-Za-z0-9_-]+$/.test(exact) ? await db.collection('referralTokens').doc(exact).get() : null;
  if (!tokenSnap || !tokenSnap.exists) {
    const typed = exact.toUpperCase().replace(/[^A-Z0-9]/g, '');
    tokenSnap = typed ? await db.collection('referralTokens').doc(typed).get() : null;
  }
  if (!tokenSnap || !tokenSnap.exists) {
    console.log('[Referral] Unknown code:', exact);
    return { success: false, reason: 'invalid_token' };
  }
  const referralKey = tokenSnap.id;
  const { instructorId } = tokenSnap.data();

  const instructorSnap = await db.collection('instructors').doc(instructorId).get();
  const instructor = instructorSnap.exists ? instructorSnap.data() : null;
  if (!instructor || (instructor.status !== 'approved' && instructor.isApproved !== true)) {
    return { success: false, reason: 'invalid_token' };
  }
  const instructorName = instructor.name || '';

  // From the payment step: the code must belong to the instructor being booked.
  const forInstructor = request.data && typeof request.data.instructorId === 'string' ? request.data.instructorId : null;
  if (forInstructor && forInstructor !== instructorId) {
    return { success: false, reason: 'wrong_instructor' };
  }

  if (instructorId === studentId) {
    return { success: false, reason: 'self_referral', instructorName };
  }
  const ownInstructorSnap = await db.collection('instructors').doc(studentId).get();
  if (ownInstructorSnap.exists) {
    return { success: false, reason: 'instructor_account', instructorName };
  }

  const program = await getReferralProgram(db);
  if (!program.active) {
    return { success: false, reason: 'program_ended', instructorName };
  }

  // Prevent a student from being attributed more than once (incl. first-run referrals)
  const existingSnap = await db.collection('referrals')
    .where('studentId', '==', studentId)
    .limit(1)
    .get();
  if (!existingSnap.empty) {
    const sameInstructor = existingSnap.docs[0].data().instructorId === instructorId;
    return { success: false, reason: sameInstructor ? 'already_with_instructor' : 'already_referred', instructorName };
  }

  // New students only: anyone who has already paid for a lesson isn't eligible.
  // (earnings has one server-written doc per paid lesson.)
  const paidSnap = await db.collection('earnings')
    .where('studentId', '==', studentId)
    .limit(1)
    .get();
  if (!paidSnap.empty) {
    return { success: false, reason: 'already_had_lessons', instructorName };
  }

  const creditedSnap = await db.collection('referrals')
    .where('instructorId', '==', instructorId)
    .where('status', '==', 'credited')
    .get();
  if (creditedSnap.size >= program.maxCredits) {
    return { success: false, reason: 'instructor_cap_reached', instructorName };
  }

  const now = admin.firestore.FieldValue.serverTimestamp();
  const referralRef = db.collection('referrals').doc(`student_${studentId}`);
  try {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(referralRef);
      if (snap.exists) throw new Error('ALREADY_REFERRED');
      tx.create(referralRef, {
        instructorId,
        studentId,
        referralToken:          referralKey,
        status:                 'pending',
        referredAt:             now,
        qualifiedAt:            null,
        creditedAt:             null,
        creditUsedOnBookingId:  null,
        lockedPaymentIntentId:  null,
        lockedAt:               null
      });
      // Tag the student's user doc so createPaymentIntent can find the referral fast
      tx.set(db.collection('users').doc(studentId), { referredByInstructorId: instructorId }, { merge: true });
    });
  } catch (err) {
    if (err.message === 'ALREADY_REFERRED') return { success: false, reason: 'already_referred', instructorName };
    throw err;
  }

  console.log(`[Referral] Registered: instructor=${instructorId} student=${studentId} via ${referralKey}`);
  return { success: true, instructorId, instructorName };
});

/**
 * Returns all referral documents for the admin dashboard.
 * Admin-only callable.
 */
exports.adminGetReferrals = onCall(async (request) => {
  await assertAdmin(request);

  const db   = admin.firestore();
  const snap = await db.collection('referrals')
    .orderBy('referredAt', 'desc')
    .get();

  if (snap.empty) return { referrals: [] };

  // Collect unique instructor & student IDs for batch name lookups
  const instructorIds = [...new Set(snap.docs.map(d => d.data().instructorId))];
  const studentIds    = [...new Set(snap.docs.map(d => d.data().studentId))];

  const [instructorSnaps, studentSnaps] = await Promise.all([
    Promise.all(instructorIds.map(id => db.collection('instructors').doc(id).get())),
    Promise.all(studentIds.map(id => db.collection('users').doc(id).get()))
  ]);

  const instructorNames = {};
  instructorSnaps.forEach((s, i) => {
    instructorNames[instructorIds[i]] = s.exists ? (s.data().name || instructorIds[i]) : instructorIds[i];
  });
  const studentNames = {};
  studentSnaps.forEach((s, i) => {
    studentNames[studentIds[i]] = s.exists ? (s.data().name || studentIds[i]) : studentIds[i];
  });

  const referrals = snap.docs.map(d => {
    const data = d.data();
    return {
      id:                    d.id,
      instructorId:          data.instructorId,
      instructorName:        instructorNames[data.instructorId] || data.instructorId,
      studentId:             data.studentId,
      studentName:           studentNames[data.studentId] || data.studentId,
      status:                data.status,
      referredAt:            data.referredAt?.toDate?.()?.toISOString() || null,
      creditedAt:            data.creditedAt?.toDate?.()?.toISOString() || null,
      creditUsedOnBookingId: data.creditUsedOnBookingId || null
    };
  });

  return { referrals };
});

/**
 * Pre-generates referral tokens for ALL approved instructors who don't have one yet.
 * Admin-only. Returns a list of { name, email, instructorId, referralUrl } so the
 * admin can copy individual links when composing personalised referral emails.
 */
exports.adminGenerateAllReferralTokens = onCall(async (request) => {
  await assertAdmin(request);

  const db = admin.firestore();

  const snap = await db.collection('instructors')
    .where('status', '==', 'approved')
    .get();

  const results = [];

  for (const docSnap of snap.docs) {
    const data         = docSnap.data();
    const instructorId = docSnap.id;

    // Skip instructors without a name or email — can't build a useful row
    if (!data.name && !data.email) continue;

    let token = data.referralToken || null;

    if (!token) {
      // Generate a new token and persist it
      token = randomUUID().replace(/-/g, '').substring(0, 16);
      const batch = db.batch();
      batch.update(db.collection('instructors').doc(instructorId), { referralToken: token });
      batch.set(db.collection('referralTokens').doc(token), {
        instructorId,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      await batch.commit();
      console.log(`[Referral] Admin pre-generated token for instructor ${instructorId}`);
    }

    results.push({
      instructorId,
      name:        data.name  || '(no name)',
      email:       data.email || '(no email)',
      referralUrl: `https://linguabud.com/instructor-profile?id=${instructorId}&ref=${token}`
    });
  }

  // Sort alphabetically by name for easy scanning
  results.sort((a, b) => a.name.localeCompare(b.name));

  return { instructors: results, count: results.length };
});

exports.sendHomeworkNotification = onDocumentCreated(
  'homework/{homeworkId}',
  async (event) => {
    try {
      const homework = event.data.data();
      const { instructorId, studentId, title, notes, pdfUrl, pdfName, dueDate } = homework;

      if (!studentId || !instructorId || !title) return null;

      const resend = new Resend(process.env.RESEND_API_KEY);

      const studentSnap = await admin.firestore().collection('users').doc(studentId).get();
      if (!studentSnap.exists || !studentSnap.data().email) {
        console.log('[Homework] Student not found or no email:', studentId);
        return null;
      }
      const student = studentSnap.data();
      const studentName = student.name || 'Student';
      const studentEmail = student.email;

      const instructorSnap = await admin.firestore().collection('instructors').doc(instructorId).get();
      const instructorName = instructorSnap.exists
        ? (instructorSnap.data().name || 'Your Instructor')
        : 'Your Instructor';

      const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

      const dueDateHtml = dueDate
        ? `<p style="margin:6px 0 0;color:#555;font-size:14px;"><strong>Due:</strong> ${dueDate.toDate().toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })}</p>`
        : '';
      const notesHtml = notes?.trim()
        ? `<div style="background:#fff;border-radius:6px;padding:16px;margin:16px 0;border:1px solid #e8e8e8;"><p style="margin:0;white-space:pre-wrap;color:#444;font-size:14px;line-height:1.6;">${esc(notes.trim())}</p></div>`
        : '';
      const pdfHtml = pdfUrl
        ? `<p style="margin:20px 0 0;"><a href="${pdfUrl}" style="display:inline-block;background:#20bcba;color:#fff;padding:10px 22px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:14px;">Download: ${esc(pdfName || 'Attachment')}</a></p>`
        : '';

      await resend.emails.send({
        from: 'Lingua Bud <notifications@linguabud.com>',
        to: studentEmail,
        subject: `New homework from ${instructorName}: ${title}`,
        html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f4f4;">
  <table role="presentation" style="width:100%;border-collapse:collapse;">
    <tr><td align="center" style="padding:40px 0;">
      <table role="presentation" style="width:600px;max-width:100%;border-collapse:collapse;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
        <tr><td style="padding:40px 40px 20px;text-align:center;background:#20bcba;">
          <h1 style="margin:0;color:#fff;font-size:28px;font-weight:bold;">Lingua Bud</h1>
        </td></tr>
        <tr><td style="padding:40px;">
          <h2 style="margin:0 0 16px;color:#333;font-size:22px;">You have new homework!</h2>
          <p style="color:#666;font-size:16px;line-height:1.6;margin:0 0 24px;">Hi ${studentName},<br><br>Your instructor <strong>${instructorName}</strong> has assigned you homework to help you prepare for your next lesson.</p>
          <div style="background:#f0fffe;border-radius:8px;padding:20px 24px;border-left:4px solid #20bcba;">
            <h3 style="margin:0 0 8px;color:#20bcba;font-size:18px;">${esc(title)}</h3>
            ${dueDateHtml}
          </div>
          ${notesHtml}
          ${pdfHtml}
          <p style="margin:28px 0 0;"><a href="https://linguabud.com/bookings" style="display:inline-block;background:#20bcba;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;">View in My Bookings</a></p>
        </td></tr>
        <tr><td style="padding:20px 40px;background:#f8f9fa;text-align:center;color:#999;font-size:13px;border-top:1px solid #e9ecef;">
          <p style="margin:0;">&copy; ${new Date().getFullYear()} Lingua Bud &middot; <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`,
      });

      console.log(`[Homework] Email sent to ${studentEmail} for homework ${event.params.homeworkId}`);

      // Confirmation email to the instructor
      if (instructorSnap.exists && instructorSnap.data().email) {
        const instructorEmail = instructorSnap.data().email;
        await resend.emails.send({
          from: 'Lingua Bud <notifications@linguabud.com>',
          to: instructorEmail,
          subject: `Homework sent to ${studentName}: ${title}`,
          html: `<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"></head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f4f4;">
  <table role="presentation" style="width:100%;border-collapse:collapse;">
    <tr><td align="center" style="padding:40px 0;">
      <table role="presentation" style="width:600px;max-width:100%;border-collapse:collapse;background:#fff;box-shadow:0 2px 8px rgba(0,0,0,0.1);">
        <tr><td style="padding:40px 40px 20px;text-align:center;background:#20bcba;">
          <h1 style="margin:0;color:#fff;font-size:28px;font-weight:bold;">Lingua Bud</h1>
        </td></tr>
        <tr><td style="padding:40px;">
          <h2 style="margin:0 0 16px;color:#333;font-size:22px;">Homework sent!</h2>
          <p style="color:#666;font-size:16px;line-height:1.6;margin:0 0 24px;">Hi ${instructorName},<br><br>You've successfully sent a homework assignment to <strong>${studentName}</strong>. Here's a summary of what was sent:</p>
          <div style="background:#f0fffe;border-radius:8px;padding:20px 24px;border-left:4px solid #20bcba;">
            <h3 style="margin:0 0 8px;color:#20bcba;font-size:18px;">${esc(title)}</h3>
            ${dueDateHtml}
          </div>
          ${notesHtml}
          ${pdfHtml}
          <p style="margin:28px 0 0;"><a href="https://linguabud.com/bookings" style="display:inline-block;background:#20bcba;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;">View in My Bookings</a></p>
        </td></tr>
        <tr><td style="padding:20px 40px;background:#f8f9fa;text-align:center;color:#999;font-size:13px;border-top:1px solid #e9ecef;">
          <p style="margin:0;">&copy; ${new Date().getFullYear()} Lingua Bud &middot; <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a></p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`,
        });
        console.log(`[Homework] Confirmation email sent to instructor ${instructorEmail}`);
      }

      return null;
    } catch (err) {
      console.error('[Homework] Error sending notification:', err);
      return null;
    }
  }
);

// ── Google Calendar Sync ───────────────────────────────────────────────────

const GCAL_STATE_MAX_AGE_MS = 15 * 60 * 1000;

/**
 * Returns a Google OAuth URL for the instructor to authorize calendar access.
 * The state param is "<uid>.<one-time nonce>": the nonce is stored privately
 * and checked by the callback, so nobody can link their own Google account
 * to someone else's profile by forging the state.
 */
exports.googleCalendarAuthUrl = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');

  const nonce = randomUUID();
  await googleCalendarTokensRef(request.auth.uid).set({ oauthState: nonce, oauthStateAt: Date.now() }, { merge: true });

  const oauth2Client = buildGoogleOAuth2Client();
  const url = oauth2Client.generateAuthUrl({
    access_type: 'offline',
    scope: ['https://www.googleapis.com/auth/calendar.events'],
    state: `${request.auth.uid}.${nonce}`,
    prompt: 'consent'  // always get a refresh token
  });

  return { url };
});

/**
 * OAuth redirect handler. Google redirects here after the instructor grants access.
 * Exchanges the auth code for tokens and stores them on the instructor's Firestore doc.
 * Redirects back to the dashboard with ?gcal=connected (or ?gcal=error on failure).
 */
exports.googleCalendarCallback = onRequest(async (req, res) => {
  const { code, state, error } = req.query;
  const [instructorId, nonce] = String(state || '').split('.');

  if (error || !code || !instructorId || !nonce) {
    console.error('[GCal] OAuth callback error:', error || 'missing code/state');
    return res.redirect('https://linguabud.com/dashboard?gcal=error');
  }

  try {
    // The state must be the one googleCalendarAuthUrl just issued to this instructor
    const tokensRef = googleCalendarTokensRef(instructorId);
    const pending = (await tokensRef.get()).data() || {};
    if (pending.oauthState !== nonce || Date.now() - (pending.oauthStateAt || 0) > GCAL_STATE_MAX_AGE_MS) {
      console.error(`[GCal] Rejected callback for ${instructorId}: state missing, wrong or expired`);
      return res.redirect('https://linguabud.com/dashboard?gcal=error');
    }

    const oauth2Client = buildGoogleOAuth2Client();
    const { tokens } = await oauth2Client.getToken(code);
    const connectedAt = admin.firestore.FieldValue.serverTimestamp();

    await tokensRef.set({
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenExpiry: tokens.expiry_date || null,
      connectedAt,
      oauthState: admin.firestore.FieldValue.delete(),
      oauthStateAt: admin.firestore.FieldValue.delete()
    }, { merge: true });
    await admin.firestore().collection('instructors').doc(instructorId).update({
      googleCalendar: { connected: true, connectedAt }
    });

    console.log(`[GCal] Tokens stored for instructor ${instructorId}`);
    res.redirect('https://linguabud.com/dashboard?gcal=connected');
  } catch (err) {
    console.error('[GCal] Token exchange failed:', err.message);
    res.redirect('https://linguabud.com/dashboard?gcal=error');
  }
});

/**
 * Disconnects Google Calendar for the calling instructor.
 */
exports.googleCalendarDisconnect = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Must be logged in');

  const uid = request.auth.uid;
  // Revoke with Google too, so the token is dead rather than just forgotten
  const gcal = await getGoogleCalendarTokens(uid).catch(() => null);
  if (gcal?.refreshToken) {
    await buildGoogleOAuth2Client().revokeToken(gcal.refreshToken)
      .catch(err => console.warn(`[GCal] Revoke failed for ${uid}:`, err.message));
  }
  await googleCalendarTokensRef(uid).delete();
  await admin.firestore().collection('instructors').doc(uid).update({
    googleCalendar: admin.firestore.FieldValue.delete()
  });

  return { success: true };
});

// ── Student Welcome Email ──────────────────────────────────────────────────

/**
 * Fires when a new document is created in the `users` collection (student signup).
 * Sends a welcome/engagement email introducing the Connect and Instructors features.
 */
// ── Numbered step with a round number circle, shared by instructor emails (2026-11-20) ──
// Table-based: flexbox squeezes the circle into an oval in Gmail/Outlook.
// bodyHtml may contain paragraphs or lists; callers escape any user-supplied text.
function emailStepHtml(n, title, bodyHtml, marginBottom = 18) {
  return `
            <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:${marginBottom}px;">
              <tr>
                <td style="vertical-align:top;width:44px;padding-right:12px;">
                  <div style="background:#20bcba;color:#ffffff;font-weight:bold;font-size:14px;width:30px;height:30px;border-radius:50%;text-align:center;line-height:30px;">${n}</div>
                </td>
                <td style="vertical-align:top;">
                  <strong style="color:#113448;font-size:15px;display:block;margin-bottom:4px;">${title}</strong>
                  ${bodyHtml}
                </td>
              </tr>
            </table>`;
}

// ── "Get the app" section shared by the welcome emails (2026-11-20) ─────────
// Table-based so it renders the same in Gmail/Outlook/Apple Mail. Brand colours only.
function welcomeAppSectionHtml(role) {
  const isInstructor = role === 'instructor';
  const title = isInstructor ? 'Get booking alerts on your phone' : 'Take Lingua Bud with you';
  const body = isInstructor
    ? 'Lingua Bud also has a mobile app for iPhone and Android. Get notified the moment a student books a lesson or sends you a message, check your schedule, and teach your lessons right from your phone.'
    : 'Lingua Bud also has a mobile app for iPhone and Android. Message your language partners, practice with quizzes, and join your lessons right from your phone, and get notified the moment someone replies.';
  return `
            <table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 28px;">
              <tr>
                <td style="background:#113448;border-radius:8px;padding:22px 24px;">
                  <table role="presentation" style="width:100%;border-collapse:collapse;">
                    <tr>
                      <td style="vertical-align:top;padding-right:16px;width:40px;">
                        <div style="background:#20bcba;border-radius:50%;width:36px;height:36px;text-align:center;line-height:36px;font-size:18px;">&#128241;</div>
                      </td>
                      <td style="vertical-align:top;">
                        <strong style="color:#ffffff;font-size:16px;display:block;margin-bottom:6px;">${title}</strong>
                        <p style="margin:0;color:#d6e6ee;font-size:14px;line-height:1.6;">${body}</p>
                        <p style="margin:10px 0 0;color:#d6e6ee;font-size:14px;line-height:1.6;">
                          No app store needed: open <a href="https://app.linguabud.com" style="color:#20bcba;text-decoration:none;font-weight:bold;"><span style="color:#20bcba;">app.linguabud.com</span></a> on your phone and add it to your home screen in a few taps.
                        </p>
                        <p style="margin:14px 0 0;">
                          <a href="https://app.linguabud.com"
                             style="display:inline-block;background:#20bcba;color:#ffffff;padding:10px 24px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:14px;">
                            Get the App &rarr;
                          </a>
                        </p>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>`;
}

exports.sendStudentWelcomeEmail = onDocumentCreated('users/{userId}', async (event) => {
  try {
    const user = event.data.data();
    const email = user.email;
    if (!email) {
      console.log('[WelcomeEmail] No email on new user doc, skipping.');
      return null;
    }
    // Instructor applicants get the "thanks for applying" email (sendInstructorApplicationEmail) instead.
    if (user.role === 'instructor_applicant') {
      console.log(`[WelcomeEmail] ${email} is an instructor applicant, skipping student welcome.`);
      return null;
    }

    const firstName = (user.name || 'there').split(' ')[0];
    const year = new Date().getFullYear();
    const resend = new Resend(process.env.RESEND_API_KEY);

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Welcome to Lingua Bud</title>
</head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f7f6;">
  <table role="presentation" style="width:100%;border-collapse:collapse;background:#f4f7f6;">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" style="width:600px;max-width:100%;border-collapse:collapse;border-radius:8px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.10);">

        <!-- Header -->
        <tr>
          <td style="background:#20bcba;padding:36px 40px;text-align:center;">
            <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:52px;margin-bottom:14px;display:block;margin-left:auto;margin-right:auto;" />
            <h1 style="margin:0;color:#ffffff;font-size:26px;font-weight:700;line-height:1.3;">Your language journey starts here!</h1>
            <p style="margin:10px 0 0;color:#e0fffe;font-size:15px;">We're so glad you joined the Lingua Bud community.</p>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="background:#ffffff;padding:40px;">
            <p style="font-size:16px;color:#333;margin:0 0 8px;">Hi ${firstName},</p>
            <p style="font-size:15px;color:#555;line-height:1.7;margin:0 0 28px;">
              Whether you're picking up a new language from scratch or leveling up skills you already have,
              Lingua Bud has everything you need. Here's what you can do right now:
            </p>

            <!-- Feature 1: Connect -->
            <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:20px;">
              <tr>
                <td style="background:#f0fffe;border-left:4px solid #20bcba;border-radius:0 8px 8px 0;padding:20px 24px;">
                  <table role="presentation" style="width:100%;border-collapse:collapse;">
                    <tr>
                      <td style="vertical-align:top;padding-right:16px;width:40px;">
                        <div style="background:#20bcba;border-radius:50%;width:36px;height:36px;text-align:center;line-height:36px;font-size:18px;">&#128172;</div>
                      </td>
                      <td style="vertical-align:top;">
                        <strong style="color:#113448;font-size:16px;display:block;margin-bottom:6px;">Chat with other learners — completely free</strong>
                        <p style="margin:0;color:#555;font-size:14px;line-height:1.6;">
                          Head to the <strong>Connect</strong> tab to find language partners from around the world.
                          Practice conversation, exchange tips, and build friendships — no cost, no commitment.
                        </p>
                        <p style="margin:14px 0 0;">
                          <a href="https://linguabud.com/connect"
                             style="display:inline-block;background:#20bcba;color:#ffffff;padding:10px 24px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:14px;">
                            Go to Connect &rarr;
                          </a>
                        </p>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>

            <!-- Feature 2: Book a Lesson -->
            <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:28px;">
              <tr>
                <td style="background:#f0f4ff;border-left:4px solid #113448;border-radius:0 8px 8px 0;padding:20px 24px;">
                  <table role="presentation" style="width:100%;border-collapse:collapse;">
                    <tr>
                      <td style="vertical-align:top;padding-right:16px;width:40px;">
                        <div style="background:#113448;border-radius:50%;width:36px;height:36px;text-align:center;line-height:36px;font-size:18px;">&#127891;</div>
                      </td>
                      <td style="vertical-align:top;">
                        <strong style="color:#113448;font-size:16px;display:block;margin-bottom:6px;">Book a lesson with a real instructor</strong>
                        <p style="margin:0;color:#555;font-size:14px;line-height:1.6;">
                          Browse our vetted, passionate instructors and find the perfect match for your goals,
                          schedule, and budget. Every new instructor offers a <strong>free 15-minute trial</strong> — no commitment required.
                        </p>
                        <p style="margin:14px 0 0;">
                          <a href="https://linguabud.com/instructors"
                             style="display:inline-block;background:#113448;color:#ffffff;padding:10px 24px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:14px;">
                            Browse Instructors &rarr;
                          </a>
                        </p>
                      </td>
                    </tr>
                  </table>
                </td>
              </tr>
            </table>

            <!-- Get the app -->
            ${welcomeAppSectionHtml('student')}

            <hr style="border:none;border-top:1px solid #eee;margin:0 0 28px;" />

            <!-- New Features -->
            <h2 style="font-size:17px;color:#113448;margin:0 0 16px;">&#10024; What's new on Lingua Bud</h2>

            <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:12px;">
              <tr>
                <td style="padding:14px 18px;background:#fff8e1;border:1px solid #ffe082;border-radius:8px;">
                  <strong style="color:#b45309;font-size:14px;">&#128190; Screen sharing on video calls</strong>
                  <p style="margin:6px 0 0;color:#555;font-size:14px;line-height:1.6;">
                    During your live lessons, you and your instructor can now share your screen — making it easy
                    to work through documents, websites, exercises, and more together in real time.
                  </p>
                </td>
              </tr>
            </table>

            <table role="presentation" style="width:100%;border-collapse:collapse;margin-bottom:28px;">
              <tr>
                <td style="padding:14px 18px;background:#fff8e1;border:1px solid #ffe082;border-radius:8px;">
                  <strong style="color:#b45309;font-size:14px;">&#128203; Homework assignments</strong>
                  <p style="margin:6px 0 0;color:#555;font-size:14px;line-height:1.6;">
                    Your instructor can now assign homework directly through the platform — exercises, reading,
                    or practice tasks to keep your progress going between lessons. Check your
                    <a href="https://linguabud.com/bookings" style="color:#20bcba;text-decoration:none;font-weight:bold;">Bookings</a> page to see any assignments.
                  </p>
                </td>
              </tr>
            </table>

            <!-- Main CTAs -->
            <div style="text-align:center;margin-top:4px;">
              <a href="https://linguabud.com/connect"
                 style="display:inline-block;background:#20bcba;color:#ffffff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;margin:6px 8px;">
                Find a Language Partner
              </a>
              <a href="https://linguabud.com/instructors"
                 style="display:inline-block;background:#113448;color:#ffffff;padding:14px 32px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;margin:6px 8px;">
                Book a Lesson
              </a>
            </div>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#113448;padding:28px 40px;text-align:center;">
            <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:32px;margin-bottom:12px;display:block;margin-left:auto;margin-right:auto;" />
            <p style="margin:0;font-size:13px;color:#ffffff;line-height:1.8;">
              The Lingua Bud Team<br />
              <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a>
              &nbsp;|&nbsp;
              <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;">support@linguabud.com</a>
            </p>
            <p style="margin:12px 0 0;font-size:12px;color:#8aaabb;line-height:1.5;">
              You're receiving this email because you recently created a Lingua Bud account.<br />
              Questions? We're always happy to help at
              <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;">support@linguabud.com</a>
            </p>
            <p style="margin:8px 0 0;font-size:11px;color:#6a8898;">&copy; ${year} Lingua Bud</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

    const result = await resend.emails.send({
      from: 'Lingua Bud <notifications@linguabud.com>',
      to: email,
      subject: 'Welcome to Lingua Bud — here\'s how to get started!',
      html,
    });

    if (result.error) {
      console.error('[WelcomeEmail] Resend error:', result.error);
    } else {
      console.log(`[WelcomeEmail] Sent to ${email}, id: ${result.data?.id}`);
    }

    return null;
  } catch (err) {
    console.error('[WelcomeEmail] Error:', err);
    return null;
  }
});

// ── Instructor application received email (2026-11-20) ─────────────────────
// Sent when an application is submitted (instructors/{uid} created with status 'pending'),
// for brand-new applicants and for existing students who apply.
function buildInstructorApplicationEmail(rawName) {
  const esc = (v) => String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const firstName = (String(rawName || '').trim().split(/\s+/)[0]) || 'there';
  const year = new Date().getFullYear();
  const P = (t) => `<p style="margin:0;color:#555;font-size:14px;line-height:1.6;">${t}</p>`;
  const step = (n, title, body) => emailStepHtml(n, title, P(body));
  const subject = 'Thanks for applying to teach on Lingua Bud!';
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${subject}</title>
</head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f7f6;">
  <table role="presentation" style="width:100%;border-collapse:collapse;background:#f4f7f6;">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" style="width:600px;max-width:100%;border-collapse:collapse;border-radius:8px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.10);">

        <!-- Header -->
        <tr>
          <td style="background:#20bcba;padding:36px 40px;text-align:center;">
            <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:52px;margin-bottom:14px;display:block;margin-left:auto;margin-right:auto;" />
            <h1 style="margin:0;color:#ffffff;font-size:26px;font-weight:700;line-height:1.3;">We've received your application!</h1>
            <p style="margin:10px 0 0;color:#e0fffe;font-size:15px;">Thank you for wanting to teach with Lingua Bud.</p>
          </td>
        </tr>

        <!-- Body -->
        <tr>
          <td style="background:#ffffff;padding:40px;">
            <p style="font-size:16px;color:#333;margin:0 0 8px;">Hi ${esc(firstName)},</p>
            <p style="font-size:15px;color:#555;line-height:1.7;margin:0 0 28px;">
              Thanks for applying to become an instructor on Lingua Bud! We're excited that you'd like to share
              your language with learners around the world.
            </p>

            <h2 style="font-size:17px;color:#113448;margin:0 0 16px;">What happens next</h2>
            ${step(1, 'We review your application', 'Our team personally reviews every application, including your profile and teaching experience. There is nothing you need to do in the meantime.')}
            ${step(2, "You'll hear from us by email", "Once we've reviewed your application, we'll email you with our decision. Keep an eye on your inbox (and your spam folder, just in case).")}
            ${step(3, 'Once approved, set up and start teaching', 'Your profile goes live for students to find. Add your availability and connect a payout method (Stripe or Wise) from your Dashboard, and students can start booking lessons and free 15-minute trials with you.')}

            <hr style="border:none;border-top:1px solid #eee;margin:10px 0 28px;" />

            <!-- Get the app -->
            ${welcomeAppSectionHtml('instructor')}

            <p style="font-size:14px;color:#555;line-height:1.7;margin:0;">
              Questions about your application? Just email us at
              <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;font-weight:bold;">support@linguabud.com</a>.
              We're happy to help.
            </p>
          </td>
        </tr>

        <!-- Footer -->
        <tr>
          <td style="background:#113448;padding:28px 40px;text-align:center;">
            <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:32px;margin-bottom:12px;display:block;margin-left:auto;margin-right:auto;" />
            <p style="margin:0;font-size:13px;color:#ffffff;line-height:1.8;">
              The Lingua Bud Team<br />
              <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a>
              &nbsp;|&nbsp;
              <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;">support@linguabud.com</a>
            </p>
            <p style="margin:12px 0 0;font-size:12px;color:#8aaabb;line-height:1.5;">
              You're receiving this email because you applied to become an instructor on Lingua Bud.
            </p>
            <p style="margin:8px 0 0;font-size:11px;color:#6a8898;">&copy; ${year} Lingua Bud</p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;
  const text = `Hi ${firstName},

Thanks for applying to become an instructor on Lingua Bud! We're excited that you'd like to share your language with learners around the world.

WHAT HAPPENS NEXT

1. We review your application
Our team personally reviews every application, including your profile and teaching experience. There is nothing you need to do in the meantime.

2. You'll hear from us by email
Once we've reviewed your application, we'll email you with our decision. Keep an eye on your inbox (and your spam folder, just in case).

3. Once approved, set up and start teaching
Your profile goes live for students to find. Add your availability and connect a payout method (Stripe or Wise) from your Dashboard, and students can start booking lessons and free 15-minute trials with you.

GET THE APP
Lingua Bud also has a mobile app for iPhone and Android. Get notified the moment a student books a lesson or sends you a message, check your schedule, and teach your lessons right from your phone. No app store needed: open https://app.linguabud.com on your phone and add it to your home screen in a few taps.

Questions about your application? Email us at support@linguabud.com.

— The Lingua Bud Team
linguabud.com | support@linguabud.com`;
  return { subject, html, text };
}

exports.sendInstructorApplicationEmail = onDocumentCreated('instructors/{instructorId}', async (event) => {
  try {
    const app = event.data && event.data.data();
    if (!app || app.status !== 'pending') return null;   // only real submitted applications
    const email = app.email;
    if (!email) {
      console.log('[ApplicationEmail] No email on application, skipping.');
      return null;
    }
    const { subject, html, text } = buildInstructorApplicationEmail(app.name);
    const resend = new Resend(process.env.RESEND_API_KEY);
    const result = await resend.emails.send({
      from: 'Lingua Bud <notifications@linguabud.com>',
      to: email,
      subject,
      html,
      text,
    });
    if (result.error) {
      console.error('[ApplicationEmail] Resend error:', result.error);
    } else {
      console.log(`[ApplicationEmail] Sent to ${email}, id: ${result.data?.id}`);
    }
  } catch (err) {
    console.error('[ApplicationEmail] Error:', err);
  }
  return null;
});

// ── Custom Password Reset Email ────────────────────────────────────────────

exports.sendCustomPasswordReset = onCall(async (request) => {
  const email = (request.data.email || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpsError('invalid-argument', 'A valid email address is required.');
  }

  // Anyone can call this, so cap it per address (1 a minute, 5 a day) to stop
  // it being used to flood someone's inbox. Same reply either way.
  const db = admin.firestore();
  const throttleRef = db.collection('passwordResetThrottle').doc(createHash('sha256').update(email).digest('hex'));
  const allowed = await db.runTransaction(async (tx) => {
    const now = Date.now();
    const sent = ((await tx.get(throttleRef)).data()?.sentAt || []).filter(t => now - t < 24 * 60 * 60 * 1000);
    if (sent.length >= 5 || (sent.length && now - sent[sent.length - 1] < 60 * 1000)) return false;
    tx.set(throttleRef, { sentAt: [...sent, now] });
    return true;
  });
  if (!allowed) {
    console.log('[PasswordReset] Throttled a request');
    return { success: true };
  }

  try {
    const resetLink = await admin.auth().generatePasswordResetLink(email);
    const oobCode = new URL(resetLink).searchParams.get('oobCode');
    if (!oobCode) throw new Error('oobCode missing from generated link');

    const resetUrl = `https://linguabud.com/reset-password.html?mode=resetPassword&oobCode=${encodeURIComponent(oobCode)}`;
    const resend = new Resend(process.env.RESEND_API_KEY);

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Reset Your Password</title>
</head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f7f6;">
  <table role="presentation" style="width:100%;border-collapse:collapse;background:#f4f7f6;">
    <tr><td align="center" style="padding:32px 16px;">
      <table role="presentation" style="width:560px;max-width:100%;border-collapse:collapse;border-radius:8px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,0.10);">

        <tr>
          <td style="background:#20bcba;padding:32px 40px;text-align:center;">
            <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:48px;display:block;margin:0 auto 12px;" />
            <h1 style="margin:0;color:#ffffff;font-size:22px;font-weight:700;">Reset Your Password</h1>
          </td>
        </tr>

        <tr>
          <td style="background:#ffffff;padding:40px;">
            <p style="font-size:15px;color:#333;margin:0 0 16px;">Hi there,</p>
            <p style="font-size:15px;color:#555;line-height:1.7;margin:0 0 28px;">
              We received a request to reset the password for your Lingua Bud account.
              Click the button below to choose a new password. This link expires in 1 hour and can only be used once.
            </p>
            <div style="text-align:center;margin-bottom:28px;">
              <a href="${resetUrl}"
                 style="display:inline-block;background:#20bcba;color:#ffffff;padding:14px 36px;border-radius:6px;text-decoration:none;font-weight:bold;font-size:15px;">
                Reset Password
              </a>
            </div>
            <p style="font-size:13px;color:#888;line-height:1.6;margin:0 0 8px;">
              If you didn't request a password reset, you can safely ignore this email — your password won't be changed.
            </p>
            <p style="font-size:13px;color:#888;line-height:1.6;margin:0;">
              If the button above doesn't work, copy and paste this link into your browser:<br />
              <a href="${resetUrl}" style="color:#20bcba;word-break:break-all;">${resetUrl}</a>
            </p>
          </td>
        </tr>

        <tr>
          <td style="background:#113448;padding:24px 40px;text-align:center;">
            <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:28px;display:block;margin:0 auto 10px;" />
            <p style="margin:0;font-size:13px;color:#ffffff;line-height:1.8;">
              <a href="https://linguabud.com" style="color:#20bcba;text-decoration:none;">linguabud.com</a>
              &nbsp;|&nbsp;
              <a href="mailto:support@linguabud.com" style="color:#20bcba;text-decoration:none;">support@linguabud.com</a>
            </p>
          </td>
        </tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

    const result = await resend.emails.send({
      from: 'Lingua Bud <notifications@linguabud.com>',
      to: email,
      subject: 'Reset your Lingua Bud password',
      html,
    });

    if (result.error) {
      console.error('[PasswordReset] Resend error:', result.error);
      throw new HttpsError('internal', 'Failed to send reset email.');
    }

    console.log(`[PasswordReset] Sent to ${email}, id: ${result.data?.id}`);
    return { success: true };

  } catch (err) {
    if (err instanceof HttpsError) throw err;
    // user-not-found: return success anyway to prevent email enumeration
    if (err.code === 'auth/user-not-found' || err.code === 'auth/email-not-found') {
      console.log(`[PasswordReset] No account for ${email}, returning success silently.`);
      return { success: true };
    }
    console.error('[PasswordReset] Error:', err);
    throw new HttpsError('internal', 'Something went wrong. Please try again.');
  }
});

// ── Marketing unsubscribe ────────────────────────────────────────────────────

/**
 * One-click marketing unsubscribe endpoint.
 * Sets marketingOptOut: true on the student's user document.
 * URL: https://us-central1-linguabud-9a942.cloudfunctions.net/unsubscribeMarketing?uid=<uid>
 *
 * Linked from marketing emails; also handles List-Unsubscribe-Post one-click requests
 * sent automatically by Gmail and Apple Mail.
 */
exports.unsubscribeMarketing = onRequest({ cors: false }, async (req, res) => {
  const uid = (req.query.uid || req.body?.uid || '').toString().trim();

  if (!uid || uid.length > 128 || !/^[A-Za-z0-9_-]+$/.test(uid)) {
    res.status(400).send(buildUnsubPage('This unsubscribe link is invalid or has expired.', false));
    return;
  }

  try {
    const userRef = admin.firestore().collection('users').doc(uid);
    const snap    = await userRef.get();

    if (snap.exists) {
      await userRef.update({
        marketingOptOut:   true,
        marketingOptOutAt: admin.firestore.FieldValue.serverTimestamp(),
      });
    }
    // Return success even if the user doc doesn't exist — prevents UID enumeration.
    res.status(200).send(buildUnsubPage(
      "You've been unsubscribed from Lingua Bud marketing emails. You'll still receive important account notifications.",
      true
    ));
  } catch (err) {
    console.error('[unsubscribeMarketing] Error:', err);
    res.status(500).send(buildUnsubPage(
      'Something went wrong. Please try again or contact support@linguabud.com.',
      false
    ));
  }
});

function buildUnsubPage(message, success) {
  const color = success ? '#20bcba' : '#e53e3e';
  const icon  = success ? '&#10003;' : '&#33;';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Unsubscribe &mdash; Lingua Bud</title>
  <style>
    *{box-sizing:border-box;}
    body{margin:0;font-family:Arial,sans-serif;background:#f4f7f6;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px;}
  </style>
</head>
<body>
  <div style="background:#fff;border-radius:10px;box-shadow:0 2px 16px rgba(0,0,0,0.10);padding:48px 40px;max-width:480px;width:100%;text-align:center;">
    <img src="https://linguabud.com/images/NewLogo8.png" alt="Lingua Bud" style="height:44px;margin-bottom:24px;" />
    <div style="width:56px;height:56px;border-radius:50%;background:${color};color:#fff;font-size:26px;line-height:56px;margin:0 auto 20px;">${icon}</div>
    <p style="font-size:16px;color:#333;line-height:1.6;margin:0 0 24px;">${message}</p>
    <a href="https://linguabud.com"
       style="display:inline-block;background:#113448;color:#fff;padding:12px 28px;border-radius:6px;text-decoration:none;font-weight:700;font-size:14px;">
      Return to Lingua Bud
    </a>
  </div>
</body>
</html>`;
}

/**
 * Paid-lesson safety net: books any paid lesson whose booking the student's
 * browser never saved (see bookingRecovery.js). Does nothing when there are
 * no waiting payments.
 */
exports.recoverMissingBookings = onSchedule('every 2 minutes', async () => {
  const results = await processBookingRecovery(getStripe);
  if (results.length) console.log('[BookingRecovery]', JSON.stringify(results));
});

// Queued message emails (see queueMessageEmail) — defined down here because
// onSchedule is imported further up the file than the message helpers.
exports.sendPendingMessageEmails = onSchedule('every 2 minutes', async () => {
  await processPendingMessageEmails(admin.firestore());
});

// ── Public profile copies (2026-11-17) ───────────────────────────────────────
// users/{uid} and instructors/{uid} hold private fields (email, Wise/PayPal
// payout emails, Stripe account IDs, referral tokens, marketing flags) but
// were world-readable, so anyone could collect every member's email. Pages
// that show OTHER people now read these copies instead, which carry only the
// fields listed here (an allowlist: a private field added later can't leak
// by accident). The originals become owner/admin-only once every page reads
// the copies. Backfill: functions/backfill-public-profiles.js.
const { publicUserCopy, publicInstructorCopy } = require('./publicProfiles');
async function syncPublicCopy(event, publicCollection, makeCopy) {
  const after = event.data && event.data.after;
  const ref = admin.firestore().collection(publicCollection).doc(event.params.uid);
  if (!after || !after.exists) {
    await ref.delete().catch(() => {});
    return;
  }
  await ref.set(makeCopy(after.data()));
}
exports.syncPublicUser = onDocumentWritten('users/{uid}', (event) =>
  syncPublicCopy(event, 'publicUsers', publicUserCopy));
exports.syncPublicInstructor = onDocumentWritten('instructors/{uid}', (event) =>
  syncPublicCopy(event, 'publicInstructors', publicInstructorCopy));

// ── Email open/click tracking (2026-11-17) ───────────────────────────────────
// For campaign emails that need follow-up (first: instructors who haven't
// finished payment setup). Each recipient gets a random token stored in
// emailRecipients/{token} by the send script; the email's 1×1 image hits
// ?a=open and its buttons hit ?a=click&to=<key>, which records the event and
// redirects. Only these destinations are allowed (no open redirect).
// Opens are approximate: Apple Mail can load images without the person
// reading, and some apps block images. Clicks are reliable.
const EMAIL_LINK_TARGETS = {
  settings: 'https://linguabud.com/dashboard',
  app: 'https://app.linguabud.com',
  instructors: 'https://linguabud.com/instructors',
  home: 'https://linguabud.com',
};
const TRACKING_GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
exports.emailTrack = onRequest({ cors: false }, async (req, res) => {
  const token = String(req.query.t || '');
  const action = req.query.a === 'click' ? 'click' : 'open';
  const dest = EMAIL_LINK_TARGETS[String(req.query.to || '')] || EMAIL_LINK_TARGETS.home;
  if (/^[a-f0-9]{32}$/.test(token)) {
    try {
      const ref = admin.firestore().collection('emailRecipients').doc(token);
      await admin.firestore().runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists) return;
        const now = new Date();
        const d = snap.data();
        const update = action === 'click'
          ? { clicks: (d.clicks || 0) + 1, lastClickAt: now, ...(d.firstClickAt ? {} : { firstClickAt: now }), lastClickTo: String(req.query.to || '') }
          : { opens: (d.opens || 0) + 1, lastOpenAt: now, ...(d.firstOpenAt ? {} : { firstOpenAt: now }) };
        tx.update(ref, update);
      });
    } catch (e) {
      console.error('[emailTrack]', e.message);
    }
  }
  if (action === 'click') {
    res.redirect(302, dest);
  } else {
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Content-Type', 'image/gif');
    res.status(200).send(TRACKING_GIF);
  }
});

// ── Message time correction (2026-11-17) ─────────────────────────────────────
// Messages are stamped with the sender's device clock (timestamp: new Date())
// so they show instantly while sending — serverTimestamp() made just-sent
// messages briefly vanish from the ordered chat. But a phone with a wrong
// clock (one member's was 2 hours fast) then sorted its messages after later
// replies. This fixes the stamp after the fact: if a new message's timestamp
// is more than a minute away from when the server actually received it,
// it's set to the server's time (original kept as clientTimestamp), and so is
// the chat's lastMessageTime when it came from the same send. Clients see the
// update through their listeners and the message moves into place.
exports.normalizeMessageTime = onDocumentCreated('conversations/{convId}/messages/{msgId}', async (event) => {
  const snap = event.data;
  if (!snap) return;
  const d = snap.data() || {};
  const sent = d.timestamp && d.timestamp.toDate ? d.timestamp.toDate() : null;
  const received = snap.createTime ? snap.createTime.toDate() : new Date(event.time);
  if (!sent || Math.abs(sent - received) <= 60000) return;
  const fixed = received; // a Date — stored as a Firestore timestamp
  await snap.ref.update({ timestamp: fixed, clientTimestamp: d.timestamp });
  const convRef = snap.ref.parent.parent;
  await admin.firestore().runTransaction(async (tx) => {
    const conv = await tx.get(convRef);
    const last = conv.exists && conv.data().lastMessageTime;
    const lastMs = last && last.toDate ? last.toDate().getTime() : null;
    if (lastMs !== null && Math.abs(lastMs - sent.getTime()) <= 5000) tx.update(convRef, { lastMessageTime: fixed });
  });
  console.log(`[normalizeMessageTime] ${event.params.convId}/${event.params.msgId}: sender clock off by ${Math.round((sent - received) / 1000)}s, corrected`);
});


// ── Free first lesson (code FREE) — see freeLesson.js ───────────────────────
exports.checkFreeLessonCode = onCall((request) => freeLesson.checkFreeLessonCode(request, { HttpsError }));
exports.bookFreeLesson = onCall((request) => freeLesson.bookFreeLesson(request, { HttpsError, getStripe }));
exports.adminFreeLessonSummary = onCall(async (request) => {
  await assertAdmin(request);
  return freeLesson.adminFreeLessonSummary(admin.firestore());
});
// Pays Stripe instructors for free lessons once the lesson is over (Wise instructors go
// through the weekly Wise run).
exports.payFreeLessonStripePayouts = onSchedule('every 60 minutes', async () => {
  const results = await freeLesson.payFreeLessonStripePayouts(admin.firestore(), getStripe);
  if (results.length) console.log('[FreeLesson] Stripe payouts:', JSON.stringify(results));
});
