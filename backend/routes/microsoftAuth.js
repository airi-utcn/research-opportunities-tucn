const express = require('express');
const rateLimit = require('express-rate-limit');
const {
  AuthConfigurationError,
  AuthFlowError,
  getMicrosoftAuthConfig,
  getOidcMetadata,
  createRandomToken,
  createPkcePair,
  buildAuthorizationUrl,
  exchangeAuthorizationCode,
  verifyIdToken,
  resolveAuthenticatedIdentity,
  sealTransaction,
  unsealTransaction,
  safeReturnTo,
  safeEqual,
} = require('../services/oidc');
const { findOrCreateSsoUser } = require('../services/ssoUsers');
const { cleanUser } = require('../utils/validation');
const { baseCookieOptions } = require('../utils/cookies');
const { COOKIE_NAME, cookieOptions, signToken } = require('../middleware/auth');

const router = express.Router();

const OIDC_COOKIE = 'tucn_ms_oidc';
// Browser-side path: nginx (prod) and the Vite proxy (dev) both expose the API under /api.
const OIDC_COOKIE_PATH = '/api/auth/microsoft';

// Many students share the university's public IPs, so this is deliberately
// looser than the password-login limiter.
const ssoLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: Number(process.env.SSO_RATE_LIMIT || 100),
  standardHeaders: true,
  legacyHeaders: false,
});

function oidcCookieOptions() {
  return {
    ...baseCookieOptions(),
    // Must be sent on the top-level redirect back from login.microsoftonline.com.
    sameSite: 'lax',
    httpOnly: true,
    path: OIDC_COOKIE_PATH,
    maxAge: 10 * 60 * 1000,
  };
}

function clearOidcCookie(res) {
  const { maxAge, ...options } = oidcCookieOptions();
  res.clearCookie(OIDC_COOKIE, options);
}

function loadConfig() {
  try {
    return getMicrosoftAuthConfig();
  } catch (error) {
    console.error('Microsoft sign-in configuration error:', error.message);
    return undefined;
  }
}

function frontendUrl(config, path) {
  const base = config?.baseUrl || process.env.AUTH_URL || process.env.PUBLIC_APP_URL || '';
  return `${base.replace(/\/+$/, '')}${path}`;
}

function redirectWithError(res, config, code) {
  clearOidcCookie(res);
  res.redirect(frontendUrl(config, `/login?authError=${encodeURIComponent(code)}`));
}

// Lets the login page decide whether to show the Microsoft button.
router.get('/auth/providers', (req, res) => {
  const config = loadConfig();
  res.json({
    microsoft: config ? { enabled: true, label: config.providerLabel } : { enabled: false },
  });
});

router.get('/auth/microsoft/login', ssoLimiter, async (req, res) => {
  const config = loadConfig();
  if (!config) return redirectWithError(res, config, 'config');

  try {
    const metadata = await getOidcMetadata(config);
    const state = createRandomToken();
    const nonce = createRandomToken();
    const { verifier, challenge } = createPkcePair();
    const returnTo = safeReturnTo(req.query.returnTo, '/login');

    const transaction = await sealTransaction({ state, nonce, codeVerifier: verifier, returnTo });
    res.cookie(OIDC_COOKIE, transaction, oidcCookieOptions());
    res.redirect(buildAuthorizationUrl({ config, metadata, state, nonce, codeChallenge: challenge }).toString());
  } catch (error) {
    console.error('Could not start Microsoft sign-in', error);
    redirectWithError(res, config, 'config');
  }
});

router.get('/auth/microsoft/callback', ssoLimiter, async (req, res) => {
  const config = loadConfig();
  if (!config) return redirectWithError(res, config, 'config');

  const { state, code, error: providerError } = req.query;

  let transaction;
  try {
    const raw = req.cookies?.[OIDC_COOKIE];
    if (!raw) throw new Error('missing transaction cookie');
    transaction = await unsealTransaction(raw);
  } catch {
    return redirectWithError(res, config, 'state');
  }

  if (typeof state !== 'string' || !safeEqual(state, transaction.state)) {
    return redirectWithError(res, config, 'state');
  }
  if (providerError) {
    console.warn('Microsoft sign-in was rejected by the provider:', String(providerError));
    return redirectWithError(res, config, 'access_denied');
  }
  if (typeof code !== 'string' || !code) {
    return redirectWithError(res, config, 'auth');
  }

  try {
    const metadata = await getOidcMetadata(config);
    const tokens = await exchangeAuthorizationCode({ config, metadata, code, codeVerifier: transaction.codeVerifier });
    const claims = await verifyIdToken({ config, metadata, tokens, nonce: transaction.nonce });
    const identity = await resolveAuthenticatedIdentity({ config, metadata, tokens, claims });
    const { user: row } = await findOrCreateSsoUser(identity, config);

    // Same rule as password login: unapproved professors get no session.
    if (row.role === 'professor' && !row.approved) {
      return redirectWithError(res, config, 'pending');
    }

    const user = cleanUser(row);
    clearOidcCookie(res);
    res.cookie(COOKIE_NAME, signToken(user), cookieOptions());
    res.redirect(frontendUrl(config, safeReturnTo(transaction.returnTo, '/login')));
  } catch (error) {
    const code = error instanceof AuthFlowError ? error.code
      : error instanceof AuthConfigurationError ? 'config'
        : 'auth';
    console.error('Microsoft sign-in failed:', error.message);
    redirectWithError(res, config, code);
  }
});

module.exports = router;
