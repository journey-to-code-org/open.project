// The audience rule and the escaping for each platform (DESIGN.md 3.10, D8, D31, rule 24).
import type { ProjectItem } from "@open-project/core";
import { describe, expect, it } from "vitest";
import { escapeSlack, escapeTeamsMarkdown, formatSlack, formatTeams, noticeFor, type Notice } from "./format";
import { teamsBody } from "./teams";

function issue(title: string, over: Partial<ProjectItem> = {}): ProjectItem {
  return {
    id: "PVTI_1",
    status: { id: "S2", name: "In progress" },
    assignees: [{ id: "U1", login: "someone-private" }],
    fields: [],
    content: { type: "ISSUE", id: "I_1", number: 4, title, url: "https://github.com/o/r/issues/4", state: "OPEN", repository: "o/r" },
    ...over,
  };
}

const notice = (over: Partial<Notice> = {}): Notice => ({
  verb: "updated",
  kind: "issue",
  repository: "o/r",
  number: 4,
  title: "Write docs",
  url: "https://github.com/o/r/issues/4",
  status: "In progress",
  ...over,
});

describe("noticeFor (D31)", () => {
  it("gives the title for a readable item in a PUBLIC repository, without the actor", () => {
    const n = noticeFor({ action: "edited", item: issue("Write docs"), visibility: "PUBLIC" });
    expect(n).toEqual(notice());
    expect(JSON.stringify(n)).not.toContain("someone-private");
  });

  it.each(["PRIVATE", "INTERNAL", null])("gives nothing for a %s repository", (visibility) => {
    expect(noticeFor({ action: "edited", item: issue("Secret plan"), visibility })).toBeNull();
  });

  it("gives nothing when the linking person could not read the item", () => {
    expect(noticeFor({ action: "edited", item: null, visibility: "PUBLIC" })).toBeNull();
  });

  it("gives nothing for redacted items and drafts", () => {
    expect(noticeFor({ action: "edited", item: issue("x", { content: { type: "REDACTED" } }), visibility: "PUBLIC" })).toBeNull();
    const draft = issue("x", { content: { type: "DRAFT_ISSUE", id: "DI_1", title: "Draft idea", body: "" } });
    expect(noticeFor({ action: "created", item: draft, visibility: "PUBLIC" })).toBeNull();
  });

  it("gives nothing for deletions and reorders", () => {
    expect(noticeFor({ action: "deleted", item: issue("x"), visibility: "PUBLIC" })).toBeNull();
    expect(noticeFor({ action: "reordered", item: issue("x"), visibility: "PUBLIC" })).toBeNull();
  });

  it("names pull requests, adds the status only on edits, and keeps titles to one clipped line", () => {
    const pr = issue("Fix\nthe\tthing", {
      content: { type: "PULL_REQUEST", id: "PR_1", number: 9, title: "Fix\nthe\tthing", url: "https://github.com/o/r/pull/9", state: "OPEN", repository: "o/r" },
    });
    expect(noticeFor({ action: "created", item: pr, visibility: "PUBLIC" })).toMatchObject({ kind: "pull request", verb: "added", title: "Fix the thing", status: null });
    const long = noticeFor({ action: "created", item: issue("a".repeat(500)), visibility: "PUBLIC" });
    expect([...long!.title].length).toBe(200);
  });

  it("drops a URL that is not plain https", () => {
    const bad = issue("x", { content: { type: "ISSUE", id: "I_1", number: 4, title: "x", url: "javascript:alert(1)", state: "OPEN", repository: "o/r" } });
    expect(noticeFor({ action: "created", item: bad, visibility: "PUBLIC" })!.url).toBeNull();
  });
});

describe("Slack escaping", () => {
  it("escapes &, < and >, so <!channel> and links in titles stay text", () => {
    expect(escapeSlack("a & b <!channel> <https://evil.example|click>")).toBe("a &amp; b &lt;!channel&gt; &lt;https://evil.example|click&gt;");
  });

  it("keeps @everyone, @here and @channel inert", () => {
    const text = escapeSlack("@everyone @here @channel ping");
    expect(text).not.toMatch(/@(everyone|here|channel)\b/);
    expect(text).toContain("@\u200beveryone");
  });

  it("formats a line whose only link is the checked item URL", () => {
    const m = formatSlack(notice({ title: "<!channel> & <@U123> @everyone" }));
    expect(m.text).toBe(
      "Someone updated issue <https://github.com/o/r/issues/4|o/r#4>: &lt;!channel&gt; &amp; &lt;@U123&gt; @\u200beveryone → In progress",
    );
    expect(m.text.match(/</g)?.length).toBe(1);
    expect(m.blocks).toBeUndefined();
  });

  it("formats without a link when the URL was dropped", () => {
    expect(formatSlack(notice({ url: null, status: null })).text).toBe("Someone updated issue o/r#4: Write docs");
  });
});

describe("Teams escaping", () => {
  it("escapes markdown with backslashes", () => {
    expect(escapeTeamsMarkdown("**bold** [x](https://e.example) _i_ `c` # h")).toBe(
      "\\*\\*bold\\*\\* \\[x\\]\\(https://e\\.example\\) \\_i\\_ \\`c\\` \\# h",
    );
  });

  it("puts user text in a TextRun, which is not parsed as markdown, and sends no mention entities", () => {
    const m = formatTeams(notice({ title: "**urgent** [click](https://evil.example) <at>All</at> @everyone" }));
    const body = JSON.stringify(teamsBody(m));
    expect(body).not.toContain('"TextBlock"');
    expect(body).not.toContain("msteams");
    expect(body).not.toContain("entities");
    const run = (m.blocks![0] as { inlines: { type: string; text: string }[] }).inlines[0]!;
    expect(run.type).toBe("TextRun");
    expect(run.text).toContain("**urgent** [click](https://evil.example)");
    expect(run.text).toContain("@\u200beveryone");
    // The only URL action is the item's own.
    expect(m.blocks![1]).toEqual({ type: "ActionSet", actions: [{ type: "Action.OpenUrl", title: "Open on GitHub", url: "https://github.com/o/r/issues/4" }] });
    expect(m.text).toContain("\\*\\*urgent\\*\\*");
  });
});
