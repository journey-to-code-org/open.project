# 0007. Channels show titles only for public repositories, read as the linking person

**Status:** proposed (drafted 2026-11-29; amends ADR 0004 section 4, ADR 0002 line 17 and ADR 0003 lines 19 and 26)

## Context

ADR 0004 section 4 let the Discord notifier include titles for a channel mapped to a project by a
linked user who could read it. That rule does not hold for a channel. Members of a channel may not be
able to read a private repository, and a title posted there is visible to all of them. Counts and
activity are also visible, so they need the same rule.

## Decision

1. Discord and chat output (titles, counts and activity) appears only for repositories whose
   `visibility` is `PUBLIC`. Private and internal repositories produce no output on any channel, not
   even generic text (decision D31).
2. The title is read as the person who linked the channel, with that person's token. GitHub's
   `REDACTED` result then removes any title they cannot see. Installation tokens are not used to read
   content for channel output (decision D9).
3. Each send re-checks the linker's read of the project, cached for 5 minutes. When the linker can no
   longer read it, the mapping sends nothing, `titles_disabled` is set, and the owner is told in the
   next message. The reconcile task re-checks every mapping (decisions D31 and D33).
4. Actor logins are not shown; output says "Someone" (decision D8).
5. A public write (issue, pull request, comment, review, discussion, label, milestone, changelog PR,
   promote, poll vote, or an edit on a public repository) shows `VisibilityWarning` and needs an
   explicit confirmation first. The server checks `visibilityConfirm` against `repository.visibility`
   and answers 422 on a mismatch, including when visibility is unknown (`docs/privacy-and-visibility.md`, rule 6).

## Amendments

- **ADR 0004 section 4** is replaced by points 1 to 3 above.
- **ADR 0002 line 17** said installation tokens serve the Discord notifier when it reads an item. They
  no longer do. Installation tokens stay for read-only background work: reconciliation and installation
  lifecycle.
- **ADR 0003 line 19** said installation tokens are for sinks. They are read-only and are not used for
  titles in channels. **ADR 0003 line 26** said read-only notifications need no link. Notifications
  that show titles, counts or activity need the linker's read, and output is limited to public
  repositories.

## Consequences

- Channels on a private-repository project see nothing. This is deliberate. Reversal needs an owner
  decision and a per-channel audience attestation, recorded in this ADR (decision D31).
- A link that goes stale silences its channel and notifies the owner. Nothing is sent in the meantime.
- Discord and chat posts also set `allowed_mentions` to parse nothing, and escape Slack control tokens
  and Teams markdown (`docs/privacy-and-visibility.md`, rule 24).
