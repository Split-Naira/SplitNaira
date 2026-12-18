# Account settings page

Issue #1719. Component: `frontend/src/components/settings/SettingsView.tsx`,
route `/[locale]/dashboard/settings`.

## What the user sees

1. **No wallet connected.** The page asks the user to connect a wallet.
2. **Wallet connected, not signed in.** The page offers **Sign in with
   wallet**. The wallet signs a one-time challenge message (no transaction is
   submitted) and the API returns a session token.
3. **Signed in.** The page shows a loading state, then the saved values:
   - the connected wallet address (read-only, from wallet context);
   - alias (required, at most 64 characters);
   - email (changing it sends a confirmation link to the new address; the
     stored email only changes once the link is confirmed);
   - email notification categories. `security` and `payment` are required and
     cannot be turned off.

If loading fails the page shows the error with a **Retry** button. The save
button is enabled only when something changed. The status line (a live region)
reads "You have unsaved changes", "Saving…", "Settings saved." or the error.
Success is shown only after the server confirms every request.

## API calls

| Purpose                     | Request                                                     |
| :-------------------------- | :---------------------------------------------------------- |
| Start sign-in               | `POST /auth/wallet/challenge` `{ walletAddress }`           |
| Finish sign-in              | `POST /auth/wallet/verify` `{ walletAddress, challengeId, signature }` |
| Load profile                | `GET /users/me`                                             |
| Load notification settings  | `GET /notifications/preferences`                            |
| Save alias                  | `PATCH /users/me` `{ alias }`                               |
| Save notification settings  | `PUT /notifications/preferences` `{ preferences: [{ category, enabled }] }` (changed categories only) |
| Change email                | `POST /auth/email-change/request` `{ newEmail }`            |

All of them except the two sign-in calls send `Authorization: Bearer <token>`.

## Session handling

`frontend/src/lib/auth-session.ts` keeps the token in memory and in
`sessionStorage` (tab-scoped; never `localStorage`). A session belongs to one
wallet, so switching wallets never sends the previous wallet's token. Any 401
from an authenticated call clears the session and the page returns to the
sign-in prompt. The payout recovery calls (`/transactions/recovery/attempts`)
use the same session.

## Concurrent edits

Only changed fields are sent. Before saving the alias, the page re-reads the
profile; if another session changed it since the page loaded, the save stops
with a conflict message and a **Reload settings** button instead of
overwriting. Notification settings are per-category upserts, so categories the
user did not touch are never sent. A second click while a save is running is
ignored.
