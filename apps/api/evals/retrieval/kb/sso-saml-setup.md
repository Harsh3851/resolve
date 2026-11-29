# Single sign-on with SAML

Business and Enterprise workspaces can let members sign in through their company identity provider (IdP) using SAML 2.0.

## Before you start

You need the owner role in Nimbus and admin access to your IdP. Supported and tested IdPs are Okta, Microsoft Entra ID (Azure AD), Google Workspace and OneLogin; any SAML 2.0 provider should work.

## Configure your identity provider

Create a new SAML application in your IdP with these values:

- ACS (reply) URL: shown in **Settings > Security > SSO** in Nimbus.
- Entity ID: `https://app.nimbus.example/saml/metadata`.
- Name ID format: email address.

Assign the users or groups who should have access.

## Configure Nimbus

In **Settings > Security > SSO**, upload the IdP metadata XML or paste the SSO URL and the X.509 signing certificate. Click **Test connection** before enabling.

## Enforcing SSO

Once SSO works, you can make it mandatory. Members then can only sign in through the IdP, and password sign-in is disabled for them. Owners keep a password fallback so a broken IdP cannot lock everyone out.

## Common errors

- **Invalid signature**: the certificate in Nimbus does not match the one your IdP signs with. Upload the current certificate after a rotation.
- **User not assigned**: the person is not assigned to the Nimbus app in your IdP.
- **Clock skew**: the assertion is not yet valid; check the server time on your IdP.
