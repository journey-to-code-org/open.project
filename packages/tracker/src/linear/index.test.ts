import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { TrackerError } from "../types";
import { createLinearAdapter, type LinearConfig } from "./index";
import { NOW, data, errorOf, fakeLinear } from "./testing";

const config: LinearConfig = { apiKey: "lin_api_raw_key", webhookSecret: "lin_wh_secret", now: () => NOW };
const endpoint = "https://api.linear.app/graphql";

function issueFields(overrides: Record<string, unknown> = {}) {
  return {
    id: "issue-uuid-1",
    identifier: "ENG-12",
    title: "Fix the login page",
    description: "Plain text body",
    url: "https://linear.app/acme/issue/ENG-12/fix-the-login-page",
    labels: { nodes: [{ name: "bug" }, { name: "ui" }] },
    creator: { id: "user-ada", name: "Ada" },
    state: { id: "state-review", name: "In Review", type: "started" },
    team: { id: "team-eng", key: "eng" },
    ...overrides,
  };
}

/** The issue's current state and its team's states, for moveToCategory. */
function issueState(currentType: string, teamStates: { id: string; name: string; type: string; position: number }[]) {
  return data({
    issue: {
      id: "issue-uuid-1",
      state: { id: "s-current", type: currentType },
      team: { id: "team-eng", states: { nodes: teamStates } },
    },
  });
}

describe("createLinearAdapter", () => {
  it("identifies itself as the linear provider", () => {
    expect(createLinearAdapter(config, fakeLinear({}).fetch).provider).toBe("linear");
  });

  it("sends the raw key to the GraphQL endpoint on every call", async () => {
    const { fetch, calls } = fakeLinear({
      Issue: [data({ issue: issueFields() })],
      IssueState: [data({ issue: null })],
      Comment: [data({ commentCreate: { success: true } })],
      "?": [data({ viewer: { id: "user-bot" } })],
    });
    const adapter = createLinearAdapter(config, fetch);
    await adapter.getTicket("issue-uuid-1");
    await adapter.moveToCategory("issue-uuid-1", "todo");
    await adapter.comment("issue-uuid-1", "text");
    await adapter.selfAccountId();

    expect(calls.map((call) => call.op)).toEqual(["Issue", "IssueState", "Comment", "?"]);
    for (const call of calls) {
      expect(call.authorization).toBe("lin_api_raw_key");
      expect(call.url).toBe(endpoint);
    }
  });

  describe("getTicket", () => {
    it("maps every field of the ticket", async () => {
      const { fetch, calls } = fakeLinear({ Issue: [data({ issue: issueFields() })] });
      const ticket = await createLinearAdapter(config, fetch).getTicket("issue-uuid-1");
      expect(ticket).toEqual({
        id: "issue-uuid-1",
        key: "ENG-12",
        url: "https://linear.app/acme/issue/ENG-12/fix-the-login-page",
        projectKey: "ENG",
        summary: "Fix the login page",
        description: "Plain text body",
        issueType: null,
        labels: ["bug", "ui"],
        statusName: "In Review",
        category: "in_progress",
        creatorId: "user-ada",
        creatorName: "Ada",
      });
      expect(calls[0]).toMatchObject({ op: "Issue", variables: { id: "issue-uuid-1" } });
    });

    it.each([
      ["triage", "todo"],
      ["backlog", "todo"],
      ["unstarted", "todo"],
      ["started", "in_progress"],
      ["completed", "done"],
      ["canceled", "done"],
      ["some-future-type", "todo"],
    ] as const)("maps the state type %s to %s", async (type, category) => {
      const issue = issueFields({ state: { id: "s", name: "Named", type } });
      const { fetch } = fakeLinear({ Issue: [data({ issue })] });
      expect((await createLinearAdapter(config, fetch).getTicket("issue-uuid-1"))?.category).toBe(category);
    });

    it("maps a missing description, creator and label list to empty values", async () => {
      const issue = issueFields({ description: null, creator: null, labels: null });
      const { fetch } = fakeLinear({ Issue: [data({ issue })] });
      expect(await createLinearAdapter(config, fetch).getTicket("issue-uuid-1")).toMatchObject({
        description: "",
        labels: [],
        creatorId: null,
        creatorName: null,
      });
    });

    it("returns null when the issue does not exist or is not visible", async () => {
      const { fetch } = fakeLinear({ Issue: [data({ issue: null })] });
      expect(await createLinearAdapter(config, fetch).getTicket("issue-uuid-1")).toBeNull();
    });

    it("returns null when Linear answers data null with a not-found error", async () => {
      const { fetch } = fakeLinear({ Issue: [{ body: { data: null, errors: [{ message: "Entity not found" }] } }] });
      expect(await createLinearAdapter(config, fetch).getTicket("issue-uuid-1")).toBeNull();
    });

    it("still throws for data null with any other error, without the message", async () => {
      const { fetch } = fakeLinear({
        Issue: [{ body: { data: null, errors: [{ message: "Issue ENG-12 is private" }] } }],
      });
      const err = await errorOf(createLinearAdapter(config, fetch).getTicket("issue-uuid-1"));
      expect(err).toMatchObject({ message: "Linear returned an error", status: null });
      expect(String((err as Error).message)).not.toContain("private");
    });
  });

  describe("moveToCategory", () => {
    const standard = [
      { id: "s-triage", name: "Triage", type: "triage", position: 0 },
      { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
      { id: "s-progress", name: "In Progress", type: "started", position: 2 },
      { id: "s-done", name: "Done", type: "completed", position: 3 },
    ];

    it("is unchanged, with no mutation, when the issue is already in the category", async () => {
      const { fetch, calls } = fakeLinear({ IssueState: [issueState("completed", standard)] });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done")).toBe("unchanged");
      expect(calls.map((call) => call.op)).toEqual(["IssueState"]);
    });

    it("counts a canceled issue as done, so it is unchanged for done", async () => {
      const { fetch, calls } = fakeLinear({ IssueState: [issueState("canceled", standard)] });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done")).toBe("unchanged");
      expect(calls).toHaveLength(1);
    });

    it("moves to the first completed state by position for done", async () => {
      const teamStates = [
        { id: "s-done-late", name: "Shipped", type: "completed", position: 9 },
        { id: "s-done-early", name: "Done", type: "completed", position: 4 },
        { id: "s-progress", name: "In Progress", type: "started", position: 3 },
      ];
      const { fetch, calls } = fakeLinear({
        IssueState: [issueState("started", teamStates)],
        SetState: [data({ issueUpdate: { success: true } })],
      });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done")).toBe("changed");
      expect(calls[1]).toMatchObject({
        op: "SetState",
        variables: { id: "issue-uuid-1", stateId: "s-done-early" },
      });
    });

    it("moves to the first started state by position for in_progress", async () => {
      const teamStates = [
        { id: "s-started-late", name: "Doing", type: "started", position: 7 },
        { id: "s-started", name: "In Progress", type: "started", position: 3 },
        { id: "s-todo", name: "Todo", type: "unstarted", position: 1 },
      ];
      const { fetch, calls } = fakeLinear({
        IssueState: [issueState("unstarted", teamStates)],
        SetState: [data({ issueUpdate: { success: true } })],
      });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "in_progress")).toBe("changed");
      expect(calls[1]?.variables).toEqual({ id: "issue-uuid-1", stateId: "s-started" });
    });

    it("moves to the first unstarted state for todo, ahead of any backlog state", async () => {
      const teamStates = [
        { id: "s-backlog", name: "Backlog", type: "backlog", position: 0 },
        { id: "s-unstarted-late", name: "Later", type: "unstarted", position: 5 },
        { id: "s-unstarted", name: "Todo", type: "unstarted", position: 2 },
      ];
      const { fetch, calls } = fakeLinear({
        IssueState: [issueState("started", teamStates)],
        SetState: [data({ issueUpdate: { success: true } })],
      });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "todo")).toBe("changed");
      expect(calls[1]?.variables).toEqual({ id: "issue-uuid-1", stateId: "s-unstarted" });
    });

    it("falls back to the first backlog state for todo when there is no unstarted state", async () => {
      const teamStates = [
        { id: "s-backlog-late", name: "Later", type: "backlog", position: 6 },
        { id: "s-backlog", name: "Backlog", type: "backlog", position: 1 },
      ];
      const { fetch, calls } = fakeLinear({
        IssueState: [issueState("started", teamStates)],
        SetState: [data({ issueUpdate: { success: true } })],
      });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "todo")).toBe("changed");
      expect(calls[1]?.variables).toEqual({ id: "issue-uuid-1", stateId: "s-backlog" });
    });

    it("throws, with no mutation, when the team has no state for the category", async () => {
      const teamStates = [{ id: "s-todo", name: "Todo", type: "unstarted", position: 1 }];
      const { fetch, calls } = fakeLinear({ IssueState: [issueState("started", teamStates)] });
      const err = await errorOf(createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done"));
      expect(err).toBeInstanceOf(TrackerError);
      expect(err).toMatchObject({ message: "no state for done on this team" });
      expect(calls.map((call) => call.op)).toEqual(["IssueState"]);
    });

    it("is missing when the issue does not exist", async () => {
      const { fetch, calls } = fakeLinear({ IssueState: [data({ issue: null })] });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done")).toBe("missing");
      expect(calls.map((call) => call.op)).toEqual(["IssueState"]);
    });

    it("is missing when Linear answers data null with a not-found error, with no mutation", async () => {
      const { fetch, calls } = fakeLinear({
        IssueState: [{ body: { data: null, errors: [{ message: "Entity not found" }] } }],
      });
      expect(await createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done")).toBe("missing");
      expect(calls.map((call) => call.op)).toEqual(["IssueState"]);
    });

    it("still throws for data null with any other error on the state lookup, without the message", async () => {
      const { fetch, calls } = fakeLinear({
        IssueState: [{ body: { data: null, errors: [{ message: "Issue ENG-12 is private" }] } }],
      });
      const err = await errorOf(createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done"));
      expect(err).toMatchObject({ message: "Linear returned an error", status: null });
      expect(String((err as Error).message)).not.toContain("private");
      expect(calls.map((call) => call.op)).toEqual(["IssueState"]);
    });

    it("throws when Linear refuses the state change", async () => {
      const { fetch } = fakeLinear({
        IssueState: [issueState("started", standard)],
        SetState: [data({ issueUpdate: { success: false } })],
      });
      expect(await errorOf(createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done"))).toMatchObject({
        message: "Linear refused the state change",
      });
    });

    it("treats a missing success flag as a refusal", async () => {
      const { fetch } = fakeLinear({
        IssueState: [issueState("started", standard)],
        SetState: [data({ issueUpdate: null })],
      });
      expect(await errorOf(createLinearAdapter(config, fetch).moveToCategory("issue-uuid-1", "done"))).toMatchObject({
        message: "Linear refused the state change",
      });
    });
  });

  describe("comment", () => {
    it("sends the issue id and the text as variables", async () => {
      const { fetch, calls } = fakeLinear({ Comment: [data({ commentCreate: { success: true } })] });
      const text = "GitHub #12 was merged: https://github.com/acme/app/pull/12";
      await createLinearAdapter(config, fetch).comment("issue-uuid-1", text);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ op: "Comment", variables: { issueId: "issue-uuid-1", body: text } });
    });

    it("throws when Linear refuses the comment", async () => {
      const { fetch } = fakeLinear({ Comment: [data({ commentCreate: { success: false } })] });
      expect(await errorOf(createLinearAdapter(config, fetch).comment("issue-uuid-1", "text"))).toMatchObject({
        message: "Linear refused the comment",
      });
    });
  });

  describe("addRemoteLink", () => {
    it("sends the issue id, url and title, and no global id", async () => {
      const { fetch, calls } = fakeLinear({ Attach: [data({ attachmentCreate: { success: true } })] });
      await createLinearAdapter(config, fetch).addRemoteLink("issue-uuid-1", {
        globalId: "github:pr:12",
        url: "https://github.com/acme/app/pull/12",
        title: "GitHub #12",
      });
      expect(calls[0]).toMatchObject({
        op: "Attach",
        variables: { issueId: "issue-uuid-1", url: "https://github.com/acme/app/pull/12", title: "GitHub #12" },
      });
      expect(calls[0]?.variables).toEqual({
        issueId: "issue-uuid-1",
        url: "https://github.com/acme/app/pull/12",
        title: "GitHub #12",
      });
    });

    it("throws when Linear refuses the link", async () => {
      const { fetch } = fakeLinear({ Attach: [data({ attachmentCreate: { success: false } })] });
      const link = { globalId: "g", url: "https://github.com/acme/app/pull/12", title: "GitHub #12" };
      expect(await errorOf(createLinearAdapter(config, fetch).addRemoteLink("issue-uuid-1", link))).toMatchObject({
        message: "Linear refused the link",
      });
    });
  });

  describe("selfAccountId", () => {
    it("caches the viewer id after the first success", async () => {
      const { fetch, calls } = fakeLinear({ "?": [data({ viewer: { id: "user-bot" } })] });
      const adapter = createLinearAdapter(config, fetch);
      expect(await adapter.selfAccountId()).toBe("user-bot");
      expect(await adapter.selfAccountId()).toBe("user-bot");
      expect(calls).toHaveLength(1);
    });

    it("returns null without throwing when the lookup fails, and tries again on the next call", async () => {
      const { fetch, calls } = fakeLinear({ "?": [{ status: 500 }, data({ viewer: { id: "user-bot" } })] });
      const adapter = createLinearAdapter(config, fetch);
      expect(await adapter.selfAccountId()).toBeNull();
      expect(await adapter.selfAccountId()).toBe("user-bot");
      expect(calls).toHaveLength(2);
    });

    it("returns null when the viewer has no id", async () => {
      const { fetch } = fakeLinear({ "?": [data({ viewer: null })] });
      expect(await createLinearAdapter(config, fetch).selfAccountId()).toBeNull();
    });
  });

  describe("webhooks", () => {
    it("verifies with its own secret and clock", () => {
      const adapter = createLinearAdapter(config, fakeLinear({}).fetch);
      const sign = (body: string) => createHmac("sha256", config.webhookSecret).update(body).digest("hex");
      const fresh = JSON.stringify({ action: "create", type: "Issue", data: { id: "x" }, webhookTimestamp: NOW });
      const stale = JSON.stringify({
        action: "create",
        type: "Issue",
        data: { id: "x" },
        webhookTimestamp: NOW - 6 * 60 * 1000,
      });
      expect(adapter.verifyWebhook({ "linear-signature": sign(fresh) }, fresh)).toBe(true);
      expect(adapter.verifyWebhook({ "linear-signature": sign(stale) }, stale)).toBe(false);
    });

    it("parses an accepted webhook into an inbound event", () => {
      const adapter = createLinearAdapter(config, fakeLinear({}).fetch);
      const body = JSON.stringify({ action: "create", type: "Issue", data: { id: "x" }, actor: { id: "a" } });
      expect(adapter.parseWebhook({ "linear-delivery": "d1" }, body)).toMatchObject({
        provider: "linear",
        kind: "created",
        externalId: "x",
        actorId: "a",
      });
    });
  });
});
