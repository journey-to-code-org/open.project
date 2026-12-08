import { clearRecent, readRecent, recordVisit, type Recent } from "./recent";
import { Component, lazy, Suspense, useEffect, useRef, useState, type ErrorInfo, type ReactNode } from "react";
import * as api from "./api";
import { ApiError, REAUTH_EVENT } from "./api/client";
import { ConfirmTrackerLink } from "./components/ConfirmTrackerLink";
import { Layout } from "./components/Layout";
import { keepHeadingFocus } from "./focus";
import { useLiveInvalidation, type LiveScope, type LiveStatus } from "./live";
import { formatRoute, parseRoute, type Route } from "./router";
import { SignIn } from "./pages/SignIn";
import { SignedInLogin } from "./signed-in";
import { Home } from "./pages/Home";

// Each page's code loads when the page is first opened, so the first load (and the installed app on a phone)
// downloads only the shell, the sign-in page and Home. A failed chunk load reaches the ErrorBoundary below.
const ProjectPage = lazy(() => import("./pages/project/ProjectPage").then((m) => ({ default: m.ProjectPage })));
const RepoPage = lazy(() => import("./pages/repo/RepoPage").then((m) => ({ default: m.RepoPage })));
const IssuePage = lazy(() => import("./pages/repo/IssuePage").then((m) => ({ default: m.IssuePage })));
const PullPage = lazy(() => import("./pages/pulls/PullPage").then((m) => ({ default: m.PullPage })));
const DiscussionPage = lazy(() => import("./pages/discussions/DiscussionPage").then((m) => ({ default: m.DiscussionPage })));
const SettingsPage = lazy(() => import("./pages/settings/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const CalendarPage = lazy(() => import("./pages/calendar/CalendarPage").then((m) => ({ default: m.CalendarPage })));

type Me = { githubId: number; login: string | null };

export function App() {
  const [me, setMe] = useState<Me | "anon" | null>(null);
  const [route, setRoute] = useState<Route>(() => parseRoute(location.hash));
  const [reauth, setReauth] = useState(false);
  // The one-time query values are read once, when the app starts. The address bar is cleaned below.
  const [{ banner, signInError }] = useState(() => startupParams(location.search));
  const mainRef = useRef<HTMLElement>(null);
  const lastKey = useRef<string | null>(null);
  const key = formatRoute(route);
  // Remembered so the navigation and the home page can offer the last repository and board again.
  const [recent, setRecent] = useState<Recent>(() => readRecent());
  useEffect(() => {
    setRecent(recordVisit(route));
  }, [key]);

  useEffect(() => {
    clearStartupParams();
  }, []);

  useEffect(() => {
    api.me().then(setMe, () => setMe("anon"));
    const onHash = () => setRoute(parseRoute(location.hash));
    const onReauth = () => setReauth(true);
    addEventListener("hashchange", onHash);
    addEventListener(REAUTH_EVENT, onReauth);
    return () => {
      removeEventListener("hashchange", onHash);
      removeEventListener(REAUTH_EVENT, onReauth);
    };
  }, []);

  // Focus moves to the page heading on every route change. The first render keeps focus where it is.
  useEffect(() => {
    if (lastKey.current === null) {
      lastKey.current = key;
      return;
    }
    if (lastKey.current === key) return;
    lastKey.current = key;
    const main = mainRef.current;
    if (!main) return;
    // Pages replace their loading heading once data arrives; focus follows to the new heading.
    return keepHeadingFocus(main);
  }, [key]);

  useEffect(() => {
    document.title = titleFor(route);
  }, [key]);

  if (me === null) return <main className="center">Loading…</main>;
  if (me === "anon") return <SignIn error={signInError ? signInErrorText(signInError) : null} />;

  return (
    <Layout route={route} login={me.login} recent={recent} onSignOut={signOut} mainRef={mainRef}>
      {reauth && (
        <div className="banner warn" role="alert">
          Your GitHub sign-in has expired. <a href="/auth/github/login">Sign in again</a> to keep working.
        </div>
      )}
      {banner === "confirm" && <ConfirmDiscordLink login={me.login} />}
      {banner === "expired" && <div className="banner warn">That Discord link expired. Run /link again.</div>}
      {banner === "confirm-tracker" && <ConfirmTrackerLink login={me.login} />}
      {banner === "tracker-expired" && <div className="banner warn">That tracker link expired. Create the ticket again to get a new one.</div>}
      <SignedInLogin.Provider value={me.login}>
        <ErrorBoundary key={key}>
          <Suspense fallback={<p className="muted page-loading">Loading…</p>}>
            <Page route={route} />
          </Suspense>
        </ErrorBoundary>
      </SignedInLogin.Provider>
    </Layout>
  );
}

/**
 * Sign-in from a Discord /link URL never links by itself: the person sees which Discord account asked and
 * confirms here. A link URL someone else forwarded is refused by pressing Cancel or by ignoring it.
 */
type DiscordPhase = { discordUserId: string } | "loading" | "done" | "cancelled" | "expired" | "unavailable";

/** A failed pending check: 404 means no link is waiting any more; any other failure means the check could not run. */
export function discordPendingFailure(err: unknown): "expired" | "unavailable" {
  return err instanceof ApiError && err.status === 404 ? "expired" : "unavailable";
}

/** A failed confirm: 410 means the link is gone. Any other failure is shown under the buttons, where the person can try again. */
export function discordConfirmFailure(err: unknown): { expired: true } | { message: string } {
  return err instanceof ApiError && err.status === 410 ? { expired: true } : { message: "The account could not be linked. Try again." };
}

function ConfirmDiscordLink({ login }: { login: string | null }) {
  const [phase, setPhase] = useState<DiscordPhase>("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api.pendingDiscordLink().then(setPhase, (err: unknown) => setPhase(discordPendingFailure(err)));
  }, []);

  const confirm = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmDiscordLink();
      setPhase("done");
    } catch (err) {
      const failure = discordConfirmFailure(err);
      if ("expired" in failure) setPhase("expired");
      else setError(failure.message);
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    if (busy) return;
    setBusy(true);
    // A cancel that fails still leaves nothing linked, so the outcome is the same.
    api
      .cancelDiscordLink()
      .catch(() => undefined)
      .then(() => setPhase("cancelled"))
      .finally(() => setBusy(false));
  };

  return (
    <DiscordLinkNotice phase={phase} login={login} busy={busy} error={error} onConfirm={() => void confirm()} onCancel={cancel} />
  );
}

/**
 * The Discord banner for each phase. While a confirm or cancel request runs, both buttons are disabled. A confirm that
 * fails shows its error under the buttons, and focus moves to it. A finished phase is announced politely and takes focus.
 */
export function DiscordLinkNotice({
  phase,
  login,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  phase: DiscordPhase;
  login: string | null;
  busy: boolean;
  error: string | null;
  onConfirm(): void;
  onCancel(): void;
}) {
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  if (phase === "loading") return null;
  if (phase === "done") return <DiscordOutcome tone="ok">Discord account linked. Head back to Discord and you're set.</DiscordOutcome>;
  if (phase === "cancelled") return <DiscordOutcome tone="warn">Nothing was linked.</DiscordOutcome>;
  if (phase === "expired") return <DiscordOutcome tone="warn">That Discord link expired. Run /link again.</DiscordOutcome>;
  if (phase === "unavailable") return <DiscordOutcome tone="warn">Could not check the link. Reload to try again.</DiscordOutcome>;
  return (
    <div className="banner warn" role="alert">
      Discord user <code>{phase.discordUserId}</code> asked to act as your GitHub account{login ? ` (${login})` : ""}. Link it only if
      you ran /link yourself.{" "}
      <button type="button" disabled={busy} onClick={onConfirm}>
        Link my Discord account
      </button>{" "}
      <button type="button" disabled={busy} onClick={onCancel}>
        Cancel
      </button>
      {error && (
        <p ref={errorRef} tabIndex={-1} className="error">
          {error}
        </p>
      )}
    </div>
  );
}

/** A finished Discord outcome: announced politely, and focused when it appears so the focus does not fall to the body. */
function DiscordOutcome({ tone, children }: { tone: "ok" | "warn"; children: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, [children]);
  return (
    <div ref={ref} tabIndex={-1} role="status" aria-live="polite" className={`banner ${tone}`}>
      {children}
    </div>
  );
}

async function signOut() {
  try {
    await api.logout();
  } finally {
    clearRecent();
    location.href = "/";
  }
}

function titleFor(route: Route): string {
  switch (route.name) {
    case "home":
      return "open.project";
    case "owner":
      return `${route.owner} · open.project`;
    case "project":
      return `${route.owner} project #${route.number} · open.project`;
    case "repo":
      return `${route.owner}/${route.repo} · open.project`;
    case "issue":
      return `${route.owner}/${route.repo} issue #${route.number} · open.project`;
    case "pull":
      return `${route.owner}/${route.repo} pull request #${route.number} · open.project`;
    case "discussion":
      return `${route.owner}/${route.repo} discussion #${route.number} · open.project`;
    case "calendar":
      return "Calendar feed · open.project";
    case "settings":
      return "Your settings · open.project";
    default:
      return "open.project";
  }
}

/** The one-time values the server adds to the address after a sign-in or a link. Pure: it changes nothing. */
export function startupParams(search: string): { banner: string | null; signInError: string | null } {
  const params = new URLSearchParams(search);
  return { banner: params.get("linked"), signInError: params.get("error") };
}

/** Removes the one-time values from the address bar, keeping the hash route and any other query values. */
function clearStartupParams(): void {
  const url = new URL(location.href);
  if (!url.searchParams.has("linked") && !url.searchParams.has("error")) return;
  url.searchParams.delete("linked");
  url.searchParams.delete("error");
  history.replaceState(history.state, "", url.pathname + url.search + url.hash);
}

/** The known GitHub sign-in errors, each with its own sentence. */
const SIGN_IN_ERRORS = new Map<string, string>([["access_denied", "You declined the GitHub sign-in."]]);

/** The sentence for a sign-in that did not finish. The raw value from the address is never shown. */
export function signInErrorText(code: string): string {
  return SIGN_IN_ERRORS.get(code) ?? "GitHub sign-in did not finish. Try again.";
}

function Page({ route }: { route: Route }) {
  switch (route.name) {
    case "home":
      return <Home owner={null} />;
    case "owner":
      return <Home owner={route.owner} />;
    case "project":
      return <ProjectRoute route={route} />;
    case "repo":
      return (
        <>
          <ScopeStatus scope={{ kind: "repo", owner: route.owner, repo: route.repo }} owner={route.owner} />
          <RepoPage route={route} />
        </>
      );
    case "issue":
      return (
        <>
          <ScopeStatus scope={{ kind: "repo", owner: route.owner, repo: route.repo }} owner={route.owner} />
          <IssuePage route={route} />
        </>
      );
    case "pull":
      return (
        <>
          <ScopeStatus scope={{ kind: "repo", owner: route.owner, repo: route.repo }} owner={route.owner} />
          <PullPage route={route} />
        </>
      );
    case "discussion":
      return (
        <>
          <ScopeStatus scope={{ kind: "repo", owner: route.owner, repo: route.repo }} owner={route.owner} />
          <DiscussionPage route={route} />
        </>
      );
    case "calendar":
      return <CalendarPage />;
    case "settings":
      return <SettingsPage />;
    case "legacy-project":
      return <LegacyProject projectId={route.projectId} />;
    case "not-found":
      return <NotFound />;
  }
}

/**
 * A project route. ProjectPage resolves owner and number straight to the project (findProject, not the
 * first page of listProjects) and renders the one h1; the live status appears once the node id is known.
 * The status sits before the page in a fixed slot, so its arrival does not remount the page or its heading.
 */
function ProjectRoute({ route }: { route: Extract<Route, { name: "project" }> }) {
  const [projectId, setProjectId] = useState<string | null>(null);
  return (
    <>
      {projectId ? <ScopeStatus scope={{ kind: "project", projectId }} owner={route.owner} /> : null}
      <ProjectPage route={route} onResolved={setProjectId} />
    </>
  );
}

/** Redirects the legacy #/owner/PVT_... form to the numbered project route. */
function LegacyProject({ projectId }: { projectId: string }) {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setError(null);
    api.getProject(projectId).then(
      (project) => {
        if (!alive) return;
        // replace, so the back button does not return to the legacy URL and redirect again.
        location.replace(formatRoute({ name: "project", owner: project.owner, number: project.number, view: "board" }));
      },
      (err: Error) => {
        if (alive) setError(err.message);
      },
    );
    return () => {
      alive = false;
    };
  }, [projectId]);

  if (error) {
    return (
      <>
        <h1>Project not found</h1>
        <p className="error" role="alert">
          {error}
        </p>
      </>
    );
  }
  return <h1>Opening project…</h1>;
}

function NotFound() {
  return (
    <section>
      <h1>Page not found</h1>
      <p>
        That address does not match a page. <a href="#/">Go home</a>.
      </p>
    </section>
  );
}

const STATUS_LABEL: Record<LiveStatus, string> = {
  connecting: "Connecting",
  live: "Live",
  offline: "Offline",
  "not-installed": "Not installed",
};

/**
 * The live status for a project or repository. It reads Live only when the server reports installed
 * and the stream is open. Not-installed warnings show on every project and repository page.
 */
function ScopeStatus({ scope, owner }: { scope: LiveScope; owner: string }) {
  const { status } = useLiveInvalidation(scope, noop);
  return (
    <div className="scope-status">
      <span className={`live-chip ${status}`} role="status">
        <span className="dot-mark" aria-hidden="true" />
        {STATUS_LABEL[status]}
      </span>
      {status === "not-installed" && (
        <p className="banner warn">
          open.project isn't installed on <b>{owner}</b>. Pages still work, but nothing updates live until it is.
        </p>
      )}
    </div>
  );
}

function noop() {}

class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(error: unknown, info: ErrorInfo) {
    // Logged for the developer only. The screen shows a fixed message, never the error text.
    console.error("page failed to render", error, info.componentStack);
  }

  override render() {
    if (this.state.failed) {
      return (
        <section className="page-error">
          <h1>This page could not load</h1>
          <p>Use the navigation above to go somewhere else, or reload the page.</p>
        </section>
      );
    }
    return this.props.children;
  }
}
