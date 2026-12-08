import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { toJobInvalidation, type JobEvent } from "./events";
import { HANDLED_EVENTS, SUBJECTS, normalizeJobWebhook, sinksFor } from "./normalize";

// SYNTHETIC fixtures (see each file's _marker). Nothing here was recorded from a real redelivery.
interface FixtureCase {
  action: string | null;
  payload: Record<string, unknown>;
  expect?: Omit<JobEvent, "deliveryId">;
  expectIgnored?: boolean;
}
interface Fixture {
  _marker: string;
  _verify: boolean;
  event: string;
  cases: FixtureCase[];
}

const fixturesDir = new URL("./fixtures/", import.meta.url);
const fixtures: Fixture[] = readdirSync(fixturesDir)
  .filter((f) => f.endsWith(".json"))
  .sort()
  .map((f) => JSON.parse(readFileSync(new URL(f, fixturesDir), "utf8")) as Fixture);

/** Section 7.2 actions, by webhook name. "existing actions" events list the actions this suite requires. */
const REQUIRED_ACTIONS: Record<string, string[]> = {
  projects_v2_item: ["archived", "converted", "created", "deleted", "edited", "reordered", "restored"],
  issues: ["closed", "opened", "edited"],
  pull_request: ["closed", "opened", "synchronize"],
  pull_request_review: ["submitted", "edited", "dismissed"],
  pull_request_review_comment: ["created", "deleted", "edited"],
  pull_request_review_thread: ["resolved", "unresolved"],
  discussion: [
    "answered", "category_changed", "closed", "created", "deleted", "edited", "labeled", "locked",
    "pinned", "reopened", "transferred", "unanswered", "unlabeled", "unlocked", "unpinned",
  ],
  discussion_comment: ["created", "deleted", "edited"],
  projects_v2: ["closed", "created", "deleted", "edited", "reopened"],
  label: ["archived", "created", "deleted", "edited", "unarchived"],
  milestone: ["closed", "created", "deleted", "edited", "opened"],
  sub_issues: ["sub_issue_added", "sub_issue_removed", "parent_issue_added", "parent_issue_removed"],
  check_run: ["completed", "created"],
  check_suite: ["completed"],
  status: ["updated"],
  push: ["pushed"],
  release: ["created", "deleted", "edited", "prereleased", "published", "released", "unpublished"],
  installation: ["created", "deleted", "new_permissions_accepted", "suspend", "unsuspend"],
  installation_repositories: ["added", "removed"],
};

const DELIVERY = "delivery-test-1";

describe("fixture coverage", () => {
  it("has one fixture per subscribed event, and the subscribed events equal the table", () => {
    expect(fixtures.map((f) => f.event)).toEqual(Object.keys(SUBJECTS).sort());
    expect(HANDLED_EVENTS).toEqual(Object.keys(SUBJECTS));
    expect(HANDLED_EVENTS).toHaveLength(20);
    expect(HANDLED_EVENTS).not.toContain("deployment_status");
  });

  it("covers every section 7.2 action that is required", () => {
    for (const [event, actions] of Object.entries(REQUIRED_ACTIONS)) {
      const fixture = fixtures.find((f) => f.event === event);
      expect(fixture, event).toBeDefined();
      const present = fixture!.cases.map((c) => c.expect?.action ?? c.action);
      for (const a of actions) expect(present, `${event} ${a}`).toContain(a);
    }
  });

  it("marks every fixture SYNTHETIC", () => {
    for (const f of fixtures) expect(f._marker.startsWith("SYNTHETIC")).toBe(true);
  });
});

describe("normalizeJobWebhook over every fixture case", () => {
  for (const f of fixtures) {
    for (const c of f.cases) {
      const label = `${f.event} ${c.action ?? "(no action)"}`;
      if (c.expectIgnored) {
        it(`${label} is ignored`, () => {
          expect(normalizeJobWebhook(f.event, DELIVERY, c.payload)).toBeNull();
        });
        continue;
      }
      it(`${label} produces the exact JobEvent`, () => {
        const e = normalizeJobWebhook(f.event, DELIVERY, c.payload);
        expect(e).toEqual({ deliveryId: DELIVERY, ...c.expect });
      });
      it(`${label} carries no title, URL or body`, () => {
        const e = normalizeJobWebhook(f.event, DELIVERY, c.payload);
        const text = JSON.stringify(e);
        expect(text).not.toContain("SECRET");
        expect(text).not.toContain("http");
        expect(text).not.toContain("synthetic-user");
        expect(text).not.toContain("potomac-test");
        expect(Object.keys(e!).sort()).toEqual(
          ["action", "contentNodeId", "deliveryId", "headSha", "installationId", "kind", "nodeId", "owner", "projectNodeId", "repositoryNodeId", "subject"],
        );
      });
    }
  }
});

describe("normalizeJobWebhook rejects what it must not handle", () => {
  const issue = fixtures.find((f) => f.event === "issues")!.cases[0]!.payload;

  it("returns null for an event that is not subscribed", () => {
    expect(normalizeJobWebhook("deployment_status", DELIVERY, { action: "created" })).toBeNull();
    expect(normalizeJobWebhook("star", DELIVERY, { action: "created" })).toBeNull();
  });

  it("does not treat inherited object keys as events", () => {
    expect(normalizeJobWebhook("constructor", DELIVERY, { action: "x" })).toBeNull();
    expect(normalizeJobWebhook("__proto__", DELIVERY, { action: "x" })).toBeNull();
  });

  it("returns null when the payload has no object under the subject key", () => {
    expect(normalizeJobWebhook("issues", DELIVERY, { action: "closed", repository: {} })).toBeNull();
  });

  it("returns null for an empty delivery id", () => {
    expect(normalizeJobWebhook("issues", "", issue)).toBeNull();
  });

  it("returns null for a non-object payload", () => {
    expect(normalizeJobWebhook("issues", DELIVERY, null as unknown as Record<string, unknown>)).toBeNull();
    expect(normalizeJobWebhook("issues", DELIVERY, [] as unknown as Record<string, unknown>)).toBeNull();
  });

  it("drops check_run and check_suite actions that need Checks write", () => {
    expect(normalizeJobWebhook("check_run", DELIVERY, { action: "requested_action", check_run: { node_id: "CR_1", head_sha: "a" } })).toBeNull();
    expect(normalizeJobWebhook("check_run", DELIVERY, { action: "rerequested", check_run: { node_id: "CR_1", head_sha: "a" } })).toBeNull();
    expect(normalizeJobWebhook("check_suite", DELIVERY, { action: "requested", check_suite: { node_id: "CS_1", head_sha: "a" } })).toBeNull();
  });
});

describe("normalizeJobWebhook field mapping", () => {
  it("takes the project and content ids for a project item, and nulls nothing it has", () => {
    const e = normalizeJobWebhook("projects_v2_item", DELIVERY, {
      action: "edited",
      projects_v2_item: { node_id: "PVTI_9", project_node_id: "PVT_9", content_node_id: "I_9" },
      organization: { login: "acme" },
      installation: { id: 5 },
      repository: { node_id: "R_9" },
    });
    expect(e).toEqual({
      deliveryId: DELIVERY,
      kind: "project_item.edited",
      subject: "project_item",
      action: "edited",
      installationId: 5,
      owner: "acme",
      nodeId: "PVTI_9",
      projectNodeId: "PVT_9",
      contentNodeId: "I_9",
      repositoryNodeId: "R_9",
      headSha: null,
    });
  });

  it("takes head_sha for check suites and sha for statuses, not head_sha", () => {
    const suite = normalizeJobWebhook("check_suite", DELIVERY, { action: "completed", check_suite: { node_id: "CS_1", head_sha: "h1" } });
    const status = normalizeJobWebhook("status", DELIVERY, { sha: "s1", state: "success", context: "ci" });
    expect(suite?.headSha).toBe("h1");
    expect(status?.headSha).toBe("s1");
    expect(status?.action).toBe("updated");
  });

  it("takes after, not head_sha, for a push", () => {
    const e = normalizeJobWebhook("push", DELIVERY, { ref: "refs/heads/main", after: "p1", head_sha: "wrong", repository: { node_id: "R_1" } });
    expect(e?.headSha).toBe("p1");
    expect(e?.kind).toBe("push.pushed");
    expect(e?.repositoryNodeId).toBe("R_1");
  });

  it("uses the project's own node id as projectNodeId for projects_v2 events", () => {
    const e = normalizeJobWebhook("projects_v2", DELIVERY, { action: "edited", projects_v2: { node_id: "PVT_7", title: "x" } });
    expect(e).toMatchObject({ subject: "projects_v2", nodeId: "PVT_7", projectNodeId: "PVT_7" });
  });

  it("takes the owner from the installation account for installation events", () => {
    const e = normalizeJobWebhook("installation", DELIVERY, { action: "suspend", installation: { id: 8, account: { login: "acme" } } });
    expect(e).toMatchObject({ subject: "installation", owner: "acme", installationId: 8, repositoryNodeId: null });
  });

  it("uses the repository's owner when no organization is present", () => {
    const e = normalizeJobWebhook("issues", DELIVERY, { action: "closed", issue: { node_id: "I_1" }, repository: { node_id: "R_1", owner: { login: "octo" } } });
    expect(e?.owner).toBe("octo");
  });
});

describe("toJobInvalidation", () => {
  it("drops the node id of a project item (DESIGN.md 2.3)", () => {
    const e = normalizeJobWebhook("projects_v2_item", DELIVERY, {
      action: "created",
      projects_v2_item: { node_id: "PVTI_1", project_node_id: "PVT_1", content_node_id: "DI_1" },
    })!;
    expect(e.nodeId).toBe("PVTI_1");
    expect(toJobInvalidation(e)).toEqual({ kind: "project_item.created", nodeId: null, projectNodeId: "PVT_1", repositoryNodeId: null });
  });

  it("keeps the node id for repository-scoped events and carries no owner or sha", () => {
    const e = normalizeJobWebhook("check_suite", DELIVERY, { action: "completed", check_suite: { node_id: "CS_1", head_sha: "h" }, repository: { node_id: "R_1" } })!;
    const inv = toJobInvalidation(e);
    expect(inv).toEqual({ kind: "check_suite.completed", nodeId: "CS_1", projectNodeId: null, repositoryNodeId: "R_1" });
    expect(inv).not.toHaveProperty("owner");
    expect(inv).not.toHaveProperty("headSha");
  });
});

describe("sinksFor", () => {
  const base = { deliveryId: DELIVERY, action: "x", installationId: null, owner: null, contentNodeId: null, repositoryNodeId: null, headSha: null, projectNodeId: null, nodeId: null };
  const ev = (subject: JobEvent["subject"]): JobEvent => ({ ...base, kind: `${subject}.x`, subject });

  it("sends every subject to the live feed", () => {
    for (const s of Object.values(SUBJECTS).map((v) => v.subject)) {
      expect(sinksFor(ev(s))).toContain("live-feed");
    }
  });

  it("sends project items to discord, chat and the tracker", () => {
    expect(sinksFor(ev("project_item"))).toEqual(["live-feed", "discord", "chat", "tracker"]);
  });

  it("sends issues and discussions to the tracker, and pull requests never (ADR 0012)", () => {
    expect(sinksFor(ev("issue"))).toEqual(["live-feed", "tracker"]);
    expect(sinksFor(ev("discussion"))).toEqual(["live-feed", "tracker"]);
    expect(sinksFor(ev("pull_request"))).not.toContain("tracker");
  });

  it("sends pull requests and checks to discord only", () => {
    expect(sinksFor(ev("pull_request"))).toEqual(["live-feed", "discord"]);
    expect(sinksFor(ev("check_run"))).toEqual(["live-feed", "discord"]);
    expect(sinksFor(ev("check_suite"))).toEqual(["live-feed", "discord"]);
  });

  it("sends releases to the live feed and discord (D45)", () => {
    expect(sinksFor(ev("release"))).toEqual(["live-feed", "discord"]);
  });

  it("sends labels, pushes and installations to the live feed only", () => {
    for (const s of ["label", "push", "installation", "commit_status", "sub_issue"] as const) {
      expect(sinksFor(ev(s))).toEqual(["live-feed"]);
    }
  });

  it("never returns the workflow sink, which needs rule matching (DESIGN.md 2.11)", () => {
    for (const s of Object.values(SUBJECTS).map((v) => v.subject)) {
      expect(sinksFor(ev(s))).not.toContain("workflow");
    }
  });
});
