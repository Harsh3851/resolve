# Audit logs

Audit logs record security-relevant activity in your workspace. They are available on Business and Enterprise plans.

## What is recorded

Sign-ins and failed sign-ins, changes to members and roles, invitations, SSO and 2FA settings, API token creation and revocation, exports, integration changes and workspace setting changes. Each entry shows who did it, when, from which IP address and what changed.

## Viewing and filtering

Owners and admins open **Settings > Security > Audit log**. Filter by person, action type and date range. Entries cannot be edited or deleted by anyone, including owners.

## Exporting audit logs

Click **Export** to download the filtered entries as CSV. Enterprise customers can also stream audit events to a SIEM (Splunk, Datadog or any HTTPS endpoint) in near real time.

## Retention

Audit entries are kept for 1 year on Business and 2 years on Enterprise.
