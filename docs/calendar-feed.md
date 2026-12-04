# Calendar feed

open.project can give you a calendar feed: a link that your calendar app subscribes to. The feed shows milestone due
dates and iteration dates for the repositories and boards you name. It shows nothing else: no issues, no pull requests,
no comments.

## Make a feed

1. Open **Calendar feed** in the app.
2. Name the feed, for example "Work".
3. List the repositories, one `owner/name` per line. List the boards, one `owner/number` per line. A board is a
   GitHub project; its number is in the project's URL.
4. Create the feed. The link is shown once, so copy it then. If you leave the page while a feed is being created, its
   link cannot be shown again: revoke that feed from the list and create another.

Nothing is included until you name at least one repository or board.

## Subscribe

- **Google Calendar:** Other calendars, then the plus sign, then From URL. Paste the link.
- **Apple Calendar:** File, then New Calendar Subscription. Paste the link.
- **Outlook on the web:** Add calendar, then Subscribe from web. Paste the link.

Calendar apps refresh subscribed calendars on their own schedule, often every few hours, so a change in
open.project can take that long to appear.

## What it contains

- **Milestones:** the open milestones with a due date in each repository you named. Each event has the milestone's
  title, its due date, and the count of open and closed issues in its description. The server reads up to 500 open
  milestones of a repository, in pages of 100, so only a repository with more than 500 open milestones may miss some.
- **Iterations:** every iteration field on each board you named, as all-day events from the iteration's start date for
  its length. A board keeps at most its 60 most recent iterations.
- **Read as you:** GitHub decides what you can see. A repository or board you cannot read contributes nothing.
- The server rebuilds the feed at most every 15 minutes.

## Keeping it private

- The link is a secret. Anyone with it can read those dates, so do not post it.
- The server stores only a hash of the link. A lost link cannot be recovered; make a new feed instead.
- Revoke a feed to stop it. Calendar apps may keep showing the last copy they fetched until they next refresh, so a
  revoked feed can linger in them for a while.
- If open.project cannot read GitHub for you (for example, your sign-in has expired), the feed says it is unavailable
  until you sign in again. Your calendar app keeps the last copy it fetched.
- You can have up to 10 feeds. The server counts your feeds and adds the new one in a single step, so the limit holds
  even when several creates arrive at once.

## Editing

Edit changes a feed's name and its repositories and boards. The link does not change, so a subscription keeps working.

## Checks

`npm test` covers the calendar builder (`packages/core/src/calendar.test.ts`), the store contract
(`packages/store/src/contract.ts`), the routes (`apps/server/src/routes/api/calendar.test.ts` and
`apps/server/src/routes/calendar-feed.test.ts`), and the page (`apps/web/src/pages/calendar/CalendarPage.dom.test.tsx`).
The copy button, the layout at 360 px and how a real calendar app reads the feed need a browser and a calendar app; they
are not covered by `npm test`.
