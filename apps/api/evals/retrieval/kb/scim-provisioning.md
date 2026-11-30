# SCIM user provisioning

SCIM lets your identity provider create, update and deactivate Nimbus accounts automatically. It is available on the Enterprise plan and requires SSO to be configured first.

## Enabling SCIM

An owner opens **Settings > Security > SCIM**, generates a SCIM bearer token and copies the base URL. Paste both into your identity provider's provisioning settings (Okta, Microsoft Entra ID and OneLogin are supported).

## What gets synchronised

New users assigned in the IdP are created as Members. Name and email changes sync within minutes. Unassigning a user in the IdP deactivates their Nimbus account and ends their sessions; their content stays in the workspace.

## Groups

IdP groups can be mapped to Nimbus teams. Roles are not synchronised: change roles in Nimbus.
