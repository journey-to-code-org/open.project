# 0013. Inbound chat commands act as the linked person, linked by a code typed in chat

**Status:** accepted (built; live verification pending, LV5 and LV21)

## Context

Slack and Teams were outbound only (decision D18): channels got notices, but no command could act on GitHub, because
there was no way to know which GitHub person a chat user is. Discord has `/link`: the bot replies privately with a
sign-in URL, and the web app asks the person to confirm before linking.

That pattern does not carry over to Teams. A Teams outgoing webhook can only answer in the channel, so a sign-in URL
would be posted for everyone to see, and anyone could open it and link their own GitHub account to the sender's Teams
identity.

## Decision

1. **Linking runs the other way.** A signed-in person makes a one-time code in the web app (Settings, Chat commands)
   and sends `link CODE` from their chat account. The chat user who sends the code is linked to the person who made
   it. The code is 12 characters from a 31-letter alphabet (about 59 bits), lives 10 minutes, is stored only as a hash
   (ADR 0010), and is spent the moment it arrives. A code posted in a busy channel is useless to anyone else, because
   the first message that carries it uses it up, and that message comes from the person who made it.
2. **Identities are per workspace.** A chat identity is `<workspace>:<user>` (Slack team id and user id; Teams tenant
   id and AAD object id) and the platform. The same user id in another workspace or platform is a different identity.
3. **Every command acts as the linked person** (ADR 0003), exactly as Discord commands do. GitHub decides what they can
   read and write. Nothing GitHub returns is stored (ADR 0001).
4. **Requests are signed, not sessioned.** Slack slash commands are checked with Slack's v0 signature under
   `SLACK_SIGNING_SECRET`, with a five-minute window. Teams outgoing webhooks are checked with the HMAC under that
   endpoint's security token, which is sealed at rest because it is needed to verify (as webhook URLs are, ADR 0010).
   An endpoint without a token, an unknown endpoint, and a server without the Slack secret all answer 404.
5. **What a reply shows depends on who can see it.** Slack replies to the sender only, so a board reply lists titles
   read as the sender. A Teams reply is seen by the channel, so a board reply lists titles only when the project itself
   is public; otherwise it gives the column counts and a link. Commands that change something repeat only what the
   sender typed. `use` names the project by owner and number, never its title.
6. **Public writes are confirmed.** A draft on a public project needs `draft --public TITLE`, the chat form of the
   web app's visibility confirmation (D48).
7. **Unlinking stops the person's channels.** `unlink` in chat, or Unlink in the web app, removes the identity and
   every command channel that person pointed at a project on that platform (as Discord unlinking does, ADR 0007).
8. **Deadlines.** Slack expects an answer in 3 seconds and Teams in 5. A command still running gets a holding answer.
   Slack's result follows through the request's `response_url`, accepted only for `https://hooks.slack.com/commands/…`.
   Teams has no follow-up path, so its holding answer says to check the project before sending a change again.

## Consequences

- Slack and Teams commands are a small set: `link`, `unlink`, `whoami`, `use`, `board`, `draft`, `help`. Larger work
  stays in the web app and Discord.
- A Teams team needs one outgoing webhook per team, set up by a team owner, with its token pasted into the web app.
- Teams' activity fields (`channelData.tenant.id`, `channelData.channel.id`, `from.aadObjectId`) and the HMAC format
  are taken from Microsoft's documentation and are **VERIFY** items until a live request is recorded (LV21).

## Live verification (LV21)

- [ ] A Slack app with the `/openproject` command against a sandbox workspace: signature, `link`, `use`, `board`,
      `draft`, and a slow command answered through `response_url`.
- [ ] A Teams outgoing webhook in a sandbox team: the HMAC, the activity fields above, and the 5-second deadline.
