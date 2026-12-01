const { test } = require('node:test');
const assert = require('node:assert/strict');
const { getMicrosoftAuthConfig, AuthConfigurationError, emailMatchesDomains, emailDomainIs, safeReturnTo } = require('../services/oidc');

const KEYS = ['AUTH_MICROSOFT_TENANT_ID', 'AUTH_OIDC_ISSUER', 'AUTH_CLIENT_ID', 'AUTH_CLIENT_SECRET', 'AUTH_URL',
  'PUBLIC_APP_URL', 'AUTH_REDIRECT_URI', 'AUTH_ALLOWED_EMAIL_DOMAINS', 'AUTH_STUDENT_EMAIL_DOMAINS', 'AUTH_PROFESSOR_EMAIL_DOMAINS'];

function withEnv(values, fn) {
  const saved = Object.fromEntries(KEYS.map(k => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  Object.assign(process.env, values);
  try { return fn(); } finally {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test('Microsoft sign-in is disabled when nothing is configured', () => {
  withEnv({}, () => assert.equal(getMicrosoftAuthConfig(), null));
});

test('a partial configuration is an error, not a silent fallback', () => {
  withEnv({ AUTH_CLIENT_ID: 'abc' }, () => {
    assert.throws(() => getMicrosoftAuthConfig(), AuthConfigurationError);
  });
});

test('the tenant ID produces the tenant-specific issuer and production redirect URI', () => {
  withEnv({
    AUTH_MICROSOFT_TENANT_ID: '11111111-2222-3333-4444-555555555555',
    AUTH_CLIENT_ID: 'client',
    AUTH_CLIENT_SECRET: 'secret',
    AUTH_URL: 'https://ro.utcluj.ro/',
  }, () => {
    const config = getMicrosoftAuthConfig();
    assert.equal(config.issuer, 'https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0');
    assert.equal(config.redirectUri, 'https://ro.utcluj.ro/api/auth/microsoft/callback');
    assert.deepEqual(config.allowedEmailDomains, ['utcluj.ro']);
    assert.deepEqual(config.studentEmailDomains, ['student.utcluj.ro']);
    assert.deepEqual(config.professorEmailDomains, ['cs.utcluj.ro', 'campus.utcluj.ro']);
  });
});

test('domain matching accepts the domain and its subdomains only', () => {
  assert.equal(emailMatchesDomains('a@utcluj.ro', ['utcluj.ro']), true);
  assert.equal(emailMatchesDomains('a@student.utcluj.ro', ['utcluj.ro']), true);
  assert.equal(emailMatchesDomains('a@notutcluj.ro', ['utcluj.ro']), false);
  assert.equal(emailMatchesDomains('a@utcluj.ro.evil.com', ['utcluj.ro']), false);
  assert.equal(emailMatchesDomains('a@cs.utcluj.ro', ['student.utcluj.ro']), false);
});

test('role domains match exactly', () => {
  assert.equal(emailDomainIs('a@cs.utcluj.ro', ['cs.utcluj.ro']), true);
  assert.equal(emailDomainIs('a@lab.cs.utcluj.ro', ['cs.utcluj.ro']), false);
  assert.equal(emailDomainIs('a@utcluj.ro', ['cs.utcluj.ro']), false);
});

test('returnTo only keeps same-site relative paths', () => {
  assert.equal(safeReturnTo('/opportunities/3?x=1#top'), '/opportunities/3?x=1#top');
  for (const bad of ['//evil.com', 'https://evil.com', '/\\evil.com', '/api/logout', '', null, 'relative']) {
    assert.equal(safeReturnTo(bad, '/login'), '/login', String(bad));
  }
});
