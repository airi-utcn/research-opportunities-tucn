const express = require('express');
const bcrypt = require('bcryptjs');
const rateLimit = require('express-rate-limit');
const { get } = require('../db');
const { asyncHandler, httpError } = require('../utils/errors');
const { cleanUser, validateLogin, asString } = require('../utils/validation');
const { COOKIE_NAME, cookieOptions, clearCookieOptions, signToken, requireAuth } = require('../middleware/auth');

const router = express.Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.AUTH_RATE_LIMIT || 20),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many auth attempts, please try again later' },
});

// Students and professors sign in only with their UTCN Microsoft account
// (routes/microsoftAuth.js); there is no public signup. Password login is kept
// solely as a break-glass entry for the admin account (seeded by seed-admin.js),
// so the platform stays manageable if Microsoft sign-in is misconfigured.
router.post('/login', authLimiter, asyncHandler(async (req, res) => {
  const validationError = validateLogin(req.body);
  if (validationError) throw httpError(400, validationError);

  const email = asString(req.body.email).toLowerCase();
  const row = await get('SELECT id,name,email,role,department,password,approved FROM users WHERE lower(email) = ?', [email]);
  // Accounts created through Microsoft sign-in have no password.
  if (!row || !row.password || !bcrypt.compareSync(req.body.password, row.password)) {
    throw httpError(401, 'Invalid credentials');
  }
  if (row.role !== 'admin') {
    throw httpError(403, 'Please sign in with your UTCN Microsoft account');
  }

  const user = cleanUser(row);
  res.cookie(COOKIE_NAME, signToken(user), cookieOptions());
  res.json({ user });
}));

router.post('/logout', (req, res) => {
  res.clearCookie(COOKIE_NAME, clearCookieOptions());
  res.json({ ok: true });
});

router.get('/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

module.exports = router;
