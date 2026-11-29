import { useEffect, useRef, useState } from "react";
import * as api from "../api";
import { ApiError } from "../api/client";
import type { TrackerPendingKind, TrackerProviderName } from "../api/tracker";

/** The button's name for the tracker: "Link my Jira account", "Link my other tool account". */
const PROVIDER_NAME: Record<TrackerProviderName, string> = { jira: "Jira", linear: "Linear", bridge: "other tool" };
/** Where the person who asked is, read as the sentence's subject: "<name> on Jira asked", "<name> in another tool asked". */
const PROVIDER_PLACE: Record<TrackerProviderName, string> = { jira: "on Jira", linear: "on Linear", bridge: "in another tool" };

const EXPIRED = "That tracker link expired. Create the ticket again to get a new one.";
const UNAVAILABLE = "Could not check the tracker link. Try again.";

/** The tracker account waiting in this browser, and how it was proven (`identity`: a tracker sign-in; `code`: a bridge code). */
export interface Pending {
  provider: TrackerProviderName;
  displayName: string;
  kind: TrackerPendingKind;
}

export type Phase =
  | { state: "loading" }
  | { state: "waiting"; pending: Pending }
  | { state: "linked"; provider: TrackerProviderName; requeued: number }
  | { state: "cancelled" }
  | { state: "expired" }
  | { state: "unavailable" };

/**
 * The question for a waiting account. A tracker sign-in names the account the person just used. A bridge code names
 * the tool's user, so the person must recognise the ticket before linking. This is the documented limitation of the
 * bridge: its code sits in a ticket comment, which the tool's readers can see.
 */
export function waitingText(pending: Pending, login: string | null): string {
  const who = login ? ` (${login})` : "";
  if (pending.kind === "identity") {
    const name = PROVIDER_NAME[pending.provider];
    return `You signed in to ${name} as ${pending.displayName}. Link that account to your GitHub account${who}?`;
  }
  return `${pending.displayName} ${PROVIDER_PLACE[pending.provider]} asked to act as your GitHub account${who}. Link it only if you created that ticket yourself.`;
}

/**
 * The line after a successful link. Bridge tickets are not stored, so the tool has to send them again; a tracker
 * reports how many tickets it is creating again on GitHub.
 */
export function linkedText(linked: { provider: TrackerProviderName; requeued: number }): string {
  if (linked.provider === "bridge") return "Account linked. Send tickets created before linking again from the tool.";
  if (linked.requeued > 0) return "Account linked. Tickets you created before now are being created on GitHub.";
  return "Account linked.";
}

/**
 * What a failed confirm leads to: the link is gone (410, or 404), or a message for under the buttons. A 409 means
 * another GitHub account already holds this tracker account; the owner must unlink it first.
 */
export function confirmFailure(err: unknown): { expired: true } | { message: string } {
  const status = err instanceof ApiError ? err.status : 0;
  if (status === 410 || status === 404) return { expired: true };
  if (status === 409) return { message: "That tracker account is already linked to another GitHub account." };
  return { message: "The account could not be linked. Try again." };
}

/** A failed pending check. 404 means no account is waiting any more; any other failure is not an expiry. */
export function pendingFailure(err: unknown): Phase {
  return err instanceof ApiError && err.status === 404 ? { state: "expired" } : { state: "unavailable" };
}

/**
 * The phase after Try again checks for the waiting account again. A found account is waiting. A failed check maps the
 * way the first check does (pendingFailure): a 404 means nothing is waiting any more, so the link is expired. Any
 * other failure leaves the check unavailable, so the person can press Try again once more.
 */
export function retryPhase(pending: Pending | null, failure?: unknown): Phase {
  return pending ? { state: "waiting", pending } : pendingFailure(failure);
}

/** Checks for the waiting account again, and maps the result, a failure included, to the phase Try again shows. */
export async function checkAgain(check: () => Promise<Pending>): Promise<Phase> {
  try {
    return retryPhase(await check());
  } catch (err: unknown) {
    return retryPhase(null, err);
  }
}

/** The announced line for a finished phase. The loading and waiting phases have none. */
export function outcomeText(phase: Phase): string | null {
  switch (phase.state) {
    case "linked":
      return linkedText(phase);
    case "cancelled":
      return "Nothing was linked.";
    case "expired":
      return EXPIRED;
    case "unavailable":
      return UNAVAILABLE;
    default:
      return null;
  }
}

/**
 * Shown after a tracker ticket's comment brings the person here. As with the Discord banner, nothing is linked until
 * the person presses the button, and the banner names the tracker account, so a link someone else forwarded is
 * refused by pressing Cancel or ignoring it.
 */
export function ConfirmTrackerLink({ login }: { login: string | null }) {
  const [phase, setPhase] = useState<Phase>({ state: "loading" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.trackerPending().then((pending) => setPhase({ state: "waiting", pending }), (err: unknown) => setPhase(pendingFailure(err)));
  }, []);

  const link = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const linked = await api.confirmTrackerLink();
      setPhase({ state: "linked", provider: linked.provider, requeued: linked.requeued });
    } catch (err) {
      const failure = confirmFailure(err);
      if ("expired" in failure) setPhase({ state: "expired" });
      else setError(failure.message);
    } finally {
      setBusy(false);
    }
  };

  const cancel = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    // Nothing is linked unless confirm ran, so the outcome is the same when the cancel request fails.
    await api.cancelTrackerLink().catch(() => undefined);
    setPhase({ state: "cancelled" });
    setBusy(false);
  };

  const retry = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setPhase(await checkAgain(api.trackerPending));
    setBusy(false);
  };

  return (
    <TrackerLinkNotice
      phase={phase}
      login={login}
      busy={busy}
      error={error}
      onLink={() => void link()}
      onCancel={() => void cancel()}
      onRetry={() => void retry()}
    />
  );
}

export interface TrackerLinkNoticeProps {
  phase: Phase;
  login: string | null;
  busy: boolean;
  error: string | null;
  onLink(): void;
  onCancel(): void;
  onRetry(): void;
}

/**
 * The banner for each phase. The waiting account is an alert. A finished phase is announced politely and takes
 * focus, so the outcome is heard and the focus does not fall to the body. An error from a failed link takes focus
 * too. After Try again finds the account, focus moves to the waiting banner, since the button that had it is gone.
 */
export function TrackerLinkNotice({ phase, login, busy, error, onLink, onCancel, onRetry }: TrackerLinkNoticeProps) {
  const outcomeRef = useRef<HTMLDivElement>(null);
  const waitingRef = useRef<HTMLDivElement>(null);
  const errorRef = useRef<HTMLParagraphElement>(null);
  const lastState = useRef<Phase["state"] | null>(null);

  useEffect(() => {
    const before = lastState.current;
    lastState.current = phase.state;
    if (outcomeText(phase) !== null) outcomeRef.current?.focus();
    if (phase.state === "waiting" && before === "unavailable") waitingRef.current?.focus();
  }, [phase]);

  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);

  if (phase.state === "loading") return null;

  if (phase.state === "waiting") {
    return (
      <div ref={waitingRef} tabIndex={-1} className="banner warn" role="alert">
        {waitingText(phase.pending, login)}{" "}
        <button type="button" disabled={busy} onClick={onLink}>
          Link my {PROVIDER_NAME[phase.pending.provider]} account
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

  if (phase.state === "unavailable") {
    return (
      <div className="banner warn">
        <div ref={outcomeRef} tabIndex={-1} role="status" aria-live="polite">
          {outcomeText(phase)}
        </div>
        <button type="button" disabled={busy} onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }

  return (
    <div
      ref={outcomeRef}
      tabIndex={-1}
      role="status"
      aria-live="polite"
      className={`banner ${phase.state === "linked" ? "ok" : "warn"}`}
    >
      {outcomeText(phase)}
    </div>
  );
}
