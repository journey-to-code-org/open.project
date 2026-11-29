// Link codes and link ids (ADR 0012). A code is one-time and short-lived; only its SHA-256 is stored (D-a).
import { createHash } from "node:crypto";
import type { TrackerProvider } from "@open-project/store";

/** A link code lives 15 minutes, as a Discord link code does. */
export const LINK_CODE_TTL_MS = 15 * 60_000;

/** SHA-256 hex of `${provider}|${externalId}`. One link per external ticket. */
export function trackerLinkId(provider: TrackerProvider, externalId: string): string {
  return createHash("sha256").update(`${provider}|${externalId}`).digest("hex");
}

/**
 * The comment posted to an unlinked creator's ticket, with the link that connects their account. Plain text, with
 * no ticket title, name or other detail: the only variable parts are the public URL and the code. `replay` (default
 * true) says the ticket is kept and created once they link. A bridge ticket is not kept (B-c), so with replay false
 * the last paragraph asks the creator to send the ticket again instead.
 *
 * This comment carries a code that every reader of the ticket can see. That is the documented limitation of a code: only
 * the bridge uses one, because it has no identity provider. Jira and Linear sign people in instead (ADR 0012, D52).
 */
export function linkCommentText(_provider: TrackerProvider, publicUrl: string, code: string, replay = true): string {
  const base = publicUrl.replace(/\/+$/, "");
  const link = `${base}/auth/github/login?tlink=${encodeURIComponent(code)}`;
  const lifetime = `The link works for ${LINK_CODE_TTL_MS / 60_000} minutes. Follow it only if you created this ticket.`;
  const last = replay ? lifetime : `${lifetime} Once you are linked, send this ticket again from the tool so it can be created on GitHub.`;
  return [
    "To create this ticket on GitHub as you, connect your GitHub account to open.project.",
    `Open this link, sign in with GitHub, and confirm: ${link}`,
    last,
  ].join("\n\n");
}

/** The tracker's name in a sentence. Only Jira and Linear sign people in; the bridge is named generically. */
function trackerName(provider: TrackerProvider): string {
  if (provider === "jira") return "Jira";
  if (provider === "linear") return "Linear";
  return "the tracker";
}

/**
 * The comment for an unlinked creator when the tracker signs people in (ADR 0012, D52, C-link). The link holds no secret:
 * following it signs the person in to GitHub and then to the tracker, and the server binds the tracker account that
 * signed in. Only that account's owner can complete the sign-in, so a forwarded link binds nothing for the forwarder.
 */
export function oauthLinkCommentText(provider: TrackerProvider, publicUrl: string): string {
  const base = publicUrl.replace(/\/+$/, "");
  const name = trackerName(provider);
  return [
    `To create this ticket on GitHub as you, connect your ${name} account to open.project.`,
    `Open this link, sign in to GitHub, then to ${name} as the same person: ${base}/auth/github/login?tstart=${provider}`,
    "Only follow it if you created this ticket.",
  ].join("\n\n");
}

/** The comment when this server has no linking for the tracker (C-link). Nothing is stored; the creator is told why. */
export function noLinkingCommentText(provider: TrackerProvider): string {
  return `Not created on GitHub: linking ${trackerName(provider)} accounts is not set up on this server. Ask the open.project administrator to set it up, then create the ticket again.`;
}
