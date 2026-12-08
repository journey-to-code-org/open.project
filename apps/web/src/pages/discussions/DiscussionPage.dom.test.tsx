// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "../../api";
import { ApiError } from "../../api/client";
import type { DiscussionView } from "../../api/discussions";
import { SignedInLogin } from "../../signed-in";
import { expectNoAxeViolations } from "../../test-dom";
import { DiscussionPage, excerpt } from "./DiscussionPage";

// Reads and writes go through the api module, replaced with stubs so no request is sent. The live feed is off.
vi.mock("../../api", () => ({
  getRepo: vi.fn(),
  getDiscussion: vi.fn(),
  moreDiscussionComments: vi.fn(),
  commentDiscussion: vi.fn(),
  markAnswer: vi.fn(),
  setDiscussionState: vi.fn(),
  voteDiscussionPoll: vi.fn(),
}));
vi.mock("../../live", () => ({ useLiveInvalidation: () => ({ status: "off" }) }));

const DISCUSSION: DiscussionView = {
  id: "D_12",
  number: 12,
  title: "Which chat platform next?",
  url: "https://github.com/acme/app/discussions/12",
  state: "OPEN",
  answered: false,
  category: { id: "C1", name: "Ideas", emoji: "💡", isAnswerable: true },
  author: "octocat",
  updatedAt: "2026-12-06T15:00:00Z",
  commentCount: 2,
  hasPoll: false,
  body: "Slack or Teams?",
  poll: null,
  comments: [
    {
      id: "DC_1",
      author: "ada",
      body: "Slack first, **because** of slash commands.",
      createdAt: "2026-12-05T14:12:00Z",
      url: null,
      isAnswer: false,
      replyCount: 1,
      replies: [{ id: "DR_1", author: "grace", body: "Agreed.", createdAt: "2026-12-05T15:00:00Z", url: null }],
    },
  ],
  commentsNextCursor: null,
  conversion: null,
};

const route = { name: "discussion" as const, owner: "acme", repo: "app", number: 12 };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.getRepo).mockResolvedValue({
    id: "R",
    owner: "acme",
    name: "app",
    nameWithOwner: "acme/app",
    visibility: "PRIVATE",
    defaultBranch: "main",
    archived: false,
    viewerPermission: "ADMIN",
    hasDiscussionsEnabled: true,
    hasIssuesEnabled: true,
    denyWrites: [],
    releaseConfigured: false,
  });
  vi.mocked(api.getDiscussion).mockResolvedValue(DISCUSSION);
});
afterEach(cleanup);

function renderPage() {
  return render(
    <SignedInLogin.Provider value="octocat">
      <DiscussionPage route={route} />
    </SignedInLogin.Provider>,
  );
}

/** Types into the Zubra message-composer's text box, as a person does: its `valuechange` reaches the page. */
function type(text: string) {
  const box = screen.getByRole("textbox", { name: /Add a comment|Reply to/ });
  fireEvent.input(box, { target: { value: text } });
  return box as HTMLTextAreaElement;
}

describe("DiscussionPage comments", () => {
  it("shows each comment as a Zubra chat-message with its Markdown body and replies, and passes axe", async () => {
    const { container } = renderPage();
    await screen.findByRole("heading", { name: /Which chat platform next/ });
    const messages = container.querySelectorAll("chat-message");
    expect(messages).toHaveLength(2);
    // The body is the app's Markdown render in the component's slot, not the component's plain text.
    expect(within(messages[0] as HTMLElement).getByText("because").tagName).toBe("STRONG");
    expect(within(messages[0] as HTMLElement).getByText("Dec 5, 2026", { exact: false }).closest("time")?.getAttribute("datetime")).toBe("2026-12-05T14:12:00.000Z");
    expect(screen.getByRole("list", { name: "Replies to ada" })).toBeTruthy();
    // No reaction toolbar: the API has no reactions for discussion comments.
    expect(screen.queryByRole("toolbar", { name: "Message actions" })).toBeNull();
    await expectNoAxeViolations(container);
  });

  it("posts a comment with the composer's Send button and clears the box once GitHub has it", async () => {
    vi.mocked(api.commentDiscussion).mockResolvedValue({ id: "DC_9", author: "octocat", body: "x", createdAt: "2026-12-07T00:00:00Z", url: null });
    renderPage();
    await screen.findByRole("heading", { name: /Which chat platform next/ });
    const box = type("Teams matters too.");
    fireEvent.click(await screen.findByRole("button", { name: "Comment" }));
    await waitFor(() => expect(api.commentDiscussion).toHaveBeenCalledWith("acme", "app", 12, { body: "Teams matters too.", visibilityConfirm: undefined }));
    await waitFor(() => expect(box.value).toBe(""));
  });

  it("keeps the text when the post fails, and says why", async () => {
    vi.mocked(api.commentDiscussion).mockRejectedValue(new ApiError(502, "GitHub did not answer."));
    renderPage();
    await screen.findByRole("heading", { name: /Which chat platform next/ });
    const box = type("Do not lose me.");
    fireEvent.click(await screen.findByRole("button", { name: "Comment" }));
    await screen.findByText("GitHub did not answer.", { selector: "p.error" });
    expect(box.value).toBe("Do not lose me.");
  });

  it("replies to a reply in the same thread (GitHub threads one level deep), with Ctrl+Enter", async () => {
    vi.mocked(api.commentDiscussion).mockResolvedValue({ id: "DR_9", author: "octocat", body: "x", createdAt: "2026-12-07T00:00:00Z", url: null });
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Reply to grace" }));
    // The composer shows who is answered, above the box.
    expect((await screen.findByText("grace", { selector: "message-composer .reply b" })).textContent).toBe("grace");
    const box = type("Same here.");
    // Enter alone is a new line (Markdown); Ctrl+Enter sends.
    fireEvent.keyDown(box, { key: "Enter" });
    expect(api.commentDiscussion).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(api.commentDiscussion).toHaveBeenCalledWith("acme", "app", 12, { body: "Same here.", replyToId: "DC_1", visibilityConfirm: undefined }));
  });

  it("marks a comment as the answer", async () => {
    vi.mocked(api.markAnswer).mockResolvedValue(undefined as never);
    renderPage();
    fireEvent.click(await screen.findByRole("button", { name: "Mark as answer" }));
    await waitFor(() => expect(api.markAnswer).toHaveBeenCalledWith("acme", "app", 12, "DC_1"));
  });
});

describe("DiscussionPage, more comments", () => {
  const later = (id: string) => ({ id, author: "linus", body: `Comment ${id}`, createdAt: "2026-12-06T00:00:00Z", url: null, isAnswer: false, replyCount: 0, replies: [] });

  it("loads the next page under the comments, and keeps it after a new comment is posted", async () => {
    vi.mocked(api.getDiscussion).mockResolvedValue({ ...DISCUSSION, commentCount: 3, commentsNextCursor: "c50" });
    vi.mocked(api.moreDiscussionComments).mockResolvedValue({ comments: [later("DC_51"), later("DC_52")], nextCursor: null });
    vi.mocked(api.commentDiscussion).mockResolvedValue({ id: "DC_9", author: "octocat", body: "x", createdAt: "2026-12-07T00:00:00Z", url: null });
    const { container } = renderPage();
    expect(await screen.findByText("Showing 1 of 3 comments, oldest first.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Load more comments" }));
    expect(await screen.findByText("Comment DC_52")).toBeTruthy();
    expect(api.moreDiscussionComments).toHaveBeenCalledWith("D_12", "c50");
    expect(screen.queryByRole("button", { name: "Load more comments" })).toBeNull();
    expect(container.querySelectorAll("chat-message")).toHaveLength(4);

    // Posting re-reads the discussion and the same number of extra pages, so the list doesn't shrink back.
    type("Thanks.");
    fireEvent.click(await screen.findByRole("button", { name: "Comment" }));
    await waitFor(() => expect(api.moreDiscussionComments).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Comment DC_51")).toBeTruthy();
  });

  it("says how many replies in a thread are only on GitHub", async () => {
    vi.mocked(api.getDiscussion).mockResolvedValue({ ...DISCUSSION, comments: [{ ...DISCUSSION.comments[0]!, replyCount: 23 }] });
    renderPage();
    const note = await screen.findByText(/22 more replies in this thread/);
    expect(note.querySelector("a")?.getAttribute("href")).toBe(DISCUSSION.url);
  });
});

describe("excerpt", () => {
  it("puts a comment on one line and shortens it", () => {
    expect(excerpt("one\n\ntwo")).toBe("one two");
    expect(excerpt("x".repeat(100), 10)).toBe(`${"x".repeat(9)}…`);
  });
});
