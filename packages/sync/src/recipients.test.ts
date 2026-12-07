import { describe, expect, it } from "vitest";
import { mentionedLogins, notificationTargets } from "./recipients";

const sender = { id: 1, login: "actor", type: "User" };

describe("notificationTargets", () => {
  it("names the requested reviewer, not a team or a bot", () => {
    expect(notificationTargets("pull_request", { action: "review_requested", sender, requested_reviewer: { id: 42, login: "ada", type: "User" } })).toEqual({
      category: "review_requested",
      userIds: [42],
      mentionLogins: [],
      actorId: 1,
    });
    expect(notificationTargets("pull_request", { action: "review_requested", sender, requested_team: { id: 9, slug: "core" } })).toBeNull();
    expect(notificationTargets("pull_request", { action: "review_requested", sender, requested_reviewer: { id: 5, type: "Bot" } })).toBeNull();
  });

  it("names the assignee of an issue or a pull request", () => {
    expect(notificationTargets("issues", { action: "assigned", sender, assignee: { id: 42, type: "User" } })).toMatchObject({ category: "assigned", userIds: [42] });
    expect(notificationTargets("pull_request", { action: "assigned", sender, assignee: { id: 43, type: "User" } })).toMatchObject({ category: "assigned", userIds: [43] });
    expect(notificationTargets("issues", { action: "unassigned", sender, assignee: { id: 42, type: "User" } })).toBeNull();
  });

  it("takes mentions from a new discussion comment or review comment", () => {
    expect(notificationTargets("discussion_comment", { action: "created", sender, comment: { body: "Thoughts, @Ada and @grace-h?" } })).toMatchObject({
      category: "mentioned",
      userIds: [],
      mentionLogins: ["ada", "grace-h"],
    });
    expect(notificationTargets("pull_request_review_comment", { action: "created", sender, comment: { body: "@ada nit" } })).toMatchObject({ mentionLogins: ["ada"] });
    expect(notificationTargets("discussion_comment", { action: "edited", sender, comment: { body: "@ada" } })).toBeNull();
    expect(notificationTargets("discussion_comment", { action: "created", sender, comment: { body: "no mentions" } })).toBeNull();
  });

  it("ignores events that notify nobody", () => {
    expect(notificationTargets("issues", { action: "opened", sender })).toBeNull();
    expect(notificationTargets("push", { sender })).toBeNull();
  });
});

describe("mentionedLogins", () => {
  it("skips code, emails and URLs, and keeps each login once, lower-cased", () => {
    const md = ["Hi @Ada, see `@not-this` and", "```", "@nor-this", "```", "mail me@example.com, https://x.dev/@path, @ada again, (@grace)"].join("\n");
    expect(mentionedLogins(md)).toEqual(["ada", "grace"]);
  });
  it("stops at 20 and refuses logins GitHub can't have", () => {
    expect(mentionedLogins(Array.from({ length: 30 }, (_, i) => `@user${i}`).join(" "))).toHaveLength(20);
    expect(mentionedLogins("@-bad @bad- @good")).toEqual(["good"]);
  });
});
