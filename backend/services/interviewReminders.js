/**
 * Sends one reminder email per scheduled interview, INTERVIEW_REMINDER_HOURS
 * (default 24) before it starts. Runs inside the API process on a timer.
 *
 * - Interviews booked less than that far in advance get no reminder (the
 *   confirmation email was just sent).
 * - The reminder is claimed atomically (reminder_sent_at) before sending, so it
 *   goes out at most once even if two checks overlap.
 * - Rescheduling clears reminder_sent_at, so the new time gets its own reminder.
 */

const { all, run } = require('../db');
const { emailInterviewReminder } = require('./notificationEmails');

const HOUR_MS = 60 * 60 * 1000;

function settings() {
  const hours = Number(process.env.INTERVIEW_REMINDER_HOURS || 24);
  const interval = Number(process.env.INTERVIEW_REMINDER_INTERVAL_MS || 10 * 60 * 1000);
  return {
    leadMs: (Number.isFinite(hours) && hours > 0 ? hours : 24) * HOUR_MS,
    intervalMs: Number.isFinite(interval) && interval >= 1000 ? interval : 10 * 60 * 1000,
  };
}

async function sendDueReminders(now = Date.now()) {
  const { leadMs } = settings();
  const rows = await all(
    `SELECT iv.id, iv.scheduled_at, s.start_time
     FROM interviews iv
     JOIN interview_slots s ON CAST(s.id AS TEXT) = CAST(iv.slot_id AS TEXT)
     WHERE iv.status = 'scheduled' AND iv.reminder_sent_at IS NULL`
  );

  let sent = 0;
  for (const row of rows) {
    // Times are stored as ISO strings; compare as dates, not text.
    const start = new Date(row.start_time).getTime();
    const bookedAt = new Date(row.scheduled_at || 0).getTime();
    if (!Number.isFinite(start) || start <= now || start - now > leadMs) continue;
    if (Number.isFinite(bookedAt) && start - bookedAt <= leadMs) continue;

    const claim = await run(
      'UPDATE interviews SET reminder_sent_at = ? WHERE id = ? AND reminder_sent_at IS NULL',
      [new Date(now).toISOString(), row.id]
    );
    if (claim.changes !== 1) continue;
    if (await emailInterviewReminder(row.id)) sent += 1;
  }
  return sent;
}

let timer = null;

function startInterviewReminders() {
  if (timer || process.env.INTERVIEW_REMINDERS === 'off') return;
  const { intervalMs } = settings();
  const tick = () => sendDueReminders().catch(error => console.error('Interview reminder check failed:', error));
  timer = setInterval(tick, intervalMs);
  timer.unref();
  // First check shortly after boot, once the schema repair has run.
  setTimeout(tick, Math.min(intervalMs, 5000)).unref();
}

module.exports = { startInterviewReminders, sendDueReminders };
