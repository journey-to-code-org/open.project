# 0014. The web app takes UI components from Zubra's registry

**Status:** accepted (the board on `kanban-column` and `dropdown-menu`; Analytics on `line-chart` and `donut-chart`; Sprint on `progress-ring`)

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
- Next candidates: `modal-dialog` for the item editor, `tag-input` and `combo-box` for labels and assignees,
  `segmented-control` for the view tabs, and `chat-message` for Discussions.
