import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ApiError } from "./api/client";
import { discordConfirmFailure, discordPendingFailure, DiscordLinkNotice, signInErrorText, startupParams } from "./App";

const GENERIC = "GitHub sign-in did not finish. Try again.";

describe("startupParams", () => {
  it("reads the one-time banner and sign-in error from the query", () => {
    expect(startupParams("?linked=confirm&error=access_denied")).toEqual({ banner: "confirm", signInError: "access_denied" });
  });

  it("finds nothing in an address with no query", () => {
    expect(startupParams("")).toEqual({ banner: null, signInError: null });
  });
});

describe("signInErrorText", () => {
  it("says the person declined the sign-in for access_denied", () => {
    expect(signInErrorText("access_denied")).toBe("You declined the GitHub sign-in.");
  });

  it("gives the generic sentence for any other value, and never echoes the value", () => {
    expect(signInErrorText("redirect_uri_mismatch")).toBe(GENERIC);
    expect(signInErrorText("<img src=x onerror=alert(1)>")).toBe(GENERIC);
  });

  it("does not read object property names as known errors", () => {
    expect(signInErrorText("constructor")).toBe(GENERIC);
  });
});

describe("discordPendingFailure", () => {
  it("reads 404 as expired, and any other failure as a check that could not run", () => {
    expect(discordPendingFailure(new ApiError(404, "none waiting"))).toBe("expired");
    expect(discordPendingFailure(new ApiError(500, "boom"))).toBe("unavailable");
    expect(discordPendingFailure(new TypeError("offline"))).toBe("unavailable");
  });
});

describe("discordConfirmFailure", () => {
  it("reads only 410 as an expired link", () => {
    expect(discordConfirmFailure(new ApiError(410, "gone"))).toEqual({ expired: true });
  });

  it("offers a retry for any other failure, 404 included", () => {
    const retry = { message: "The account could not be linked. Try again." };
    expect(discordConfirmFailure(new ApiError(404, "missing"))).toEqual(retry);
    expect(discordConfirmFailure(new ApiError(500, "boom"))).toEqual(retry);
    expect(discordConfirmFailure(new TypeError("network"))).toEqual(retry);
  });
});

describe("DiscordLinkNotice", () => {
  const props = { login: "octo", phase: { discordUserId: "42" }, error: null, onConfirm: () => undefined, onCancel: () => undefined };

  it("disables both buttons while a confirm or cancel request runs", () => {
    const out = renderToStaticMarkup(createElement(DiscordLinkNotice, { ...props, busy: true }));
    expect(out.split('disabled=""').length - 1).toBe(2);
  });

  it("leaves both buttons enabled when nothing is running", () => {
    const out = renderToStaticMarkup(createElement(DiscordLinkNotice, { ...props, busy: false }));
    expect(out).not.toContain("disabled");
    expect(out).toContain("Link my Discord account");
  });
});
