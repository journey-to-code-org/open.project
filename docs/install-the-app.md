# Installing open.project as an app

open.project is an installable web app (a PWA). Installed, it opens in its own window with its own icon in the dock,
taskbar or home screen, and updates itself whenever the server is deployed. It is the same app as the website: the
server (GitHub webhooks, Discord, Slack, Teams, trackers) still runs on Railway, and the installed app talks to it.

## Install

| Where | How |
|---|---|
| Chrome or Edge (Mac, Windows, Linux, ChromeOS) | Open the site, then the install button at the right of the address bar, or the menu: **Install open.project**. |
| Safari on a Mac | **File → Add to Dock**. |
| Android (Chrome) | Menu → **Install app** or **Add to home screen**. |
| iPhone and iPad (Safari) | Share → **Add to Home Screen**. |

Firefox on the desktop doesn't install web apps; use the site in a tab, or one of the browsers above.

Sign in from the installed app. On iPhone and iPad an app added to the home screen keeps its own cookies, so you sign
in there once even if you are signed in in Safari. (Not yet checked on a real device: see LV24 in operations.md.)

## What it keeps on your device

Only the app's own files, so it opens fast and can say when you are offline:

- the built JavaScript and CSS (`/assets/`, named by content hash, so an old copy is never used by a new version),
- the icons, the manifest and the offline page.

Nothing from the server is stored: no projects, issues, discussions, comments or sign-in data. The service worker
(`apps/web/public/sw.js`) leaves every server route (`/api`, `/auth`, `/calendar`, `/chat`, `/webhooks`, `/healthz`)
to the network, and `apps/web/src/pwa/sw.test.ts` checks that. Offline, pages show "You're offline" until the
connection returns. Pages are always loaded from the network first, so a deploy shows on the next load.

## For developers

- The worker registers only in production builds (`src/pwa/register.ts`); `npm run dev` runs without it.
- To change what is cached, edit `sw.js` and bump `VERSION` there: the new worker deletes the old version's caches.
- The server sends `cache-control: no-cache` for `sw.js`, the manifest and pages, and a year's immutable cache for
  `/assets/` (`webCacheControl` in `apps/server/src/app.ts`).
- Icons are rendered from `public/icons/icon.svg` (and `icon-maskable.svg`, full-bleed for Android's shaped icons)
  at 32, 180, 192 and 512 pixels. Re-render them if the SVG changes.
