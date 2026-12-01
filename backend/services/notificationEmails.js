/**
 * Emails for the application and interview flow. Every function is
 * best-effort: callers fire them with queueEmail() and never wait on SMTP.
 *
 * Who gets what:
 *   application shortlisted / accepted / rejected -> student
 *   interview invitation                          -> student
 *   interview scheduled / rescheduled             -> student + professor (calendar invite)
 *   interview cancelled                           -> student + professor (calendar cancellation)
 *   interview completed                           -> student
 *   reminder before the interview                 -> student + professor
 */

const { get, run } = require('../db');
const { sendEmail, publicAppUrl, renderEmail, getMailConfig } = require('./email');
const { buildInterviewIcs } = require('./ics');

const STUDENT_PAGE = '/applications';
const PROFESSOR_PAGE = '/professor/applications';
const DEFAULT_TIMEZONE = 'Europe/Bucharest';

async function loadInterview(interviewId) {
  return get(
    `SELECT iv.*, o.title AS opportunity_title,
            s.start_time, s.end_time, s.timezone AS slot_timezone,
            s.location AS slot_location, s.meeting_link AS slot_meeting_link,
            st.name AS student_name, st.email AS student_email,
            pr.name AS professor_name, pr.email AS professor_email
     FROM interviews iv
     JOIN opportunities o ON CAST(o.id AS TEXT) = CAST(iv.opportunity_id AS TEXT)
     LEFT JOIN interview_slots s ON CAST(s.id AS TEXT) = CAST(iv.slot_id AS TEXT)
     LEFT JOIN users st ON CAST(st.id AS TEXT) = CAST(iv.student_id AS TEXT)
     LEFT JOIN users pr ON CAST(pr.id AS TEXT) = CAST(iv.professor_id AS TEXT)
     WHERE iv.id = ?`,
    [interviewId]
  );
}

function validTimezone(timezone) {
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: timezone });
    return timezone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/** e.g. "Monday, 7 December 2026, 10:00–10:30 (Europe/Bucharest)" */
function formatWhen(start, end, timezone) {
  if (!start) return '';
  const timeZone = validTimezone(timezone || DEFAULT_TIMEZONE);
  const day = new Intl.DateTimeFormat('en-GB', { timeZone, weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date(start));
  const time = value => new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(value));
  return `${day}, ${time(start)}${end ? `–${time(end)}` : ''} (${timeZone})`;
}

const firstName = name => String(name || '').trim().split(/\s+/)[0] || 'there';

// Each calendar email carries a higher SEQUENCE so clients apply it as an update.
async function nextIcsSequence(interviewId) {
  await run('UPDATE interviews SET ics_sequence = COALESCE(ics_sequence, 0) + 1 WHERE id = ?', [interviewId]);
  const row = await get('SELECT ics_sequence FROM interviews WHERE id = ?', [interviewId]);
  return Number(row?.ics_sequence || 0);
}

function calendarAttachment(iv, { method, sequence }) {
  const from = getMailConfig()?.from || '';
  const organizerEmail = (from.match(/<([^>]+)>/) || [null, from])[1];
  const meeting = iv.slot_meeting_link;
  const ics = buildInterviewIcs({
    interviewId: iv.id,
    sequence,
    method,
    start: iv.start_time,
    end: iv.end_time,
    summary: `Interview: ${iv.opportunity_title}`,
    location: meeting || iv.slot_location || '',
    description: [
      `Interview for "${iv.opportunity_title}" (AIRi@UTCN Research Opportunities).`,
      `Professor: ${iv.professor_name || ''}`,
      `Student: ${iv.student_name || ''}`,
      meeting ? `Meeting link: ${meeting}` : null,
      iv.slot_location ? `Location: ${iv.slot_location}` : null,
    ].filter(Boolean).join('\n'),
    organizer: organizerEmail ? { name: 'AIRi@UTCN Research Opportunities', email: organizerEmail } : null,
    attendees: [
      { name: iv.professor_name, email: iv.professor_email },
      { name: iv.student_name, email: iv.student_email },
    ],
  });
  return {
    filename: method === 'CANCEL' ? 'interview-cancelled.ics' : 'interview.ics',
    content: ics,
    contentType: `text/calendar; charset=utf-8; method=${method}`,
  };
}

function interviewDetails(iv, { forProfessor }) {
  return [
    ['Opportunity', iv.opportunity_title],
    forProfessor ? ['Student', iv.student_name && iv.student_email ? `${iv.student_name} (${iv.student_email})` : iv.student_name] : ['Professor', iv.professor_name],
    ['When', formatWhen(iv.start_time, iv.end_time, iv.slot_timezone)],
    ['Location', iv.slot_location],
    ['Meeting link', iv.slot_meeting_link],
  ];
}

// ── Application status ────────────────────────────────────────────────────

const STATUS_EMAILS = {
  shortlisted: {
    subject: title => `You're moving forward: ${title}`,
    paragraphs: title => [
      `Good news: your application for "${title}" has been shortlisted.`,
      'The professor may invite you to an interview next. You will get an email when that happens, and you can follow every step in your account.',
    ],
  },
  accepted: {
    subject: title => `Application accepted: ${title}`,
    paragraphs: title => [
      `Congratulations! Your application for "${title}" has been accepted.`,
      'The professor will be in touch about the next steps. You can see the details in your account.',
    ],
  },
  rejected: {
    subject: title => `Update on your application: ${title}`,
    paragraphs: title => [
      `Thank you for applying to "${title}". After careful consideration, the professor has decided not to move forward with your application.`,
      'We encourage you to keep exploring and applying to other research opportunities.',
    ],
  },
};

async function emailApplicationStatus({ studentId, opportunityTitle, status }) {
  const template = STATUS_EMAILS[status];
  if (!template) return false;
  const student = await get('SELECT name, email FROM users WHERE id = ?', [studentId]);
  if (!student?.email) return false;
  const { text, html } = renderEmail({
    greeting: `Hi ${firstName(student.name)},`,
    paragraphs: template.paragraphs(opportunityTitle),
    action: { label: 'View my applications', url: publicAppUrl(STUDENT_PAGE) },
  });
  return sendEmail({ to: student.email, subject: template.subject(opportunityTitle), text, html });
}

// ── Interviews ────────────────────────────────────────────────────────────

async function emailInterviewInvited(interviewId) {
  const iv = await loadInterview(interviewId);
  if (!iv?.student_email) return false;
  const { text, html } = renderEmail({
    greeting: `Hi ${firstName(iv.student_name)},`,
    paragraphs: [
      `${iv.professor_name || 'The professor'} has invited you to an interview for "${iv.opportunity_title}".`,
      'Open your account and choose one of the available time slots. The interview is added to your calendar as soon as you confirm.',
    ],
    details: [['Opportunity', iv.opportunity_title], ['Professor', iv.professor_name]],
    action: { label: 'Choose an interview time', url: publicAppUrl(STUDENT_PAGE) },
  });
  return sendEmail({ to: iv.student_email, subject: `Interview invitation: ${iv.opportunity_title}`, text, html });
}

/**
 * The student booked a slot (`rescheduled: false`), picked another one, or the
 * professor moved the booked slot (`rescheduled: true`). Both sides get the
 * details plus a calendar invitation.
 */
async function emailInterviewScheduled(interviewId, { rescheduled = false } = {}) {
  const iv = await loadInterview(interviewId);
  if (!iv?.start_time) return false;
  const sequence = await nextIcsSequence(interviewId);
  const when = formatWhen(iv.start_time, iv.end_time, iv.slot_timezone);
  const results = [];

  if (iv.student_email) {
    const { text, html } = renderEmail({
      greeting: `Hi ${firstName(iv.student_name)},`,
      paragraphs: [
        rescheduled
          ? `Your interview for "${iv.opportunity_title}" has a new time: ${when}.`
          : `Your interview for "${iv.opportunity_title}" is confirmed for ${when}.`,
        'The attached invitation adds it to your calendar (Outlook, Google Calendar, Apple Calendar).',
      ],
      details: interviewDetails(iv, { forProfessor: false }),
      action: { label: 'View interview details', url: publicAppUrl(STUDENT_PAGE) },
    });
    results.push(sendEmail({
      to: iv.student_email,
      subject: `${rescheduled ? 'Interview rescheduled' : 'Interview confirmed'}: ${iv.opportunity_title}`,
      text,
      html,
      attachments: [calendarAttachment(iv, { method: 'REQUEST', sequence })],
    }));
  }

  if (iv.professor_email) {
    const { text, html } = renderEmail({
      greeting: `Hi ${firstName(iv.professor_name)},`,
      paragraphs: [
        rescheduled
          ? `The interview with ${iv.student_name || 'your applicant'} for "${iv.opportunity_title}" now takes place on ${when}.`
          : `${iv.student_name || 'An applicant'} booked an interview for "${iv.opportunity_title}" on ${when}.`,
        'The attached invitation adds it to your calendar.',
      ],
      details: interviewDetails(iv, { forProfessor: true }),
      action: { label: 'Open review workspace', url: publicAppUrl(PROFESSOR_PAGE) },
    });
    results.push(sendEmail({
      to: iv.professor_email,
      subject: `${rescheduled ? 'Interview rescheduled' : 'Interview booked'}: ${iv.student_name || 'applicant'} – ${iv.opportunity_title}`,
      text,
      html,
      attachments: [calendarAttachment(iv, { method: 'REQUEST', sequence })],
    }));
  }

  return (await Promise.all(results)).some(Boolean);
}

async function emailInterviewCancelled(interviewId) {
  const iv = await loadInterview(interviewId);
  if (!iv) return false;
  const hadTime = Boolean(iv.start_time);
  const sequence = hadTime ? await nextIcsSequence(interviewId) : 0;
  const when = hadTime ? formatWhen(iv.start_time, iv.end_time, iv.slot_timezone) : '';
  const attachments = hadTime ? [calendarAttachment(iv, { method: 'CANCEL', sequence })] : undefined;
  const results = [];

  if (iv.student_email) {
    const { text, html } = renderEmail({
      greeting: `Hi ${firstName(iv.student_name)},`,
      paragraphs: [
        hadTime
          ? `Your interview for "${iv.opportunity_title}" on ${when} has been cancelled by the professor.`
          : `Your interview invitation for "${iv.opportunity_title}" has been cancelled by the professor.`,
        'If a new interview is arranged, you will receive another invitation. Your application status is always up to date in your account.',
      ],
      action: { label: 'View my applications', url: publicAppUrl(STUDENT_PAGE) },
    });
    results.push(sendEmail({ to: iv.student_email, subject: `Interview cancelled: ${iv.opportunity_title}`, text, html, attachments }));
  }

  if (iv.professor_email && hadTime) {
    const { text, html } = renderEmail({
      greeting: `Hi ${firstName(iv.professor_name)},`,
      paragraphs: [
        `The interview with ${iv.student_name || 'your applicant'} for "${iv.opportunity_title}" on ${when} has been cancelled.`,
        'The attached cancellation removes it from your calendar. The student has been notified.',
      ],
      action: { label: 'Open review workspace', url: publicAppUrl(PROFESSOR_PAGE) },
    });
    results.push(sendEmail({ to: iv.professor_email, subject: `Interview cancelled: ${iv.student_name || 'applicant'} – ${iv.opportunity_title}`, text, html, attachments }));
  }

  return (await Promise.all(results)).some(Boolean);
}

async function emailInterviewCompleted(interviewId) {
  const iv = await loadInterview(interviewId);
  if (!iv?.student_email) return false;
  const { text, html } = renderEmail({
    greeting: `Hi ${firstName(iv.student_name)},`,
    paragraphs: [
      `Thank you for interviewing for "${iv.opportunity_title}".`,
      'The professor will share the outcome through the platform, and you will receive an email when your application status changes.',
    ],
    action: { label: 'View my applications', url: publicAppUrl(STUDENT_PAGE) },
  });
  return sendEmail({ to: iv.student_email, subject: `Thank you for interviewing: ${iv.opportunity_title}`, text, html });
}

async function emailInterviewReminder(interviewId) {
  const iv = await loadInterview(interviewId);
  if (!iv?.start_time || iv.status !== 'scheduled') return false;
  const when = formatWhen(iv.start_time, iv.end_time, iv.slot_timezone);
  const results = [];

  if (iv.student_email) {
    const { text, html } = renderEmail({
      greeting: `Hi ${firstName(iv.student_name)},`,
      paragraphs: [`A reminder that your interview for "${iv.opportunity_title}" is on ${when}. Good luck!`],
      details: interviewDetails(iv, { forProfessor: false }),
      action: { label: 'View interview details', url: publicAppUrl(STUDENT_PAGE) },
    });
    results.push(sendEmail({ to: iv.student_email, subject: `Reminder: upcoming interview – ${iv.opportunity_title}`, text, html }));
  }
  if (iv.professor_email) {
    const { text, html } = renderEmail({
      greeting: `Hi ${firstName(iv.professor_name)},`,
      paragraphs: [`A reminder of your interview with ${iv.student_name || 'an applicant'} for "${iv.opportunity_title}" on ${when}.`],
      details: interviewDetails(iv, { forProfessor: true }),
      action: { label: 'Open review workspace', url: publicAppUrl(PROFESSOR_PAGE) },
    });
    results.push(sendEmail({ to: iv.professor_email, subject: `Reminder: upcoming interview – ${iv.student_name || 'applicant'}`, text, html }));
  }
  return (await Promise.all(results)).some(Boolean);
}

module.exports = {
  emailApplicationStatus,
  emailInterviewInvited,
  emailInterviewScheduled,
  emailInterviewCancelled,
  emailInterviewCompleted,
  emailInterviewReminder,
  formatWhen,
};
