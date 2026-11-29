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

## Amendments (proposed, 2026-11-29)

- **Section 2** (sinks never write): still holds. The explicit workflow concept is now defined in
  ADR 0011. Workflows are not sinks, and they run as the rule's creator under their own loop guard.
- **Section 3** (live feed invalidations): amended by ADR 0006. Project-item invalidations carry no node
  id, and reach a subscriber only when the content is readable as that subscriber. Issue and pull
  request events are not sent to project subscribers.
- **Section 4** (Discord titles): replaced by ADR 0007. Titles, counts and activity appear only for
  public repositories, read as the linking person, and the link is re-checked before every send.

## Amendment (2026-11-29, tracker sink)

The tracker outbound sink is a sink in this ADR's sense: it reacts to GitHub events and never writes to GitHub. It writes to the linked ticket in the tracker, with fixed text that carries the GitHub item's kind, number and URL only, and no title or body (ADR 0012, D59).

Inbound tracker writes to GitHub are interface actions under ADR 0003, not sink writes. A Jira or Linear webhook is queued as a tracker-inbound job, and the job makes the write as the linked person. The job is served by the outbox worker like the other jobs, but a tracker webhook queues it, never a GitHub event. The bridge's webhook is handled in the request instead, because its ticket is never stored (ADR 0012, B-b).
