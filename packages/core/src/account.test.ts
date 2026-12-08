import { describe, expect, it, vi } from "vitest";
import { AccountGateway } from "./account";

describe("AccountGateway.viewerAccounts", () => {
  it("lists the person's own account, then their organizations", async () => {
    const gql = vi.fn(async () => ({ viewer: { login: "mikey", organizations: { nodes: [{ login: "acme" }, null, { login: "journey-to-code-org" }] } } }));
    expect(await new AccountGateway(gql as never).viewerAccounts(10)).toEqual([
      { login: "mikey", kind: "user" },
      { login: "acme", kind: "organization" },
      { login: "journey-to-code-org", kind: "organization" },
    ]);
    expect(gql).toHaveBeenCalledWith(expect.stringContaining("ViewerAccounts"), { first: 10 });
  });
});
