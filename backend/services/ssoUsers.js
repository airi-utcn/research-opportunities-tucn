const { run, get } = require('../db');
const { AuthFlowError, emailDomainIs } = require('./oidc');
const { notifyAdminsOfPendingProfessor } = require('../utils/notify');

const PROVIDER = 'microsoft';
const USER_COLUMNS = 'id,name,email,role,department,approved,auth_provider,external_id';

/**
 * The role an email domain grants on its own:
 * - AUTH_STUDENT_EMAIL_DOMAINS (default student.utcluj.ro) -> student
 * - AUTH_PROFESSOR_EMAIL_DOMAINS (default cs.utcluj.ro,campus.utcluj.ro) -> professor
 * - any other allowed UTCN domain -> null: an admin must approve it manually.
 */
function roleForEmail(email, config) {
  if (emailDomainIs(email, config.studentEmailDomains)) return 'student';
  if (emailDomainIs(email, config.professorEmailDomains)) return 'professor';
  return null;
}

// Re-applied on every sign-in so the email domain stays the source of truth.
// Admins are never changed, and accounts outside the role domains keep
// whatever an admin decided for them.
async function syncRole(user, role) {
  if (user.role === 'admin' || !role) return user;
  if (user.role === role && user.approved) return user;
  await run(
    'UPDATE users SET role = ?, approved = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
    [role, user.id]
  );
  console.info(`Microsoft sign-in: user ${user.id} role ${user.role}/${user.approved ? 'approved' : 'pending'} -> ${role}/approved`);
  return { ...user, role, approved: 1 };
}

/**
 * Maps a verified Microsoft identity to a local user.
 *
 * 1. A user already linked to this Microsoft object ID is used.
 * 2. Otherwise an existing account with the same email (created before
 *    Microsoft sign-in existed) is linked to it. This is safe because the
 *    identity comes from the UTCN tenant and the domain was already checked.
 * 3. Otherwise a new account is created. Student and professor domains are
 *    approved immediately; any other UTCN email becomes a professor awaiting
 *    manual admin approval, and admins are notified.
 */
async function findOrCreateSsoUser(identity, config) {
  const role = roleForEmail(identity.email, config);

  const linked = await get(
    `SELECT ${USER_COLUMNS} FROM users WHERE auth_provider = ? AND external_id = ?`,
    [PROVIDER, identity.subject]
  );
  if (linked) return { user: await syncRole(linked, role), created: false };

  const byEmail = await get(`SELECT ${USER_COLUMNS} FROM users WHERE lower(email) = ?`, [identity.email]);
  if (byEmail) {
    if (byEmail.external_id && byEmail.external_id !== identity.subject) {
      // The email now belongs to a different Microsoft account than the one
      // originally linked (e.g. a reassigned mailbox). Needs an admin.
      throw new AuthFlowError('conflict', `Account ${identity.email} is linked to a different Microsoft identity`);
    }
    await run(
      'UPDATE users SET auth_provider = ?, external_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND external_id IS NULL',
      [PROVIDER, identity.subject, byEmail.id]
    );
    const user = { ...byEmail, auth_provider: PROVIDER, external_id: identity.subject };
    return { user: await syncRole(user, role), created: false };
  }

  const newRole = role || 'professor';
  const approved = role ? 1 : 0;

  try {
    const result = await run(
      'INSERT INTO users (name,email,role,department,password,approved,auth_provider,external_id) VALUES (?,?,?,?,?,?,?,?)',
      [identity.name, identity.email, newRole, null, null, approved, PROVIDER, identity.subject]
    );
    const user = await get(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, [result.lastID]);
    if (!approved) {
      await notifyAdminsOfPendingProfessor({ name: identity.name, email: identity.email });
    }
    return { user, created: true };
  } catch (err) {
    // Two concurrent first logins for the same person: the other one won.
    if (err.code === 'SQLITE_CONSTRAINT') {
      const existing = await get(
        `SELECT ${USER_COLUMNS} FROM users WHERE auth_provider = ? AND external_id = ?`,
        [PROVIDER, identity.subject]
      );
      if (existing) return { user: existing, created: false };
    }
    throw err;
  }
}

module.exports = { findOrCreateSsoUser, roleForEmail };
