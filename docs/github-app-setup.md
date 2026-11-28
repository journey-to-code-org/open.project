# Creating the GitHub App

Settings → Developer settings → GitHub Apps → **New GitHub App** (under your org for a shared
deployment).

| Setting | Value |
| --- | --- |
| Homepage URL | your `PUBLIC_URL` |
| Callback URL | `${PUBLIC_URL}/auth/github/callback` |
| Expire user authorization tokens | ✅ on |
| Request user authorization (OAuth) during installation | ✅ on |
| Webhook URL | `${PUBLIC_URL}/webhooks/github` (use a tunnel such as smee.io or `cloudflared` locally) |
| Webhook secret | `GITHUB_WEBHOOK_SECRET` |

## Permissions

| Scope | Permission | Why |
| --- | --- | --- |
| Repository → Metadata | Read | required |
| Repository → Issues | Read & write | promote drafts, manage issues |
| Repository → Pull requests | Read & write | PR workspace (phase 3) |
| Repository → Discussions | Read & write | discussions and polls (phase 2) |
| Repository → Contents | Read | PR diffs (phase 3) |
| Organization → Projects | Read & write | Projects V2 boards and drafts |
| Organization → Members | Read | assignee pickers |

## Subscribe to events

Projects v2 item · Issues · Pull request · Pull request review · Discussion · Discussion comment

(These match `HANDLED_EVENTS` in `packages/sync/src/normalize.ts`.)

After creating it: generate a private key (`GITHUB_APP_PRIVATE_KEY_PATH`), copy the App ID, Client ID,
and generate a client secret. Then **Install App** on your org.

> Note: GitHub documents Discussions webhooks as public preview, so their payloads may change.

# Creating the Discord application

1. <https://discord.com/developers/applications> → New Application. Copy the **Application ID**.
2. Bot → Reset Token → `DISCORD_TOKEN`. No privileged intents needed.
3. OAuth2 → URL Generator: scopes `bot` + `applications.commands`; bot permissions *Send Messages*,
   *View Channels*. Open the URL to add it to your server.
4. `npm run discord:register` (set `DISCORD_DEV_GUILD_ID` for instant updates while developing).
