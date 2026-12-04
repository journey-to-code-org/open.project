# Request forms

A client makes a request from a repository's **Requests** tab in open.project. The tab lists the
repository's GitHub issue forms. The client fills one in and submits it, and open.project creates an
ordinary GitHub issue, so the request lives in GitHub like any other issue.

- The issue is created with the client's own GitHub token ([ADR 0003](adr/0003-interfaces-act-as-the-user.md)).
  The client needs read access to the repository. That is the normal case for clients, and GitHub checks it.
- Forms are read from the repository each time the tab opens. Owners add or change a form by committing
  a YAML file. open.project has nothing to configure.
- The format is GitHub's issue form format, so a form also works on GitHub's own **New issue** page.

## Writing a form

Commit a file to `.github/ISSUE_TEMPLATE/` on the default branch. The name must end in `.yml` or `.yaml`.
`config.yml` is not a form and is ignored.

```yaml
name: Website change request
description: Ask for a change to the website.
title: "[Website] "
labels: ["request"]
projects: ["your-org/2"]
body:
  - type: markdown
    attributes:
      value: Tell us what you need. We reply within two business days.
  - type: input
    id: page
    attributes:
      label: Which page?
      placeholder: "/contact"
    validations:
      required: true
  - type: dropdown
    id: urgency
    attributes:
      label: How urgent is it?
      options:
        - Whenever
        - This month
        - This week
    validations:
      required: true
  - type: checkboxes
    id: confirm
    attributes:
      label: Before you submit
      options:
        - label: I have checked that the page exists
          required: true
  - type: textarea
    id: details
    attributes:
      label: What should change?
      description: Describe the change in your own words.
```

### Top level

| Key | Required | Rule |
| --- | --- | --- |
| `name` | yes | 1 to 100 characters. Shown in the list of forms. |
| `description` | yes | 1 to 500 characters. Shown under the name. |
| `title` | no | Text put in front of the client's title, for example `"[Website] "`. One line, at most 200 characters. |
| `labels` | no | One label name or a list of up to 10, each at most 50 characters. Applied when the repository has a label with exactly that name. |
| `projects` | no | Up to 10 `owner/number` boards. Each board is added when the client can read it. |
| `body` | yes | A list of 1 to 30 items, described below. |
| `assignees` | no | Ignored. |

### Items in `body`

Each item has a `type`. Other types are not supported, and a form that uses one is listed as unusable.

| Type | What the client sees | Attributes |
| --- | --- | --- |
| `markdown` | Text above the fields. It is not part of the issue. | `value` |
| `input` | One line of text | `label`, `description`, `placeholder`, `value` (default text, at most 500 characters) |
| `textarea` | Several lines of text | the same as `input`, with a default text of at most 20,000 characters |
| `dropdown` | A select. With `multiple: true`, several choices. | `label`, `description`, `options` (1 to 100), `multiple` |
| `checkboxes` | A group of checkboxes | `label`, `description`, `options`. Each option has a `label` and may set `required: true`. |

Every field except `markdown` needs a `label` of 1 to 200 characters. Set `validations: required: true`
to make a field required; required fields are marked "(required)" for the client.

`id` is optional. When it is given it may use letters, digits, `-` and `_`, up to 64 characters, and must
be unique within the form. It cannot be `title`, or a word that JavaScript objects use such as `constructor`
or `__proto__`. When it is left out, an id is made from the label, and a counter is added when it would repeat.
Duplicate ids are an error.

Two files whose names differ only in extension, such as `bug.yaml` and `bug.yml`, share one name. Only the first,
in GitHub's order, can be used, and the other is listed as skipped. Give the two forms different names.

## What clients see

- Each form in the list, with its name, its description and a **Start** button.
- Forms that cannot be used are listed under "Some request forms could not be used:", with the reason,
  for example "Template field 3 has an unsupported type". The reason never includes the file's text.
- Required fields are marked "(required)". A rejected submission lists its errors at the top of the form
  and under each field.
- On a **public** repository, the form shows the visibility warning before you submit, and the button reads
  **Create public request**. Submitting is the confirmation: the issue is public as soon as it is created, and
  the server checks the confirmation itself ([privacy rule 6](privacy-and-visibility.md)).
- After a request is created, the client gets a link to the new issue. Labels or boards that could not be
  used are listed in plain words. The issue is still created.
- Each request carries an id that the form keeps until the answer is known. If the person leaves the form, reloads
  the page, or the connection drops before an answer, sending again uses the same id, and the server answers from what
  it remembers, so the request is not created a second time. The server remembers each id for 24 hours.
- The issue also carries a hidden marker: an HTML comment at the end of its body, `<!-- open-project-request <hash> -->`,
  which GitHub does not show on the rendered issue. The hash is made from the person, the repository and the request id;
  it holds none of them. Before it creates, and again after a create that fails, the server looks for an issue the
  person opened in the last 24 hours with that marker, and answers with it. So a send after a server restart, or after
  GitHub made the issue but the answer was lost (a timeout or a 502), finds the issue instead of making a second one,
  and the form says an earlier send had already created it. The search reads the person's 50 most recent issues in the
  repository; someone who opens more than 50 issues there within a day could still get a second one. Anyone reading the
  issue's raw Markdown sees the marker.
- If the server refuses a request because its id was already used for different answers, or because issues are turned
  off, the form keeps what the person typed and gives the server's message. The next send uses a new id.

## Rules

The server checks every submission. The client's form checks the easy rules first, but the server decides.

- Title: required, trimmed and on one line, at most 200 characters. The issue's title is the form's `title`
  followed by the client's title, and the two together may be at most 256 characters, GitHub's limit.
- `input`: at most 500 characters. `textarea`: at most 20,000 characters.
- A required field must not be empty.
- A dropdown answer must be one of its options. With `multiple`, every chosen option must be one.
- Checkboxes: every chosen option must be one of the options, and every option with `required: true` must be chosen.
- The issue body is at most 60,000 characters.

The body is laid out the way GitHub lays out an issue form. Each field becomes a `### Label` heading, a
blank line and the answer. Checkboxes show as `- [x]` and `- [ ]` lines, several dropdown choices are joined
with commas, and an empty answer shows as `_No response_`. Markdown items are not part of the body.

Labels and boards are best effort. A label is applied when the repository has a label with exactly that
name; otherwise it is skipped, never created. A board the client cannot read is skipped. Neither stops the
issue from being created. Any other GitHub failure while looking up a board stops the request, so no issue
is created without a board by accident.

## Limits

- At most 25 forms per repository are read. Files over 65,536 characters, binary files, truncated files and
  `config.yml` are ignored.
- Only the default branch is read.
- Assignees are ignored.
- A repository with issues turned off refuses submissions with a 409, as the Issues tab does.
- Nothing is written with an installation token. The client's token creates the issue.

## Checks

`npm test` covers the parser and the rules in `packages/core/src/intake.test.ts`, the routes in
`apps/server/src/routes/api/intake.test.ts`, the client in `apps/web/src/api/intake.test.ts`, and the tab in
`apps/web/src/pages/repo/IntakeTab.dom.test.tsx`. Keyboard order, the 360 px layout and screen-reader output
need a browser and are not covered by `npm test`.
