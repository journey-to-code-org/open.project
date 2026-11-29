// Standup and report text (DESIGN.md 3.9, D22, D31). Everything is read as one person (the schedule's creator,
// or the person running /report now), and only content from PUBLIC repositories is shown. Drafts, redacted
// items and private or internal repositories are left out entirely. Nothing public means no message at all.
import { NotFoundError, type ActingGateways, type Project, type ProjectItem } from "@open-project/core";
import { clip, describeItem, DISCORD_LIMIT, escapeText, splitRepo } from "./common";

const DAY_MS = 86_400_000;
const MAX_LINES_PER_GROUP = 10;
const NO_STATUS = "No status";

/** Visibility per repository, read once per run as the acting person. Unreadable means not public. */
export function publicRepoCheck(gw: Pick<ActingGateways, "repos">): (repository: string, expectedNodeId?: string) => Promise<boolean> {
  const cache = new Map<string, Promise<{ id: string; public: boolean }>>();
  return async (repository, expectedNodeId) => {
    const key = repository.toLowerCase();
    let hit = cache.get(key);
    if (!hit) {
      const parsed = splitRepo(repository);
      hit = parsed
        ? gw.repos.getRepo(parsed.owner, parsed.name).then(
            (r) => ({ id: r.id, public: r.visibility === "PUBLIC" }),
            (err: unknown) => {
              if (err instanceof NotFoundError) return { id: "", public: false };
              throw err;
            },
          )
        : Promise.resolve({ id: "", public: false });
      cache.set(key, hit);
    }
    const info = await hit;
    if (expectedNodeId !== undefined && info.id !== expectedNodeId) return false;
    return info.public;
  };
}

type RepoItem = ProjectItem & { content: Extract<ProjectItem["content"], { repository: string }> };

function isRepoItem(i: ProjectItem): i is RepoItem {
  return i.content.type === "ISSUE" || i.content.type === "PULL_REQUEST";
}

async function publicItems(project: Project, isPublic: (repo: string) => Promise<boolean>): Promise<RepoItem[]> {
  const out: RepoItem[] = [];
  for (const item of project.items) {
    if (item.isArchived || !isRepoItem(item)) continue;
    if (await isPublic(item.content.repository)) out.push(item);
  }
  return out;
}

function statusOrder(project: Project): string[] {
  return [...(project.status?.options.map((o) => o.name) ?? []), NO_STATUS];
}

function groupByStatus(project: Project, items: RepoItem[]): { status: string; items: RepoItem[] }[] {
  const groups = new Map<string, RepoItem[]>(statusOrder(project).map((s) => [s, []]));
  for (const item of items) {
    const key = item.status?.name ?? NO_STATUS;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key)!.push(item);
  }
  return [...groups].map(([status, list]) => ({ status, items: list }));
}

/** Clips to Discord's 2,000-character limit. */
function finish(lines: string[]): string {
  return clip(lines.join("\n"), DISCORD_LIMIT);
}

/**
 * Items updated in the last 24 hours, grouped by status, and pull requests awaiting review in the channel's
 * repositories. Returns null when nothing public is in scope, so a private-only channel gets no message.
 */
export async function buildStandup(
  gw: ActingGateways,
  o: { projectId: string | null; repos: { repositoryFullName: string; repositoryNodeId: string }[]; now: number },
): Promise<string | null> {
  const isPublic = publicRepoCheck(gw);
  const lines: string[] = ["**Standup**"];
  let anyPublic = false;

  if (o.projectId) {
    const project = await gw.projects.getProject(o.projectId);
    const items = await publicItems(project, isPublic);
    if (items.length > 0) {
      anyPublic = true;
      const since = o.now - DAY_MS;
      const recent = items.filter((i) => i.updatedAt !== undefined && Date.parse(i.updatedAt) >= since);
      lines.push("", "__Updated in the last 24 hours__");
      if (recent.length === 0) lines.push("Nothing changed.");
      for (const g of groupByStatus(project, recent)) {
        if (g.items.length === 0) continue;
        lines.push(`**${escapeText(g.status)}** (${g.items.length})`);
        for (const item of g.items.slice(0, MAX_LINES_PER_GROUP)) lines.push(`• ${describeItem(item)}`);
        if (g.items.length > MAX_LINES_PER_GROUP) lines.push(`• …and ${g.items.length - MAX_LINES_PER_GROUP} more`);
      }
    }
  }

  const waiting: string[] = [];
  let anyPublicRepo = false;
  for (const r of o.repos) {
    if (!(await isPublic(r.repositoryFullName, r.repositoryNodeId))) continue;
    anyPublicRepo = true;
    const parsed = splitRepo(r.repositoryFullName)!;
    const page = await gw.pulls.list(parsed.owner, parsed.name, { states: ["OPEN"], first: 50 });
    for (const pr of page.items) {
      if (pr.isDraft || pr.reviewDecision !== "REVIEW_REQUIRED") continue;
      waiting.push(`• 🔀 [${escapeText(r.repositoryFullName)}#${pr.number}](<${pr.url}>) ${escapeText(pr.title)}`);
    }
  }
  if (anyPublicRepo) {
    anyPublic = true;
    lines.push("", "__Pull requests awaiting review__");
    lines.push(...(waiting.length ? waiting : ["None."]));
  }

  return anyPublic ? finish(lines) : null;
}

/**
 * Status counts and the current iteration's progress for the channel's project. Counts include only items
 * from PUBLIC repositories. Returns null when the project shows nothing public.
 */
export async function buildReport(gw: ActingGateways, o: { projectId: string; today: string }): Promise<string | null> {
  const isPublic = publicRepoCheck(gw);
  const project = await gw.projects.getProject(o.projectId);
  const items = await publicItems(project, isPublic);
  if (items.length === 0) return null;

  const lines = ["**Report**", "", "__Status__"];
  for (const g of groupByStatus(project, items)) {
    if (g.items.length === 0 && g.status === NO_STATUS) continue;
    lines.push(`• ${escapeText(g.status)}: ${g.items.length}`);
  }

  const iterationField = project.fields.find((f) => f.dataType === "ITERATION" && (f.iterations?.length ?? 0) > 0);
  if (iterationField) {
    const current = (iterationField.iterations ?? []).find((it) => {
      const start = Date.parse(`${it.startDate}T00:00:00Z`);
      const today = Date.parse(`${o.today}T00:00:00Z`);
      return today >= start && today < start + it.duration * DAY_MS;
    });
    lines.push("", `__${escapeText(iterationField.name)}__`);
    if (!current) {
      lines.push("No iteration is running today.");
    } else {
      const inIteration = items.filter((i) => i.fields.some((f) => f.fieldId === iterationField.id && f.value === current.id));
      const closed = inIteration.filter((i) => i.content.state === "CLOSED" || i.content.state === "MERGED").length;
      const day = Math.floor((Date.parse(`${o.today}T00:00:00Z`) - Date.parse(`${current.startDate}T00:00:00Z`)) / DAY_MS) + 1;
      lines.push(`${escapeText(current.title)}: day ${day} of ${current.duration}; ${closed} of ${inIteration.length} items closed`);
    }
  }
  return finish(lines);
}
