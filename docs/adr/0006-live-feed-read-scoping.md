# 0006. The live feed is scoped to what the subscriber can read

**Status:** proposed (drafted 2026-11-29; amends ADR 0004 section 3)

## Context

ADR 0004 section 3 sends invalidations, which are kind and node ids. Sent to everyone who can open a
project, node ids and the timing of changes leak what a subscriber cannot read, for example activity
on a private repository. The owner-wide feed sent repository events to anyone subscribed to the owner.

## Decision

1. A project subscriber receives project-item invalidations as `{kind, projectNodeId}`, with no node
   id. An invalidation reaches a subscriber only when the content (issue, pull request or draft) is
   readable as that subscriber. The check uses the subscriber's own token and is cached for 5 minutes
   per (user, content).
2. Issue and pull request events are not sent to project subscribers. A board polls every 120 seconds
   while it is visible, and invalidations coalesce with the poll (decision D32).
3. A repository subscriber receives events for a repository only when GitHub's node query returns a
   non-null `viewerPermission` for that person. The answer is cached for 5 minutes per (user,
   repository). Null means no access.
4. Streams close on logout, when a re-check fails, and when the project owner check fails.
5. Installation identities never reach the viewer check. It runs only with a user token.

## Consequences

- ADR 0004 section 3 is amended: node ids are sent only where the subscriber can read them, and never
  for project-item events.
- Boards are less live than a push feed would be. The 120-second poll is the cost (D32). Reversal:
  forward issue and pull request events for PUBLIC repositories only.
- The caches add GitHub reads, bounded by 5 minutes per user and content. They are disposable and hold
  no GitHub data beyond the result of a check (ADR 0001, ADR 0009).
- Streams and caches live in one process, which is why the system assumes one replica (D10, D11).
