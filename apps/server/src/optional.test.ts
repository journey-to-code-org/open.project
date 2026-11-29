import { describe, expect, it, vi } from "vitest";
import { startOptional } from "./optional";

describe("startOptional", () => {
  it("resolves null and logs when an optional interface fails to start, instead of rejecting the boot", async () => {
    const log = { error: vi.fn() };
    const failing = async (): Promise<string> => {
      throw Object.assign(new Error("An invalid token was provided: TOKEN_SECRET"), { name: "TokenInvalid" });
    };
    await expect(startOptional("Discord", failing, log)).resolves.toBeNull();
    expect(log.error).toHaveBeenCalledOnce();
    expect(JSON.stringify(log.error.mock.calls[0])).not.toContain("TOKEN_SECRET");
  });

  it("returns what the interface started", async () => {
    expect(await startOptional("Discord", async () => "bot", { error: vi.fn() })).toBe("bot");
  });
});
