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
