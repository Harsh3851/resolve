import type { MailMessage } from './mailer.js';

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function render(
  tag: MailMessage['tag'],
  to: string,
  subject: string,
  paragraphs: readonly string[],
  action?: { label: string; url: string },
): MailMessage {
  const text = [...paragraphs, ...(action ? [`${action.label}: ${action.url}`] : [])].join('\n\n');
  const html = [
    ...paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`),
    ...(action
      ? [`<p><a href="${escapeHtml(action.url)}">${escapeHtml(action.label)}</a></p>`]
      : []),
  ].join('\n');
  return { tag, to, subject, text, html };
}

/**
 * Tokens travel in the URL fragment (`#token=`), which browsers never send to servers or in
 * Referer headers, so they cannot leak into proxy or access logs.
 */
export function linkWithToken(baseUrl: string, path: string, token: string): string {
  return `${baseUrl}${path}#token=${encodeURIComponent(token)}`;
}

export const mailTemplates = {
  verifyEmail: (to: string, url: string) =>
    render(
      'verify_email',
      to,
      'Confirm your email for Resolve',
      ['Confirm your email address to finish setting up Resolve. The link expires in 24 hours.'],
      { label: 'Confirm email', url },
    ),
  accountExists: (to: string, loginUrl: string, resetUrl: string) =>
    render(
      'account_exists',
      to,
      'Someone tried to sign up with your email',
      [
        'Someone (maybe you) tried to create a Resolve account with this email, but you already have one.',
        `Sign in at ${loginUrl}. If you forgot your password, reset it with the link below. If this was not you, you can ignore this email.`,
      ],
      { label: 'Reset password', url: resetUrl },
    ),
  resetPassword: (to: string, url: string) =>
    render(
      'reset_password',
      to,
      'Reset your Resolve password',
      [
        'A password reset was requested for your Resolve account. The link expires in 30 minutes and works once.',
        'If you did not ask for this, ignore this email; your password stays the same.',
      ],
      { label: 'Reset password', url },
    ),
  invite: (to: string, workspaceName: string, inviterName: string, role: string, url: string) =>
    render(
      'invite',
      to,
      `${inviterName} invited you to ${workspaceName} on Resolve`,
      [
        `${inviterName} invited you to join the workspace "${workspaceName}" on Resolve as ${role}.`,
        'The invitation expires in 7 days and can be used once.',
      ],
      { label: 'Accept invitation', url },
    ),
};
