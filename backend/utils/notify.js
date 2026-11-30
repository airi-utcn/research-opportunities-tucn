const { run, all } = require('../db');

// Best-effort notification creation. A failure here must never block the
// underlying action (applying, answering, approving, etc.), so errors are
// logged and swallowed — mirroring the existing notification behavior.
async function createNotification({ userId, type, title, message, linkUrl }) {
  if (!userId || !title) return;
  await run(
    'INSERT INTO notifications (user_id, type, title, message, link_url) VALUES (?, ?, ?, ?, ?)',
    [String(userId), type || null, title, message || null, linkUrl || null]
  ).catch(err => console.error('Failed to create notification', err));
}

// Tells every admin that a professor account is waiting for approval. Used by
// both password signup and the first Microsoft sign-in of a staff account.
async function notifyAdminsOfPendingProfessor({ name, email }) {
  const admins = await all("SELECT id FROM users WHERE role = 'admin'").catch(() => []);
  await Promise.all(admins.map(admin => createNotification({
    userId: admin.id,
    type: 'professor_pending',
    title: 'Professor Pending Approval',
    message: `${name} (${email}) signed up as a professor and is awaiting approval.`,
    linkUrl: '/admin',
  })));
}

module.exports = { createNotification, notifyAdminsOfPendingProfessor };
