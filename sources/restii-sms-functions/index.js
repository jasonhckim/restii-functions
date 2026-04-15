const functions = require('firebase-functions');
const admin = require('firebase-admin');
const twilio = require('twilio');
const axios = require('axios');

admin.initializeApp();

// Twilio credentials from Firebase config
const accountSid = functions.config().twilio?.account_sid;
const authToken = functions.config().twilio?.auth_token;
const twilioPhoneNumber = functions.config().twilio?.phone_number;
const notificationPhoneNumbers = functions.config().notification?.phone_number;

// Slack webhook URL from Firebase config
const slackWebhookUrl = functions.config().slack?.webhook_url;

let twilioClient = null;
if (accountSid && authToken) {
  twilioClient = twilio(accountSid, authToken);
}

/**
 * Parse phone numbers from config (supports comma-separated list)
 */
function getPhoneNumbers() {
  if (!notificationPhoneNumbers) {
    return [];
  }
  return notificationPhoneNumbers
    .split(',')
    .map((num) => num.trim())
    .filter((num) => num.length > 0);
}

/**
 * Send SMS notification via Twilio to all configured numbers
 */
async function sendSMS(message) {
  if (!twilioClient) {
    console.error('Twilio client not configured');
    return false;
  }

  const phoneNumbers = getPhoneNumbers();
  if (phoneNumbers.length === 0) {
    console.error('No phone numbers configured');
    return false;
  }

  console.log(`Sending SMS to ${phoneNumbers.length} recipient(s)`);

  const results = await Promise.allSettled(
      phoneNumbers.map((to) =>
        twilioClient.messages.create({
          body: message,
          from: twilioPhoneNumber,
          to: to,
        })
      )
  );

  let successCount = 0;
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') {
      console.log(`✓ SMS sent to ${phoneNumbers[index]}: ${result.value.sid}`);
      successCount++;
    } else {
      console.error(`✗ Failed to send SMS to ${phoneNumbers[index]}:`, result.reason);
    }
  });

  return successCount > 0;
}

/**
 * Format order ID for SMS
 */
function formatOrderId(orderId) {
  if (!orderId) return 'unknown';
  if (orderId.length > 20) {
    return `${orderId.substring(0, 8)}...${orderId.substring(orderId.length - 4)}`;
  }
  return orderId;
}

/**
 * Format date/time in PST timezone
 */
function formatPSTDateTime(date = new Date()) {
  return date.toLocaleString('en-US', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

/**
 * Send Slack notification via webhook (FASTEST - instant delivery)
 */
async function sendSlackNotification(message, color = 'warning') {
  if (!slackWebhookUrl) {
    console.warn('Slack webhook URL not configured - skipping Slack notification');
    return false;
  }

  try {
    const payload = {
      text: '🖨️ Restii Print Job Alert',
      attachments: [
        {
          color: color,
          text: message,
          footer: 'Restii Printer Monitor',
          ts: Math.floor(Date.now() / 1000),
        },
      ],
    };

    const response = await axios.post(slackWebhookUrl, payload, {
      headers: { 'Content-Type': 'application/json' },
      timeout: 5000, // 5 second timeout
    });

    if (response.status === 200) {
      console.log('✓ Slack notification sent successfully');
      return true;
    } else {
      console.error(`✗ Slack notification failed with status: ${response.status}`);
      return false;
    }
  } catch (error) {
    console.error('✗ Failed to send Slack notification:', error.message);
    return false;
  }
}

/**
 * Send notification via both Slack (fast) and SMS (backup)
 */
async function sendNotification(slackMsg, smsMsg, color = 'warning') {
  const results = await Promise.allSettled([
    sendSlackNotification(slackMsg, color), // Slack is fastest
    sendSMS(smsMsg), // SMS as backup
  ]);

  const slackSuccess = results[0].status === 'fulfilled' && results[0].value;
  const smsSuccess = results[1].status === 'fulfilled' && results[1].value;

  // Return true if at least one succeeded
  return slackSuccess || smsSuccess;
}

/**
 * Convert Firestore Timestamp to milliseconds
 */
function timestampToMillis(timestamp) {
  if (!timestamp) return null;
  
  if (typeof timestamp.toMillis === 'function') {
    return timestamp.toMillis();
  } else if (timestamp._seconds) {
    return timestamp._seconds * 1000 + (timestamp._nanoseconds || 0) / 1000000;
  } else if (typeof timestamp === 'number') {
    return timestamp;
  } else if (timestamp instanceof Date) {
    return timestamp.getTime();
  }
  return null;
}

const restaurantCache = new Map();
const CACHE_TTL = 10 * 60 * 1000; // 10 minutes

async function getRestaurantInfo(restId) {
  const fallback = { name: restId, emoji: '🍽️' };
  if (!restId || restId === 'unknown') return fallback;

  const cached = restaurantCache.get(restId);
  if (cached && Date.now() - cached.fetchedAt < CACHE_TTL) {
    return cached;
  }

  try {
    const doc = await admin.firestore().collection('restaurants').doc(restId).get();
    if (doc.exists) {
      const data = doc.data();
      const info = {
        name: data.name || data.restaurantName || restId,
        emoji: data.emoji || '🍽️',
        fetchedAt: Date.now(),
      };
      restaurantCache.set(restId, info);
      return info;
    }
  } catch (err) {
    console.error(`Failed to fetch restaurant info for ${restId}:`, err.message);
  }

  restaurantCache.set(restId, { ...fallback, fetchedAt: Date.now() });
  return fallback;
}

/**
 * Check if error persisted for more than 1 minute
 * Returns: { shouldNotify: boolean, errorDurationSeconds: number }
 */
function checkErrorDuration(errorStartTime, currentTime) {
  const oneMinute = 60 * 1000; // 1 minute in milliseconds
  
  if (!errorStartTime) {
    return { shouldNotify: false, errorDurationSeconds: 0 };
  }
  
  const errorStartMillis = timestampToMillis(errorStartTime);
  if (!errorStartMillis) {
    return { shouldNotify: false, errorDurationSeconds: 0 };
  }
  
  const duration = currentTime - errorStartMillis;
  const durationSeconds = Math.round(duration / 1000);
  const shouldNotify = duration >= oneMinute;
  
  return { shouldNotify, errorDurationSeconds: durationSeconds };
}

/**
 * Main function: Sends notifications when printJob status changes
 * CRITICAL: Catches ALL error states, even brief ones
 */
exports.notifyPrintJobStatus = functions.firestore
  .document('printJobs/{jobId}')
  .onUpdate(async (change, context) => {
    const jobId = context.params.jobId;
    const before = change.before.data();
    const after = change.after.data();
    
    const oldStatus = before.status;
    const newStatus = after.status;
    const statusChanged = oldStatus !== newStatus;

    // #region agent log
    console.log(`[DEBUG-d2639d] notifyPrintJobStatus: jobId=${jobId} ${oldStatus}→${newStatus} changed=${statusChanged} table=${after.tableId} error=${after.error} hasErrorStart=${!!after.errorStartTime}`);
    // #endregion
    
    // Skip if status didn't change (e.g., only lastErrorNotificationTime was updated by scheduled function)
    if (!statusChanged) {
      return null;
    }
    
    console.log(`Status: ${oldStatus} → ${newStatus} (Job: ${jobId}) [CHANGED]`);
    
    const formattedId = formatOrderId(jobId);
    const tableId = after.tableId || 'unknown';
    const restId = after.restId || 'unknown';
    let message = '';
    let slackMessage = '';
    let color = 'warning';
    let shouldSend = false;
    let notificationType = '';
    
    // PRIORITY 1: ERROR status - only track when error starts, don't notify here
    // Persistent error notifications are handled by the scheduled function
    if (newStatus === 'error' && oldStatus !== 'error') {
      // First time entering error state - set errorStartTime
      const errorStartTime = after.errorStartTime;
      if (!errorStartTime) {
        await admin.firestore()
          .collection('printJobs')
          .doc(jobId)
          .update({
            errorStartTime: admin.firestore.FieldValue.serverTimestamp()
          });
        console.log(`[Error Tracking] Job ${jobId} entered error state - tracking start time, scheduled function will notify after 1 min`);
      }
      // Don't send notification here - let the scheduled function handle it
      return null;
    }
    // PRIORITY 2: ERROR → COMPLETED transition
    else if (oldStatus === 'error' && newStatus === 'completed') {
      const now = Date.now();
      const errorStartTime = before.errorStartTime;
      
      // If no errorStartTime, it was a brief error - skip notification
      if (!errorStartTime) {
        console.log(`[Error Recovery] Job ${jobId} - error recovered but no errorStartTime, skipping notification`);
        // Clear any tracking timestamps
        await admin.firestore()
          .collection('printJobs')
          .doc(jobId)
          .update({
            errorStartTime: admin.firestore.FieldValue.delete(),
            lastErrorNotificationTime: admin.firestore.FieldValue.delete()
          });
        return null;
      }
      
      const { shouldNotify, errorDurationSeconds } = checkErrorDuration(errorStartTime, now);
      
      // Clear error tracking timestamps
      await admin.firestore()
        .collection('printJobs')
        .doc(jobId)
        .update({
          errorStartTime: admin.firestore.FieldValue.delete(),
          lastErrorNotificationTime: admin.firestore.FieldValue.delete()
        });
      
      // Only notify if error persisted for >= 1 minute
      if (shouldNotify) {
        const pstTime = formatPSTDateTime();
        const { name: restaurantName } = await getRestaurantInfo(restId);
        message = `✅ Order ID: ${formattedId}\nTable: ${tableId}\nStatus: RECOVERED & COMPLETED\nWas in error for ${errorDurationSeconds}s, now completed successfully.`;
        slackMessage = `✅ *Error Resolved & Completed*\n\n*Order ID:* ${formattedId}\n*Table:* ${tableId}\n*Restaurant:* ${restaurantName}\n*Previous Status:* ERROR (${errorDurationSeconds}s)\n*Current Status:* COMPLETED\n*Time:* ${pstTime}`;
        color = 'good'; // Green in Slack
        shouldSend = true;
        notificationType = 'error_recovered_completed';
      } else {
        console.log(`[Error Recovery] Job ${jobId} - error recovered after ${errorDurationSeconds}s (< 1 min), skipping notification`);
        return null; // Brief error, no need to notify
      }
    }
    // PRIORITY 3: ERROR → PENDING (retry) - keep errorStartTime so we know it had an error, clear notification tracking
    else if (oldStatus === 'error' && newStatus === 'pending') {
      await admin.firestore()
        .collection('printJobs')
        .doc(jobId)
        .update({
          lastErrorNotificationTime: admin.firestore.FieldValue.delete()
        });
      console.log(`[Error Recovery] Job ${jobId} - error → pending (retry), kept errorStartTime for completion tracking`);
      return null;
    }
    // PRIORITY 4: COMPLETED (but not from error)
    // DISABLED: Skip immediate completion notifications - only notify errors > 1 min and recoveries
    // else if (newStatus === 'completed' && oldStatus !== 'completed' && oldStatus !== 'error') {
    //   const pstTime = formatPSTDateTime();
    //   message = `✅ Order ID: ${formattedId}\nTable: ${tableId}\nStatus: COMPLETE\nPrinted successfully.`;
    //   slackMessage = `✅ *Print Job Completed*\n\n*Order ID:* ${formattedId}\n*Table:* ${tableId}\n*Restaurant:* ${restId}\n*Status:* COMPLETED\n*Time:* ${pstTime}`;
    //   color = 'good'; // Green in Slack
    //   shouldSend = true;
    //   notificationType = 'completed';
    // }
    // Catch-all: clean up error tracking when transitioning away from error to any other status
    else if (oldStatus === 'error' && newStatus !== 'error') {
      await admin.firestore()
        .collection('printJobs')
        .doc(jobId)
        .update({
          errorStartTime: admin.firestore.FieldValue.delete(),
          lastErrorNotificationTime: admin.firestore.FieldValue.delete()
        });
      console.log(`[Error Recovery] Job ${jobId} - error → ${newStatus}, cleaned up tracking timestamps`);
      return null;
    }
    
    if (shouldSend && message) {
      // Send via Slack (fastest) + SMS (backup)
      // Use formatted Slack message if available, otherwise use SMS message
      const slackMsg = slackMessage || message;
      const success = await sendNotification(slackMsg, message, color);
      
      // Log notification regardless of success
      await admin.firestore().collection('notifications').add({
        jobId: jobId,
        type: notificationType,
        status: newStatus,
        oldStatus: oldStatus,
        message: message,
        slackMessage: slackMessage,
        sentAt: admin.firestore.FieldValue.serverTimestamp(),
        phoneNumbers: getPhoneNumbers(),
        slackEnabled: !!slackWebhookUrl,
        notificationSent: success,
      });
      
      return success;
    }
    
    return null;
  });

/**
 * Test endpoint: Send test notifications (Slack + SMS)
 */
exports.testNotifications = functions.https.onRequest(async (req, res) => {
  const pstTime = formatPSTDateTime();
  const testMessage = `🧪 Test Notification from Restii Printer\nTime: ${pstTime}`;
  const testSlackMessage = `🧪 *Test Notification*\n\nTesting Slack + SMS notifications\n*Time:* ${pstTime}`;
  
  const phoneNumbers = getPhoneNumbers();
  console.log(`Testing notifications:`);
  console.log(`- Slack: ${slackWebhookUrl ? 'configured' : 'not configured'}`);
  console.log(`- SMS: ${phoneNumbers.length} number(s)`);
  
  const slackSuccess = await sendSlackNotification(testSlackMessage, 'good');
  const smsSuccess = await sendSMS(testMessage);
  
  const results = [];
  if (slackSuccess) results.push('Slack');
  if (smsSuccess) results.push(`SMS (${phoneNumbers.length} recipient(s))`);
  
  if (results.length > 0) {
    res.status(200).send(`✅ Test notifications sent via: ${results.join(', ')}`);
  } else {
    res.status(500).send('❌ Failed to send notifications. Check logs and configuration.');
  }
});

/**
 * Legacy test endpoint for backward compatibility
 */
exports.testSMS = exports.testNotifications;

/**
 * Scheduled function: Check for errors that have persisted > 1 minute
 * Runs every minute to catch errors that haven't been updated
 */
exports.checkPersistentErrors = functions.pubsub
  .schedule('*/1 * * * *')  // Every 1 minute (cron format)
  .timeZone('America/Los_Angeles')
  .onRun(async (context) => {
    const now = Date.now();
    
    // Find all printJobs in error state
    const errorJobs = await admin.firestore()
      .collection('printJobs')
      .where('status', '==', 'error')
      .get();
    
    console.log(`[Scheduled Check] Found ${errorJobs.size} jobs in error state`);

    for (const doc of errorJobs.docs) {
      const jobData = doc.data();
      const jobId = doc.id;
      const errorStartTime = jobData.errorStartTime;
      const lastNotificationTime = jobData.lastErrorNotificationTime;
      
      // Skip if no errorStartTime (shouldn't happen, but safety check)
      if (!errorStartTime) {
        continue;
      }
      
      // Check if error has persisted for more than 1 minute
      const { shouldNotify, errorDurationSeconds } = checkErrorDuration(errorStartTime, now);
      
      if (!shouldNotify) {
        continue; // Error hasn't been around for 1 minute yet
      }
      
      // Check if we already notified for this error period
      const errorStartMillis = timestampToMillis(errorStartTime);
      const lastNotificationMillis = timestampToMillis(lastNotificationTime);
      
      // Only notify if we haven't notified for this error period yet
      // We've notified if lastNotificationTime exists and is after errorStartTime
      const alreadyNotified = lastNotificationMillis && lastNotificationMillis >= errorStartMillis;
      
      if (!alreadyNotified) {
        const formattedId = formatOrderId(jobId);
        const tableId = jobData.tableId || 'unknown';
        const restId = jobData.restId || 'unknown';
        const errorMsg = jobData.error || 'Unknown error';
        const pstTime = formatPSTDateTime();
        const { name: restaurantName } = await getRestaurantInfo(restId);
        
        const message = `⚠️ Order ID: ${formattedId}\nTable: ${tableId}\nStatus: ERROR\nReason: ${errorMsg}`;
        const slackMessage = `⚠️ *CRITICAL: Print Job Error*\n\n*Order ID:* ${formattedId}\n*Table:* ${tableId}\n*Restaurant:* ${restaurantName}\n*Status:* ERROR\n*Reason:* ${errorMsg}\n*Time:* ${pstTime}`;
        
        console.log(`[Scheduled Check] Sending notification for ${jobId} - error persisted ${errorDurationSeconds}s`);
        
        // Mark that we've notified for this error period BEFORE sending
        // This prevents race conditions if the function runs multiple times
        await admin.firestore()
          .collection('printJobs')
          .doc(jobId)
          .update({
            lastErrorNotificationTime: admin.firestore.FieldValue.serverTimestamp()
          });
        
        // Send notification (ONLY ONCE)
        const success = await sendNotification(slackMessage, message, 'danger');
        
        // Log notification
        await admin.firestore().collection('notifications').add({
          jobId: jobId,
          type: 'error',
          status: 'error',
          oldStatus: 'error',
          message: message,
          slackMessage: slackMessage,
          sentAt: admin.firestore.FieldValue.serverTimestamp(),
          phoneNumbers: getPhoneNumbers(),
          slackEnabled: !!slackWebhookUrl,
          notificationSent: success,
          triggeredBy: 'scheduled_check'
        });
        
        console.log(`[Scheduled Check] Notification sent for ${jobId} - error persisted ${errorDurationSeconds}s`);
      } else {
        console.log(`[Scheduled Check] Skipping ${jobId} - already notified (lastNotification: ${lastNotificationMillis}, errorStart: ${errorStartMillis})`);
      }
    }
    
    return null;
  });

/**
 * Daily cleanup of old notification logs (30+ days)
 */
exports.cleanupOldNotifications = functions.pubsub
  .schedule('every 24 hours')
  .onRun(async (context) => {
    const thirtyDaysAgo = new Date();
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
    
    const oldNotifications = await admin.firestore()
      .collection('notifications')
      .where('sentAt', '<', thirtyDaysAgo)
      .get();
    
    const batch = admin.firestore().batch();
    oldNotifications.docs.forEach((doc) => {
      batch.delete(doc.ref);
    });
    
    await batch.commit();
    console.log(`Deleted ${oldNotifications.size} old notifications`);
    return null;
  });

/**
 * Notify ERROR and RECOVERY status changes to Slack
 * Only triggers on: entering error state, or recovering from error state
 * For error→completed with error duration >= 1 min, shows distinct "Error Recovered and Completed" alert
 */
exports.notifyAllStatusChanges = functions.firestore
  .document('printJobs/{jobId}')
  .onUpdate(async (change, context) => {
    const jobId = context.params.jobId;
    const before = change.before.data();
    const after = change.after.data();

    const oldStatus = before.status;
    const newStatus = after.status;

    // #region agent log
    console.log(`[DEBUG-d2639d] notifyAllStatusChanges: jobId=${jobId} ${oldStatus}→${newStatus} table=${after.tableId} error=${after.error} slackErrorAlertSent=${!!after.slackErrorAlertSent}`);
    // #endregion

    if (oldStatus === newStatus) {
      return null;
    }

    const isEnteringError = newStatus === 'error' && oldStatus !== 'error';
    const isRecovery = newStatus === 'completed' && oldStatus !== 'completed'
        && (before.slackErrorAlertSent || after.slackErrorAlertSent);

    if (!isEnteringError && !isRecovery) {
      return null;
    }

    // #region agent log
    console.log(`[DEBUG-d2639d] notifyAllStatusChanges WILL NOTIFY: jobId=${jobId} isEnteringError=${isEnteringError} isRecovery=${isRecovery} slackErrorAlertSent=${!!before.slackErrorAlertSent || !!after.slackErrorAlertSent}`);
    // #endregion

    const alertsWebhookUrl = functions.config().slack?.alerts_webhook_url || slackWebhookUrl;
    if (!alertsWebhookUrl) {
      console.warn('Slack alerts webhook URL not configured - skipping alert notification');
      return null;
    }

    const formattedId = formatOrderId(jobId);
    const tableId = after.tableId || 'unknown';
    const restId = after.restId || 'unknown';
    const errorMsg = after.error || null;
    const pstTime = formatPSTDateTime();

    const { name: restaurantName, emoji: restaurantEmoji } = await getRestaurantInfo(restId);

    let color, statusEmoji, statusTitle;

    if (isEnteringError) {
      color = 'danger';
      statusEmoji = '❌';
      statusTitle = 'Error Detected';
    } else {
      color = 'good';
      statusEmoji = '✅';
      statusTitle = 'Order Completed';
    }

    let slackMessage = `${restaurantEmoji} *${restaurantName}*\n\n`;
    slackMessage += `${statusEmoji} *${statusTitle}*\n\n`;
    slackMessage += `*Order ID:* ${formattedId}\n`;
    slackMessage += `*Table:* ${tableId}\n`;

    if (isEnteringError) {
      slackMessage += `*Status:* ERROR\n`;
      if (errorMsg) {
        slackMessage += `*Error:* ${errorMsg}\n`;
      }
    } else {
      slackMessage += `*Status:* ${oldStatus.toUpperCase()} → COMPLETED\n`;
    }

    slackMessage += `*Time:* ${pstTime}`;

    try {
      const payload = {
        text: `${restaurantEmoji} ${restaurantName} - Print Job Alert`,
        attachments: [
          {
            color: color,
            text: slackMessage,
            footer: 'Restii Printer Monitor',
            ts: Math.floor(Date.now() / 1000),
          },
        ],
      };

      const response = await axios.post(alertsWebhookUrl, payload, {
        headers: { 'Content-Type': 'application/json' },
        timeout: 5000,
      });

      if (response.status === 200) {
        console.log(`✓ Alert sent for ${jobId} (${restaurantName}): ${oldStatus} → ${newStatus}`);
        if (isEnteringError) {
          await admin.firestore()
            .collection('printJobs')
            .doc(jobId)
            .update({ slackErrorAlertSent: true });
          console.log(`[Flag] Job ${jobId} - set slackErrorAlertSent=true`);
        }
        if (isRecovery) {
          await admin.firestore()
            .collection('printJobs')
            .doc(jobId)
            .update({
              slackErrorAlertSent: admin.firestore.FieldValue.delete(),
              errorStartTime: admin.firestore.FieldValue.delete(),
              lastErrorNotificationTime: admin.firestore.FieldValue.delete()
            });
          console.log(`[Cleanup] Job ${jobId} - cleared slackErrorAlertSent and error tracking after recovery`);
        }
        return true;
      } else {
        console.error(`✗ Alert notification failed with status: ${response.status}`);
        return false;
      }
    } catch (error) {
      console.error('✗ Failed to send alert notification:', error.message);
      return false;
    }
  });

