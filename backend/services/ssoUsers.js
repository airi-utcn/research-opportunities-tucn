const { run, get } = require('../db');
const { AuthFlowError, emailMatchesDomains } = require('./oidc');
const { notifyAdminsOfPendingProfessor } = require('../utils/notify');

const PROVIDER = 'microsoft';
const USER_COLUMNS = 'id,name,email,role,department,approved,auth_provider,external_id';

/**
 * Maps a verified Microsoft identity to a local user.
 *
 * 1. A user already linked to this Microsoft object ID is returned as-is.
 * 2. Otherwise an existing account with the same email (e.g. created with a
 *    password before SSO existed) is linked to it. This is safe because the
 *    identity comes from the UTCN tenant and the domain was already checked.
 * 3. Otherwise a new account is created. Student-domain emails become approved
 *    students; any other allowed UTCN email becomes a professor awaiting admin
 *    approval, exactly like a professor signing up with a password.
 *
 * Existing users keep their role; SSO never changes it.
 */
async function findOrCreateSsoUser(identity, config) {
  const linked = await get(
    `SELECT ${USER_COLUMNS} FROM users WHERE auth_provider = ? AND external_id = ?`,
    [PROVIDER, identity.subject]
  );
  if (linked) return { user: linked, created: false };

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
    return { user: { ...byEmail, auth_provider: PROVIDER, external_id: identity.subject }, created: false };
  }

  const isStudent = emailMatchesDomains(identity.email, config.studentEmailDomains);
  const role = isStudent ? 'student' : 'professor';
  const approved = isStudent ? 1 : 0;

  try {
    const result = await run(
      'INSERT INTO users (name,email,role,department,password,approved,auth_provider,external_id) VALUES (?,?,?,?,?,?,?,?)',
      [identity.name, identity.email, role, null, null, approved, PROVIDER, identity.subject]
    );
    const user = await get(`SELECT ${USER_COLUMNS} FROM users WHERE id = ?`, [result.lastID]);
    if (role === 'professor') {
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

module.exports = { findOrCreateSsoUser };
