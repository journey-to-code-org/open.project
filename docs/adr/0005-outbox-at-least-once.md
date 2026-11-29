# 0005. Webhooks go through a transactional outbox, delivered at least once

**Status:** proposed (drafted 2026-11-29; accepted once the owner confirms the decisions it cites)

## Context

Webhook handling ran the sinks inline, inside the request. A slow or failing sink delayed GitHub's
response, and a failed sink lost the event: there was no retry, no backoff and no lease. GitHub does
not redeliver failed deliveries on its own, and receivers must answer within 10 seconds.

## Decision

1. The signature is checked on the raw body first. Then one database transaction inserts the
   `webhook_deliveries` row (`ON CONFLICT DO NOTHING`, keyed by `X-GitHub-Delivery`) and one
   `outbox_jobs` row for each sink the subject filter selects. If no delivery row is inserted, the
   delivery is a duplicate: nothing else is written. The route answers 202 with result `duplicate`.
   Otherwise it answers 202 with result `queued` before any sink runs. An event the app does not handle
   answers 202 with result `ignored`. A bad signature answers 401, and missing headers or invalid JSON
   answer 400.
2. A worker claims due jobs under a lease, calls the sink, and marks the job `done`. A failed job goes
   back to `pending` with `next_attempt_at` set to `min(3600 s, 5 s × 2^(attempt−1))` plus 0 to 1 s of
   jitter. The eighth failure marks the job `dead` (`OUTBOX_MAX_ATTEMPTS`, default 8). An expired lease
   is reclaimed. One failing sink does not block another.
3. Discord and chat output is queued per channel: sink names are `discord:<channelId>` and
   `chat:<id>`. A retry resends only the channel that failed.
4. Job rows hold ids and the event kind only: delivery id, sink, kind, subject, action, installation
   id, owner login, and node ids. They never hold titles, bodies, URLs, actor logins or repository
   names (ADR 0007, decision D8).
5. Automation is not a sink. An enabled workflow rule that matches a pull request or issue event writes
   a job with sink `workflow` in the same transaction. The workflow task consumes it (ADR 0011).

## Consequences

- Delivery is **at least once**. A worker that crashes after the sink call but before it marks the job
  done will send again. Discord has no idempotency key, so a retry after a timeout can post a duplicate
  message. Sinks must tolerate duplicates.
- Postgres is required in production. `NODE_ENV=production` refuses to start without `DATABASE_URL`.
  The in-memory store has the same semantics for development and tests, and loses its jobs on restart.
- Failed GitHub deliveries are recovered by the reconcile task through GitHub's delivery API, not by the
  outbox. See `docs/operations.md`, section "Reconciliation", for what cannot be recovered (decision D33).
- The system assumes one replica (decision D11).
