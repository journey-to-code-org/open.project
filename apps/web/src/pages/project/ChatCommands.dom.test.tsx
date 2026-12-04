// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chatIdentities, createChatLinkCode, createTeamsEndpoint, setTeamsEndpointToken, teamsEndpoints, unlinkChatIdentity } from "../../api";
import { expectNoAxeViolations, shimDialogMethods } from "../../test-dom";
import { ChatCommands } from "./ChatCommands";

vi.mock("../../api", () => ({
  chatIdentities: vi.fn(),
  teamsEndpoints: vi.fn(),
  createChatLinkCode: vi.fn(),
  unlinkChatIdentity: vi.fn(),
  createTeamsEndpoint: vi.fn(),
  setTeamsEndpointToken: vi.fn(),
  deleteTeamsEndpoint: vi.fn(),
}));
shimDialogMethods();
afterEach(cleanup);
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(chatIdentities).mockResolvedValue({ identities: [{ platform: "slack", externalUserId: "T1:U1", linkedAt: 0 }] });
  vi.mocked(teamsEndpoints).mockResolvedValue({
    endpoints: [{ id: "E".repeat(24), label: "Engineering", url: `https://api.example/chat/teams/${"E".repeat(24)}`, hasToken: false, createdAt: 0 }],
  });
});

describe("ChatCommands (D18)", () => {
  it("makes a link code and shows the exact message to send", async () => {
    vi.mocked(createChatLinkCode).mockResolvedValue({ code: "ABCD-EFGH-JKMN", expiresInMinutes: 10 });
    const { container } = render(<ChatCommands />);
    fireEvent.click(await screen.findByRole("button", { name: "Make a link code" }));
    expect((await screen.findByText("link ABCD-EFGH-JKMN")).tagName).toBe("CODE");
    expect(screen.getByText(/within 10 minutes/)).toBeTruthy();
    await expectNoAxeViolations(container);
  });

  it("unlinks a chat account after confirming", async () => {
    vi.mocked(unlinkChatIdentity).mockResolvedValue(undefined);
    render(<ChatCommands />);
    fireEvent.click(await screen.findByRole("button", { name: "Unlink Slack account T1:U1" }));
    fireEvent.click(await screen.findByRole("button", { name: "Unlink" }));
    await waitFor(() => expect(unlinkChatIdentity).toHaveBeenCalledWith("slack", "T1:U1"));
  });

  it("shows a Teams endpoint's URL, saves its token, and adds an endpoint", async () => {
    vi.mocked(setTeamsEndpointToken).mockResolvedValue(undefined);
    vi.mocked(createTeamsEndpoint).mockResolvedValue({ id: "F".repeat(24), label: "Design", url: "u", hasToken: false, createdAt: 0 });
    render(<ChatCommands />);
    expect(await screen.findByText(`https://api.example/chat/teams/${"E".repeat(24)}`)).toBeTruthy();
    expect(screen.getByText("waiting for the token")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Security token for Engineering"), { target: { value: "c2VjcmV0c2VjcmV0c2VjcmV0" } });
    fireEvent.click(screen.getByRole("button", { name: "Save token" }));
    await waitFor(() => expect(setTeamsEndpointToken).toHaveBeenCalledWith("E".repeat(24), "c2VjcmV0c2VjcmV0c2VjcmV0"));
    fireEvent.change(screen.getByLabelText("Name for a new Teams endpoint"), { target: { value: "Design" } });
    fireEvent.click(screen.getByRole("button", { name: "Add Teams endpoint" }));
    await waitFor(() => expect(createTeamsEndpoint).toHaveBeenCalledWith("Design"));
  });
});
