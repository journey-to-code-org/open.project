// The Jira Cloud adapter (ADR 0012). Jira REST v3 only, as the integration account (basic auth with its API token).
// Nothing here logs. Errors name an operation, never a ticket field, a reply body or a secret.
import { TrackerError, type ExternalTicket, type StatusCategory, type TrackerAdapter } from "../types";
import { adfToText, textToAdf } from "./adf";
import { createJiraClient, normalizeBaseUrl } from "./client";
import { asRecord, idString, stringOrNull } from "./json";
import { parseJiraWebhook, verifyJiraWebhook } from "./webhook";

export interface JiraConfig {
  /** For example https://acme.atlassian.net. https is required, except for localhost in tests. */
  baseUrl: string;
  /** The integration account's email, with its API token, for basic authentication. */
  email: string;
  apiToken: string;
  /** Secret for HMAC (X-Hub-Signature) or the shared header X-Open-Project-Token. Empty means every webhook is refused. */
  webhookSecret: string;
  /** The integration account's accountId. Null or omitted: looked up once with /myself. */
  accountId?: string | null;
}

const TICKET_FIELDS = "summary,description,project,issuetype,status,labels,creator";

/** Jira's statusCategory keys mapped to open.project's categories (D-j). "new" and any unknown key are todo. */
function categoryFromJiraKey(key: string | null): StatusCategory {
  if (key === "indeterminate") return "in_progress";
  if (key === "done") return "done";
  return "todo";
}

const JIRA_KEY_FOR: Record<StatusCategory, string> = { todo: "new", in_progress: "indeterminate", done: "done" };

export function createJiraAdapter(config: JiraConfig, fetchFn: typeof fetch = fetch): TrackerAdapter {
  // Checked here, once, so a bad URL fails at boot rather than on the first ticket.
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const client = createJiraClient({ baseUrl, email: config.email, apiToken: config.apiToken }, fetchFn);
  let selfId: string | null = null;

  return {
    provider: "jira",
    canRead: true,

    verifyWebhook(headers, rawBody) {
      return verifyJiraWebhook(config.webhookSecret, headers, rawBody);
    },

    parseWebhook(_headers, rawBody) {
      return parseJiraWebhook(rawBody);
    },

    async getTicket(externalId) {
      let issue: unknown;
      try {
        issue = await client.get("issue", `/rest/api/3/issue/${encodeURIComponent(externalId)}?fields=${TICKET_FIELDS}`);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      return ticketFrom(issue, baseUrl);
    },

    async moveToCategory(externalId, category) {
      const id = encodeURIComponent(externalId);
      let issue: unknown;
      try {
        issue = await client.get("issue", `/rest/api/3/issue/${id}?fields=status`);
      } catch (error) {
        if (isNotFound(error)) return "missing";
        throw error;
      }
      if (categoryFromJiraKey(statusCategoryKey(statusOf(issue))) === category) return "unchanged";

      let listed: unknown;
      try {
        // expand=transitions.fields says which screen fields each transition needs (E-jira-fields).
        listed = await client.get("transitions", `/rest/api/3/issue/${id}/transitions?expand=transitions.fields`);
      } catch (error) {
        if (isNotFound(error)) return "missing";
        throw error;
      }
      const into = transitionsInto(listed, JIRA_KEY_FOR[category]);
      if (into.length === 0) throw new TrackerError(`no transition to ${category} on this ticket`, null);
      // Jira refuses a transition whose required screen field is not sent, on every retry, so such a transition is
      // skipped. If none is usable, the move cannot be made from here.
      const usable = into.find((transition) => !transition.needsFields);
      if (usable === undefined) {
        throw new TrackerError(`every transition to ${category} needs fields this integration cannot fill`, null);
      }

      try {
        await client.post("transition", `/rest/api/3/issue/${id}/transitions`, { transition: { id: usable.id } });
      } catch (error) {
        if (isNotFound(error)) return "missing";
        throw error;
      }
      return "changed";
    },

    async comment(externalId, text) {
      await client.post("comment", `/rest/api/3/issue/${encodeURIComponent(externalId)}/comment`, {
        body: textToAdf(text),
      });
    },

    async getComment(externalId, commentId) {
      let comment: unknown;
      try {
        comment = await client.get("comment", `/rest/api/3/issue/${encodeURIComponent(externalId)}/comment/${encodeURIComponent(commentId)}`);
      } catch (error) {
        if (isNotFound(error)) return null;
        throw error;
      }
      const record = asRecord(comment);
      const id = stringOrNull(record?.id);
      if (!record || id === null) return null;
      return { id, text: adfToText(record.body), authorId: stringOrNull(asRecord(record.author)?.accountId) };
    },

    async addRemoteLink(externalId, link) {
      await client.post("remotelink", `/rest/api/3/issue/${encodeURIComponent(externalId)}/remotelink`, {
        globalId: link.globalId,
        object: { url: link.url, title: link.title },
        application: { type: "com.open-project", name: "open.project" },
      });
    },

    async selfAccountId() {
      if (config.accountId) return config.accountId;
      if (selfId !== null) return selfId;
      try {
        const me = asRecord(await client.get("myself", "/rest/api/3/myself"));
        selfId = stringOrNull(me?.accountId);
        return selfId;
      } catch {
        // Unknown is a valid answer; the caller treats null as "not known".
        return null;
      }
    },
  };
}

function isNotFound(error: unknown): boolean {
  return error instanceof TrackerError && error.status === 404;
}

/** The issue's status object, wherever Jira put it. */
function statusOf(issue: unknown): unknown {
  return asRecord(asRecord(issue)?.fields)?.status;
}

function statusCategoryKey(holder: unknown): string | null {
  return stringOrNull(asRecord(asRecord(holder)?.statusCategory)?.key);
}

/**
 * The transitions that land in the wanted Jira category, in Jira's order, each with its id. needsFields is true when
 * the transition's screen marks a field required, which this integration cannot fill (E-jira-fields).
 */
function transitionsInto(listed: unknown, jiraKey: string): { id: string; needsFields: boolean }[] {
  const transitions = asRecord(listed)?.transitions;
  if (!Array.isArray(transitions)) return [];
  const found: { id: string; needsFields: boolean }[] = [];
  for (const transition of transitions) {
    const record = asRecord(transition);
    const id = idString(record?.id);
    if (id !== null && statusCategoryKey(record?.to) === jiraKey) {
      found.push({ id, needsFields: hasRequiredField(record?.fields) });
    }
  }
  return found;
}

/** True when a transition's fields object marks at least one field required: true. No fields object means none. */
function hasRequiredField(fields: unknown): boolean {
  const byFieldId = asRecord(fields);
  if (byFieldId === null) return false;
  return Object.values(byFieldId).some((field) => asRecord(field)?.required === true);
}

function ticketFrom(raw: unknown, baseUrl: string): ExternalTicket {
  const issue = asRecord(raw);
  const fields = asRecord(issue?.fields);
  const id = idString(issue?.id);
  const key = stringOrNull(issue?.key);
  if (id === null || key === null) throw new TrackerError("Jira issue response was not understood", null);
  const status = statusOf(raw);
  const creator = asRecord(fields?.creator);
  const rawLabels = fields?.labels;
  return {
    id,
    key,
    url: `${baseUrl}/browse/${encodeURIComponent(key)}`,
    // Without a project key no route can match, so the ticket is ignored: the default-deny direction.
    projectKey: (stringOrNull(asRecord(fields?.project)?.key) ?? "").toUpperCase(),
    summary: stringOrNull(fields?.summary) ?? "",
    description: adfToText(fields?.description),
    issueType: stringOrNull(asRecord(fields?.issuetype)?.name),
    labels: Array.isArray(rawLabels) ? rawLabels.filter((label): label is string => typeof label === "string") : [],
    statusName: stringOrNull(asRecord(status)?.name) ?? "",
    category: categoryFromJiraKey(statusCategoryKey(status)),
    creatorId: stringOrNull(creator?.accountId),
    creatorName: stringOrNull(creator?.displayName),
  };
}
