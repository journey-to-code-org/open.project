// The owner notice wording (DESIGN.md 2.4, 3.9). The text is a pure function, so it is tested without a DOM.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { DismissedNotices, dismissedNoticesText, noticeIds, OwnerNoticeList, ownerNoticeText } from "./OwnerNotices";

const project = { owner: "acme", number: 3 };

describe("OwnerNoticeList", () => {
  it("offers one button that dismisses all the notices, and names no project title", () => {
    const out = renderToStaticMarkup(
      createElement(OwnerNoticeList, {
        notices: [{ id: 1, kind: "chat-titles-off", createdAt: 0, project }],
        busy: false,
        error: null,
        onDismiss: () => undefined,
      }),
    );
    expect(out).toContain(">Dismiss all</button>");
    expect(out).toContain("acme&#x27;s project #3");
    expect(out).not.toContain("Roadmap");
  });
});

describe("dismissedNoticesText", () => {
  it("says the notices were dismissed", () => {
    expect(dismissedNoticesText()).toBe("Notices dismissed.");
  });
});

describe("noticeIds", () => {
  it("lists the ids of the notices shown, in order, for the dismiss request", () => {
    expect(
      noticeIds([
        { id: 4, kind: "chat-titles-off", createdAt: 0, project },
        { id: 9, kind: "discord-unmapped", createdAt: 0, project: null },
      ]),
    ).toEqual([4, 9]);
  });

  it("is empty when no notices are shown", () => {
    expect(noticeIds([])).toEqual([]);
  });
});

describe("DismissedNotices", () => {
  it("is a status line that takes focus, carrying the dismissed text", () => {
    const out = renderToStaticMarkup(createElement(DismissedNotices));
    expect(out).toContain('role="status"');
    expect(out).toContain('tabindex="-1"');
    expect(out).toContain("Notices dismissed.");
  });
});

describe("ownerNoticeText", () => {
  it("says a Discord channel was removed after three refusals, naming the project when it is readable", () => {
    expect(ownerNoticeText("discord-unmapped", project)).toBe(
      "A Discord channel you linked to acme's project #3 was removed from it after Discord refused messages three times in a row. Link the channel again with /project use if you still want updates.",
    );
  });

  it("says a Discord channel no longer shows titles, because the person can no longer read the project", () => {
    expect(ownerNoticeText("discord-titles-off", project)).toBe(
      "A Discord channel you linked to acme's project #3 no longer shows titles, because you can no longer read that project. Titles return when you can.",
    );
  });

  it("says a Slack or Teams channel no longer shows titles", () => {
    expect(ownerNoticeText("chat-titles-off", project)).toBe(
      "A Slack or Teams channel you linked to acme's project #3 no longer shows titles, because you can no longer read that project. Titles return when you can.",
    );
  });

  it("falls back to 'a project you linked' when the project cannot be named", () => {
    expect(ownerNoticeText("chat-titles-off", null)).toBe(
      "A Slack or Teams channel you linked to a project you linked no longer shows titles, because you can no longer read that project. Titles return when you can.",
    );
  });

  it("gives a generic line for a kind this build does not know", () => {
    expect(ownerNoticeText("future-kind" as never, null)).toBe("A channel you linked needs your attention.");
  });
});
