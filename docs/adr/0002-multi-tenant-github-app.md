# 0002. Ship as a multi-tenant GitHub App

**Status:** accepted

## Context

The tool could start as a single-org script driven by a personal access token, or as a product any
org can install. We chose the second: generalizing a PAT-based tool later means rewriting auth,
permissions and webhook routing.

## Decision

open.project is a **GitHub App**. An org or user installs it on chosen repositories. The installation:

- is the unit of tenancy. Events carry `installation.id`, and channel mappings record it.
- receives webhooks for exactly the events in `HANDLED_EVENTS` (`packages/sync`).
- provides short-lived installation tokens for background work (the Discord notifier reading an item).

The same App's OAuth credentials sign users in (user-to-server tokens, with expiry and refresh on).

## Consequences

- Onboarding is two steps: install the App on the org, then each person signs in.
- Interfaces still work where the App isn't installed (the user token is enough to read and write),
  but live updates need the installation's webhooks. The UI says so.
- GitHub Apps can't reach user-owned Projects V2 boards the way they reach org-owned ones, so
  org projects are the supported path.
