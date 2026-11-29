import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError } from "../api/client";
import {
  checkAgain,
  confirmFailure,
  linkedText,
  outcomeText,
  pendingFailure,
  retryPhase,
  TrackerLinkNotice,
  waitingText,
  type Pending,
  type Phase,
  type TrackerLinkNoticeProps,
} from "./ConfirmTrackerLink";

const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

const identity: Pending = { provider: "jira", displayName: "Ada", kind: "identity" };
const code: Pending = { provider: "bridge", displayName: "Grace", kind: "code" };

function notice(overrides: Partial<TrackerLinkNoticeProps>): string {
  const props: TrackerLinkNoticeProps = {
    phase: { state: "loading" },
    login: "octo",
    busy: false,
    error: null,
    onLink: () => undefined,
    onCancel: () => undefined,
    onRetry: () => undefined,
    ...overrides,
  };
  return renderToStaticMarkup(createElement(TrackerLinkNotice, props));
}

describe("waitingText", () => {
  it("says the person signed in to the tracker, and asks to link that account", () => {
    expect(waitingText(identity, "octo")).toBe("You signed in to Jira as Ada. Link that account to your GitHub account (octo)?");
  });

  it("omits the login when there is none", () => {
    expect(waitingText({ provider: "linear", displayName: "Ada", kind: "identity" }, null)).toBe(
      "You signed in to Linear as Ada. Link that account to your GitHub account?",
    );
  });

  it("asks about a bridge code in the other tool's words, and says to link only a ticket the person made", () => {
    expect(waitingText(code, "octo")).toBe(
      "Grace in another tool asked to act as your GitHub account (octo). Link it only if you created that ticket yourself.",
    );
  });
});

describe("linkedText", () => {
  it("says tickets created before are being created on GitHub when some were re-queued", () => {
    expect(linkedText({ provider: "jira", requeued: 2 })).toBe("Account linked. Tickets you created before now are being created on GitHub.");
  });

  it("says only that the account is linked when nothing was re-queued", () => {
    expect(linkedText({ provider: "linear", requeued: 0 })).toBe("Account linked.");
  });

  it("asks a bridge person to send earlier tickets again from the tool", () => {
    expect(linkedText({ provider: "bridge", requeued: 3 })).toBe("Account linked. Send tickets created before linking again from the tool.");
  });
});

describe("confirmFailure", () => {
  it("treats 410 and 404 as an expired link", () => {
    expect(confirmFailure(new ApiError(410, "gone"))).toEqual({ expired: true });
    expect(confirmFailure(new ApiError(404, "missing"))).toEqual({ expired: true });
  });

  it("says another GitHub account holds the tracker account on 409", () => {
    expect(confirmFailure(new ApiError(409, "taken"))).toEqual({
      message: "That tracker account is already linked to another GitHub account.",
    });
  });

  it("offers a retry for any other failure", () => {
    expect(confirmFailure(new ApiError(500, "boom"))).toEqual({ message: "The account could not be linked. Try again." });
    expect(confirmFailure(new TypeError("network"))).toEqual({ message: "The account could not be linked. Try again." });
  });
});

describe("pendingFailure", () => {
  it("reads 404 as expired, and any other failure as a check that could not run", () => {
    expect(pendingFailure(new ApiError(404, "none waiting"))).toEqual({ state: "expired" });
    expect(pendingFailure(new ApiError(500, "boom"))).toEqual({ state: "unavailable" });
    expect(pendingFailure(new TypeError("offline"))).toEqual({ state: "unavailable" });
  });
});

describe("retryPhase", () => {
  it("moves to the waiting account when the check finds it again", () => {
    expect(retryPhase(identity)).toEqual({ state: "waiting", pending: identity });
  });

  it("moves back to unavailable when the check fails again", () => {
    expect(retryPhase(null)).toEqual({ state: "unavailable" });
  });

  it("reads a 404 on the retry as expired, the same as the first check does", () => {
    expect(retryPhase(null, new ApiError(404, "none waiting"))).toEqual({ state: "expired" });
  });

  it("keeps the check unavailable on any other failure, so Try again stays available", () => {
    expect(retryPhase(null, new ApiError(500, "boom"))).toEqual({ state: "unavailable" });
    expect(retryPhase(null, new TypeError("offline"))).toEqual({ state: "unavailable" });
  });
});

describe("checkAgain", () => {
  it("moves to the waiting account when the check finds it", async () => {
    expect(await checkAgain(async () => identity)).toEqual({ state: "waiting", pending: identity });
  });

  it("passes a 404 from the check through as expired", async () => {
    expect(await checkAgain(() => Promise.reject(new ApiError(404, "none waiting")))).toEqual({ state: "expired" });
  });

  it("passes any other failure from the check through as unavailable", async () => {
    expect(await checkAgain(() => Promise.reject(new ApiError(500, "boom")))).toEqual({ state: "unavailable" });
  });
});

describe("outcomeText", () => {
  it("has a line for each finished phase, and none while loading or waiting", () => {
    const expectations: [Phase, string | null][] = [
      [{ state: "cancelled" }, "Nothing was linked."],
      [{ state: "expired" }, "That tracker link expired. Create the ticket again to get a new one."],
      [{ state: "unavailable" }, "Could not check the tracker link. Try again."],
      [{ state: "loading" }, null],
      [{ state: "waiting", pending: identity }, null],
    ];
    for (const [phase, text] of expectations) expect(outcomeText(phase)).toBe(text);
  });
});

describe("TrackerLinkNotice", () => {
  it("shows the waiting account as an alert, with both buttons enabled", () => {
    const out = notice({ phase: { state: "waiting", pending: identity } });
    expect(out).toContain('role="alert"');
    expect(out).toContain("Link my Jira account");
    expect(count(out, "disabled")).toBe(0);
  });

  it("disables both buttons while a request runs", () => {
    const out = notice({ phase: { state: "waiting", pending: identity }, busy: true });
    expect(count(out, 'disabled=""')).toBe(2);
  });

  it("names the other tool on the button for a bridge code", () => {
    expect(notice({ phase: { state: "waiting", pending: code } })).toContain("Link my other tool account");
  });

  it("announces a finished outcome politely, and makes it focusable", () => {
    const out = notice({ phase: { state: "linked", provider: "bridge", requeued: 0 } });
    expect(out).toContain('role="status"');
    expect(out).toContain('aria-live="polite"');
    expect(out).toContain('tabindex="-1"');
    expect(out).toContain("Account linked. Send tickets created before linking again from the tool.");
  });

  it("shows the cancelled outcome without buttons", () => {
    const out = notice({ phase: { state: "cancelled" } });
    expect(out).toContain("Nothing was linked.");
    expect(out).not.toContain("<button");
  });

  it("renders nothing while loading", () => {
    expect(notice({ phase: { state: "loading" } })).toBe("");
  });

  it("offers Try again while the check is unavailable, and disables it while a retry runs", () => {
    const out = notice({ phase: { state: "unavailable" } });
    expect(out).toContain("Could not check the tracker link. Try again.");
    expect(out).toContain(">Try again</button>");
    expect(count(notice({ phase: { state: "unavailable" }, busy: true }), 'disabled=""')).toBe(1);
  });

  it("makes the error of a failed link focusable, so it can take focus", () => {
    const out = notice({ phase: { state: "waiting", pending: identity }, error: "The account could not be linked. Try again." });
    expect(out).toMatch(/<p[^>]*tabindex="-1"[^>]*>The account could not be linked\. Try again\.<\/p>/);
  });
});
