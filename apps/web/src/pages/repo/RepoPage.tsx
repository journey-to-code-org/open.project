import { useEffect, useState } from "react";
import * as api from "../../api";
import type { RepoWithPolicy } from "../../api/repos";
import { LiveRegion } from "../../components/LiveRegion";
import { formatRoute, type Route } from "../../router";
import { DiscussionsTab } from "../discussions/DiscussionsTab";
import { PullsTab } from "../pulls/PullsTab";
import { ReleaseTab } from "../pulls/ReleaseTab";
import { IntakeTab } from "./IntakeTab";
import { IssuesTab } from "./IssuesTab";
import { LabelsTab } from "./LabelsTab";
import { MilestonesTab } from "./MilestonesTab";
import { errorText, Notice, TabBoundary, type RepoProps } from "./shared";
import "./repo.css";

type RepoRoute = Extract<Route, { name: "repo" }>;
type Tab = RepoRoute["tab"];

const TAB_LABELS: Record<Tab, string> = {
  overview: "Overview",
  issues: "Issues",
  intake: "Requests",
  pulls: "Pull requests",
  discussions: "Discussions",
  milestones: "Milestones",
  labels: "Labels",
  release: "Release",
};

/**
 * The tabs offered for a repository. Issues and Requests (intake forms, which create issues) only when GitHub has
 * issues on (D13); release only with a REPO_GATES entry.
 */
function tabsFor(info: RepoWithPolicy): Tab[] {
  const tabs: Tab[] = ["overview"];
  if (info.hasIssuesEnabled) tabs.push("issues", "intake");
  tabs.push("pulls", "discussions", "milestones", "labels");
  if (info.releaseConfigured) tabs.push("release");
  return tabs;
}

/**
 * Repository page (WP-WEB-REPO). Mount points, one per tab (section 3.3):
 * the pulls tab renders pages/pulls/PullsTab.tsx, the release tab renders pages/pulls/ReleaseTab.tsx,
 * and the discussions tab renders pages/discussions/DiscussionsTab.tsx.
 */
export function RepoPage({ route }: { route: RepoRoute }) {
  const { owner, repo, tab } = route;
  const [info, setInfo] = useState<RepoWithPolicy | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setInfo(null);
    setError(null);
    api.getRepo(owner, repo).then(
      (found) => {
        if (alive) setInfo(found);
      },
      (err: unknown) => {
        if (alive) setError(errorText(err));
      },
    );
    return () => {
      alive = false;
    };
  }, [owner, repo]);

  if (error) {
    return (
      <section>
        <h1>
          {owner}/{repo}
        </h1>
        <p className="error" role="alert">
          {error}
        </p>
      </section>
    );
  }
  if (!info) {
    return (
      <section>
        <h1>
          {owner}/{repo}
        </h1>
        <p className="muted" role="status">
          Loading repository…
        </p>
      </section>
    );
  }

  const tabs = tabsFor(info);
  return (
    <section className="repo-page">
      <header className="repo-head">
        <h1 className="page-title">
          <span className="repo-name">{info.nameWithOwner}</span>
        </h1>
        <span className={`visibility-badge ${info.visibility.toLowerCase()}`}>{info.visibility.toLowerCase()}</span>
        {info.archived && <span className="pill">archived</span>}
      </header>
      <nav aria-label="Repository sections" className="repo-tabs">
        <ul>
          {tabs.map((t) => (
            <li key={t}>
              <a href={formatRoute({ name: "repo", owner, repo, tab: t })} aria-current={t === tab ? "page" : undefined} className="repo-tab">
                {TAB_LABELS[t]}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <LiveRegion message={`${TAB_LABELS[tab]} tab`} />
      <div className="repo-tab-body">
        <TabContent tab={tab} owner={owner} repo={repo} info={info} />
      </div>
    </section>
  );
}

function TabContent({ tab, ...props }: RepoProps & { tab: Tab }) {
  const { owner, repo, info } = props;
  switch (tab) {
    case "overview":
      return <Overview {...props} />;
    case "issues":
      if (!info.hasIssuesEnabled) return <Notice>Issues are turned off on {info.nameWithOwner}.</Notice>;
      return <IssuesTab {...props} />;
    case "intake":
      if (!info.hasIssuesEnabled) return <Notice>Requests need issues, and issues are turned off on {info.nameWithOwner}.</Notice>;
      return <IntakeTab {...props} />;
    case "labels":
      return <LabelsTab {...props} />;
    case "milestones":
      return <MilestonesTab {...props} />;
    case "pulls":
      return (
        <TabBoundary name="pull requests">
          <PullsTab owner={owner} repo={repo} />
        </TabBoundary>
      );
    case "release":
      return (
        <TabBoundary name="release">
          <ReleaseTab owner={owner} repo={repo} />
        </TabBoundary>
      );
    case "discussions":
      // No discussion writes (or reads) are offered when GitHub has Discussions off (D23).
      if (!info.hasDiscussionsEnabled) return <Notice>Discussions are turned off on {info.nameWithOwner}.</Notice>;
      return (
        <TabBoundary name="discussions">
          <DiscussionsTab owner={owner} repo={repo} />
        </TabBoundary>
      );
  }
}

function Overview({ owner, repo, info }: RepoProps) {
  const link = (tab: Tab, text: string) => <a href={formatRoute({ name: "repo", owner, repo, tab })}>{text}</a>;
  const denied = info.denyWrites.filter((a) => a === "labels" || a === "milestones");
  return (
    <div className="repo-overview">
      <h2>Overview</h2>
      <dl className="facts">
        <dt>Visibility</dt>
        <dd>
          {info.visibility === "PUBLIC"
            ? "Public. Anything you write here (issues, comments, labels, milestones) is visible to anyone."
            : info.visibility === "INTERNAL"
              ? "Internal to the organisation."
              : "Private."}
        </dd>
        <dt>Default branch</dt>
        <dd>{info.defaultBranch ?? "none"}</dd>
        <dt>Your access</dt>
        <dd>{info.viewerPermission ? info.viewerPermission.toLowerCase() : "unknown"}</dd>
        <dt>Issues</dt>
        <dd>{info.hasIssuesEnabled ? link("issues", "Browse and create issues") : "Turned off on GitHub. Issue creation is not offered."}</dd>
        <dt>Discussions</dt>
        <dd>{info.hasDiscussionsEnabled ? link("discussions", "Enabled") : "Disabled on GitHub. No discussion actions are offered."}</dd>
        <dt>Labels and milestones</dt>
        <dd>
          {link("labels", "Labels")}, {link("milestones", "Milestones")}
          {denied.length > 0 && <span className="muted"> (changes to {denied.join(" and ")} are turned off by the release configuration)</span>}
        </dd>
        <dt>Pull requests</dt>
        <dd>{link("pulls", "Pull request queue")}</dd>
        {info.releaseConfigured && (
          <>
            <dt>Release</dt>
            <dd>{link("release", "Staging, main and the release pull request")}</dd>
          </>
        )}
      </dl>
    </div>
  );
}
