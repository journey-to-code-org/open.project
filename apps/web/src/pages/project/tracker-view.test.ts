import { shortDate } from "../../dates";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  TrackerLinks,
  accountStatus,
  kindLabel,
  providerLabel,
  repositoryLabel,
  safeExternalUrl,
  syncNote,
  trackerAccountRows,
} from "./TrackerLinks";

describe("TrackerLinks heading", () => {
  it("can take focus, so focus moves to it after a removal rather than falling to the body", () => {
    const out = renderToStaticMarkup(createElement(TrackerLinks, { owner: "acme", number: 3 }));
    expect(out).toContain('<h2 id="pj-tracker-links" tabindex="-1">Linked tickets</h2>');
  });
});

describe("syncNote", () => {
  it("says the tracker is synced too when the route asked for status sync", () => {
    expect(syncNote({ syncStatus: true })).toBe("Status follows GitHub and the tracker");
  });

  it("says only GitHub drives status when the route did not ask for status sync", () => {
    expect(syncNote({ syncStatus: false })).toBe("Status follows GitHub");
  });
});

describe("kindLabel", () => {
  it("names each GitHub item kind", () => {
    expect(kindLabel("draft")).toBe("Draft");
    expect(kindLabel("issue")).toBe("Issue");
    expect(kindLabel("discussion")).toBe("Discussion");
  });
});

describe("providerLabel", () => {
  it("names Jira and Linear as people write them", () => {
    expect(providerLabel("jira")).toBe("Jira");
    expect(providerLabel("linear")).toBe("Linear");
  });

  it("names the generic bridge 'Other tool', since it can stand for any tool", () => {
    expect(providerLabel("bridge")).toBe("Other tool");
  });
});

describe("repositoryLabel", () => {
  it("shows the repository of an issue or pull request", () => {
    expect(repositoryLabel({ repository: "acme/app" })).toBe("acme/app");
  });

  it("says a draft belongs to the project when it has no repository", () => {
    expect(repositoryLabel({ repository: null })).toBe("Project draft");
  });
});

describe("safeExternalUrl", () => {
  it("keeps a web address as the link target", () => {
    expect(safeExternalUrl("https://example.atlassian.net/browse/OPS-4")).toBe("https://example.atlassian.net/browse/OPS-4");
    expect(safeExternalUrl("http://tracker.internal/browse/OPS-4")).toBe("http://tracker.internal/browse/OPS-4");
  });

  it("refuses a script address, so the key is shown as text", () => {
    expect(safeExternalUrl("javascript:alert(1)")).toBeNull();
    expect(safeExternalUrl("data:text/html,<b>x</b>")).toBeNull();
  });

  it("refuses text that is not an address", () => {
    expect(safeExternalUrl("not a url")).toBeNull();
    expect(safeExternalUrl("")).toBeNull();
  });
});

describe("trackerAccountRows", () => {
  it("leaves out a tracker that is neither set up on the server nor linked", () => {
    expect(trackerAccountRows(["jira"], [])).toEqual([{ provider: "jira", configured: true, linkedAt: null }]);
    expect(trackerAccountRows([], [])).toEqual([]);
  });

  it("keeps a linked tracker that the server no longer sets up, so it can still be unlinked", () => {
    expect(trackerAccountRows([], [{ provider: "linear", linkedAt: 1700000000000 }])).toEqual([
      { provider: "linear", configured: false, linkedAt: 1700000000000 },
    ]);
  });

  it("lists Jira before Linear, and the other tool last, whatever order the server answers in", () => {
    const rows = trackerAccountRows(
      ["bridge", "linear", "jira"],
      [{ provider: "bridge", linkedAt: 3 }, { provider: "linear", linkedAt: 2 }, { provider: "jira", linkedAt: 1 }],
    );
    expect(rows.map((row) => row.provider)).toEqual(["jira", "linear", "bridge"]);
  });

  it("keeps the other tool's row when it is set up or linked, and leaves it out when it is neither", () => {
    expect(trackerAccountRows(["bridge"], [])).toEqual([{ provider: "bridge", configured: true, linkedAt: null }]);
    expect(trackerAccountRows([], [{ provider: "bridge", linkedAt: 5 }])).toEqual([{ provider: "bridge", configured: false, linkedAt: 5 }]);
    expect(trackerAccountRows(["jira"], [])).toEqual([{ provider: "jira", configured: true, linkedAt: null }]);
  });
});

describe("accountStatus", () => {
  it("says a tracker is not set up here, whether or not this person linked it", () => {
    expect(accountStatus({ provider: "jira", configured: false, linkedAt: null })).toBe("Not set up on this server.");
    expect(accountStatus({ provider: "jira", configured: false, linkedAt: 1700000000000 })).toBe("Not set up on this server.");
  });

  it("tells a configured tracker that is not linked how to link it", () => {
    expect(accountStatus({ provider: "linear", configured: true, linkedAt: null })).toBe(
      "Not linked yet. Create a ticket in Linear and follow the link in its comment.",
    );
  });

  it("shows the date a configured tracker was linked", () => {
    const linkedAt = 1700000000000;
    expect(accountStatus({ provider: "jira", configured: true, linkedAt })).toBe(`Linked ${shortDate(linkedAt)}.`);
  });
});
