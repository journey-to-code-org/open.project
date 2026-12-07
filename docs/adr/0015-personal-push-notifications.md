# 0015. Personal push notifications go to one person, read as that person, with private titles left out

**Status:** accepted (built; live verification pending, LV25)

## Context

The installable app (PWA) can receive Web Push messages, so open.project can tell someone on their phone or desktop
that they were asked to review, assigned, or mentioned. ADR 0007 covers channels, where everyone in the channel sees
the output. A push notification has one reader, but it shows on a lock screen and passes through the browser maker's
push service (encrypted end to end under RFC 8291, but still a third party's infrastructure).

## Decision

1. **Three kinds, each with its own switch:** a review requested from you on a pull request, an issue or pull request
   assigned to you, and an @mention of you in a new discussion comment or pull request review comment. All on by
   default; a person turns each off in Your settings. Nobody is notified about their own action.
2. **Ids only through the outbox.** The webhook stage reads the requested reviewer's and assignee's numeric GitHub ids
   from the payload, and matches mentioned logins against open.project's own users (`githubIdsForLogins`). Logins are
   then dropped. The stored event is unchanged (ids and kind, ADR 0004); each person gets their own job, named
   `push:<githubId>`, written only when they have a device and that kind turned on.
3. **Read as the recipient.** The job reads the item with the recipient's own token (`notifications.subject`, ADR
   0003). GitHub's answer decides: a node they cannot read sends nothing, and so does a sign-in that has expired.
4. **No private titles.** A notification for a public repository shows the title; for any other it shows the
   repository and number only ("acme/app#12 (pull request)"). Who did it is not named (decision D8). The link opens
   open.project's own page for the item, never GitHub's URL.
5. **Devices are secrets.** A browser's endpoint and keys can send it notifications, so they are sealed in Postgres
   like tokens (ADR 0010), with the endpoint's hash for uniqueness. A person keeps at most 10 devices. A device the push
   service reports gone (404 or 410) is removed.
6. **The server sends only to push services.** An endpoint must be HTTPS on the default port at Google's, Mozilla's,
   Apple's or Microsoft's push service. Anything else is refused when registered, so the server can't be pointed at
   another address.
7. **Off without keys.** Push needs `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT`, all three or none.
   Without them no push job is written and Your settings says push isn't set up.

## Consequences

- Delivery is best effort: one failing device doesn't stop the others, and a send is not retried, so a person is not
  notified twice. A failed read of the item (not "can't read") does retry, through the outbox.
- Issue comments are not a webhook the App subscribes to, so mentions there don't notify. Adding `issue_comment` to
  the App's events would extend mentions to issues.
- On iPhone and iPad only an app added to the Home Screen can receive notifications.
