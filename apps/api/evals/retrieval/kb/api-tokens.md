# API tokens

API tokens let scripts and integrations call the Nimbus REST API on behalf of a workspace.

## Creating a token

Admins open **Settings > Integrations > API tokens > New token**, give it a name and choose its scopes (read, write, admin). The token is shown once; store it in a secret manager. Tokens never expire unless you set an expiry date.

## Revoking a token

Click **Revoke** next to the token. Requests using it fail with HTTP 401 within a minute. Revoke tokens of people who leave the company, and rotate tokens at least once a year.

## Token belongs to a workspace

A token works for one workspace only. Calls to another workspace return 404, even with the admin scope.
