import type { CSSProperties } from "react";
import "./sign-in.css";

/** The places that read and write the same GitHub items, around GitHub in the diagram. */
const SURFACES = ["Web app", "Discord", "Slack", "Teams", "Jira", "Linear"] as const;

const FEATURES: { title: string; body: string }[] = [
  {
    title: "GitHub is the record",
    body: "Boards are GitHub Projects, ideas are Discussions, work is issues and pull requests. Nothing is copied into a second database to drift.",
  },
  {
    title: "Work where your team already is",
    body: "Vote in polls, move cards, add drafts and review pull requests from the web app, Discord, Slack or Teams. Every change lands on GitHub as the person who made it.",
  },
  {
    title: "From idea to shipped",
    body: "Turn a discussion into an issue with its history linked, plan sprints on iterations, and follow a pull request through checks and review to the release.",
  },
];

/**
 * The page a signed-out visitor sees: what open.project is, and the sign-in. `error` is the sentence for a sign-in
 * that did not finish (App's signInErrorText), never the raw value from the address.
 */
export function SignIn({ error }: { error: string | null }) {
  return (
    <main className="signin">
      <section className="signin-hero" aria-labelledby="signin-title">
        <div className="signin-copy">
          <p className="signin-kicker">GitHub-first project management</p>
          <h1 id="signin-title">One source of truth for every place your team works.</h1>
          <p className="signin-lede">
            open.project plans your GitHub Projects, Discussions, issues and pull requests from one place, and keeps Discord, Slack, Teams, Jira and
            Linear in step with them. Every change reads and writes GitHub as you.
          </p>
          {error && (
            <p className="banner warn" role="alert">
              {error}
            </p>
          )}
          <p className="signin-actions">
            <a className="button primary signin-cta" href="/auth/github/login">
              Sign in with GitHub
            </a>
            <span className="muted small">You only see what your GitHub account can see.</span>
          </p>
        </div>
        <figure className="signin-hub" aria-label="GitHub in the middle, with the web app, Discord, Slack, Teams, Jira and Linear around it">
          <div className="signin-hub-center" aria-hidden="true">
            GitHub
          </div>
          <ul className="signin-hub-ring" aria-hidden="true">
            {SURFACES.map((name, i) => (
              <li key={name} style={{ "--i": i, "--n": SURFACES.length } as CSSProperties}>
                {name}
              </li>
            ))}
          </ul>
        </figure>
      </section>
      <ul className="signin-features">
        {FEATURES.map((f) => (
          <li key={f.title}>
            <h2>{f.title}</h2>
            <p>{f.body}</p>
          </li>
        ))}
      </ul>
    </main>
  );
}
