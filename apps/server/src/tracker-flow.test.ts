// The Jira flow through the real server app (ADR 0012): a Jira webhook reaches the server, the job runs on the outbox,
// the GitHub write happens, the link comment and remote link reach Jira, a GitHub close comes back as a transition, and
// a replay is ignored. Jira links a person by an identity proof (D52): the creator signs in to Jira, and Jira says which
// account signed in, so a forwarded link binds nothing for the forwarder. Fakes sit at the network edges only (see
// testing/tracker-harness.ts).
import { afterEach, describe, expect, it } from "vitest";
import {
  ATLASSIAN,
  BOARD_ROUTE,
  GITHUB_ID,
  ISSUE_URL,
  OTHER_GITHUB_ID,
  PLAIN_ROUTE,
  PUBLIC_URL,
  STATUS_OPTIONS,
  T0,
  buildTrackerHarness,
  confirmTrackerLink,
  jiraComments,
  jiraIssueCreated,
  jiraStatusChanged,
  postGitHubEvent,
  postJiraWebhook,
  signInToTracker,
  type JiraTicket,
  type TrackerHarness,
} from "./testing/tracker-harness";

const CREATOR = { accountId: "acc-1", displayName: "Ada" };
const OWN_ACCOUNT = { accountId: "self-1", displayName: "open.project" };

/** The closed-issue event GitHub sends. Its title must never reach Jira. */
const ISSUE_CLOSED = {
  action: "closed",
  issue: { node_id: "I_1", number: 7, html_url: ISSUE_URL, title: "Secret title" },
  repository: { full_name: "acme/widgets", node_id: "R_1", owner: { login: "acme" } },
  organization: { login: "acme" },
  installation: { id: 1 },
  sender: { login: "ada", type: "User" },
};

/** A board item edited on GitHub, for example its Status changed by hand. */
const ITEM_EDITED = {
  action: "edited",
  projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_1", content_node_id: "I_1" },
  organization: { login: "acme" },
  installation: { id: 1 },
  sender: { login: "ada", type: "User" },
};

const open: TrackerHarness[] = [];

async function harness(options?: Parameters<typeof buildTrackerHarness>[0]): Promise<TrackerHarness> {
  const h = await buildTrackerHarness(options);
  open.push(h);
  return h;
}

afterEach(async () => {
  for (const h of open.splice(0)) await h.app.close();
});

function ticket(h: TrackerHarness, id = "10001"): JiraTicket {
  const found = h.jira.tickets.get(id);
  if (!found) throw new Error(`no Jira ticket ${id}`);
  return found;
}

/** Sets a Jira ticket's status, as the tracker side of a change would. */
function moveJira(h: TrackerHarness, statusName: string, statusKey: string, id = "10001"): void {
  const found = ticket(h, id);
  found.statusName = statusName;
  found.statusKey = statusKey;
}

/** Creates the ticket in Jira while its creator has no link: the ticket is parked until the creator signs in. */
async function parkTicket(h: TrackerHarness): Promise<void> {
  const response = await postJiraWebhook(h, jiraIssueCreated(ticket(h), T0));
  expect(response.statusCode).toBe(202);
  expect(await h.worker.tick()).toBe(1);
}

/** The whole path to a created issue: park, sign the creator in to Jira and confirm, then the requeued creation runs. */
async function createLinkedIssue(h: TrackerHarness): Promise<void> {
  await parkTicket(h);
  const { back, sid, proof } = await signInToTracker(h, { githubCode: "ok", trackerCode: "creator-code" });
  expect(back.headers.location).toBe(`${PUBLIC_URL}/?linked=confirm-tracker`);
  const confirm = await confirmTrackerLink(h, sid, proof);
  expect(confirm.json()).toEqual({ linked: true, provider: "jira", requeued: 1 });
  expect(await h.worker.tick()).toBe(1);
  expect(h.github.issueCreates).toHaveLength(1);
}

function jiraWritesTo(h: TrackerHarness, suffix: string) {
  return h.jira.calls.filter((c) => c.method === "POST" && c.url.endsWith(suffix));
}

describe("Jira tracker flow through the server", () => {
  it("1. an unlinked creator gets a sign-in link, and nothing is written to GitHub", async () => {
    const h = await harness();
    const response = await postJiraWebhook(h, jiraIssueCreated(ticket(h), T0));
    expect(response.statusCode).toBe(202);
    expect(response.json()).toEqual({ result: "queued" });

    expect(await h.worker.tick()).toBe(1);
    const comments = jiraComments(h.jira, "10001");
    expect(comments).toHaveLength(1);
    // Jira signs people in (D52), so the comment carries the sign-in link and no one-time code.
    expect(comments[0]).toContain(`${PUBLIC_URL}/auth/github/login?tstart=jira`);
    expect(comments[0]).not.toContain("tlink=");

    expect(h.github.issueCreates).toHaveLength(0);
    expect(await h.store.getTrackerAccount("jira", CREATOR.accountId)).toBeNull();
    // The Atlassian client secret and the Jira token never reach the logs.
    expect(h.logs.text()).not.toMatch(new RegExp(`${ATLASSIAN.clientSecret}|jira-token|jira-secret|gh-secret`));
  });

  it("2. signing in as the creator creates the parked ticket on GitHub and links it back to Jira", async () => {
    const h = await harness();
    await parkTicket(h);

    const { login, github, back, sid, proof } = await signInToTracker(h, { githubCode: "ok", trackerCode: "creator-code" });
    expect(login.statusCode).toBe(302);
    expect(new URL(String(login.headers.location)).host).toBe("github.com");
    expect(github.statusCode).toBe(302);
    expect(new URL(String(github.headers.location)).origin).toBe("https://auth.atlassian.com");
    expect(back.headers.location).toBe(`${PUBLIC_URL}/?linked=confirm-tracker`);
    expect(proof).not.toBe("");
    // Nothing is bound until the person confirms.
    expect(await h.store.getTrackerAccount("jira", CREATOR.accountId)).toBeNull();

    const confirm = await confirmTrackerLink(h, sid, proof);
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json()).toEqual({ linked: true, provider: "jira", requeued: 1 });
    expect(await h.store.getTrackerAccount("jira", CREATOR.accountId)).toMatchObject({ githubId: GITHUB_ID });

    expect(await h.worker.tick()).toBe(1);
    expect(h.github.issueCreates).toHaveLength(1);
    const created = h.github.issueCreates[0];
    expect(created?.repoId).toBe("R_1");
    expect(created?.input.title).toBe("Checkout fails on Safari");
    expect(created?.input.body?.startsWith("Created from PHQ-7: https://jira.example.test/browse/PHQ-7\n\n")).toBe(true);
    expect(created?.input.body).toContain("Safari drops the cart after sign-in.");

    expect(await h.store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      githubKind: "issue",
      createdBy: GITHUB_ID,
      externalKey: "PHQ-7",
      contentNodeId: "I_1",
      repository: "acme/widgets",
    });

    const remote = jiraWritesTo(h, "/issue/10001/remotelink");
    expect(remote).toHaveLength(1);
    expect(remote[0]?.body).toMatchObject({ globalId: "open.project:I_1", object: { url: ISSUE_URL } });
    expect(jiraComments(h.jira, "10001").at(-1)).toContain("Created on GitHub");
    expect(jiraComments(h.jira, "10001").at(-1)).toBe(`Created on GitHub: ${ISSUE_URL}`);

    // Secrets stay out of the logs for the whole flow.
    expect(h.logs.text()).not.toMatch(new RegExp(`jira-token|jira-secret|gh-secret|${ATLASSIAN.clientSecret}`));
  });

  it("3. a GitHub close moves the ticket to Done once, and a replayed delivery is a duplicate", async () => {
    const h = await harness();
    await createLinkedIssue(h);
    moveJira(h, "In Progress", "indeterminate");
    h.github.state.issueState = "CLOSED";

    const closed = await postGitHubEvent(h, "issues", "gh-del-3", ISSUE_CLOSED);
    expect(closed.statusCode).toBe(202);
    expect(closed.json()).toEqual({ result: "queued" });
    // One job for the live feed and one for the link's sink.
    expect(await h.worker.tick()).toBe(2);

    const transitions = jiraWritesTo(h, "/issue/10001/transitions");
    expect(transitions).toHaveLength(1);
    expect(transitions[0]?.body).toEqual({ transition: { id: "31" } });
    expect(ticket(h).statusName).toBe("Done");
    expect(jiraComments(h.jira, "10001").at(-1)).toBe(`GitHub issue #7 was closed: ${ISSUE_URL}`);

    // The same delivery again is recognised: no job, no Jira call.
    const callsBefore = h.jira.calls.length;
    const replay = await postGitHubEvent(h, "issues", "gh-del-3", ISSUE_CLOSED);
    expect(replay.statusCode).toBe(202);
    expect(replay.json()).toEqual({ result: "duplicate" });
    expect(await h.worker.tick()).toBe(0);
    expect(h.jira.calls.length).toBe(callsBefore);

    // The GitHub title never reaches Jira or the logs.
    expect(JSON.stringify(h.jira.calls)).not.toContain("Secret title");
    expect(h.logs.text()).not.toContain("Secret title");
  });

  it("4. a Jira status change sets the board Status once, and the board change is not written back to Jira", async () => {
    const h = await harness({ routes: [BOARD_ROUTE, PLAIN_ROUTE] });
    await createLinkedIssue(h);

    // The issue joined the board with the route's initial status.
    expect(h.github.issueCreates[0]?.input.projectV2Ids).toEqual(["PVT_1"]);
    expect(h.github.statusWrites).toEqual([
      { projectId: "PVT_1", itemId: "PVTI_1", fieldId: "F_status", optionId: STATUS_OPTIONS.todo.id },
    ]);
    expect(await h.store.getTrackerLinkForExternal("jira", "10001")).toMatchObject({
      syncStatus: true,
      itemNodeId: "PVTI_1",
      projectNodeId: "PVT_1",
    });

    // Jira moves the ticket to In Progress, as the linked creator.
    moveJira(h, "In Progress", "indeterminate");
    const change = { ticket: ticket(h), timestamp: T0 + 1_000, changelogId: "c-9", fromName: "To Do", toName: "In Progress", actor: CREATOR };
    expect((await postJiraWebhook(h, jiraStatusChanged(change))).json()).toEqual({ result: "queued" });
    expect(await h.worker.tick()).toBe(1);
    expect(h.github.statusWrites).toHaveLength(2);
    expect(h.github.statusWrites[1]?.optionId).toBe(STATUS_OPTIONS.progress.id);

    // The same change again, as a new delivery, is read and writes nothing.
    const repeat = jiraStatusChanged({ ...change, timestamp: T0 + 2_000, changelogId: "c-10" });
    expect((await postJiraWebhook(h, repeat)).json()).toEqual({ result: "queued" });
    expect(await h.worker.tick()).toBe(1);
    expect(h.logs.text()).toContain("already set");
    expect(h.github.statusWrites).toHaveLength(2);

    // The board's Status changes on GitHub: the link's sink reads it and leaves Jira alone, since it already agrees.
    const board = await postGitHubEvent(h, "projects_v2_item", "gh-del-4", ITEM_EDITED);
    expect(board.json()).toEqual({ result: "queued" });
    expect(await h.worker.tick()).toBe(2);
    expect(h.logs.text()).toContain("already in that category");
    expect(jiraWritesTo(h, "/transitions")).toHaveLength(0);
    expect(h.github.statusWrites).toHaveLength(2);
  });

  it("5. a Jira event the integration's own account made is queued at intake, and the job drops it without writing", async () => {
    const h = await harness();
    const own = jiraStatusChanged({
      ticket: ticket(h),
      timestamp: T0,
      changelogId: "c-1",
      fromName: "To Do",
      toName: "In Progress",
      actor: OWN_ACCOUNT,
    });
    const response = await postJiraWebhook(h, own);
    expect(response.statusCode).toBe(202);
    // The request makes no tracker call: the own-write check runs in the job (C-selfcheck), so intake only queues it.
    expect(response.json()).toEqual({ result: "queued" });
    expect(h.jira.calls).toHaveLength(0);

    expect(await h.worker.tick()).toBe(1);
    expect(h.logs.text()).toContain("own write");
    // Nothing is written back: no transition, no status, no GitHub item.
    expect(h.jira.calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(h.github.statusWrites).toHaveLength(0);
    expect(h.github.issueCreates).toHaveLength(0);
  });

  it("6. a public repository refuses creation with the fixed comment, and nothing is created", async () => {
    const h = await harness();
    await createLinkedIssue(h);
    // The repository turns public after the first ticket. The second ticket, from the same linked creator, is refused.
    h.github.state.visibility = "PUBLIC";
    h.jira.tickets.set("10002", { ...ticket(h), id: "10002", key: "PHQ-8", summary: "Export is slow" });

    const response = await postJiraWebhook(h, jiraIssueCreated(ticket(h, "10002"), T0 + 500));
    expect(response.statusCode).toBe(202);
    expect(await h.worker.tick()).toBe(1);

    expect(h.github.issueCreates).toHaveLength(1);
    expect(jiraComments(h.jira, "10002")).toEqual([
      "Not created on GitHub: the target is public, and this route does not allow public targets.",
    ]);
    expect(await h.store.getTrackerLinkForExternal("jira", "10002")).toBeNull();
  });

  it("7. a wrong signature is refused on both webhooks, and writes no job", async () => {
    const h = await harness();
    const wrong = "sha256=" + "0".repeat(64);

    const jira = await postJiraWebhook(h, jiraIssueCreated(ticket(h), T0), wrong);
    expect(jira.statusCode).toBe(401);
    expect(jira.json()).toEqual({ error: "bad signature" });

    const github = await postGitHubEvent(h, "issues", "gh-del-7", ISSUE_CLOSED, wrong);
    expect(github.statusCode).toBe(401);
    expect(github.json()).toEqual({ error: "bad signature" });

    expect(await h.worker.tick()).toBe(0);
    expect(h.jira.calls).toHaveLength(0);
  });

  it("8. a forwarded sign-in link binds nothing for the forwarder: a second person can prove only their own account", async () => {
    const h = await harness();
    await createLinkedIssue(h);
    const creatorBefore = await h.store.getTrackerAccount("jira", CREATOR.accountId);
    expect(creatorBefore).toMatchObject({ githubId: GITHUB_ID });

    // The second person (GitHub 2) follows the same sign-in link and signs in to Atlassian as their own account.
    const own = await signInToTracker(h, { githubCode: "ok-2", trackerCode: "attacker-code" });
    expect(own.back.headers.location).toBe(`${PUBLIC_URL}/?linked=confirm-tracker`);
    const linkedOwn = await confirmTrackerLink(h, own.sid, own.proof);
    expect(linkedOwn.statusCode).toBe(200);
    expect(linkedOwn.json()).toEqual({ linked: true, provider: "jira", requeued: 0 });
    expect(await h.store.getTrackerAccount("jira", "acc-9")).toMatchObject({ githubId: OTHER_GITHUB_ID });

    // The creator's account is untouched: still linked to the creator, with the same link.
    expect(await h.store.getTrackerAccount("jira", CREATOR.accountId)).toEqual(creatorBefore);

    // Then the second person tries to prove the creator's account with a fresh sign-in. The fake answers that sign-in as
    // acc-1 (creator-again), and the link is refused: the account's owner must unlink it first.
    const attempt = await signInToTracker(h, { githubCode: "ok-2", trackerCode: "creator-again" });
    expect(attempt.back.headers.location).toBe(`${PUBLIC_URL}/?linked=confirm-tracker`);
    const refused = await confirmTrackerLink(h, attempt.sid, attempt.proof);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toEqual({ error: "That tracker account is already linked to another GitHub account." });
    expect(await h.store.getTrackerAccount("jira", CREATOR.accountId)).toEqual(creatorBefore);
  });
});
