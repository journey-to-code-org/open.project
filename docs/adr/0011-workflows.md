# 0011. Workflows: explicit automation rules, not sinks

**Status:** proposed (drafted 2026-11-29; amends ADR 0004 section 2)

## Context

Teams want "when a pull request merges, move its card to Done". ADR 0004 section 2 says sinks react and
never write back, which prevents loops. Automation that writes must therefore be a different thing from
a sink, with its own loop guard and its own identity.

## Decision

1. Automation is a **workflow**, not a sink. Sinks still never write to GitHub. A workflow rule is run
   by a separate workflow task, which consumes `workflow` jobs written in the same transaction as the
   outbox rows (ADR 0005).
2. A rule has one project, one to five actions, and a name of 1 to 80 characters (decision D19).
   Triggers: `pull_request.opened`, `pull_request.merged`, `issue.closed`. Actions: `set_status` and
   `set_field`.
3. A rule runs as the person who created it, with that person's token (decision D34, ADR 0003).
   Only the creator can edit or delete it. Anyone who can read the project can list its rules.
4. Loop guard, two parts. First, no trigger is a project-item event, so a rule's own writes cannot
   trigger a rule. Second, a second run of the same rule on the same node within 120 seconds is skipped
   (`skipped_loop`). The key is (rule id, node id).
5. A rate cap of 30 runs an hour per rule (`skipped_rate`). A run that finds the value already set
   records `skipped_noop` and writes nothing.
6. A rule on a repository with `denyAutomation` in `REPO_GATES`, or on potomac-hq, is refused when it is
   created and skipped when it runs, with no write (decision D34; `docs/privacy-and-visibility.md`, rule 29).
7. A `ReauthRequired` error pauses the rule (`paused_reauth`) and disables it with a reason. Only the
   creator can re-enable it. When the creator logs out or loses the Discord link, the rule is disabled
   with a reason.
8. Workflows never merge. Merges stay human actions (ADR 0008).

## Consequences

- A new concept with its own run log (`automation_runs`), pruned after 30 days (`docs/operations.md`).
- A later trigger needs its own guard before it ships. Reversal to a sink is an ADR 0004 amendment and
  is not recommended (decision D34).
