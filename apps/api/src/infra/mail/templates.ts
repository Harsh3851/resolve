import type { MailMessage } from './mailer.js';

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const MAX_NAME_IN_MAIL = 60;

/**
 * Makes user-supplied names (workspace, inviter) inert in mail: length-capped, and anything
 * mail clients might auto-link is defanged (`://` -> `[:]//`, `www.` -> `www[.]`, the dots of
 * domain-like tokens -> `[.]`, `@` -> `[at]`). Names never appear in subjects (review H1).
 */
export function inertName(raw: string): string {
  const capped = raw.length > MAX_NAME_IN_MAIL ? `${raw.slice(0, MAX_NAME_IN_MAIL - 1)}…` : raw;
  return capped
    .replace(/:\/\//g, '[:]//')
    .replace(/[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/gu, (token) => token.replace(/\./g, '[.]'))
    .replace(/@/g, '[at]');
}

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
  /** `newAccount`: verification for an account created in the last 24 h (FC-M1 budget slice). */
  verifyEmail: (to: string, url: string, newAccount = false): MailMessage => ({
    ...render(
      'verify_email',
      to,
      'Confirm your email for Resolve',
      [
        'Confirm your email address to finish setting up Resolve. The link expires in 24 hours.',
        'If you did not create a Resolve account, do not click the link. Someone may have used your address; you can take the account over safely with "Forgot password" on the sign-in page.',
      ],
      { label: 'Confirm email', url },
    ),
    ...(newAccount ? { newAccount: true } : {}),
  }),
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
  /** To workspace owners: keys revoked because their creator reset the password (RL5). */
  apiKeysRevokedByReset: (to: string, workspaceName: string, count: number) =>
    render('security_notice', to, 'API keys were revoked in one of your Resolve workspaces', [
      `${String(count)} API key(s) in the workspace "${inertName(workspaceName)}" were revoked because the member who created them reset their password.`,
      'Integrations using those keys stop working. If they are still needed, create new keys in the workspace settings.',
    ]),
  invite: (to: string, workspaceName: string, inviterName: string, role: string, url: string) =>
    render(
      'invite',
      to,
      // Constant subject: no user-supplied text ever reaches it.
      'You have been invited to a workspace on Resolve',
      [
        `A Resolve user ("${inertName(inviterName)}") invited you to join the workspace "${inertName(workspaceName)}" as ${role}.`,
        'The invitation expires in 7 days and can be used once. If you were not expecting it, ignore this email.',
      ],
      { label: 'Accept invitation', url },
    ),
};
