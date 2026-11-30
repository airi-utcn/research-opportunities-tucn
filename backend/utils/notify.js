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

// Tells every admin that a UTCN account outside the student/professor email
// domains signed in for the first time and needs manual approval.
async function notifyAdminsOfPendingProfessor({ name, email }) {
  const admins = await all("SELECT id FROM users WHERE role = 'admin'").catch(() => []);
  await Promise.all(admins.map(admin => createNotification({
    userId: admin.id,
    type: 'professor_pending',
    title: 'Professor Pending Approval',
    message: `${name} (${email}) signed in with a UTCN account and is awaiting approval to publish opportunities.`,
    linkUrl: '/admin',
  })));
}

module.exports = { createNotification, notifyAdminsOfPendingProfessor };
