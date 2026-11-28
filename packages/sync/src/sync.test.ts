import { describe, expect, it, vi } from "vitest";
import { EventProcessor, normalizeWebhook, signGitHubPayload, toInvalidation, verifyGitHubSignature } from "./index";

const projectItemPayload = {
  action: "created",
  projects_v2_item: {
    node_id: "PVTI_1",
    project_node_id: "PVT_1",
    content_node_id: "DI_1",
    content_type: "DraftIssue",
  },
  organization: { login: "journey-to-code-org" },
  sender: { login: "mnichols08", type: "User" },
  installation: { id: 42 },
};

const issuePayload = {
  action: "closed",
  issue: { node_id: "I_1", number: 7, title: "Fix it", html_url: "https://github.com/o/r/issues/7" },
  repository: { full_name: "o/r", owner: { login: "o" } },
  sender: { login: "open-project[bot]", type: "Bot" },
  installation: { id: 42 },
};

describe("verifyGitHubSignature", () => {
  it("accepts the right signature and rejects tampering", () => {
    const body = JSON.stringify(issuePayload);
    const sig = signGitHubPayload("s3cret", body);
    expect(verifyGitHubSignature("s3cret", body, sig)).toBe(true);
    expect(verifyGitHubSignature("s3cret", body + " ", sig)).toBe(false);
    expect(verifyGitHubSignature("wrong", body, sig)).toBe(false);
    expect(verifyGitHubSignature("s3cret", body, undefined)).toBe(false);
    expect(verifyGitHubSignature("", body, sig)).toBe(false);
  });
});

describe("normalizeWebhook", () => {
  it("normalizes a project item event", () => {
    const e = normalizeWebhook("projects_v2_item", "d1", projectItemPayload);
    expect(e).toMatchObject({
      kind: "project_item.created",
      owner: "journey-to-code-org",
      projectNodeId: "PVT_1",
      contentNodeId: "DI_1",
      installationId: 42,
      actor: { login: "mnichols08", isBot: false },
    });
  });

  it("normalizes an issue event and flags bot actors", () => {
    const e = normalizeWebhook("issues", "d2", issuePayload);
    expect(e).toMatchObject({ kind: "issue.closed", owner: "o", repository: "o/r", number: 7, title: "Fix it", actor: { isBot: true } });
  });

  it("ignores events we don't handle", () => {
    expect(normalizeWebhook("star", "d3", { action: "created" })).toBeNull();
    expect(normalizeWebhook("issues", "d4", { action: "opened" })).toBeNull();
  });

  it("invalidations carry no human-facing content", () => {
    const inv = toInvalidation(normalizeWebhook("issues", "d2", issuePayload)!);
    expect(inv).not.toHaveProperty("title");
    expect(inv).not.toHaveProperty("url");
  });
});

describe("EventProcessor", () => {
  const ledger = () => {
    const seen = new Set<string>();
    return { markDelivery: async (id: string) => (seen.has(id) ? false : (seen.add(id), true)) };
  };

  it("dispatches once per delivery id", async () => {
    const handle = vi.fn();
    const p = new EventProcessor(ledger()).use({ name: "t", handle });
    expect(await p.process("issues", "d1", issuePayload)).toBe("dispatched");
    expect(await p.process("issues", "d1", issuePayload)).toBe("duplicate");
    expect(await p.process("star", "d2", {})).toBe("ignored");
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("isolates failing sinks", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    const ok = vi.fn();
    const p = new EventProcessor(ledger(), log)
      .use({ name: "boom", handle: () => Promise.reject(new Error("discord down")) })
      .use({ name: "ok", handle: ok });
    await p.process("issues", "d1", issuePayload);
    expect(ok).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledOnce();
  });
});
