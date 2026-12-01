const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { buildInterviewIcs } = require('../services/ics');
const { renderEmail, sendEmail } = require('../services/email');
const { formatWhen } = require('../services/notificationEmails');

test('calendar text is escaped and long lines are folded to 75 octets', () => {
  const ics = buildInterviewIcs({
    interviewId: 7,
    sequence: 3,
    method: 'REQUEST',
    start: '2026-12-07T08:00:00.000Z',
    end: '2026-12-07T08:30:00.000Z',
    summary: 'Interview: Vision; robots, and more \\ ' + 'ă'.repeat(60),
    description: 'Line one\nLine two',
    organizer: { name: 'Platform', email: 'no-reply@utcluj.ro' },
    attendees: [{ name: 'Ana "Pop"', email: 'ana@student.utcluj.ro' }],
  });
  const lines = ics.split('\r\n');
  assert.ok(lines.every(line => Buffer.byteLength(line) <= 75));
  const unfolded = ics.replace(/\r\n /g, '');
  assert.ok(unfolded.includes('SUMMARY:Interview: Vision\\; robots\\, and more \\\\ ă'), 'special characters are escaped');
  assert.match(unfolded, /DESCRIPTION:Line one\\nLine two/);
  assert.match(unfolded, /ATTENDEE;CN="Ana Pop";ROLE=REQ-PARTICIPANT/);
  assert.match(unfolded, /DTSTART:20261207T080000Z/);
  assert.match(unfolded, /SEQUENCE:3/);
  assert.ok(ics.endsWith('END:VCALENDAR\r\n'));
});

test('interview times are shown in the slot time zone', () => {
  assert.equal(
    formatWhen('2026-12-07T08:00:00.000Z', '2026-12-07T08:30:00.000Z', 'Europe/Bucharest'),
    'Monday, 7 December 2026, 10:00–10:30 (Europe/Bucharest)'
  );
  // An invalid zone falls back instead of throwing.
  assert.match(formatWhen('2026-12-07T08:00:00.000Z', null, 'Not/AZone'), /10:00 \(Europe\/Bucharest\)$/);
});

test('rendered emails escape user content and keep a plain-text version', () => {
  const { text, html } = renderEmail({
    greeting: 'Hi <Ana>,',
    paragraphs: ['Title: <script>alert(1)</script>'],
    details: [['When', 'Monday'], ['Empty', '']],
    action: { label: 'Open', url: 'https://ro.utcluj.ro/applications?a=1&b=2' },
  });
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('href="https://ro.utcluj.ro/applications?a=1&amp;b=2"'));
  assert.match(text, /Title: <script>alert\(1\)<\/script>/);
  assert.match(text, /When: Monday/);
  assert.doesNotMatch(text, /Empty:/);
});

test('without SMTP configured, sending is a logged no-op', async () => {
  const saved = process.env.SMTP_HOST;
  delete process.env.SMTP_HOST;
  try {
    assert.equal(await sendEmail({ to: 'a@utcluj.ro', subject: 'x', text: 'y' }), false);
  } finally {
    if (saved !== undefined) process.env.SMTP_HOST = saved;
  }
});

test('an unreachable SMTP server makes sending fail softly instead of throwing', async () => {
  // Grab a free port and close it so nothing is listening there.
  const port = await new Promise(resolve => {
    const server = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: free } = server.address();
      server.close(() => resolve(free));
    });
  });
  const saved = { ...process.env };
  Object.assign(process.env, { SMTP_HOST: '127.0.0.1', SMTP_PORT: String(port), SMTP_IGNORE_TLS: 'true', SMTP_SECURE: 'false' });
  try {
    assert.equal(await sendEmail({ to: 'a@utcluj.ro', subject: 'x', text: 'y' }), false);
  } finally {
    for (const key of ['SMTP_HOST', 'SMTP_PORT', 'SMTP_IGNORE_TLS', 'SMTP_SECURE']) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
