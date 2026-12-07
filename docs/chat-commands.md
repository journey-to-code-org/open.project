# Chat commands in Slack and Teams

open.project answers a small set of commands in Slack and Microsoft Teams. Each command acts as your GitHub account, so
you see and change only what you could on github.com. The design is in [ADR 0013](adr/0013-inbound-chat-commands.md).
Notices out to a channel are separate: they are set up per project under Settings, Chat channels.

## Commands

In Slack type `/openproject COMMAND`. In Teams mention the webhook: `@open.project COMMAND`.

| Command | What it does |
| --- | --- |
| `link CODE` | Links your chat account to your GitHub account. Make the code in the web app under Settings, Chat commands. It works once, for 10 minutes. |
| `unlink` | Removes the link, and clears the channels you pointed at projects on this platform. |
| `whoami` | Says which GitHub account you are linked to and whether this channel has a project. |
| `use OWNER NUMBER` | Points this channel at a GitHub project, for example `use journey-to-code-org 3`, or paste the project URL. You must be able to read it. |
| `board` | The project's board by Status. In Slack only you see it, and it is interactive: each card has a **Move to…** menu that changes its Status as you, plus **Refresh** and a link to the board in open.project. In Teams the channel sees it, so titles appear only when the project is public; otherwise you get counts and a link. |
| `draft TITLE` | Adds a draft issue to the channel's project. On a public project send `draft --public TITLE` to confirm it will be public. |
| `help` | The list above. |

## Setting up Slack (operator)

1. Create a Slack app at <https://api.slack.com/apps>. Under **Slash Commands** add `/openproject` with the request URL
   `${PUBLIC_URL}/chat/slack/commands`. Turn on **Escape channels, users, and links**.
2. Under **Basic Information**, copy the **Signing Secret** into `SLACK_SIGNING_SECRET` and restart the server. Without
   it the route answers 404.
3. Under **Interactivity & Shortcuts**, turn interactivity on and set the request URL to
   `${PUBLIC_URL}/chat/slack/interactions`. This is what the board's **Move to…** menus and **Refresh** button call.
   Without it the board still shows, but its menus do nothing.
4. Install the app to the workspace. No bot scopes are needed beyond `commands`.

Slack wants an answer in 3 seconds. A slower command answers "Working on it" and the result follows a moment later. A
button click is acknowledged at once, and the updated board replaces the old one when GitHub has answered.

A click acts as the GitHub account linked to the Slack user who clicked, on the card's own project: the server checks the
card is on the project this channel is pointed at, whatever the click says. Clicks are signed like commands.

## Setting up Teams (team owner)

1. In the web app, under Settings, Chat commands, add a Teams endpoint. Copy its URL.
2. In Teams, open the team's **Manage team**, **Apps**, then **Create an outgoing webhook**. Name it `open.project`,
   paste the URL as the callback URL, and create it.
3. Teams shows a security token once. Paste it into the endpoint in the web app and save. The server seals it and never
   shows it again. Until the token is saved, the endpoint answers nothing.

Teams wants an answer in 5 seconds and has no way to send one later. A slower command answers that GitHub is slow; if
it was a change, check the project before sending it again.

## Privacy

- Link codes are stored as hashes and spent on first use. Posting one in a channel gives nobody else anything.
- Requests are verified by Slack's or Teams' signature before anything runs. No session is involved.
- Nothing from GitHub is stored. Chat identities, the channel-to-project mapping and Teams endpoints hold ids only.
- Unlinking in chat or in the web app stops commands acting as you at once.
