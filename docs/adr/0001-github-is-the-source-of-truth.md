# 0001. GitHub is the source of truth

**Status:** accepted

## Context

Tools that "integrate with GitHub" usually keep their own copy of tasks and sync it both ways.
Two-way sync drifts, conflicts, and locks the team in: leave the tool and the history stays behind.

## Decision

open.project does not store project data. Projects, items, drafts, issues, PRs, discussions and
polls are read from and written to GitHub, every time. Our database holds only what GitHub
cannot represent:

- GitHub user tokens (encrypted), sessions
- Discord ↔ GitHub identity links, Discord channel ↔ project mappings
- Webhook delivery ids (idempotency), and later notification preferences and sync metadata

## Consequences

- Removing open.project loses nothing that matters. The project is just GitHub.
- Every read hits the GitHub API, so rate limits and latency are real constraints. Caching, if we
  add it, is a disposable cache keyed by node id and invalidated by webhooks, never a second store.
- Features GitHub lacks (say, cross-repo epics with custom semantics) must be modelled with GitHub
  primitives (sub-issues, fields, labels) or not at all.
