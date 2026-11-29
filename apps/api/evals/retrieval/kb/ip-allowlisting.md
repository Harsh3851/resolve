# IP allowlisting

Enterprise workspaces can restrict access to a list of trusted IP addresses, for example your office network or VPN.

## Setting up the allowlist

Owners open **Settings > Security > IP allowlist** and add addresses or ranges in CIDR notation, such as `203.0.113.0/24`. Both IPv4 and IPv6 are supported, up to 100 entries.

## What is restricted

When the allowlist is on, the web app, mobile apps and the API reject requests from other addresses with an "access restricted by your organisation" message. Public share links can optionally be exempted.

## Avoiding a lockout

Nimbus refuses to save an allowlist that does not include the address you are using at that moment. If you get locked out anyway, for example after an office IP change, another owner on an allowed network can update the list, or support can disable it after verifying your identity.

## Integrations

Webhook deliveries from Nimbus are not affected. Incoming API calls from third-party integrations must come from allowed addresses; check the integration's published IP ranges.
