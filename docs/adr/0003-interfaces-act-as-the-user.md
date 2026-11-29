# 0003. Interfaces act as the user, not as the App

**Status:** accepted

## Context

If the web app or Discord bot performed actions with the installation token, open.project would have
to re-implement GitHub's permission model (who can edit this project? who can create issues in
that private repo?), and every action would show up in GitHub as "open.project[bot]".

## Decision

Every action from an interface uses the acting person's **user-to-server token**:

- Web: from the session cookie → `github_users.tokens_sealed`.
- Discord: from `discord_links` (made via `/link`) → same token store.

GitHub authorizes each call. Changes are attributed to the real person in GitHub's history.
Installation tokens are only for sinks (read-only background work).

Refresh tokens are single-use, so refreshes are serialized per user (`UserTokens`).

## Consequences

- No permission tables of our own. A Discord user can do exactly what they could do on github.com.
- Discord users must link once before acting. Read-only notifications need no link.
- A revoked or expired authorization surfaces as `ReauthRequired` → "sign in again" / "run /link".

## Amendment (proposed, 2026-11-29)

- **Line 19** ("installation tokens are only for sinks") is amended by ADR 0007. Installation tokens
  are read-only. Channel output never uses them to read titles, counts or activity (decision D9).
- **Line 26** ("read-only notifications need no link") is amended by ADR 0007. A notification that shows
  titles, counts or activity needs the linking person's read of the project, and only for public
  repositories (decision D31). Nothing is posted to a channel without a link.
- Workflows (ADR 0011) act as the person who created the rule, through that person's token. They do
  not use an installation token.

## Amendment (2026-11-29, tracker accounts)

Tracker interfaces (Jira, Linear and the bridge) act as the GitHub person linked to the ticket's creator, through that person's token, as the web app and Discord do.

- A Jira or Linear account is linked by an identity proof: the person signs in to the tracker in the browser that is signed in to GitHub (ADR 0012, D52). A tracker whose sign-in is not configured cannot link.
- The bridge's account is linked by a one-time code, which open.project posts as a comment on the ticket (ADR 0012, D52).

A ticket created before its creator links waits as a pending creation (Jira and Linear) and is created once the link exists. The bridge keeps no copy of its ticket, so its creator sends the ticket again after linking.
