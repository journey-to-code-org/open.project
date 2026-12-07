# Live checks

The tests run against fakes and the vendored GitHub schema. They cannot tell whether GitHub behaves as the code
expects. `npm run live-check` answers the GraphQL items on the go-live list (`docs/operations.md`) against a sandbox, through
the same gateways the app uses, as the owner of the token you give it.

## What it checks

| Id | Check | Writes |
| --- | --- | --- |
| LV8 | Lists the owner's Projects V2 boards and reads one with its items and fields. | no |
| LV2-repo | Reads the sandbox repository, its labels, and up to 500 milestones (the paged read). | no |
| LV14-actions-app | Reads the check runs of the pull request you name and reports which app made them. Passes when GitHub Actions is app 15368, the `checkAppId` default in `REPO_GATES`. Skipped without `--pull`. | no |
| LV22-options | Makes a single-select field, sets it on two drafts, renames and adds options with their ids sent, then removes one. Passes when the renamed option keeps its item and the removed one is cleared (D21). | yes |
| LV22-iterations | Makes an iteration field, sets one on a draft, adds an iteration, and checks that ids and the item's value survive (D47). Then sends an overlapping iteration straight to GitHub and records whether GitHub accepts it. The server refuses overlaps either way. | yes |
| LV22-pull-meta | Adds a label and sets a milestone on the pull request you name, then puts the originals back (D46). Skipped without `--pull`. | yes |
| LV22-intake-marker | Opens an issue with an intake marker, finds it with the resend search, then closes it. | yes |

Every write happens in a project the run creates (`open.project live check <time>`) and deletes at the end, even after a
failure. The intake issue is closed and the pull request's labels and milestone are put back. If a cleanup fails, the
run says which one; delete the leftover by hand.

## Safety

- Reads only, unless you pass `--write`.
- Refused before anything is read: any owner or repository with "potomac" in its name, and any repository whose
  `REPO_GATES` entry sets `denyAutomation` or `denyWrites`. `REPO_GATES` is read from the environment, as the server
  reads it.
- The token is read from `LIVE_GITHUB_TOKEN` and never printed.

## Setting up the sandbox

1. An organisation you own for testing, for example `jtc-sandbox`. Not `journey-to-code-org`, and never Potomac.
2. A repository in it with at least one label and one open milestone.
3. For the pull request check, an open pull request from a branch in that repository.
4. A token for your account:
   - classic: scopes `repo`, `project` and `read:org`; or
   - fine-grained, for the sandbox organisation: repository Issues, Pull requests and Metadata, and organisation
     Projects, all read and write.

## Running it

```sh
# reads only
LIVE_GITHUB_TOKEN=ghp_... npm run live-check -- --owner jtc-sandbox --repo jtc-sandbox/playground

# everything
LIVE_GITHUB_TOKEN=ghp_... npm run live-check -- --owner jtc-sandbox --repo jtc-sandbox/playground --pull 1 --write
```

Each line is `PASS`, `FAIL` or `SKIP` with a detail. The command exits 1 when any check fails. Record the
LV22-iterations detail in `docs/operations.md` under LV22: it says whether GitHub accepts overlapping iterations.

## What it does not cover

Webhook payloads (LV3), Discord (LV4, LV23), Slack and Teams (LV5, LV21), production Postgres (LV6, covered by the first
Railway deploy), potomac-hq reads (LV7), the live feed behind a proxy (LV9), rate limits (LV10), the browser pass (LV11),
automation (LV12) and Discussions (LV13). Those stay manual; the list is in `docs/operations.md`.
