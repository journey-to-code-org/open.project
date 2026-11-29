# 0009. No history store: analytics read current state only

**Status:** proposed (drafted 2026-11-29; amends ADR 0001 consequences)

## Context

Burndown charts and trends need daily snapshots of counts. Snapshots would copy GitHub data into our
database, which ADR 0001 forbids. The reconcile task could also diff snapshots to find changes, which
is a second copy by another name.

## Decision

1. Analytics read current state from GitHub only. There is no burndown and no history (decision D6).
2. Cycle time starts when the item joined the board (its `createdAt`), not at its first status change
   (decision D26).
3. Reconciliation sends invalidations and re-reads boards. It does not diff snapshots (decision D7).
4. The only state kept is operational: identities, mappings, the webhook ledger, outbox jobs, sync
   watermarks, discussion-to-issue links, automation rules and run logs, Discord schedules, and
   installation status (ADR 0001 as amended).

## Amendments

- **ADR 0001 consequences** said a cache is disposable and keyed by node id. That still holds. The
  viewer-permission caches for 5 minutes (ADR 0006, ADR 0007) are such caches, and nothing else is.

## Consequences

- Trend and burndown views are not offered. Reversal is an ADR amendment that allows daily count
  snapshots, which would add stored counts and no item data (decision D6).
- Automation run logs and outbox jobs are kept for a fixed time and then pruned (`docs/operations.md`,
  "Retention").
