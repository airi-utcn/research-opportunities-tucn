/**
 * Sign-in with UTCN Microsoft (Entra ID) accounts.
 *
 * The app is an OpenID Connect client of the university's Keycloak (realm
 * UTEntraID, run by SIA), which brokers the Entra ID login. `kc_idp_hint`
 * sends users straight to the Entra ID identity provider instead of the
 * Keycloak login page.
 *
 * Ported from the AIRi@UTCN website (airi-utcn/ai-institute-site,
 * web/src/lib/auth/oidc.js and config.js): authorization-code flow with PKCE,
 * state and nonce, and local verification of the ID token against the
 * issuer's JWKS before any claim is trusted.
 */

const crypto = require('crypto');

const DEFAULT_ISSUER = 'https://auth.sia.utcluj.ro/realms/UTEntraID';
// Alias of the Entra ID identity provider inside that Keycloak realm.
const DEFAULT_IDP_HINT = 'UTAzure';
const METADATA_TTL_MS = 60 * 60 * 1000;
const metadataCache = new Map();
const jwksCache = new Map();

// jose is ESM-only; a dynamic import works on every supported Node version.
let josePromise;
function loadJose() {
  if (!josePromise) josePromise = import('jose');
  return josePromise;
}

class AuthConfigurationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AuthConfigurationError';
  }
}

class AuthFlowError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'AuthFlowError';
    this.code = code;
    this.cause = cause;
  }
}

const clean = value => (typeof value === 'string' ? value.trim() : '');
const normaliseIssuer = value => clean(value).replace(/\/+$/, '');

const parseList = value => clean(value)
  .split(',')
  .map(item => item.trim().toLowerCase().replace(/^[@.]+/, ''))
  .filter(Boolean);

function getPublicBaseUrl() {
  const configured = clean(process.env.AUTH_URL) || clean(process.env.PUBLIC_APP_URL);
  if (!configured) return 'http://localhost:3000';
  return configured.replace(/\/+$/, '');
}

/**
 * Returns the Microsoft sign-in configuration, or null when it is not
 * configured (the login button is then hidden). Throws when it is only
 * partially configured, so a deployment mistake is loud rather than silent.
 */
function getMicrosoftAuthConfig() {
  const issuer = normaliseIssuer(clean(process.env.AUTH_OIDC_ISSUER) || DEFAULT_ISSUER);
  const clientId = clean(process.env.AUTH_CLIENT_ID);
  const clientSecret = clean(process.env.AUTH_CLIENT_SECRET);

  if (!clientId && !clientSecret) return null;

  const missing = [];
  if (!clientId) missing.push('AUTH_CLIENT_ID');
  if (!clientSecret) missing.push('AUTH_CLIENT_SECRET');
  if (missing.length > 0) {
    throw new AuthConfigurationError(`Missing Microsoft sign-in configuration: ${missing.join(', ')}`);
  }

  const baseUrl = getPublicBaseUrl();
  const allowedEmailDomains = parseList(process.env.AUTH_ALLOWED_EMAIL_DOMAINS || 'utcluj.ro');
  // Role domains match exactly (no subdomains): the email domain alone decides
  // who is a student and who is a professor.
  const studentEmailDomains = parseList(process.env.AUTH_STUDENT_EMAIL_DOMAINS || 'student.utcluj.ro');
  const professorEmailDomains = parseList(process.env.AUTH_PROFESSOR_EMAIL_DOMAINS || 'cs.utcluj.ro,campus.utcluj.ro');

  return {
    issuer,
    clientId,
    clientSecret,
    redirectUri: clean(process.env.AUTH_REDIRECT_URI) || `${baseUrl}/api/auth/microsoft/callback`,
    baseUrl,
    scopes: clean(process.env.AUTH_SCOPES) || 'openid profile email',
    idpHint: clean(process.env.AUTH_IDP_HINT) || DEFAULT_IDP_HINT,
    prompt: clean(process.env.AUTH_PROMPT),
    providerLabel: clean(process.env.AUTH_PROVIDER_LABEL) || 'Continue with UTCN account',
    allowedEmailDomains,
    studentEmailDomains,
    professorEmailDomains,
  };
}

function requiredEndpoint(metadata, key) {
  const value = clean(metadata?.[key]);
  if (!value) throw new AuthFlowError('config', `The identity provider metadata is missing ${key}`);
  return value;
}

async function getOidcMetadata(config) {
  const cached = metadataCache.get(config.issuer);
  if (cached && cached.expiresAt > Date.now()) return cached.value;

  const discoveryUrl = new URL('.well-known/openid-configuration', `${config.issuer}/`);
  let response;
  try {
    response = await fetch(discoveryUrl, { headers: { accept: 'application/json' } });
  } catch (error) {
    throw new AuthFlowError('config', `Could not reach the identity provider at ${discoveryUrl}`, error);
  }
  if (!response.ok) {
    throw new AuthFlowError('config', `Identity provider discovery failed with HTTP ${response.status}`);
  }

  const metadata = await response.json();
  if (normaliseIssuer(metadata.issuer) !== config.issuer) {
    throw new AuthFlowError(
      'config',
      `Identity provider issuer mismatch: expected ${config.issuer}, got ${metadata.issuer}. Check AUTH_OIDC_ISSUER.`
    );
  }
  requiredEndpoint(metadata, 'authorization_endpoint');
  requiredEndpoint(metadata, 'token_endpoint');
  requiredEndpoint(metadata, 'jwks_uri');

  metadataCache.set(config.issuer, { value: metadata, expiresAt: Date.now() + METADATA_TTL_MS });
  return metadata;
}

function createRandomToken() {
  return crypto.randomBytes(32).toString('base64url');
}

function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function buildAuthorizationUrl({ config, metadata, state, nonce, codeChallenge }) {
  const url = new URL(requiredEndpoint(metadata, 'authorization_endpoint'));
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', config.redirectUri);
  url.searchParams.set('scope', config.scopes);
  url.searchParams.set('state', state);
  url.searchParams.set('nonce', nonce);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('kc_idp_hint', config.idpHint);
  if (config.prompt) url.searchParams.set('prompt', config.prompt);
  return url;
}

async function exchangeAuthorizationCode({ config, metadata, code, codeVerifier }) {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: config.redirectUri,
    client_id: config.clientId,
    client_secret: config.clientSecret,
    code_verifier: codeVerifier,
  });

  const response = await fetch(requiredEndpoint(metadata, 'token_endpoint'), {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload || payload.error) {
    const detail = payload?.error_description || payload?.error || response.status;
    throw new AuthFlowError('auth', `Token exchange failed: ${detail}`);
  }
  return payload;
}

async function jwksFor(metadata) {
  const uri = requiredEndpoint(metadata, 'jwks_uri');
  if (!jwksCache.has(uri)) {
    const { createRemoteJWKSet } = await loadJose();
    jwksCache.set(uri, createRemoteJWKSet(new URL(uri)));
  }
  return jwksCache.get(uri);
}

async function verifyIdToken({ config, metadata, tokens, nonce }) {
  if (!tokens.id_token) throw new AuthFlowError('auth', 'The identity provider did not return an ID token');

  const { jwtVerify } = await loadJose();
  let payload;
  try {
    const result = await jwtVerify(tokens.id_token, await jwksFor(metadata), {
      // Pins the UTCN Keycloak realm, which only brokers the UTCN tenant.
      issuer: metadata.issuer,
      audience: config.clientId,
      algorithms: ['RS256'],
      clockTolerance: 60,
    });
    payload = result.payload;
  } catch (error) {
    throw new AuthFlowError('auth', 'The ID token could not be verified', error);
  }

  if (!payload.nonce || !safeEqual(String(payload.nonce), nonce)) {
    throw new AuthFlowError('auth', 'The ID token nonce does not match');
  }
  return payload;
}

async function fetchUserInfo({ metadata, tokens }) {
  const endpoint = clean(metadata.userinfo_endpoint);
  if (!endpoint || !tokens.access_token) return null;
  try {
    const response = await fetch(endpoint, {
      headers: { accept: 'application/json', authorization: `Bearer ${tokens.access_token}` },
    });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

const isEmail = value => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

function pickEmail(claims, profile) {
  const candidates = [
    profile?.email,
    claims.email,
    profile?.preferred_username,
    claims.preferred_username,
    claims.upn,
  ];
  for (const candidate of candidates) {
    const email = clean(candidate).toLowerCase();
    if (isEmail(email)) return email;
  }
  return '';
}

// True when the email's domain is one of `domains` or a subdomain of one.
function emailMatchesDomains(email, domains) {
  const domain = String(email).split('@')[1];
  if (!domain || domains.length === 0) return false;
  return domains.some(allowed => domain === allowed || domain.endsWith(`.${allowed}`));
}

// True only when the email's domain is exactly one of `domains`.
function emailDomainIs(email, domains) {
  const domain = String(email).split('@')[1];
  return !!domain && domains.includes(domain);
}

async function resolveAuthenticatedIdentity({ config, metadata, tokens, claims }) {
  const profile = await fetchUserInfo({ metadata, tokens });
  const email = pickEmail(claims, profile);

  if (!email) {
    throw new AuthFlowError('domain', 'The Microsoft account did not expose an email address');
  }
  if (!emailMatchesDomains(email, config.allowedEmailDomains)) {
    throw new AuthFlowError('domain', `The account ${email} is not in an allowed domain`);
  }

  const givenName = clean(profile?.given_name || claims.given_name);
  const familyName = clean(profile?.family_name || claims.family_name);
  const name = clean(profile?.name || claims.name)
    || [givenName, familyName].filter(Boolean).join(' ')
    || email.split('@')[0];

  // Keycloak's ID for the brokered Entra ID account, stable across sign-ins.
  // (Keycloak does not pass Entra's `oid` through.)
  const subject = clean(claims.sub);
  if (!subject) throw new AuthFlowError('auth', 'The ID token did not contain a subject');

  return { subject, email, name: name.slice(0, 120) };
}

// --- Short-lived, encrypted transaction cookie (state, nonce, PKCE verifier) --

const OIDC_TRANSACTION_PURPOSE = 'microsoft-oidc-transaction';

function transactionKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret || secret.length < 32) throw new AuthConfigurationError('JWT_SECRET must be set to at least 32 characters');
  // Derive a separate 32-byte key so the session-signing secret is not reused as-is.
  return new Uint8Array(crypto.createHash('sha256').update(`${OIDC_TRANSACTION_PURPOSE}:${secret}`).digest());
}

async function sealTransaction(transaction) {
  const { EncryptJWT } = await loadJose();
  return new EncryptJWT({ purpose: OIDC_TRANSACTION_PURPOSE, ...transaction })
    .setProtectedHeader({ alg: 'dir', enc: 'A256GCM' })
    .setIssuedAt()
    .setExpirationTime('10m')
    .encrypt(transactionKey());
}

async function unsealTransaction(token) {
  const { jwtDecrypt } = await loadJose();
  const { payload } = await jwtDecrypt(token, transactionKey(), { clockTolerance: 30 });
  if (payload.purpose !== OIDC_TRANSACTION_PURPOSE) throw new Error('Invalid OIDC transaction');
  return payload;
}

/** Only same-site relative paths are accepted, to prevent open redirects. */
function safeReturnTo(value, fallback = '/') {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return fallback;
  if (!value.startsWith('/') || value.startsWith('//')) return fallback;
  if (value.includes('\\') || value.includes('\n') || value.includes('\r')) return fallback;
  try {
    const parsed = new URL(value, 'http://local.invalid');
    if (parsed.origin !== 'http://local.invalid') return fallback;
    if (parsed.pathname.startsWith('/api/')) return fallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return fallback;
  }
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

module.exports = {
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
  emailMatchesDomains,
  emailDomainIs,
  sealTransaction,
  unsealTransaction,
  safeReturnTo,
  safeEqual,
};
