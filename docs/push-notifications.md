# Push notifications

People can get a notification on their phone or computer when they're asked to review a pull request, assigned an
issue or pull request, or @mentioned in a discussion comment or review comment. The design is ADR 0015.

## Turning it on for the server

1. Make a key pair once: `npx web-push generate-vapid-keys`.
2. Set three variables on the server (Railway: the web service's variables):
   - `VAPID_PUBLIC_KEY`: the public key it printed.
   - `VAPID_PRIVATE_KEY`: the private key. Keep it secret; anyone with it can send to your users' devices.
   - `VAPID_SUBJECT`: a contact the push services can reach, `mailto:you@example.com` or an `https://` URL.
3. Redeploy. Keep the same keys: new keys make every existing device subscription stop working, and each person
   has to turn notifications on again.

All three or none: with some but not all, the server refuses to start and says which is missing.

## Turning it on for yourself

**Settings** (top right) → **Notifications** → **Turn on notifications**, and allow them when the browser asks. Do
this on each device. Choose which kinds you want, see your devices, remove one, or send a test.

- On iPhone and iPad, add open.project to the Home Screen first and open it from there.
- If you blocked notifications for the site, allow them in the browser's site settings.

## What a notification shows

- Public repository: the kind ("Review requested"), the repository and number, and the title.
- Private or internal repository: the kind, the repository and number, and whether it is an issue, a pull request or
  a discussion. Never the title.
- Never who did it. Clicking it opens the item in open.project.

Nothing from GitHub is stored on the device, and the server stores only the device's subscription, sealed.
