// What a chat channel is told about a project item, and how it is written for Slack and Teams
// (DESIGN.md 3.10, D8, D9, D31, rule 24).
//
// The audience rule is here as a pure function so it is tested on its own: a notice exists only for an issue or
// pull request that the linking person could read, in a repository whose visibility is PUBLIC. Drafts,
// redacted, unreadable, private and internal items produce nothing, not even generic text. The actor is never
// named (D8).
import type { ProjectItem } from "@open-project/core";
import type { ChatMessage } from "./notifier";

export interface Notice {
  verb: string;
  kind: "issue" | "pull request";
  /** owner/name, as GitHub returned it to the linking person. */
  repository: string;
  number: number;
  title: string;
  /** The item's GitHub URL, or null when it is not a plain https URL. */
  url: string | null;
  /** The Status option after an edit, when the item has one. */
  status: string | null;
}

/** Project item actions and how a channel line says them. "reordered" is not announced (board noise). */
export const VERBS: Record<string, string> = {
  created: "added",
  edited: "updated",
  converted: "promoted to an issue",
  archived: "archived",
  restored: "restored",
};

export const MAX_TITLE_CHARS = 200;

export interface NoticeInput {
  action: string;
  /** The item as the linking person read it, or null when they could not read it. */
  item: ProjectItem | null;
  /** repository.visibility as the linking person read it, or null when it was not read. */
  visibility: "PUBLIC" | "PRIVATE" | "INTERNAL" | string | null;
}

/** The audience rule (D31). Null means the channel is told nothing. */
export function noticeFor(input: NoticeInput): Notice | null {
  const verb = VERBS[input.action];
  if (!verb) return null;
  const item = input.item;
  if (!item) return null;
  const c = item.content;
  if (c.type !== "ISSUE" && c.type !== "PULL_REQUEST") return null;
  if (input.visibility !== "PUBLIC") return null;
  return {
    verb,
    kind: c.type === "PULL_REQUEST" ? "pull request" : "issue",
    repository: c.repository,
    number: c.number,
    title: clip(oneLine(c.title), MAX_TITLE_CHARS),
    url: safeUrl(c.url),
    status: input.action === "edited" && item.status ? clip(oneLine(item.status.name), 100) : null,
  };
}

function oneLine(s: string): string {
  return s.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

function clip(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : `${chars.slice(0, max - 1).join("")}…`;
}

/** Only plain https URLs are linked; anything else (javascript:, data:, odd characters) is dropped. */
function safeUrl(url: string): string | null {
  if (!/^https:\/\/[^\s<>|"'`\\]+$/.test(url)) return null;
  try {
    return new URL(url).protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/**
 * Mentions such as @everyone, @here and @channel are broken with a zero-width space, so text that looks like
 * a mention stays text on every client (rule 24).
 */
export function inertMentions(s: string): string {
  return s.replace(/@(everyone|here|channel|all|team)\b/gi, "@\u200b$1");
}

/**
 * Slack's control characters. Slack reads <...> as links and special mentions (<!channel>, <@U123>), so
 * &, < and > are escaped exactly as Slack's formatting reference requires (rule 24).
 */
export function escapeSlack(s: string): string {
  return inertMentions(s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"));
}

/**
 * Teams markdown characters, escaped with a backslash. Teams cards render a subset of markdown in TextBlock,
 * so a title such as "[click](https://...)" or "**urgent**" must not become a link or bold text. The Teams
 * notifier does not depend on this alone: card text goes in RichTextBlock TextRuns, which are not parsed as
 * markdown (VERIFY in Teams). This escape is used for the plain-text fallback summary.
 */
export function escapeTeamsMarkdown(s: string): string {
  return inertMentions(s.replace(/[\\`*_{}[\]()#+\-.!|<>~]/g, (ch) => `\\${ch}`));
}

function plainLine(n: Notice): string {
  const status = n.status ? ` → ${n.status}` : "";
  return `Someone ${n.verb} ${n.kind} ${n.repository}#${n.number}: ${n.title}${status}`;
}

/** Slack incoming-webhook body: escaped text, the reference linked to the item. */
export function formatSlack(n: Notice): ChatMessage {
  const ref = `${n.repository}#${n.number}`;
  // The link label is the repository and number, so it contains no user text. The URL is a checked https URL.
  const linked = n.url ? `<${n.url}|${escapeSlack(ref)}>` : escapeSlack(ref);
  const status = n.status ? ` → ${escapeSlack(n.status)}` : "";
  return { text: `Someone ${n.verb} ${n.kind} ${linked}: ${escapeSlack(n.title)}${status}` };
}

/**
 * Teams card body elements (Adaptive Card 1.4). User text sits in TextRuns, which carry no markdown, and no
 * <at> mention entities are ever sent, so nothing in a title can ping or link (rule 24).
 */
export function formatTeams(n: Notice): ChatMessage {
  const body: unknown[] = [
    {
      type: "RichTextBlock",
      inlines: [{ type: "TextRun", text: inertMentions(plainLine(n)) }],
    },
  ];
  if (n.url) body.push({ type: "ActionSet", actions: [{ type: "Action.OpenUrl", title: "Open on GitHub", url: n.url }] });
  return { text: escapeTeamsMarkdown(plainLine(n)), blocks: body };
}
