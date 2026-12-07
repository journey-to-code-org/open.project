import { useEffect, useId, useState } from "react";
import * as api from "../../api";
import type { SetupStatus } from "../../api/setup";
import { formatRoute } from "../../router";
import ProgressRing from "../../zubra/progress-ring.zb";
import { setupSteps, type SetupStep } from "./setup-steps";

/** Moves focus to a panel further down the page (its heading), and scrolls to it. */
function focusPanel(id: string) {
  const panel = document.getElementById(id);
  const heading = panel?.matches("h2") ? panel : panel?.querySelector<HTMLElement>("h2");
  const target = (heading ?? panel) as HTMLElement | null;
  if (!target) return;
  if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1");
  target.scrollIntoView?.({ behavior: "smooth", block: "start" });
  target.focus();
}

/**
 * The first-run checklist (Your settings): the GitHub App on your accounts, the installed app, notifications, and
 * linking the chat and tracker accounts this server supports. Each step says what's done and where to do the rest.
 */
export function GetSetUp({ standalone = typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches }: { standalone?: boolean }) {
  const headingId = useId();
  const [status, setStatus] = useState<SetupStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.setupStatus().then(
      (s) => alive && setStatus(s),
      (err: Error) => alive && setError(err.message),
    );
    return () => {
      alive = false;
    };
  }, []);

  const steps = status ? setupSteps(status, standalone) : [];
  const done = steps.filter((s) => s.done).length;

  return (
    <section className="pj-panel setup" aria-labelledby={headingId}>
      <div className="setup-head">
        <div>
          <h2 id={headingId}>Get set up</h2>
          <p className="muted">{status ? (done === steps.length ? "All set." : `${done} of ${steps.length} done.`) : error ? "" : "Checking…"}</p>
        </div>
        {status && (
          <ProgressRing className="setup-ring" value={done} max={steps.length} label="Setup" aria-hidden="true">
            <span>
              {done}/{steps.length}
            </span>
          </ProgressRing>
        )}
      </div>
      {error && <p className="error">{error}</p>}
      {status && (
        <ol className="setup-steps">
          {steps.map((step) => (
            <Step key={step.id} step={step} />
          ))}
        </ol>
      )}
      {status && status.accounts.some((a) => a.installed) && (
        <p className="small">
          Your projects:{" "}
          {status.accounts
            .filter((a) => a.installed)
            .map((a, i) => (
              <span key={a.login}>
                {i > 0 && ", "}
                <a href={formatRoute({ name: "owner", owner: a.login })}>{a.login}</a>
              </span>
            ))}
        </p>
      )}
    </section>
  );
}

function Step({ step }: { step: SetupStep }) {
  return (
    <li className={`setup-step${step.done ? " done" : ""}`}>
      <span className="setup-mark" aria-hidden="true">
        {step.done ? "✓" : ""}
      </span>
      <div>
        <h3>
          {step.title}
          <span className="sr-only">{step.done ? " (done)" : " (to do)"}</span>
        </h3>
        <p className="muted small">{step.detail}</p>
      </div>
      {step.action &&
        (step.action.kind === "link" ? (
          <a className={`button${step.done ? "" : " primary"}`} href={step.action.href} {...(step.action.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}>
            {step.action.label}
          </a>
        ) : (
          <button type="button" className="button" onClick={() => focusPanel((step.action as { target: string }).target)}>
            {step.action.label}
          </button>
        ))}
    </li>
  );
}
