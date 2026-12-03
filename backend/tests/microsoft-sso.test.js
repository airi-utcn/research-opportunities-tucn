// End-to-end tests for UTCN sign-in (Entra ID through Keycloak) against a local
// fake OIDC provider. Run with: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3');
const bcrypt = require('bcryptjs');

const API_PORT = Number(process.env.SSO_TEST_PORT || 4297);
const API = `http://localhost:${API_PORT}`;
const DB_PATH = path.join(os.tmpdir(), `tucn-sso-test-${process.pid}.sqlite`);
const CLIENT_ID = 'test-client-id';
const CLIENT_SECRET = 'test-client-secret';
const REDIRECT_URI = `${API}/api/auth/microsoft/callback`;

let jose;
let signingKey;
let provider;
let issuer;
let api;
let apiLogs = '';
// code -> { claims, nonce, challenge }
const issuedCodes = new Map();

function startFakeProvider() {
  return new Promise(resolve => {
    provider = http.createServer(async (req, res) => {
      const url = new URL(req.url, issuer || 'http://127.0.0.1');
      const json = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };

      if (url.pathname === '/realms/UTEntraID/.well-known/openid-configuration') {
        return json(200, {
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/keys`,
        });
      }
      if (url.pathname === '/realms/UTEntraID/keys') {
        const jwk = await jose.exportJWK(signingKey.publicKey);
        return json(200, { keys: [{ ...jwk, kid: 'test-key', alg: 'RS256', use: 'sig' }] });
      }
      if (url.pathname === '/realms/UTEntraID/token' && req.method === 'POST') {
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const form = new URLSearchParams(raw);
        const grant = issuedCodes.get(form.get('code'));
        issuedCodes.delete(form.get('code'));
        const verifierHash = crypto.createHash('sha256').update(form.get('code_verifier') || '').digest('base64url');
        if (
          !grant
          || form.get('client_id') !== CLIENT_ID
          || form.get('client_secret') !== CLIENT_SECRET
          || form.get('redirect_uri') !== REDIRECT_URI
          || verifierHash !== grant.challenge
        ) {
          return json(400, { error: 'invalid_grant' });
        }
        const idToken = await new jose.SignJWT({ ...grant.claims, nonce: grant.nonce })
          .setProtectedHeader({ alg: 'RS256', kid: 'test-key' })
          .setIssuer(grant.issuer || issuer)
          .setAudience(CLIENT_ID)
          .setIssuedAt()
          .setExpirationTime('5m')
          .sign(signingKey.privateKey);
        return json(200, { id_token: idToken, token_type: 'Bearer' });
      }
      json(404, { error: 'not_found' });
    });
    provider.listen(0, '127.0.0.1', () => {
      issuer = `http://127.0.0.1:${provider.address().port}/realms/UTEntraID`;
      resolve();
    });
  });
}

function sql(method, query, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH);
    db[method](query, params, function done(err, rows) {
      db.close();
      if (err) reject(err);
      else resolve(method === 'run' ? this : rows);
    });
  });
}

class Jar {
  constructor() { this.cookies = new Map(); }
  store(headers) {
    for (const cookie of headers.getSetCookie()) {
      const [pair, ...attrs] = cookie.split(';');
      const index = pair.indexOf('=');
      const name = pair.slice(0, index).trim();
      const value = pair.slice(index + 1).trim();
      const expired = attrs.some(attr => /expires=thu, 01 jan 1970/i.test(attr));
      if (!value || expired) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
  }
  header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
}

async function get(pathname, jar) {
  const res = await fetch(`${API}${pathname}`, {
    redirect: 'manual',
    headers: jar ? { cookie: jar.header() } : {},
  });
  if (jar) jar.store(res.headers);
  return res;
}

/**
 * Runs the whole browser flow: start login, "authenticate" at the fake
 * provider with the given claims, then hit the callback.
 */
async function signIn(claims, { returnTo, tamper = {} } = {}) {
  const jar = new Jar();
  const query = returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : '';
  const start = await get(`/api/auth/microsoft/login${query}`, jar);
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get('location'));
  assert.equal(authorize.origin + authorize.pathname, `${issuer}/authorize`);
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorize.searchParams.get('redirect_uri'), REDIRECT_URI);
  assert.equal(authorize.searchParams.get('kc_idp_hint'), 'UTAzure');

  const code = crypto.randomBytes(16).toString('hex');
  issuedCodes.set(code, {
    claims,
    nonce: tamper.nonce || authorize.searchParams.get('nonce'),
    challenge: authorize.searchParams.get('code_challenge'),
    issuer: tamper.issuer,
  });
  const state = tamper.state || authorize.searchParams.get('state');
  const callback = await get(`/api/auth/microsoft/callback?code=${code}&state=${encodeURIComponent(state)}`, jar);
  assert.equal(callback.status, 302);
  return { jar, location: callback.headers.get('location') };
}

async function passwordLogin(email, password) {
  const csrf = new Jar();
  const { csrfToken } = await (await get('/api/csrf-token', csrf)).json();
  return fetch(`${API}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: csrf.header(), 'x-csrf-token': csrfToken },
    body: JSON.stringify({ email, password }),
  });
}

async function me(jar) {
  const res = await get('/api/me', jar);
  return res.ok ? (await res.json()).user : null;
}

const claimsFor = (email, sub, name = 'Test User') => ({
  sub, email, preferred_username: email, name,
});

before(async () => {
  jose = await import('jose');
  signingKey = await jose.generateKeyPair('RS256');
  await startFakeProvider();

  api = spawn(process.execPath, ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(API_PORT),
      DB_PATH,
      JWT_SECRET: 'abcdefghijklmnopqrstuvwxyz1234567890',
      STORAGE_PROVIDER: 'local',
      LOCAL_STORAGE_DIR: path.join(os.tmpdir(), `tucn-sso-uploads-${process.pid}`),
      ADMIN_INITIAL_PASSWORD: '',
      AUTH_OIDC_ISSUER: issuer,
      AUTH_CLIENT_ID: CLIENT_ID,
      AUTH_CLIENT_SECRET: CLIENT_SECRET,
      AUTH_URL: API,
      AUTH_REDIRECT_URI: REDIRECT_URI,
      AUTH_ALLOWED_EMAIL_DOMAINS: 'utcluj.ro',
      AUTH_STUDENT_EMAIL_DOMAINS: 'student.utcluj.ro',
      AUTH_PROFESSOR_EMAIL_DOMAINS: 'cs.utcluj.ro,campus.utcluj.ro',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.on('data', d => { apiLogs += d; });
  api.stderr.on('data', d => { apiLogs += d; });

  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${API}/api/health`)).ok) {
        const columns = await sql('all', 'PRAGMA table_info(users)');
        const index = await sql('all', "SELECT name FROM sqlite_master WHERE name = 'idx_users_external_identity'");
        if (columns.some(c => c.name === 'external_id') && index.length === 1) return;
      }
    } catch { /* not ready yet */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error(`API did not start:\n${apiLogs}`);
});

after(() => {
  api?.kill();
  provider?.close();
  for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
});

test('reports the Microsoft provider as enabled', async () => {
  const res = await get('/api/auth/providers');
  assert.deepEqual(await res.json(), { microsoft: { enabled: true, label: 'Continue with UTCN account' } });
});

test('a student account is created, approved and signed in, then returned to the page', async () => {
  const { jar, location } = await signIn(
    claimsFor('Ana.Pop@student.utcluj.ro', 'kc-student-1', 'Ana Pop'),
    { returnTo: '/opportunities/7' }
  );
  assert.equal(location, `${API}/opportunities/7`);
  assert.equal(jar.cookies.has('tucn_ms_oidc'), false, 'transaction cookie is cleared');
  const user = await me(jar);
  assert.equal(user.email, 'ana.pop@student.utcluj.ro');
  assert.equal(user.role, 'student');
  assert.equal(user.approved, true);
  assert.equal(user.name, 'Ana Pop');

  // Second sign-in finds the same account by Microsoft object ID.
  const again = await signIn(claimsFor('ana.pop@student.utcluj.ro', 'kc-student-1'));
  assert.equal((await me(again.jar)).id, user.id);
  assert.equal(again.location, `${API}/login`, 'default returnTo lets the SPA pick the home view');
});

test('a cs.utcluj.ro account is an approved professor straight away', async () => {
  const { jar } = await signIn(claimsFor('ion.ionescu@cs.utcluj.ro', 'kc-prof-1', 'Ion Ionescu'));
  const user = await me(jar);
  assert.equal(user.role, 'professor');
  assert.equal(user.approved, true);
});

test('a campus.utcluj.ro account is also an approved professor', async () => {
  const { jar } = await signIn(claimsFor('elena.marin@campus.utcluj.ro', 'kc-prof-campus', 'Elena Marin'));
  const user = await me(jar);
  assert.equal(user.role, 'professor');
  assert.equal(user.approved, true);
});

test('a subdomain of cs.utcluj.ro is not treated as a professor domain', async () => {
  const { location } = await signIn(claimsFor('x@lab.cs.utcluj.ro', 'kc-lab'));
  assert.equal(location, `${API}/login?authError=pending`);
});

test('another UTCN account needs manual approval: no session, admins notified, then allowed', async () => {
  const admin = await sql('run', "INSERT INTO users (name,email,role,approved) VALUES ('Admin','admin-sso@utcluj.ro','admin',1)");
  const { jar, location } = await signIn(claimsFor('secretariat@utcluj.ro', 'kc-staff-1', 'Secretariat'));
  assert.equal(location, `${API}/login?authError=pending`);
  assert.equal(await me(jar), null);

  const [row] = await sql('all', "SELECT role, approved, password FROM users WHERE email = 'secretariat@utcluj.ro'");
  assert.deepEqual({ ...row }, { role: 'professor', approved: 0, password: null });
  const notes = await sql('all', 'SELECT type FROM notifications WHERE user_id = ?', [String(admin.lastID)]);
  assert.ok(notes.some(n => n.type === 'professor_pending'));

  // After an admin approves the account, the approval survives later sign-ins.
  await sql('run', "UPDATE users SET approved = 1 WHERE email = 'secretariat@utcluj.ro'");
  for (let i = 0; i < 2; i += 1) {
    const approved = await signIn(claimsFor('secretariat@utcluj.ro', 'kc-staff-1'));
    assert.equal((await me(approved.jar)).role, 'professor');
  }
});

test('an existing password account is linked by email, and password login is now admin-only', async () => {
  const hash = bcrypt.hashSync('correct horse battery', 4);
  await sql('run', "INSERT INTO users (name,email,role,password,approved) VALUES ('Maria','maria@utcluj.ro','professor',?,1)", [hash]);
  const { jar } = await signIn(claimsFor('maria@utcluj.ro', 'kc-maria'));
  assert.equal((await me(jar)).role, 'professor', 'an admin-approved account outside the role domains keeps its role');

  const [row] = await sql('all', "SELECT auth_provider, external_id FROM users WHERE email = 'maria@utcluj.ro'");
  assert.deepEqual({ ...row }, { auth_provider: 'microsoft', external_id: 'kc-maria' });

  const login = await passwordLogin('maria@utcluj.ro', 'correct horse battery');
  assert.equal(login.status, 403);
  assert.match((await login.json()).error, /Microsoft/);
});

test('the email domain is re-applied on every sign-in', async () => {
  // A PhD student previously approved as a professor becomes a student.
  await sql('run', "INSERT INTO users (name,email,role,approved) VALUES ('PhD','phd@student.utcluj.ro','professor',1)");
  let session = await signIn(claimsFor('phd@student.utcluj.ro', 'kc-phd'));
  assert.equal((await me(session.jar)).role, 'student');

  // A cs.utcluj.ro account that was a student or pending becomes an approved professor.
  await sql('run', "INSERT INTO users (name,email,role,approved) VALUES ('Cs','cs.person@cs.utcluj.ro','student',1)");
  session = await signIn(claimsFor('cs.person@cs.utcluj.ro', 'kc-cs-person'));
  assert.deepEqual(
    { role: (await me(session.jar)).role, approved: (await me(session.jar)).approved },
    { role: 'professor', approved: true }
  );
});

test('an admin keeps the admin role and can still use the break-glass password login', async () => {
  const hash = bcrypt.hashSync('admin-password-123', 4);
  await sql('run', "INSERT INTO users (name,email,role,password,approved) VALUES ('Boss','boss@cs.utcluj.ro','admin',?,1)", [hash]);
  const { jar } = await signIn(claimsFor('boss@cs.utcluj.ro', 'kc-boss'));
  assert.equal((await me(jar)).role, 'admin');
  assert.equal((await passwordLogin('boss@cs.utcluj.ro', 'admin-password-123')).status, 200);
});

test('public signup no longer exists', async () => {
  const csrf = new Jar();
  const { csrfToken } = await (await get('/api/csrf-token', csrf)).json();
  const res = await fetch(`${API}/api/signup`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: csrf.header(), 'x-csrf-token': csrfToken },
    body: JSON.stringify({ name: 'X', email: 'x@gmail.com', password: 'password123', role: 'professor' }),
  });
  assert.equal(res.status, 404);
});

test('a different Microsoft identity cannot take over a linked email', async () => {
  const { jar, location } = await signIn(claimsFor('maria@utcluj.ro', 'kc-someone-else'));
  assert.equal(location, `${API}/login?authError=conflict`);
  assert.equal(await me(jar), null);
});

test('password login for an SSO-only account fails cleanly instead of crashing', async () => {
  assert.equal((await passwordLogin('ana.pop@student.utcluj.ro', 'anything-at-all')).status, 401);
});

test('rejects emails outside utcluj.ro, including look-alike domains', async () => {
  for (const email of ['someone@gmail.com', 'someone@utcluj.ro.evil.com', 'someone@notutcluj.ro']) {
    const { jar, location } = await signIn(claimsFor(email, `kc-${email}`));
    assert.equal(location, `${API}/login?authError=domain`, email);
    assert.equal(await me(jar), null);
  }
  const rows = await sql('all', "SELECT email FROM users WHERE email NOT LIKE '%utcluj.ro'");
  assert.equal(rows.length, 0);
});

test('rejects a tampered state, a wrong nonce and a token from another issuer', async () => {
  const claims = claimsFor('x@student.utcluj.ro', 'kc-x');
  assert.equal((await signIn(claims, { tamper: { state: 'forged' } })).location, `${API}/login?authError=state`);
  assert.equal((await signIn(claims, { tamper: { nonce: 'forged' } })).location, `${API}/login?authError=auth`);
  assert.equal(
    (await signIn(claims, { tamper: { issuer: 'https://auth.sia.utcluj.ro/realms/other-realm' } })).location,
    `${API}/login?authError=auth`
  );
});

test('a callback without the transaction cookie is rejected', async () => {
  const res = await get('/api/auth/microsoft/callback?code=abc&state=abc', new Jar());
  assert.equal(res.headers.get('location'), `${API}/login?authError=state`);
});

test('an external returnTo is ignored', async () => {
  for (const returnTo of ['//evil.example/x', 'https://evil.example/', '/api/admin/users']) {
    const { location } = await signIn(claimsFor('y@student.utcluj.ro', 'kc-y'), { returnTo });
    assert.equal(location, `${API}/login`, returnTo);
  }
});

test('the provider reports an error (e.g. the user cancelled)', async () => {
  const jar = new Jar();
  const start = await get('/api/auth/microsoft/login', jar);
  const state = new URL(start.headers.get('location')).searchParams.get('state');
  const res = await get(`/api/auth/microsoft/callback?error=access_denied&state=${state}`, jar);
  assert.equal(res.headers.get('location'), `${API}/login?authError=access_denied`);
});
