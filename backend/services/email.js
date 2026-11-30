/**
 * Outgoing email (SMTP via nodemailer).
 *
 * Uses the same variable names as the AIRi@UTCN website's Strapi mailer
 * (SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD, SMTP_DEFAULT_FROM) so
 * both can share one sending account.
 *
 * Email is best-effort, like in-app notifications: a failed or slow send must
 * never break or delay the action that triggered it. When SMTP_HOST is not set,
 * emails are only logged, so local development works without a mail server.
 */

const nodemailer = require('nodemailer');

const clean = value => (typeof value === 'string' ? value.trim() : '');

function getMailConfig() {
  const host = clean(process.env.SMTP_HOST);
  if (!host) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  const secureSetting = clean(process.env.SMTP_SECURE).toLowerCase();
  return {
    host,
    port,
    // Port 465 uses implicit TLS; 587/25 upgrade with STARTTLS.
    secure: secureSetting ? secureSetting === 'true' : port === 465,
    user: clean(process.env.SMTP_USERNAME),
    pass: process.env.SMTP_PASSWORD || '',
    from: clean(process.env.SMTP_DEFAULT_FROM) || 'AIRi@UTCN Research Opportunities <no-reply@utcluj.ro>',
    // Only for local test servers without TLS.
    ignoreTLS: clean(process.env.SMTP_IGNORE_TLS).toLowerCase() === 'true',
  };
}

let cachedTransport = null;
let cachedKey = '';

function transportFor(config) {
  const key = JSON.stringify([config.host, config.port, config.secure, config.user, config.ignoreTLS]);
  if (!cachedTransport || cachedKey !== key) {
    cachedTransport = nodemailer.createTransport({
      host: config.host,
      port: config.port,
      secure: config.secure,
      ignoreTLS: config.ignoreTLS,
      auth: config.user ? { user: config.user, pass: config.pass } : undefined,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
    });
    cachedKey = key;
  }
  return cachedTransport;
}

// Header values must not carry newlines (header injection) and stay short.
const headerSafe = value => String(value || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 250);

/** Sends one email. Never throws; resolves to true when the server accepted it. */
async function sendEmail({ to, subject, text, html, attachments }) {
  const recipient = headerSafe(to);
  if (!recipient) return false;

  const config = getMailConfig();
  if (!config) {
    console.info(`[email disabled] to=${recipient} subject="${headerSafe(subject)}"`);
    return false;
  }

  try {
    await transportFor(config).sendMail({
      from: config.from,
      to: recipient,
      subject: headerSafe(subject),
      text,
      html,
      attachments,
    });
    return true;
  } catch (error) {
    console.error(`Failed to send email "${headerSafe(subject)}":`, error.message);
    return false;
  }
}

/** Fire-and-forget wrapper for request handlers. */
function queueEmail(task) {
  Promise.resolve()
    .then(task)
    .catch(error => console.error('Failed to prepare email:', error));
}

function publicAppUrl(pathname = '/') {
  const base = (clean(process.env.PUBLIC_APP_URL) || clean(process.env.AUTH_URL) || 'http://localhost:3000').replace(/\/+$/, '');
  return `${base}${pathname}`;
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Builds a plain, client-safe email from structured content.
 * `details` is a list of [label, value] rows; `action` is { label, url }.
 * All values are escaped; nothing from users is inserted as raw HTML.
 */
function renderEmail({ greeting, paragraphs = [], details = [], action, footer }) {
  const rows = details.filter(([, value]) => value);
  const text = [
    greeting,
    '',
    ...paragraphs.flatMap(p => [p, '']),
    ...rows.map(([label, value]) => `${label}: ${value}`),
    rows.length ? '' : null,
    action ? `${action.label}: ${action.url}` : null,
    '',
    footer || 'AIRi@UTCN Research Opportunities',
  ].filter(line => line !== null).join('\n');

  const html = `<!doctype html>
<html><body style="margin:0;padding:24px;background:#f4f4f5;font-family:Arial,Helvetica,sans-serif;color:#18181b">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;margin:0 auto;background:#ffffff;border-radius:8px;border:1px solid #e4e4e7">
<tr><td style="padding:20px 24px;border-bottom:1px solid #e4e4e7;font-size:13px;letter-spacing:2px;text-transform:uppercase;color:#52525b">AIRi@UTCN Research Opportunities</td></tr>
<tr><td style="padding:24px">
<p style="margin:0 0 16px">${escapeHtml(greeting)}</p>
${paragraphs.map(p => `<p style="margin:0 0 16px;line-height:1.5">${escapeHtml(p)}</p>`).join('\n')}
${rows.length ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;font-size:14px">${rows.map(([label, value]) => `<tr><td style="padding:4px 16px 4px 0;color:#71717a;vertical-align:top">${escapeHtml(label)}</td><td style="padding:4px 0">${escapeHtml(value)}</td></tr>`).join('')}</table>` : ''}
${action ? `<p style="margin:0 0 8px"><a href="${escapeHtml(action.url)}" style="display:inline-block;padding:10px 18px;background:#18181b;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:bold">${escapeHtml(action.label)}</a></p>` : ''}
</td></tr>
<tr><td style="padding:16px 24px;border-top:1px solid #e4e4e7;font-size:12px;color:#71717a">${escapeHtml(footer || 'This is an automated message from AIRi@UTCN Research Opportunities. Please do not reply.')}</td></tr>
</table>
</body></html>`;

  return { text, html };
}

module.exports = {
  getMailConfig,
  sendEmail,
  queueEmail,
  publicAppUrl,
  escapeHtml,
  renderEmail,
};
