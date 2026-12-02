import { describe, expect, it } from "vitest";
import type { CalendarFeedView } from "../../api/calendar";
import { formatRoute, parseRoute } from "../../router";
import {
  BOARD_MESSAGE,
  FEED_LIMIT_MESSAGE,
  LABEL_TEXT_MESSAGE,
  REPO_MESSAGE,
  SOURCES_MESSAGE,
  countOf,
  createdText,
  draftOf,
  errorMessages,
  feedErrors,
  feedInput,
  feedLimitMessage,
  isBoardRef,
  isRepoRef,
  parseSourceLines,
  sourcesText,
} from "./CalendarPage";

const FEED: CalendarFeedView = {
  id: "CF_1",
  label: "Work",
  repos: ["acme/app", "acme/api"],
  boards: ["acme/3"],
  createdAt: "2026-11-01T10:00:00.000Z",
  updatedAt: "2026-11-01T10:00:00.000Z",
};

describe("parseSourceLines", () => {
  it("trims each line, drops blank lines and keeps the order typed", () => {
    expect(parseSourceLines("  acme/web \n\n acme/api\t\n   \nacme/zeta")).toEqual(["acme/web", "acme/api", "acme/zeta"]);
  });

  it("removes repeats and keeps the first place each reference was typed in", () => {
    expect(parseSourceLines("acme/web\nacme/api\nacme/web\nacme/api\nacme/zeta")).toEqual(["acme/web", "acme/api", "acme/zeta"]);
  });

  it("reads Windows, old Mac and Unix line endings alike", () => {
    expect(parseSourceLines("acme/a\r\nacme/b\racme/c\nacme/d")).toEqual(["acme/a", "acme/b", "acme/c", "acme/d"]);
  });

  it("returns nothing for an empty or blank text", () => {
    expect(parseSourceLines("")).toEqual([]);
    expect(parseSourceLines(" \n \n")).toEqual([]);
  });
});

describe("isRepoRef and isBoardRef", () => {
  // The server's shapes: owner and name are letters, digits, "_", "." and "-", and "." and ".." are not names.
  it.each([["acme/app"], ["journey-to-code-org/open.project"], ["a/b_c.d-e"], ["-acme/app"], ["acme/..."]])(
    "accepts the repository reference %s",
    (ref) => {
      expect(isRepoRef(ref)).toBe(true);
    },
  );

  it("has no length limit on an owner or a repository name", () => {
    expect(isRepoRef("acme/" + "x".repeat(200))).toBe(true);
    expect(isRepoRef("x".repeat(200) + "/app")).toBe(true);
  });

  it.each([["acme"], ["acme/app/extra"], ["/app"], ["acme/"], ["acme/."], ["acme/.."], ["./app"], ["../app"], ["acme/ap p"], ["acme/app?x"]])(
    "refuses the repository reference %s",
    (ref) => {
      expect(isRepoRef(ref)).toBe(false);
    },
  );

  it.each([["acme/3"], ["acme/12"], ["acme/2147483647"], ["acme/2147483648"], ["acme/9007199254740991"], ["-acme/3"]])(
    "accepts the board reference %s",
    (ref) => {
      expect(isBoardRef(ref)).toBe(true);
    },
  );

  it.each([
    ["acme"],
    ["acme/0"],
    ["acme/03"],
    ["acme/x"],
    ["acme/9007199254740992"],
    ["acme/1/2"],
    ["acme/-1"],
    ["acme/1.5"],
    ["acme/"],
    ["./3"],
    ["../3"],
  ])("refuses the board reference %s", (ref) => {
    expect(isBoardRef(ref)).toBe(false);
  });
});

describe("feedErrors", () => {
  it("passes a draft with a label and one valid repository", () => {
    expect(feedErrors({ label: "Work", repos: "acme/app", boards: "" })).toEqual({});
  });

  it("passes a draft with only a board", () => {
    expect(feedErrors({ label: "Work", repos: "", boards: "acme/3" })).toEqual({});
  });

  it("requires a label, and a label is trimmed before the check", () => {
    expect(feedErrors({ label: "   ", repos: "acme/app", boards: "" })).toEqual({ label: "Enter a label" });
  });

  it("refuses a label longer than 80 characters, counted after trimming", () => {
    expect(feedErrors({ label: "x".repeat(81), repos: "acme/app", boards: "" })).toEqual({
      label: "Use at most 80 characters for the label",
    });
    expect(feedErrors({ label: `  ${"x".repeat(80)}  `, repos: "acme/app", boards: "" })).toEqual({});
  });

  it("refuses a label with a control character, since a label is plain text on one line", () => {
    expect(feedErrors({ label: "Work\nHome", repos: "acme/app", boards: "" })).toEqual({ label: LABEL_TEXT_MESSAGE });
    expect(feedErrors({ label: "Work\u0007", repos: "acme/app", boards: "" })).toEqual({ label: LABEL_TEXT_MESSAGE });
    expect(feedErrors({ label: "Work\u007f", repos: "acme/app", boards: "" })).toEqual({ label: LABEL_TEXT_MESSAGE });
    expect(LABEL_TEXT_MESSAGE).toBe("The label must be plain text on one line");
  });

  it("counts the label in characters, not UTF-16 code units: 80 emoji are accepted and 81 are refused", () => {
    const emoji = "\u{1F600}";
    expect(feedErrors({ label: emoji.repeat(80), repos: "acme/app", boards: "" })).toEqual({});
    expect(feedErrors({ label: emoji.repeat(81), repos: "acme/app", boards: "" })).toEqual({
      label: "Use at most 80 characters for the label",
    });
  });

  it("asks for at least one repository or board", () => {
    expect(feedErrors({ label: "Work", repos: "\n  \n", boards: "" })).toEqual({ sources: SOURCES_MESSAGE });
  });

  it("names the repository message for a malformed repository line, and the board message for a malformed board line", () => {
    expect(feedErrors({ label: "Work", repos: "acme", boards: "" })).toEqual({ repos: REPO_MESSAGE });
    expect(feedErrors({ label: "Work", repos: "", boards: "acme/x" })).toEqual({ boards: BOARD_MESSAGE });
  });

  it("refuses more than 20 repositories, and more than 20 boards", () => {
    const repos = Array.from({ length: 21 }, (_, i) => `acme/r${i}`).join("\n");
    const boards = Array.from({ length: 21 }, (_, i) => `acme/${i + 1}`).join("\n");
    expect(feedErrors({ label: "Work", repos, boards: "" })).toEqual({ repos: "Use at most 20 repositories" });
    expect(feedErrors({ label: "Work", repos: "", boards })).toEqual({ boards: "Use at most 20 boards" });
  });

  it("does not count repeats towards the limit", () => {
    const repos = Array.from({ length: 30 }, () => "acme/app").join("\n");
    expect(feedErrors({ label: "Work", repos, boards: "" })).toEqual({});
  });
});

describe("errorMessages", () => {
  it("lists the messages in form order: label, sources, repositories, boards", () => {
    expect(
      errorMessages({ boards: BOARD_MESSAGE, repos: REPO_MESSAGE, sources: SOURCES_MESSAGE, label: "Enter a label" }),
    ).toEqual(["Enter a label", SOURCES_MESSAGE, REPO_MESSAGE, BOARD_MESSAGE]);
  });

  it("is empty when there are no errors", () => {
    expect(errorMessages({})).toEqual([]);
  });
});

describe("feed limit and the request body", () => {
  it("refuses a new feed once the person has the most allowed", () => {
    expect(feedLimitMessage(9)).toBeNull();
    expect(feedLimitMessage(10)).toBe(FEED_LIMIT_MESSAGE);
    expect(FEED_LIMIT_MESSAGE).toBe("You can have at most 10 calendar feeds");
  });

  it("sends the trimmed label and the references in the order typed, without repeats", () => {
    expect(feedInput({ label: "  Work  ", repos: "acme/web\nacme/api\nacme/web", boards: " acme/3 " })).toEqual({
      label: "Work",
      repos: ["acme/web", "acme/api"],
      boards: ["acme/3"],
    });
  });

  it("prefills the edit form with the feed's values, one reference per line", () => {
    const draft = draftOf(FEED);
    expect(draft).toEqual({ label: "Work", repos: "acme/app\nacme/api", boards: "acme/3" });
    expect(feedInput(draft)).toEqual({ label: FEED.label, repos: FEED.repos, boards: FEED.boards });
  });
});

describe("plural text", () => {
  it("uses the singular for one and the plural otherwise, including zero", () => {
    expect(countOf(1, "repository", "repositories")).toBe("1 repository");
    expect(countOf(2, "repository", "repositories")).toBe("2 repositories");
    expect(countOf(0, "board", "boards")).toBe("0 boards");
  });

  it("names both kinds, and leaves out a kind with nothing in it", () => {
    expect(sourcesText(FEED)).toBe("2 repositories, 1 board");
    expect(sourcesText({ repos: ["acme/app"], boards: [] })).toBe("1 repository");
    expect(sourcesText({ repos: [], boards: ["acme/1", "acme/2"] })).toBe("2 boards");
  });

  it("writes the created date, and shows the raw value when it is not a date", () => {
    expect(createdText(FEED.createdAt)).toContain("2026");
    expect(createdText("not a date")).toBe("not a date");
  });
});

describe("the calendar route", () => {
  it("round-trips through the router at #/calendar", () => {
    expect(formatRoute({ name: "calendar" })).toBe("#/calendar");
    expect(parseRoute("#/calendar")).toEqual({ name: "calendar" });
    expect(parseRoute("#/calendar/extra")).toEqual({ name: "not-found", path: "#/calendar/extra" });
  });
});
