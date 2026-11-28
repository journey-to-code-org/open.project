# 0004. Events are invalidations; sinks never write back

**Status:** accepted

## Context

Multi-interface sync risks two failures: **loops** (A writes, B sees the event and writes, A sees
that…) and **leaks** (a live feed pushes private titles to someone who can't see them).

## Decision

1. Webhooks become `DomainEvent`s (`packages/sync`), deduplicated by `X-GitHub-Delivery`.
2. Sinks **react; they never write to GitHub**. Writes happen only when a person acts in an
   interface. Loops are impossible by construction, so no echo-suppression bookkeeping is needed.
3. The web live feed sends **invalidations**: kind and node ids, no titles, bodies or repo names.
   A subscriber must first prove it can read the project (`getProjectOwner` as the user). The client
   then refetches through the API as itself, so GitHub decides what it sees.
4. The Discord notifier may include titles, but only for channels explicitly mapped to the project
   by a linked user who could read it.

## Consequences

- One extra GitHub read per change per open board (coalesced client-side). Acceptable for now.
- Automation that *should* write in response to events (say, "when a PR merges, move its card to
  Done") is a separate, explicit **workflow** concept with its own loop guard, not a sink. That
  is a later phase.
