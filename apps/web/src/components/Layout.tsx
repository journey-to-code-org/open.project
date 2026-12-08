import type { ReactNode, RefObject } from "react";
import { NO_RECENT, type Recent } from "../recent";
import { formatRoute, type Route } from "../router";
import { OwnerNotices } from "./OwnerNotices";

export interface LayoutProps {
  route: Route;
  login: string | null;
  /** Where the person last was. Pages without their own owner, repository or board link there. */
  recent?: Recent;
  onSignOut: () => void;
  mainRef: RefObject<HTMLElement | null>;
  children: ReactNode;
}

/**
 * The owner, repository and project a route is about. A page that has none of its own (home, settings, the
 * calendar) uses the last ones visited, so "Pull requests" goes back to the repository the person was in.
 */
function contextOf(route: Route, recent: Recent): { owner: string | null; repo: string | null; project: number | null } {
  const own = ownContext(route);
  if (own.owner !== null) {
    return {
      owner: own.owner,
      repo: own.repo ?? (recent.repo?.owner === own.owner ? recent.repo.repo : null),
      project: own.project ?? (recent.project?.owner === own.owner ? recent.project.number : null),
    };
  }
  const owner = recent.repo?.owner ?? recent.project?.owner ?? recent.owner;
  return {
    owner,
    repo: recent.repo && recent.repo.owner === owner ? recent.repo.repo : null,
    project: recent.project && recent.project.owner === owner ? recent.project.number : null,
  };
}

function ownContext(route: Route): { owner: string | null; repo: string | null; project: number | null } {
  switch (route.name) {
    case "owner":
      return { owner: route.owner, repo: null, project: null };
    case "project":
      return { owner: route.owner, repo: null, project: route.number };
    case "repo":
    case "issue":
    case "pull":
    case "discussion":
      return { owner: route.owner, repo: route.repo, project: null };
    default:
      return { owner: null, repo: null, project: null };
  }
}

interface NavItem {
  label: string;
  href: string;
  current: boolean;
}

/**
 * Navigation targets follow the current context, then the last one visited. With neither, the links go to the
 * home page, which lists the person's accounts and recent places.
 */
function planningView(view: Extract<Route, { name: "project" }>["view"]): boolean {
  return view === "sprint" || view === "analytics";
}

function navItems(route: Route, recent: Recent): NavItem[] {
  const { owner, repo, project } = contextOf(route, recent);
  const ownerHref = owner ? formatRoute({ name: "owner", owner }) : formatRoute({ name: "home" });
  const repoOverview = owner && repo ? formatRoute({ name: "repo", owner, repo, tab: "overview" }) : ownerHref;
  const repoTab = (tab: "pulls" | "discussions") =>
    owner && repo ? formatRoute({ name: "repo", owner, repo, tab }) : ownerHref;
  const sprint = owner && project !== null ? formatRoute({ name: "project", owner, number: project, view: "sprint" }) : ownerHref;

  return [
    {
      label: "Projects",
      href: ownerHref,
      // Sprint and Analytics belong to Planning, so only one item is ever the current page.
      current: route.name === "owner" || (route.name === "project" && !planningView(route.view)),
    },
    {
      label: "Repos",
      href: repoOverview,
      // The Pull requests and Discussions tabs belong to their own items.
      current: route.name === "issue" || (route.name === "repo" && route.tab !== "pulls" && route.tab !== "discussions"),
    },
    {
      label: "Pull requests",
      href: repoTab("pulls"),
      current: route.name === "pull" || (route.name === "repo" && route.tab === "pulls"),
    },
    {
      label: "Discussions",
      href: repoTab("discussions"),
      current: route.name === "discussion" || (route.name === "repo" && route.tab === "discussions"),
    },
    {
      label: "Planning",
      href: sprint,
      current: route.name === "project" && planningView(route.view),
    },
    {
      label: "Calendar feed",
      href: formatRoute({ name: "calendar" }),
      current: route.name === "calendar",
    },
  ];
}

/** Header, navigation and the page frame. It has no h1: each page renders its own. */
export function Layout({ route, login, recent = NO_RECENT, onSignOut, mainRef, children }: LayoutProps) {
  const items = navItems(route, recent);
  return (
    <div className="shell">
      <a
        href="#main"
        className="skip-link"
        onClick={(event) => {
          event.preventDefault();
          mainRef.current?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="site-header">
        <a href="#/" className="brand">
          open.project
        </a>
        <nav aria-label="Main">
          <ul className="nav-list">
            {items.map((item) => (
              <li key={item.label}>
                <a href={item.href} className="nav-link" aria-current={item.current ? "page" : undefined}>
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
        </nav>
        <span className="spacer" />
        <span className="muted account">{login ? `@${login}` : "Signed in"}</span>
        <a href={formatRoute({ name: "settings" })} className="nav-link" aria-current={route.name === "settings" ? "page" : undefined}>
          Settings
        </a>
        <button type="button" className="link" onClick={onSignOut}>
          Sign out
        </button>
      </header>
      <main id="main" ref={mainRef} tabIndex={-1} className="page">
        <OwnerNotices />
        {children}
      </main>
    </div>
  );
}
