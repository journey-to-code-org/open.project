import { afterEach, describe, expect, it, vi } from "vitest";
import { EventProcessor, HANDLED_EVENTS, JobEventProcessor, OutboxWorker, normalizeJobWebhook, normalizeWebhook, registerTask, registeredTasks, resetWorkerRegistry, signGitHubPayload, sinksFor, toInvalidation, verifyGitHubSignature, type JobEvent } from "./index";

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

// The legacy inline EventProcessor (markDelivery ledger, sinks run in the request) was removed in Wave 2.
// These two cases keep its guarantees on the outbox pipeline: EventProcessor is now the DESIGN.md name for
// JobEventProcessor, and sinks run in the OutboxWorker, one job each.
describe("EventProcessor", () => {
  /** An in-memory outbox with the store's semantics: a delivery is recorded once, with one job per sink. */
  const outbox = () => {
    const seen = new Set<string>();
    const jobs: Array<{ id: string; sink: string; attempts: number; event: JobEvent }> = [];
    return {
      jobs,
      async enqueue(input: { deliveryId: string; event: JobEvent; sinks: string[] }) {
        if (seen.has(input.deliveryId)) return false;
        seen.add(input.deliveryId);
        for (const sink of input.sinks) jobs.push({ id: String(jobs.length + 1), sink, attempts: 1, event: input.event });
        return true;
      },
    };
  };
  const resolver = (extra: string[]) => ({ resolve: async (_e: unknown, base: string[]) => [...base.filter((b) => b === "live-feed"), ...extra] });

  it("dispatches once per delivery id", async () => {
    const box = outbox();
    const handle = vi.fn(async () => {});
    const p = new EventProcessor(box, { warn: vi.fn(), error: vi.fn() });
    expect(p).toBeInstanceOf(JobEventProcessor);
    expect(await p.process("issues", "d1", issuePayload)).toBe("queued");
    expect(await p.process("issues", "d1", issuePayload)).toBe("duplicate");
    expect(await p.process("star", "d2", {})).toBe("ignored");
    expect(box.jobs.map((j) => j.sink)).toEqual(["live-feed"]);
    const store = { claimJobs: async () => box.jobs.splice(0), completeJob: vi.fn(async () => {}), failJob: vi.fn(async () => {}) };
    await new OutboxWorker({ store, sinks: [{ name: "live-feed", handle }], log: { warn: vi.fn(), error: vi.fn() } }).tick();
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("isolates failing sinks", async () => {
    const box = outbox();
    const log = { warn: vi.fn(), error: vi.fn() };
    const ok = vi.fn(async () => {});
    const p = new EventProcessor(box, log, { resolver: resolver(["discord:boom"]) });
    await p.process("issues", "d1", issuePayload);
    const failJob = vi.fn(async () => {});
    const completeJob = vi.fn(async () => {});
    const store = { claimJobs: async () => box.jobs.splice(0), completeJob, failJob };
    const sinks = [
      { name: "discord:boom", handle: () => Promise.reject(new Error("discord down")) },
      { name: "live-feed", handle: ok },
    ];
    await new OutboxWorker({ store, sinks, log }).tick();
    expect(ok).toHaveBeenCalledOnce();
    expect(completeJob).toHaveBeenCalledOnce();
    expect(failJob).toHaveBeenCalledOnce();
    expect(log.warn).toHaveBeenCalledOnce();
  });
});

describe("job pipeline through the package index", () => {
  afterEach(() => resetWorkerRegistry());

  it("exports the handled event list and the job processor, outbox worker and task registry", () => {
    expect(HANDLED_EVENTS).toContain("check_suite");
    expect(HANDLED_EVENTS).not.toContain("star");
    expect(typeof JobEventProcessor).toBe("function");
    expect(typeof OutboxWorker).toBe("function");
    registerTask({ name: "index-check", everyMs: "continuous", run: async () => {} });
    expect(registeredTasks().map((t) => t.name)).toEqual(["index-check"]);
  });

  it("queues a handled webhook through the job processor, and the processor has no sink list", async () => {
    const rows: Array<{ sink: string }> = [];
    const outbox = {
      enqueue: async (input: { sinks: string[] }) => {
        for (const s of input.sinks) rows.push({ sink: s });
        return true;
      },
    };
    const processor = new JobEventProcessor(outbox, { warn: vi.fn(), error: vi.fn() });
    expect(processor).not.toHaveProperty("use");
    expect(await processor.process("issues", "job-d1", issuePayload)).toBe("queued");
    expect(rows).toEqual([{ sink: "live-feed" }]);
    const event = normalizeJobWebhook("issues", "job-d1", issuePayload);
    // A linked ticket follows GitHub issue changes, so issue events name the tracker base sink (ADR 0012).
    expect(sinksFor(event!)).toEqual(["live-feed", "tracker"]);
  });
});
