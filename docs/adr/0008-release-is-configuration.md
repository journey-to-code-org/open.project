# 0008. Release rules are configuration, not code

**Status:** proposed (drafted 2026-11-29)

## Context

open.project works on potomac-hq's ship-by-pull-request flow: a PR queue for `staging`, CI status,
human-confirmed merges, changelog PRs, and a release PR from `staging` into `main`. Those rules are
specific to one repository. Hard-coding its names would make the app specific to it.

## Decision

1. Release behaviour comes from `REPO_GATES`, a JSON array with one entry per repository (decision D2).
   The entry names the staging and main branches, the required check names, the changelog and version
   files, the check app id, the main mergers, the write denials and the automation denial. No
   repository name is written in code.
2. A repository without an entry has no release tab and no staging actions. Merges and PR creation into
   its default branch are refused with 422 "gate config missing" (default-deny). A malformed
   `REPO_GATES` stops boot.
3. Gates are evaluated on the server, and the merge button stays disabled until every gate passes. The
   gate ids are `base-allowed`, `release-head`, `open`, `not-draft`, `mergeable`, `checks`, `changelog`,
   `release-version`, `confirm`, `merge-state`, `merge-method`, `main-merger`, `cross-repo` and `config`.
4. A merge into `main` is allowed only from `stagingBranch`, only by a login in `mainMergers`, with the
   typed version confirmed. It is web-only: Discord refuses merges into `main` (decisions D3 and D38).
5. Automation never merges. Release preparation (`npm version`, package files) stays a local step and
   is not owned by the app (decision D35).
6. `denyWrites` lists the write kinds refused for a repository (`labels`, `milestones`, `branches`,
   `settings`). For potomac-hq they are denied, and changelog and release PRs stay allowed (decisions
   D24 and D40). `denyAutomation` refuses workflows on a repository (decision D34).
7. A cross-repository pull request fails `release-head`, so a fork branch named `staging` cannot
   release.

## Consequences

- Adding a repository is a configuration change, plus CI checks that match `requiredChecks`.
- The gates are only as strong as GitHub's branch protection. GitHub's own merge button bypasses the
  app, so the owner must enable protection on `main` and `staging` (see `docs/operations.md`,
  "Branch protection", and decision D3).
- The Deploy job in CI is not a gate. It shows as deploy status only.
