// Fakes for the automation tests. Not exported from index.ts.
import type { ActingGateways, FieldValue, ProjectItem } from "@open-project/core";
import { MemoryStore, type AutomationRule } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";
import { vi } from "vitest";
import { createFakeGateways } from "@open-project/core/testing";
import type { TriggerKind } from "./catalog";
import type { ActionDef } from "./rule";

export const PROJECT = "PVT_project1";
export const OTHER_PROJECT = "PVT_project2";
export const OWNER = "acme";
export const STATUS_FIELD = "PVTSSF_status";
export const DONE = "opt_done";
export const IN_REVIEW = "opt_review";
export const CREATOR = 42;

/** The error tokens.ts throws when a user's token cannot be used (name-matched, as the runner does). */
export class ReauthRequired extends Error {
  constructor() {
    super("GitHub authorization expired; sign in again");
    this.name = "ReauthRequired";
  }
}

/** A GitHub error with an HTTP status, as GraphQLRequestError and GitHubRequestError carry. */
export class StatusError extends Error {
  constructor(public status: number, message = "GitHub said no") {
    super(message);
    this.name = "GraphQLRequestError";
  }
}

export function jobEvent(p: Partial<JobEvent> = {}): JobEvent {
  return {
    deliveryId: "delivery-1",
    kind: "pull_request.closed",
    subject: "pull_request",
    action: "closed",
    installationId: 1,
    owner: OWNER,
    nodeId: "PR_1",
    projectNodeId: null,
    contentNodeId: null,
    repositoryNodeId: "R_1",
    headSha: null,
    ...p,
  };
}

export interface ContentFixture {
  nodeId: string;
  type: "PULL_REQUEST" | "ISSUE";
  state: string;
  repository?: string;
  mergedAt?: string | null;
  /** Project memberships: projectId to item id. */
  projects?: Record<string, string>;
  fields?: FieldValue[];
}

export function statusValue(optionId: string): FieldValue {
  return { fieldId: STATUS_FIELD, name: "Status", dataType: "SINGLE_SELECT", value: optionId, display: optionId };
}

/**
 * Fake acting gateways over a set of contents. Reads come from the fixtures; writes are recorded in
 * `writes`, in order, so a test can assert zero writes.
 */
export function fakeGitHub(contents: ContentFixture[], opts: { setStatusError?: unknown } = {}) {
  const writes: { op: "setStatus" | "setFieldValue"; args: unknown[] }[] = [];
  const byNode = new Map(contents.map((c) => [c.nodeId, c]));
  const itemsOf = (c: ContentFixture) => Object.entries(c.projects ?? { [PROJECT]: `PVTI_${c.nodeId}` }).map(([projectId, id]) => ({ id, projectId }));
  const items = new Map<string, { content: ContentFixture; projectId: string }>();
  for (const c of contents) for (const i of itemsOf(c)) items.set(i.id, { content: c, projectId: i.projectId });

  const projects = {
    getItem: vi.fn(async (itemId: string) => {
      const found = items.get(itemId);
      if (!found) throw new Error(`no item ${itemId}`);
      const c = found.content;
      const item: ProjectItem = {
        id: itemId,
        status: null,
        content: {
          type: c.type,
          id: c.nodeId,
          number: 1,
          title: "t",
          url: "u",
          state: c.state,
          repository: c.repository ?? `${OWNER}/app`,
          ...(c.type === "PULL_REQUEST" ? { mergedAt: c.mergedAt === undefined ? (c.state === "MERGED" ? "2026-11-29T00:00:00Z" : null) : c.mergedAt } : {}),
        },
        assignees: [],
        fields: c.fields ?? [],
      };
      return { ...item, project: { id: found.projectId, title: "p", url: "u" } };
    }),
    setStatus: vi.fn(async (...args: unknown[]) => {
      if (opts.setStatusError) throw opts.setStatusError;
      writes.push({ op: "setStatus", args });
    }),
    setFieldValue: vi.fn(async (...args: unknown[]) => {
      writes.push({ op: "setFieldValue", args });
    }),
  };
  const pulls = {
    itemsFor: vi.fn(async (nodeId: string) => {
      const c = byNode.get(nodeId);
      return c && c.type === "PULL_REQUEST" ? itemsOf(c) : [];
    }),
  };
  const issues = {
    getByNodeId: vi.fn(async (nodeId: string) => {
      const c = byNode.get(nodeId);
      if (!c || c.type !== "ISSUE") return null;
      return { projectItems: itemsOf(c).map((i) => ({ ...i, projectTitle: "p" })) };
    }),
  };
  const gw = createFakeGateways({ projects, pulls, issues } as unknown as Partial<ActingGateways>);
  return { gw, writes, projects, pulls, issues };
}

export async function seedRule(
  store: MemoryStore,
  p: Partial<AutomationRule> & { trigger?: TriggerKind; actions?: ActionDef[] } = {},
): Promise<AutomationRule> {
  const { trigger = "pull_request.merged", actions = [{ type: "set_status", fieldId: STATUS_FIELD, optionId: DONE }], ...rest } = p;
  const rule: AutomationRule = {
    id: "rule-0001",
    owner: OWNER,
    projectNodeId: PROJECT,
    name: "Merged to Done",
    enabled: true,
    definition: { trigger, actions },
    createdBy: CREATOR,
    disabledReason: null,
    createdAt: 0,
    updatedAt: 0,
    ...rest,
  };
  await store.saveRule(rule);
  return rule;
}

export const quietLog = () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn() });

/** A clock tests move by hand. */
export function clock(start = 1_000_000_000) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}
