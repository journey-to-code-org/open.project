import { describe, expect, it } from "vitest";
import { TrackerError } from "../types";
import { createJiraAdapter, type JiraConfig } from "./index";
import { fakeFetch, rejectionOf, type RecordedCall, type Reply } from "./testing";

const BASE = "https://acme.atlassian.net";
const EMAIL = "bot@example.com";
const TOKEN = "token-xyz";
const AUTH = `Basic ${Buffer.from(`${EMAIL}:${TOKEN}`).toString("base64")}`;
const TICKET_URL = `${BASE}/rest/api/3/issue/10042`;
const CONFIG: JiraConfig = { baseUrl: BASE, email: EMAIL, apiToken: TOKEN, webhookSecret: "whsec-test" };

type Route = (call: RecordedCall) => Reply | Error;

function adapterWith(route: Route, overrides: Partial<JiraConfig> = {}) {
  const fake = fakeFetch(route);
  return { adapter: createJiraAdapter({ ...CONFIG, ...overrides }, fake.fetchFn), calls: fake.calls };
}

const ISSUE = {
  id: "10042",
  key: "PHQ-12",
  fields: {
    summary: "Fix the login redirect",
    description: {
      type: "doc",
      version: 1,
      content: [{ type: "paragraph", content: [{ type: "text", text: "Steps to reproduce" }] }],
    },
    project: { key: "phq" },
    issuetype: { name: "Bug" },
    status: { name: "In Progress", statusCategory: { key: "indeterminate" } },
    labels: ["auth", "urgent"],
    creator: { accountId: "acc-ada", displayName: "Ada Lovelace" },
  },
};

function issueWithStatus(statusKey: string) {
  return { id: "10042", key: "PHQ-12", fields: { status: { name: "Working", statusCategory: { key: statusKey } } } };
}

/** The transitions list, with or without its expand query. The POST to the same path carries no query. */
function isTransitionsCall(url: string): boolean {
  return /\/transitions(\?|$)/.test(url);
}

describe("getTicket", () => {
  it("maps every field the tracker sends", async () => {
    const { adapter } = adapterWith(() => ({ json: ISSUE }));
    expect(await adapter.getTicket("10042")).toEqual({
      id: "10042",
      key: "PHQ-12",
      url: `${BASE}/browse/PHQ-12`,
      projectKey: "PHQ",
      summary: "Fix the login redirect",
      description: "Steps to reproduce",
      issueType: "Bug",
      labels: ["auth", "urgent"],
      statusName: "In Progress",
      category: "in_progress",
      creatorId: "acc-ada",
      creatorName: "Ada Lovelace",
    });
  });

  it("asks for exactly the fields it maps", async () => {
    const { adapter, calls } = adapterWith(() => ({ json: ISSUE }));
    await adapter.getTicket("10042");
    expect(calls[0]?.url).toBe(`${TICKET_URL}?fields=summary,description,project,issuetype,status,labels,creator`);
  });

  it.each([
    ["new", "todo"],
    ["indeterminate", "in_progress"],
    ["done", "done"],
    ["some-future-key", "todo"],
  ])("maps Jira statusCategory %s to %s", async (jiraKey, category) => {
    const { adapter } = adapterWith(() => ({ json: issueWithStatus(jiraKey) }));
    expect((await adapter.getTicket("10042"))?.category).toBe(category);
  });

  it("reads a deleted creator and a missing issue type as null, and a missing description as empty", async () => {
    const reply = {
      id: "10042",
      key: "PHQ-12",
      fields: { creator: null, project: { key: "PHQ" }, status: { name: "To Do", statusCategory: { key: "new" } } },
    };
    const { adapter } = adapterWith(() => ({ json: reply }));
    expect(await adapter.getTicket("10042")).toMatchObject({
      creatorId: null,
      creatorName: null,
      issueType: null,
      labels: [],
      description: "",
      category: "todo",
      projectKey: "PHQ",
    });
  });

  it("returns null when Jira answers 404", async () => {
    const { adapter } = adapterWith(() => ({ status: 404 }));
    expect(await adapter.getTicket("10042")).toBeNull();
  });

  it("refuses a reply with no key rather than inventing one", async () => {
    const { adapter } = adapterWith(() => ({ json: { id: "10042" } }));
    const error = await rejectionOf(adapter.getTicket("10042"));
    expect(error).toBeInstanceOf(TrackerError);
    expect(error).toMatchObject({ message: "Jira issue response was not understood" });
  });
});

describe("moveToCategory", () => {
  it("answers unchanged, with no transition call, when the category already matches", async () => {
    const { adapter, calls } = adapterWith(() => ({ json: issueWithStatus("done") }));
    expect(await adapter.moveToCategory("10042", "done")).toBe("unchanged");
    expect(calls).toHaveLength(1);
  });

  it("posts the first transition into the target category and answers changed", async () => {
    const { adapter, calls } = adapterWith((call) => {
      if (call.method === "POST") return { status: 204 };
      if (isTransitionsCall(call.url)) {
        return {
          json: {
            transitions: [
              { id: "21", to: { statusCategory: { key: "indeterminate" } } },
              { id: "31", to: { statusCategory: { key: "done" } } },
              { id: "41", to: { statusCategory: { key: "done" } } },
            ],
          },
        };
      }
      return { json: issueWithStatus("new") };
    });
    expect(await adapter.moveToCategory("10042", "done")).toBe("changed");
    expect(calls.map((call) => `${call.method} ${call.url.replace(BASE, "")}`)).toEqual([
      "GET /rest/api/3/issue/10042?fields=status",
      "GET /rest/api/3/issue/10042/transitions?expand=transitions.fields",
      "POST /rest/api/3/issue/10042/transitions",
    ]);
    expect(calls[2]?.body).toEqual({ transition: { id: "31" } });
  });

  it("throws TrackerError when the tracker has no transition to that category", async () => {
    const { adapter } = adapterWith((call) => {
      if (isTransitionsCall(call.url)) {
        return { json: { transitions: [{ id: "21", to: { statusCategory: { key: "new" } } }] } };
      }
      return { json: issueWithStatus("indeterminate") };
    });
    const error = await rejectionOf(adapter.moveToCategory("10042", "done"));
    expect(error).toBeInstanceOf(TrackerError);
    expect(error).toMatchObject({ message: "no transition to done on this ticket", status: null });
  });

  it("skips a transition whose screen has a required field, for one that has none", async () => {
    const { adapter, calls } = adapterWith((call) => {
      if (call.method === "POST") return { status: 204 };
      if (isTransitionsCall(call.url)) {
        return {
          json: {
            transitions: [
              {
                id: "31",
                to: { statusCategory: { key: "done" } },
                fields: { resolution: { required: true, name: "Resolution" } },
              },
              {
                id: "41",
                to: { statusCategory: { key: "done" } },
                fields: { resolution: { required: false, name: "Resolution" } },
              },
            ],
          },
        };
      }
      return { json: issueWithStatus("new") };
    });
    expect(await adapter.moveToCategory("10042", "done")).toBe("changed");
    expect(calls[1]?.url).toBe(`${TICKET_URL}/transitions?expand=transitions.fields`);
    expect(calls[2]?.body).toEqual({ transition: { id: "41" } });
  });

  it("throws, and posts nothing, when every transition into the category needs a field", async () => {
    const { adapter, calls } = adapterWith((call) => {
      if (isTransitionsCall(call.url)) {
        return {
          json: {
            transitions: [
              { id: "31", to: { statusCategory: { key: "done" } }, fields: { resolution: { required: true } } },
              { id: "41", to: { statusCategory: { key: "done" } }, fields: { customfield_10010: { required: true } } },
            ],
          },
        };
      }
      return { json: issueWithStatus("new") };
    });
    const error = await rejectionOf(adapter.moveToCategory("10042", "done"));
    expect(error).toBeInstanceOf(TrackerError);
    expect(error).toMatchObject({
      message: "every transition to done needs fields this integration cannot fill",
      status: null,
    });
    expect(calls.filter((call) => call.method === "POST")).toHaveLength(0);
  });

  it("uses a transition that has no fields object", async () => {
    const { adapter, calls } = adapterWith((call) => {
      if (call.method === "POST") return { status: 204 };
      if (isTransitionsCall(call.url)) {
        return { json: { transitions: [{ id: "31", to: { statusCategory: { key: "done" } } }] } };
      }
      return { json: issueWithStatus("new") };
    });
    expect(await adapter.moveToCategory("10042", "done")).toBe("changed");
    expect(calls[2]?.body).toEqual({ transition: { id: "31" } });
  });

  it("answers missing when the ticket cannot be read", async () => {
    const { adapter } = adapterWith(() => ({ status: 404 }));
    expect(await adapter.moveToCategory("10042", "done")).toBe("missing");
  });

  it("answers missing when the transitions cannot be read", async () => {
    const { adapter } = adapterWith((call) => (isTransitionsCall(call.url) ? { status: 404 } : { json: issueWithStatus("new") }));
    expect(await adapter.moveToCategory("10042", "done")).toBe("missing");
  });

  it("answers missing when the ticket is gone by the time the transition is posted", async () => {
    const { adapter } = adapterWith((call) => {
      if (call.method === "POST") return { status: 404 };
      if (isTransitionsCall(call.url)) {
        return { json: { transitions: [{ id: "31", to: { statusCategory: { key: "done" } } }] } };
      }
      return { json: issueWithStatus("new") };
    });
    expect(await adapter.moveToCategory("10042", "done")).toBe("missing");
  });
});

describe("comment", () => {
  it("posts the text as an ADF document", async () => {
    const { adapter, calls } = adapterWith(() => ({ status: 201, json: {} }));
    await adapter.comment("10042", "Shipped in PR 3");
    expect(calls[0]).toMatchObject({ method: "POST", url: `${TICKET_URL}/comment` });
    expect(calls[0]?.body).toEqual({
      body: {
        type: "doc",
        version: 1,
        content: [{ type: "paragraph", content: [{ type: "text", text: "Shipped in PR 3" }] }],
      },
    });
  });

  it("throws TrackerError when Jira refuses the comment", async () => {
    const { adapter } = adapterWith(() => ({ status: 403 }));
    expect(await rejectionOf(adapter.comment("10042", "hi"))).toMatchObject({ status: 403 });
  });
});

describe("addRemoteLink", () => {
  it("sends the globalId and the object url, tagged to open.project", async () => {
    const { adapter, calls } = adapterWith(() => ({ status: 201, json: {} }));
    await adapter.addRemoteLink("10042", {
      globalId: "open-project:pr-3",
      url: "https://github.com/o/r/pull/3",
      title: "GitHub PR #3",
    });
    expect(calls[0]?.url).toBe(`${TICKET_URL}/remotelink`);
    expect(calls[0]?.body).toEqual({
      globalId: "open-project:pr-3",
      object: { url: "https://github.com/o/r/pull/3", title: "GitHub PR #3" },
      application: { type: "com.open-project", name: "open.project" },
    });
  });

  it("throws on a 404, so the caller can log it", async () => {
    const { adapter } = adapterWith(() => ({ status: 404 }));
    const link = { globalId: "g", url: "https://github.com/o/r/pull/3", title: "PR" };
    expect(await rejectionOf(adapter.addRemoteLink("10042", link))).toMatchObject({ status: 404 });
  });
});

describe("selfAccountId", () => {
  it("uses the configured accountId without calling Jira", async () => {
    const { adapter, calls } = adapterWith(() => ({ status: 500 }), { accountId: "acc-configured" });
    expect(await adapter.selfAccountId()).toBe("acc-configured");
    expect(calls).toHaveLength(0);
  });

  it("looks up /myself once and caches the accountId", async () => {
    const { adapter, calls } = adapterWith(() => ({ json: { accountId: "acc-bot" } }));
    expect(await adapter.selfAccountId()).toBe("acc-bot");
    expect(await adapter.selfAccountId()).toBe("acc-bot");
    expect(calls.map((call) => call.url)).toEqual([`${BASE}/rest/api/3/myself`]);
  });

  it("answers null when /myself refuses, and asks again on the next call", async () => {
    let answer: Reply | Error = { status: 500 };
    const { adapter, calls } = adapterWith(() => answer);
    expect(await adapter.selfAccountId()).toBeNull();
    answer = { json: { accountId: "acc-bot" } };
    expect(await adapter.selfAccountId()).toBe("acc-bot");
    expect(calls).toHaveLength(2);
  });

  it("answers null on a network failure, without throwing", async () => {
    const { adapter } = adapterWith(() => new Error("offline"));
    expect(await adapter.selfAccountId()).toBeNull();
  });

  it("answers null when the reply has no accountId", async () => {
    const { adapter } = adapterWith(() => ({ json: {} }));
    expect(await adapter.selfAccountId()).toBeNull();
  });
});

describe("authentication and base URL", () => {
  it("sends basic auth on every call", async () => {
    const { adapter, calls } = adapterWith((call) => (call.method === "POST" ? { status: 201, json: {} } : { status: 404 }));
    await adapter.getTicket("10042");
    await adapter.comment("10042", "hi");
    await adapter.selfAccountId();
    expect(calls).toHaveLength(3);
    for (const call of calls) expect(call.headers.get("authorization")).toBe(AUTH);
  });

  it("refuses a plain http base URL when the adapter is built", () => {
    const build = () => createJiraAdapter({ ...CONFIG, baseUrl: "http://acme.atlassian.net" }, fakeFetch(() => ({})).fetchFn);
    expect(build).toThrow("Jira base URL must use https");
  });

  it("accepts a loopback http base URL", async () => {
    const { adapter, calls } = adapterWith(() => ({ status: 404 }), { baseUrl: "http://localhost:9999/" });
    await adapter.getTicket("10042");
    expect(calls[0]?.url.startsWith("http://localhost:9999/rest/api/3/issue/10042?")).toBe(true);
  });
});

describe("webhooks through the adapter", () => {
  const body = JSON.stringify({ webhookEvent: "jira:issue_created", issue: { id: "10042" }, timestamp: 1 });

  it("verifies with the configured secret", () => {
    const { adapter } = adapterWith(() => ({}));
    expect(adapter.verifyWebhook({ "x-open-project-token": "whsec-test" }, body)).toBe(true);
    expect(adapter.verifyWebhook({ "x-open-project-token": "wrong" }, body)).toBe(false);
  });

  it("refuses every webhook when the secret is empty", () => {
    const { adapter } = adapterWith(() => ({}), { webhookSecret: "" });
    expect(adapter.verifyWebhook({ "x-open-project-token": "" }, body)).toBe(false);
  });

  it("parses a verified body into an inbound event for the jira provider", () => {
    const { adapter } = adapterWith(() => ({}));
    expect(adapter.provider).toBe("jira");
    expect(adapter.parseWebhook({}, body)).toMatchObject({ provider: "jira", kind: "created", externalId: "10042" });
  });
});
