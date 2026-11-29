import type { Actor } from "@open-project/core";
import { describe, expect, it, vi } from "vitest";
import { ApiError } from "../../api/client";
import { assigneeSearch, PERSONAL_DRAFT_SEARCH, type AssigneeSearchClient } from "./ops";

const mona: Actor = { id: "U_1", login: "mona" };

function client(): AssigneeSearchClient & { members: ReturnType<typeof vi.fn>; repoAssignees: ReturnType<typeof vi.fn> } {
  return {
    // The members route runs organization(login), which is null for a user, so it answers 404.
    members: vi.fn(async () => {
      throw new ApiError(404, "Not found");
    }),
    repoAssignees: vi.fn(async () => ({ members: [mona] })),
  };
}

describe("assigneeSearch", () => {
  it("searches the issue's repository on a user-owned project instead of the owner's org members", async () => {
    const c = client();
    const search = assigneeSearch(
      { type: "ISSUE", id: "I_1", number: 4, title: "Bug", url: "https://github.com/someuser/app/issues/4", state: "OPEN", repository: "someuser/app" },
      "someuser",
      c,
    );
    await expect(search("mo")).resolves.toEqual([mona]);
    expect(c.repoAssignees).toHaveBeenCalledWith("someuser", "app", "mo");
    expect(c.members).not.toHaveBeenCalled();
  });

  it("searches a pull request's own repository, which may belong to another owner", async () => {
    const c = client();
    const search = assigneeSearch(
      { type: "PULL_REQUEST", id: "PR_1", number: 9, title: "Fix", url: "https://github.com/acme/web/pull/9", state: "OPEN", repository: "acme/web" },
      "someuser",
      c,
    );
    await search("mo");
    expect(c.repoAssignees).toHaveBeenCalledWith("acme", "web", "mo");
  });

  it("explains what to do for a draft on a personal project instead of a bare 404", async () => {
    const c = client();
    const search = assigneeSearch({ type: "DRAFT_ISSUE", id: "DI_1", title: "Idea", body: "" }, "someuser", c);
    await expect(search("mo")).rejects.toThrow(PERSONAL_DRAFT_SEARCH);
  });

  it("searches org members for a draft on an organization project", async () => {
    const c = client();
    c.members.mockResolvedValue({ members: [mona] });
    const search = assigneeSearch({ type: "DRAFT_ISSUE", id: "DI_1", title: "Idea", body: "" }, "acme", c);
    await expect(search("mo")).resolves.toEqual([mona]);
    expect(c.members).toHaveBeenCalledWith("acme", "mo", 20);
  });
});
