# Production email provider setup

Production supports `EMAIL_PROVIDER=resend`. The console provider only logs and is rejected in production.

## Setup

1. Add the sending domain in Resend and publish the SPF and DKIM records it lists. Wait until it shows as verified.
2. Create a sending-only API key for each environment.
3. Set `EMAIL_PROVIDER`, `EMAIL_FROM` (an address on the verified domain) and `RESEND_API_KEY` in the secret store. See [environment variables](../backend-env-vars.md).
4. In staging, send one message of each type below to `delivered@resend.dev`, then to a real inbox.

## Delivery failures

The backend does not retry sends or receive provider webhooks, so check bounces and complaints in the Resend dashboard. Failed sends include the HTTP status and, when present, the provider request ID.

| Status    | Meaning                      | Action                               |
| --------- | ---------------------------- | ------------------------------------ |
| 429, 5xx  | Temporary                    | Wait, then trigger the message again |
| 401, 403  | Bad key or unverified domain | Fix the key or domain first          |
| Other 4xx | Rejected message             | Check `EMAIL_FROM` and the recipient |

## Troubleshooting

- **Verification:** only the newest link works, and resends have a cooldown.
- **Password reset:** the link is single-use and expires after `PASSWORD_RESET_TOKEN_TTL`.
- **Invitation:** check `INVITATION_URL_BASE` and whether the invitation was cancelled.
- **Email change:** check `EMAIL_CHANGE_URL_BASE`; the old address also gets a notice.

To rotate the key, create a new one, deploy it, send a test message, then revoke the old one. Never log keys or message links.
