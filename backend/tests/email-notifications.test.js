// End-to-end tests for application and interview emails, against a local fake
// SMTP server. Run with: npm test
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sqlite3 = require('sqlite3');
const jwt = require('jsonwebtoken');
const { SMTPServer } = require('smtp-server');
const { simpleParser } = require('mailparser');

const API_PORT = Number(process.env.EMAIL_TEST_PORT || 4298);
const API = `http://localhost:${API_PORT}`;
const DB_PATH = path.join(os.tmpdir(), `tucn-email-test-${process.pid}.sqlite`);
const JWT_SECRET = 'abcdefghijklmnopqrstuvwxyz1234567890';
const APP_URL = 'https://ro.utcluj.ro';
const DAY = 24 * 60 * 60 * 1000;

let smtp;
let api;
let apiLogs = '';
const inbox = [];

function sql(method, query, params = []) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(DB_PATH);
    db[method](query, params, function done(err, rows) {
      db.close();
      if (err) reject(err);
      else resolve(method === 'run' ? { lastID: this.lastID, changes: this.changes } : rows);
    });
  });
}

class Session {
  constructor(userId, role) {
    this.cookies = new Map([['tucn_auth', jwt.sign({ sub: String(userId), role }, JWT_SECRET, { expiresIn: '1h' })]]);
    this.csrf = null;
  }
  header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; '); }
  store(res) {
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(';');
      const i = pair.indexOf('=');
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
  }
  async call(method, route, body) {
    if (method !== 'GET' && !this.csrf) {
      const res = await fetch(`${API}/api/csrf-token`, { headers: { cookie: this.header() } });
      this.store(res);
      this.csrf = (await res.json()).csrfToken;
    }
    const res = await fetch(`${API}${route}`, {
      method,
      headers: {
        cookie: this.header(),
        ...(body ? { 'content-type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'x-csrf-token': this.csrf } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    this.store(res);
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : {}, text };
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Waits until `count` new emails matching `filter` arrived after `since`. */
async function waitForMail(since, filter, count = 1, timeout = 5000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const found = inbox.slice(since).filter(filter);
    if (found.length >= count) return found;
    if (Date.now() > deadline) {
      throw new Error(`Expected ${count} email(s), got ${found.length}. Inbox: ${inbox.slice(since).map(m => `${m.to?.text} | ${m.subject}`).join('; ')}\n${apiLogs}`);
    }
    await sleep(50);
  }
}

async function expectNoMail(since, wait = 600) {
  await sleep(wait);
  assert.deepEqual(inbox.slice(since).map(m => m.subject), []);
}

const to = address => mail => mail.to?.text.includes(address);
const calendarOf = mail => {
  const part = mail.attachments.find(a => a.contentType.startsWith('text/calendar'));
  return part ? part.content.toString('utf8') : null;
};
const sequenceOf = ics => Number(/SEQUENCE:(\d+)/.exec(ics)[1]);

const STUDENT = 'ana.pop@student.utcluj.ro';
const PROFESSOR = 'ion.ionescu@cs.utcluj.ro';
const TITLE = 'Deep <b>Learning</b> & Vision';
let student;
let professor;
let opportunityId;
let applicationId;

before(async () => {
  smtp = new SMTPServer({
    authOptional: true,
    disabledCommands: ['STARTTLS', 'AUTH'],
    logger: false,
    onData(stream, session, callback) {
      simpleParser(stream).then(mail => { inbox.push(mail); callback(); }, callback);
    },
  });
  await new Promise(resolve => smtp.listen(0, '127.0.0.1', resolve));

  api = spawn(process.execPath, ['index.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      PORT: String(API_PORT),
      DB_PATH,
      JWT_SECRET,
      STORAGE_PROVIDER: 'local',
      LOCAL_STORAGE_DIR: path.join(os.tmpdir(), `tucn-email-uploads-${process.pid}`),
      ADMIN_INITIAL_PASSWORD: '',
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: String(smtp.server.address().port),
      SMTP_SECURE: 'false',
      SMTP_IGNORE_TLS: 'true',
      SMTP_USERNAME: '',
      SMTP_DEFAULT_FROM: 'AIRi@UTCN Research Opportunities <no-reply@utcluj.ro>',
      PUBLIC_APP_URL: APP_URL,
      INTERVIEW_REMINDER_HOURS: '24',
      INTERVIEW_REMINDER_INTERVAL_MS: '1000',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  api.stdout.on('data', d => { apiLogs += d; });
  api.stderr.on('data', d => { apiLogs += d; });

  for (let i = 0; i < 80; i += 1) {
    try {
      if ((await fetch(`${API}/api/health`)).ok) {
        const columns = await sql('all', 'PRAGMA table_info(interviews)');
        if (columns.some(c => c.name === 'reminder_sent_at') && columns.some(c => c.name === 'ics_sequence')) break;
      }
    } catch { /* not ready */ }
    await sleep(250);
  }

  const prof = await sql('run', "INSERT INTO users (name,email,role,approved) VALUES ('Ion Ionescu',?,'professor',1)", [PROFESSOR]);
  const stud = await sql('run', "INSERT INTO users (name,email,role,approved) VALUES ('Ana Pop',?,'student',1)", [STUDENT]);
  const opp = await sql('run',
    "INSERT INTO opportunities (title,description,abstract,stipend,duration,author_id,author_name,status) VALUES (?,?,?,?,?,?,?,'active')",
    [TITLE, 'd', 'a', 'none', '3 months', String(prof.lastID), 'Ion Ionescu']);
  const app = await sql('run',
    "INSERT INTO applications (opportunity_id,student_id,student_name,message,status) VALUES (?,?,?,?,'new')",
    [String(opp.lastID), String(stud.lastID), 'Ana Pop', 'Hello']);
  professor = new Session(prof.lastID, 'professor');
  student = new Session(stud.lastID, 'student');
  opportunityId = String(opp.lastID);
  applicationId = String(app.lastID);
});

after(() => {
  api?.kill();
  smtp?.close();
  for (const suffix of ['', '-journal', '-wal', '-shm']) fs.rmSync(DB_PATH + suffix, { force: true });
});

async function createSlot(daysAhead, hour = 10) {
  const start = new Date(Date.now() + daysAhead * DAY);
  start.setUTCHours(hour, 0, 0, 0);
  const end = new Date(start.getTime() + 30 * 60 * 1000);
  const res = await professor.call('POST', `/api/professor/opportunities/${opportunityId}/interview-slots`, {
    startTime: start.toISOString(), endTime: end.toISOString(), location: 'Room D01', meetingLink: 'https://teams.example/meet/1',
  });
  assert.equal(res.status, 201, res.text);
  return res.json.slot;
}

let interviewId;
let firstSlot;
let lastSequence = 0;

test('shortlisting emails the student that they are moving forward; notes-only edits do not', async () => {
  let since = inbox.length;
  const res = await professor.call('PATCH', `/api/professor/applications/${applicationId}/review`, { status: 'shortlisted' });
  assert.equal(res.status, 200, res.text);
  const [mail] = await waitForMail(since, to(STUDENT));
  assert.equal(mail.subject, `You're moving forward: ${TITLE}`);
  assert.deepEqual(mail.from.value[0], { name: 'AIRi@UTCN Research Opportunities', address: 'no-reply@utcluj.ro' });
  assert.match(mail.text, /has been shortlisted/);
  assert.ok(mail.html.includes('Deep &lt;b&gt;Learning&lt;/b&gt; &amp; Vision'), 'user content is escaped in HTML');
  assert.ok(!mail.html.includes('<b>Learning</b>'));
  assert.ok(mail.html.includes(`${APP_URL}/applications`));

  since = inbox.length;
  await professor.call('PATCH', `/api/professor/applications/${applicationId}/review`, { professorNotes: 'strong', score: 5 });
  await professor.call('PATCH', `/api/professor/applications/${applicationId}/review`, { status: 'shortlisted' });
  await expectNoMail(since);
});

test('an interview invitation is emailed to the student with a link to pick a time', async () => {
  firstSlot = await createSlot(3);
  const since = inbox.length;
  const res = await professor.call('POST', `/api/professor/applications/${applicationId}/interview-invite`);
  assert.equal(res.status, 201, res.text);
  interviewId = res.json.interview.id;
  const [mail] = await waitForMail(since, to(STUDENT));
  assert.equal(mail.subject, `Interview invitation: ${TITLE}`);
  assert.match(mail.text, /Ion Ionescu has invited you/);
  assert.match(mail.text, /Choose an interview time: https:\/\/ro\.utcluj\.ro\/applications/);
});

test('booking a slot emails both sides with a calendar invitation for both attendees', async () => {
  const since = inbox.length;
  const res = await student.call('POST', `/api/student/interviews/${interviewId}/schedule`, { slotId: firstSlot.id });
  assert.equal(res.status, 200, res.text);
  const [studentMail] = await waitForMail(since, to(STUDENT));
  const [professorMail] = await waitForMail(since, to(PROFESSOR));

  assert.equal(studentMail.subject, `Interview confirmed: ${TITLE}`);
  assert.match(studentMail.text, /Europe\/Bucharest/);
  assert.match(studentMail.text, /Meeting link: https:\/\/teams\.example\/meet\/1/);
  assert.equal(professorMail.subject, `Interview booked: Ana Pop – ${TITLE}`);
  assert.match(professorMail.text, /Student: Ana Pop \(ana\.pop@student\.utcluj\.ro\)/);

  const ics = calendarOf(studentMail);
  assert.ok(ics, 'calendar attachment present');
  assert.match(ics, /METHOD:REQUEST/);
  assert.match(ics, new RegExp(`UID:interview-${interviewId}@airi\\.utcluj\\.ro`));
  assert.match(ics, /ORGANIZER;CN="AIRi@UTCN Research Opportunities":mailto:no-reply@utcluj\.ro/);
  assert.match(ics.replace(/\r\n /g, ''), /ATTENDEE;CN="Ana Pop".*mailto:ana\.pop@student\.utcluj\.ro/);
  assert.match(ics.replace(/\r\n /g, ''), /ATTENDEE;CN="Ion Ionescu".*mailto:ion\.ionescu@cs\.utcluj\.ro/);
  assert.ok(ics.split('\r\n').every(line => Buffer.byteLength(line) <= 75), 'lines are folded');
  const professorIcs = calendarOf(professorMail);
  assert.ok(professorIcs, 'professor also gets the calendar invitation');
  assert.equal(/UID:(.*)/.exec(professorIcs)[1], /UID:(.*)/.exec(ics)[1]);
  assert.equal(sequenceOf(professorIcs), sequenceOf(ics));
  lastSequence = sequenceOf(ics);
});

test('choosing the same slot again sends nothing', async () => {
  const since = inbox.length;
  const res = await student.call('POST', `/api/student/interviews/${interviewId}/schedule`, { slotId: firstSlot.id });
  assert.equal(res.status, 200, res.text);
  await expectNoMail(since);
});

test('the student rescheduling emails both sides an updated invitation', async () => {
  const second = await createSlot(4, 12);
  const since = inbox.length;
  const res = await student.call('POST', `/api/student/interviews/${interviewId}/schedule`, { slotId: second.id });
  assert.equal(res.status, 200, res.text);
  const [studentMail] = await waitForMail(since, to(STUDENT));
  const [professorMail] = await waitForMail(since, to(PROFESSOR));
  assert.equal(studentMail.subject, `Interview rescheduled: ${TITLE}`);
  assert.match(professorMail.subject, /^Interview rescheduled: Ana Pop/);
  const sequence = sequenceOf(calendarOf(studentMail));
  assert.ok(sequence > lastSequence, 'calendar update has a higher SEQUENCE');
  lastSequence = sequence;
  firstSlot = second;
});

test('the professor moving a booked slot emails both sides', async () => {
  const newStart = new Date(Date.now() + 5 * DAY);
  newStart.setUTCHours(9, 0, 0, 0);
  const since = inbox.length;
  const res = await professor.call('PATCH', `/api/professor/interview-slots/${firstSlot.id}`, {
    startTime: newStart.toISOString(), endTime: new Date(newStart.getTime() + 45 * 60 * 1000).toISOString(),
  });
  assert.equal(res.status, 200, res.text);
  const [studentMail] = await waitForMail(since, to(STUDENT));
  await waitForMail(since, to(PROFESSOR));
  assert.equal(studentMail.subject, `Interview rescheduled: ${TITLE}`);
  assert.ok(sequenceOf(calendarOf(studentMail)) > lastSequence);
  lastSequence = sequenceOf(calendarOf(studentMail));

  // Changing only the capacity is not news for the student.
  const quiet = inbox.length;
  await professor.call('PATCH', `/api/professor/interview-slots/${firstSlot.id}`, { capacity: 2 });
  await expectNoMail(quiet);
});

test('cancelling emails both sides a calendar cancellation', async () => {
  const since = inbox.length;
  const res = await professor.call('PATCH', `/api/professor/interviews/${interviewId}`, { status: 'cancelled' });
  assert.equal(res.status, 200, res.text);
  const [studentMail] = await waitForMail(since, to(STUDENT));
  const [professorMail] = await waitForMail(since, to(PROFESSOR));
  assert.equal(studentMail.subject, `Interview cancelled: ${TITLE}`);
  assert.match(professorMail.subject, /^Interview cancelled: Ana Pop/);
  const ics = calendarOf(studentMail);
  assert.match(ics, /METHOD:CANCEL/);
  assert.match(ics, /STATUS:CANCELLED/);
  assert.ok(sequenceOf(ics) > lastSequence);

  // Saving feedback on a cancelled interview does not re-send anything.
  const quiet = inbox.length;
  await professor.call('PATCH', `/api/professor/interviews/${interviewId}`, { status: 'cancelled', professorFeedback: 'n/a' });
  await expectNoMail(quiet);
});

test('completing an interview thanks the student only', async () => {
  let since = inbox.length;
  await professor.call('POST', `/api/professor/applications/${applicationId}/interview-invite`);
  await waitForMail(since, to(STUDENT));
  await student.call('POST', `/api/student/interviews/${interviewId}/schedule`, { slotId: firstSlot.id });
  await waitForMail(since, to(PROFESSOR));

  since = inbox.length;
  const res = await professor.call('PATCH', `/api/professor/interviews/${interviewId}`, { status: 'completed' });
  assert.equal(res.status, 200, res.text);
  const [mail] = await waitForMail(since, to(STUDENT));
  assert.equal(mail.subject, `Thank you for interviewing: ${TITLE}`);
  await expectNoMail(inbox.length);
  assert.equal(inbox.slice(since).filter(to(PROFESSOR)).length, 0);
});

test('accepting and rejecting are emailed to the student', async () => {
  let since = inbox.length;
  await professor.call('PATCH', `/api/professor/applications/${applicationId}/review`, { status: 'accepted' });
  let [mail] = await waitForMail(since, to(STUDENT));
  assert.equal(mail.subject, `Application accepted: ${TITLE}`);

  since = inbox.length;
  await professor.call('PATCH', `/api/professor/applications/${applicationId}/review`, { status: 'rejected' });
  [mail] = await waitForMail(since, to(STUDENT));
  assert.equal(mail.subject, `Update on your application: ${TITLE}`);
  assert.match(mail.text, /not to move forward/);
});

test('a reminder goes to both sides once, about a day before; late bookings get none', async () => {
  const soon = new Date(Date.now() + 3 * 60 * 60 * 1000);
  const professorId = (await sql('all', 'SELECT id FROM users WHERE email = ?', [PROFESSOR]))[0].id;
  const studentId = (await sql('all', 'SELECT id FROM users WHERE email = ?', [STUDENT]))[0].id;
  const slot = await sql('run',
    "INSERT INTO interview_slots (opportunity_id,professor_id,start_time,end_time,location,capacity) VALUES (?,?,?,?,?,5)",
    [opportunityId, String(professorId), soon.toISOString(), new Date(soon.getTime() + 30 * 60 * 1000).toISOString(), 'Room D02']);

  const since = inbox.length;
  // Booked two days ago -> due for a reminder.
  await sql('run',
    "INSERT INTO interviews (application_id,opportunity_id,student_id,professor_id,slot_id,status,scheduled_at) VALUES (?,?,?,?,?,'scheduled',?)",
    ['900', opportunityId, String(studentId), String(professorId), slot.lastID, new Date(Date.now() - 2 * DAY).toISOString()]);
  // Booked an hour ago for the same slot -> no reminder (confirmation just went out).
  await sql('run',
    "INSERT INTO interviews (application_id,opportunity_id,student_id,professor_id,slot_id,status,scheduled_at) VALUES (?,?,?,?,?,'scheduled',?)",
    ['901', opportunityId, String(studentId), String(professorId), slot.lastID, new Date(Date.now() - 60 * 60 * 1000).toISOString()]);

  const [studentMail] = await waitForMail(since, to(STUDENT), 1, 8000);
  await waitForMail(since, to(PROFESSOR), 1, 8000);
  assert.equal(studentMail.subject, `Reminder: upcoming interview – ${TITLE}`);
  assert.match(studentMail.text, /Room D02/);

  await sleep(2500); // a few more scheduler ticks
  const reminders = inbox.slice(since).filter(m => m.subject.startsWith('Reminder:'));
  assert.equal(reminders.length, 2, 'exactly one reminder each, and none for the late booking');
});
