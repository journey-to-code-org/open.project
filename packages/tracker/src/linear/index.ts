// The Linear adapter (ADR 0012). Every call is a GraphQL request to Linear as the integration account, through fetchFn.
// Linear's workflow state types map onto open.project's three status categories (D-j).
import type { StatusCategory, TrackerAdapter } from "../types";
import { TrackerError } from "../types";
import { linearLookup, linearRequest } from "./client";
import { parseLinearWebhook, verifyLinearWebhook } from "./webhook";

export interface LinearConfig {
  /** A Linear API key. It is sent as the Authorization header, without "Bearer", as Linear requires for API keys. */
  apiKey: string;
  /** The webhook signing secret (Linear-Signature is an HMAC-SHA256 hex digest of the raw body). */
  webhookSecret: string;
  /** Epoch ms source for the webhook timestamp window. Tests pass a fixed clock. */
  now?: () => number;
}

/** A Linear workflow state type as a status category. Triage, backlog and unstarted, and any unknown type, are todo. */
export function categoryForLinearStateType(type: string | null | undefined): StatusCategory {
  if (type === "started") return "in_progress";
  if (type === "completed" || type === "canceled") return "done";
  return "todo";
}

const ISSUE_QUERY = `query Issue($id: String!) { issue(id: $id) { id identifier title description url labels { nodes { name } } creator { id name } state { id name type } team { id key } } }`;
// states(first: 100) reads past Linear's default page size, so a team with many workflow states keeps its completed state.
const ISSUE_STATE_QUERY = `query IssueState($id: String!) { issue(id: $id) { id state { id type } team { id states(first: 100) { nodes { id name type position } } } } }`;
const SET_STATE_MUTATION = `mutation SetState($id: String!, $stateId: String!) { issueUpdate(id: $id, input: { stateId: $stateId }) { success } }`;
const COMMENT_QUERY = `query Comment($id: String!) { comment(id: $id) { id body user { id } issue { id } } }`;
const COMMENT_MUTATION = `mutation Comment($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }`;
const ATTACH_MUTATION = `mutation Attach($issueId: String!, $url: String!, $title: String!) { attachmentCreate(input: { issueId: $issueId, url: $url, title: $title }) { success } }`;
const VIEWER_QUERY = `query { viewer { id } }`;

/** The state types that satisfy each category, in preference order. Within one type the lowest position wins. */
const STATE_TYPES_FOR: Record<StatusCategory, string[]> = {
  done: ["completed"],
  in_progress: ["started"],
  todo: ["unstarted", "backlog"],
};

interface IssueFields {
  id: string;
  identifier: string;
  title: string;
  description?: string | null;
  url: string;
  labels?: { nodes?: { name: string }[] | null } | null;
  creator?: { id: string; name: string } | null;
  state?: { id: string; name: string; type: string } | null;
  team?: { id: string; key: string } | null;
}

interface StateNode {
  id: string;
  name: string;
  type: string;
  position: number;
}

interface IssueStateFields {
  id: string;
  state?: { id: string; type: string } | null;
  team?: { id: string; states?: { nodes?: StateNode[] | null } | null } | null;
}

/** The first state of the first matching type, by position. Todo prefers unstarted and falls back to backlog. */
function pickState(states: StateNode[], category: StatusCategory): StateNode | undefined {
  for (const type of STATE_TYPES_FOR[category]) {
    const match = states
      .filter((state) => state.type === type)
      .sort((a, b) => a.position - b.position)[0];
    if (match) return match;
  }
  return undefined;
}

export function createLinearAdapter(config: LinearConfig, fetchFn: typeof fetch = fetch): TrackerAdapter {
  const now = config.now ?? (() => Date.now());
  const request = <T>(query: string, variables: Record<string, unknown>) =>
    linearRequest<T>(fetchFn, config.apiKey, query, variables);
  // A lookup answers null when Linear says the issue does not exist (E-linear-notfound).
  const lookup = <T>(query: string, variables: Record<string, unknown>) =>
    linearLookup<T>(fetchFn, config.apiKey, query, variables);
  // The viewer id belongs to the key, so a success is cached. A failed lookup is not, and the next call tries again.
  let selfId: string | null = null;

  return {
    provider: "linear",
    canRead: true,

    verifyWebhook:(headers, rawBody) => verifyLinearWebhook(config.webhookSecret, now, headers, rawBody),
    parseWebhook: (headers, rawBody) => parseLinearWebhook(headers, rawBody),

    async getTicket(externalId) {
      const answer = await lookup<{ issue?: IssueFields | null }>(ISSUE_QUERY, { id: externalId });
      const issue = answer?.issue;
      if (!issue) return null;
      return {
        id: issue.id,
        key: issue.identifier,
        url: issue.url,
        projectKey: (issue.team?.key ?? "").toUpperCase(),
        summary: issue.title,
        description: issue.description ?? "",
        issueType: null,
        labels: (issue.labels?.nodes ?? []).map((label) => label.name),
        statusName: issue.state?.name ?? "",
        category: categoryForLinearStateType(issue.state?.type),
        creatorId: issue.creator?.id ?? null,
        creatorName: issue.creator?.name ?? null,
      };
    },

    async moveToCategory(externalId, category) {
      const answer = await lookup<{ issue?: IssueStateFields | null }>(ISSUE_STATE_QUERY, { id: externalId });
      const issue = answer?.issue;
      if (!issue) return "missing";
      if (categoryForLinearStateType(issue.state?.type) === category) return "unchanged";
      const state = pickState(issue.team?.states?.nodes ?? [], category);
      if (!state) throw new TrackerError(`no state for ${category} on this team`);
      const result = await request<{ issueUpdate?: { success?: boolean } | null }>(SET_STATE_MUTATION, {
        id: externalId,
        stateId: state.id,
      });
      if (result.issueUpdate?.success !== true) throw new TrackerError("Linear refused the state change");
      return "changed";
    },

    async comment(externalId, text) {
      const result = await request<{ commentCreate?: { success?: boolean } | null }>(COMMENT_MUTATION, {
        issueId: externalId,
        body: text,
      });
      if (result.commentCreate?.success !== true) throw new TrackerError("Linear refused the comment");
    },

    async getComment(externalId, commentId) {
      const answer = await lookup<{ comment?: { id: string; body: string | null; user?: { id: string } | null; issue?: { id: string } | null } | null }>(COMMENT_QUERY, { id: commentId });
      const c = answer?.comment;
      // A comment on another issue is not this ticket's: treated as gone.
      if (!c || c.issue?.id !== externalId) return null;
      return { id: c.id, text: c.body ?? "", authorId: c.user?.id ?? null };
    },

    async addRemoteLink(externalId, link) {
      // Linear keeps no external key on attachments, so link.globalId is not sent. A repeat adds another attachment.
      const result = await request<{ attachmentCreate?: { success?: boolean } | null }>(ATTACH_MUTATION, {
        issueId: externalId,
        url: link.url,
        title: link.title,
      });
      if (result.attachmentCreate?.success !== true) throw new TrackerError("Linear refused the link");
    },

    async selfAccountId() {
      if (selfId) return selfId;
      try {
        const { viewer } = await request<{ viewer?: { id?: string } | null }>(VIEWER_QUERY, {});
        const id = viewer?.id;
        if (typeof id !== "string" || id === "") return null;
        selfId = id;
        return id;
      } catch {
        return null;
      }
    },
  };
}
