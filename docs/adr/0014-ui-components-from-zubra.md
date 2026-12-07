# 0014. The web app takes UI components from Zubra's registry

**Status:** accepted (the board on `kanban-column` and `dropdown-menu`; Analytics on `line-chart` and `donut-chart`; Sprint on `progress-ring`; discussion comments on `chat-message` and `message-composer`)

## Context

The web app is React with hand-written CSS. Every board card carried a status select, Move up and Move down buttons
and an Edit button: about half of each card, so the board read as a form. Building a polished board, menus, dialogs and
charts by hand would mean writing and testing the keyboard and screen-reader behaviour of each widget ourselves.

[Zubra](https://github.com/journey-to-code-org/zubra) compiles `.zb` components to custom elements, and its registry
has accessible components we need (a kanban column with drag and drop, a menu, a dialog, inputs, charts), each tested
for keyboard use and announced state. `@zubra/unplugin` makes a `.zb` import in a `.tsx` file a React component.

## Decision

1. **Components are copied from the registry, not installed.** `npx zubra add <name> --dir src/zubra` puts the `.zb`
   source in `apps/web/src/zubra/`, where it is ours to edit. `@zubra/runtime` is the one runtime dependency;
   `@zubra/compiler` and `@zubra/unplugin` are build-time only.
2. **Typings are checked in.** The plugin writes element typings, so `scripts/zubra-types.ts` writes React typings
   (`x.d.zb.ts`) with `zubra compile --emit dts --framework react`, the plugin runs with `dts: false`, and
   `zubra-types.test.ts` fails when one is out of date. `allowArbitraryExtensions` lets TypeScript read them.
3. **Colours come from the app's tokens.** `src/zubra/theme.css` maps Zubra's custom properties (`--ink`, `--surface`,
   `--column`…) onto the app's (`--text`, `--panel`…), so the components follow light, dark and `data-theme`.
4. **No server rendering.** The app is a client-side single page, so the plugin runs with `hydrate: false` and
   `ssr: false`. The runtime adds about 17 KB gzipped to the bundle.
5. **Tests drive the real interaction.** A Zubra component stops a same-named event it didn't fire, so a test can't
   fake `itemselect` or `carddrop`; it clicks the menu item or drops on the column. `shimPopoverMethods()` in
   `test-dom.ts` stands in for the Popover API, which jsdom lacks.

## Consequences

- The board's columns are `kanban-column` (a labelled section with heading, count and drop zone). Drag and drop sends
  the card id as `application/x-card`. The card's actions menu (`dropdown-menu`) has everything a drag does, so the
  board still works from the keyboard. After a write from the menu, focus returns to the menu's button.
- Each column adds drafts into itself (create, then set the column's field), so the board no longer needs the
  page-wide New draft form; the table keeps it.
- Analytics draws throughput as a `line-chart` and items by status as a `donut-chart`; each chart's numbers stay in a
  table under "Show the numbers", so nothing is only in a picture. Our copy of `line-chart` has a `digits` prop
  (the registry's shows two decimals, for prices), set to 0 for counts.
- Each Sprint lane with items shows a `progress-ring` of finished items (closed issues and merged pull requests, as
  Analytics counts them). The ring is hidden from screen readers; the lane's text says the same count.
- Discussion comments are `chat-message`s and the comment box is a `message-composer`, both changed in our copies to
  fit GitHub: the message body is a slot (the app's Markdown render), with an `actions` slot under it and the date in
  a `<time datetime>`; the reaction toolbar is off (`toolbar={false}`; the API has no reactions). The composer's text
  is the two-way `value` prop and Send no longer clears it, so a failed post keeps what was written; with
  `entersends={false}` Enter is a new line and Ctrl+Enter sends (comments are Markdown); `sendlabel` says
  "Comment publicly" on a public repository. One composer serves the page: Reply on any comment points it at that
  thread's top-level comment, since GitHub threads one level deep. `zubra check src/zubra` checks the copies.
- The signed-in login reaches pages through `SignedInLogin` (src/signed-in.ts), so a message by the signed-in
  person is marked.
- Sprint cards move between iterations through the same `dropdown-menu` as board cards ("Move to Sprint 3",
  "Remove from its iteration"), in place of a select and a Move button.

## Not used, and why

Each was checked against the part it would replace; each would have been a step back here.

- **`modal-dialog`** for `components/Dialog.tsx`: it closes on a click on the backdrop, which would throw away an edit
  in progress, and it has no busy state (ours keeps Escape and Close from closing while a write runs, so the result
  stays visible) and no description. Both are native `<dialog>`, so there is nothing else to gain.
- **`tag-input`** for labels: it is for free tags. It lowercases and hyphenates what is typed ("good first issue"
  becomes "good-first-issue", which is not the label) and lets anyone invent a label; GitHub labels are picked from
  the repository's own.
- **`combo-box`** for assignees and reviewers: it picks one value from a list it filters itself. Assignees are several
  people from a search GitHub runs, and it would add two Zag.js packages.
- **`segmented-control`** for the view tabs: it is a radio group. The tabs are links to separate pages
  (`aria-current="page"`), which a radio group would misdescribe.
