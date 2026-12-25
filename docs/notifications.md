# Notifications

!!! info "For everyone"

    Being told on your phone or desktop when something needs you or has finished, even with the tab closed.

Cerea uses the browser's standard push notifications, so there is nothing to install beyond Cerea. It
is **off until you turn it on**, one device at a time.

## Turning it on

Open **Settings → Notifications** and press **Turn on** on the device you want notified. Your browser
asks for permission. Do this on each browser or installed app; each shows under **Your devices**, where
you can **Remove** it. **Send a test notification** checks the whole path.

Notifications need Cerea to be opened over `https`. If the page says they are not set up, your
administrator has to set them up: see [For operators](#for-operators).

### On an iPhone or iPad

Push works only for an app added to the Home Screen (iOS 16.4 or later): tap **Share**, then **Add to
Home Screen**, open Cerea from there and turn notifications on.

### If the browser has blocked them

Allow notifications for the site in the browser's own site settings, then come back.

## What you can be told about

Choose under **Tell me when**. The switches apply to all your devices.

| Event                           | When                          | Default |
| ------------------------------- | ----------------------------- | ------- |
| **An agent needs you**          | An approval or a question     | on      |
| **A long agent turn finishes**  | Over 90 seconds, then stopped | on      |
| **A scheduled run finishes**    | See below                     | on      |
| **A background task fails**     | A task ended with an error    | on      |
| **A long chat answer is ready** | A reply took over 90 seconds  | off     |

- **An agent turn is not finished** while its subagents or background commands still work: you are
  told when the work is done.
- **A scheduled run** is reported when it answered, failed, found the computer offline, or was skipped
  because you must sign in again (once, not at every run). A run skipped because the last one was still
  working, or missed while Cerea was down, is only in the schedule's **History**.
- **You are not told while you are looking.** If a Cerea window is open, visible and focused, the
  notification is skipped. The test is always shown.
- Cancelling a session is not reported as a failure.
- At most twelve notifications in five minutes are sent.

## What a notification contains

A title, one short line and where to open. A schedule's name appears; what the agent said, commands,
file names and prompts never do. Tapping it opens the app at the right place, behind your sign-in.

## For operators

Push needs a key pair (VAPID) that identifies your deployment. With the deploy kit, `./configure`
creates it **once** and writes `CHAT_VAPID_PUBLIC_KEY`, `CHAT_VAPID_PRIVATE_KEY` and
`CHAT_VAPID_SUBJECT` to `.env`, then run `docker compose up -d`. **Never replace the pair:** every
browser would have to turn notifications on again. Back it up with the rest of `.env`.

Without the keys, or with halves that do not match, the feature is off and Settings says so
(`./configure --check` warns). Outside the kit, set the three variables
([Configuration](configuration.md)); generate an ES256/P-256 pair, base64url without padding.

Your server must reach the browsers' push services (Google, Mozilla, Apple, Microsoft) over HTTPS.
