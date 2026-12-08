// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DiffFile } from "./DiffFile";

afterEach(cleanup);

const file = { path: "src/a.ts", status: "modified", additions: 1, deletions: 1, patch: "@@ -1,2 +1,2 @@\n const a = 1;\n-const b = 2;\n+const b = 3;\n" };

function show(comment = vi.fn(async () => {})) {
  render(<DiffFile file={file} viewed="UNVIEWED" threads={[]} pullUrl={null} visibility="PRIVATE" repository="acme/widgets" comment={comment} reply={async () => {}} resolve={async () => {}} />);
  return comment;
}

describe("DiffFile comment form", () => {
  it("stays closed until asked for, so a long diff is not a stack of empty forms", () => {
    show();
    expect(screen.queryByLabelText("Comment")).toBeNull();
    expect(screen.getByText(/Click a line number to comment on that line/)).toBeTruthy();
  });

  it("opens filled in when a line number is clicked, with the cursor in the comment box, and sends that line", async () => {
    const comment = show();
    fireEvent.click(screen.getByRole("button", { name: "Comment on head line 2" }));
    const box = await screen.findByLabelText("Comment");
    await waitFor(() => expect(document.activeElement).toBe(box));
    expect((screen.getByLabelText("Line") as HTMLInputElement).value).toBe("2");
    fireEvent.change(box, { target: { value: "Why 3?" } });
    fireEvent.click(screen.getByRole("button", { name: "Add to review" }));
    await waitFor(() => expect(comment).toHaveBeenCalledWith({ path: "src/a.ts", line: 2, side: "RIGHT", body: "Why 3?" }));
  });

  it("opens from the keyboard path too, and Cancel closes it again", () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "comment on a line of src/a.ts" }));
    expect(screen.getByLabelText("Comment")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByLabelText("Comment")).toBeNull();
  });
});
