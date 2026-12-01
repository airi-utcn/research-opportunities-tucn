/**
 * iCalendar (RFC 5545) events for interviews.
 *
 * - PUBLISH: a plain event, used by the "Add to calendar" download.
 * - REQUEST / CANCEL: a meeting invitation attached to emails. The platform's
 *   sending address is the organizer and both the professor and the student
 *   are attendees, so one UID can be updated (higher SEQUENCE) or cancelled
 *   for both of them.
 */

function icsDate(value) {
  return new Date(value).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

function icsText(value) {
  return String(value || '')
    .replace(/\\/g, '\\\\')
    .replace(/([,;])/g, '\\$1')
    .replace(/\r?\n/g, '\\n');
}

// Lines longer than 75 octets must be folded (CRLF + space).
function fold(line) {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts = [];
  let current = '';
  for (const char of line) {
    const limit = parts.length === 0 ? 75 : 74;
    if (Buffer.byteLength(current + char, 'utf8') > limit) {
      parts.push(current);
      current = char;
    } else {
      current += char;
    }
  }
  parts.push(current);
  return parts.join('\r\n ');
}

function person(kind, { name, email }, extra = '') {
  const cn = name ? `;CN="${String(name).replace(/["\r\n]/g, '')}"` : '';
  return `${kind}${cn}${extra}:mailto:${email}`;
}

function interviewUid(interviewId) {
  return `interview-${interviewId}@airi.utcluj.ro`;
}

function buildInterviewIcs({
  interviewId,
  sequence = 0,
  method = 'PUBLISH',
  start,
  end,
  summary,
  location,
  description,
  organizer,
  attendees = [],
}) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//AIRi@UTCN//Research Opportunities//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${method}`,
    'BEGIN:VEVENT',
    `UID:${interviewUid(interviewId)}`,
    `SEQUENCE:${sequence}`,
    `DTSTAMP:${icsDate(new Date())}`,
    `DTSTART:${icsDate(start)}`,
    `DTEND:${icsDate(end || start)}`,
    `SUMMARY:${icsText(summary)}`,
    location ? `LOCATION:${icsText(location)}` : null,
    description ? `DESCRIPTION:${icsText(description)}` : null,
    method === 'CANCEL' ? 'STATUS:CANCELLED' : 'STATUS:CONFIRMED',
    organizer?.email ? person('ORGANIZER', organizer) : null,
    ...attendees
      .filter(attendee => attendee?.email)
      .map(attendee => person('ATTENDEE', attendee, ';ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=FALSE')),
    method === 'CANCEL' ? null : 'BEGIN:VALARM',
    method === 'CANCEL' ? null : 'TRIGGER:-PT15M',
    method === 'CANCEL' ? null : 'ACTION:DISPLAY',
    method === 'CANCEL' ? null : `DESCRIPTION:${icsText(summary)}`,
    method === 'CANCEL' ? null : 'END:VALARM',
    'END:VEVENT',
    'END:VCALENDAR',
  ].filter(Boolean);

  return `${lines.map(fold).join('\r\n')}\r\n`;
}

module.exports = { buildInterviewIcs, interviewUid, icsDate, icsText };
