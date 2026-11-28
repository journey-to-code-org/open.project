import { describe, expect, it } from "vitest";
import { MemoryStore, TokenCipher } from "./index";

describe("TokenCipher", () => {
  it("round-trips and detects tampering", () => {
    const c = new TokenCipher("ab".repeat(32));
    const sealed = c.seal("ghu_secret");
    expect(sealed).not.toContain("ghu_secret");
    expect(c.open(sealed)).toBe("ghu_secret");
    const bad = Buffer.from(sealed, "base64");
    bad[bad.length - 1]! ^= 1;
    expect(() => c.open(bad.toString("base64"))).toThrow();
  });

  it("rejects short keys", () => {
    expect(() => new TokenCipher("abcd")).toThrow(/32 bytes/);
  });
});

describe("MemoryStore", () => {
  it("dedupes deliveries", async () => {
    const s = new MemoryStore();
    expect(await s.markDelivery("a")).toBe(true);
    expect(await s.markDelivery("a")).toBe(false);
  });

  it("expires sessions and link codes; link codes are single use", async () => {
    let now = 1000;
    const s = new MemoryStore(() => now);
    const sid = await s.createSession(1, 100);
    const code = await s.createLinkCode("discord-1", 100);
    expect(await s.getSessionUser(sid)).toBe(1);
    expect(await s.consumeLinkCode(code)).toBe("discord-1");
    expect(await s.consumeLinkCode(code)).toBeNull();

    const late = await s.createLinkCode("discord-2", 100);
    now += 500;
    expect(await s.getSessionUser(sid)).toBeNull();
    expect(await s.consumeLinkCode(late)).toBeNull();
  });

  it("maps channels to projects", async () => {
    const s = new MemoryStore();
    await s.setChannelProject({ channelId: "c1", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 1 });
    await s.setChannelProject({ channelId: "c2", guildId: "g", projectId: "P1", owner: "o", installationId: 1, linkedBy: 1 });
    expect((await s.channelsForProject("P1")).map((c) => c.channelId)).toEqual(["c1", "c2"]);
    expect(await s.getChannelProject("nope")).toBeNull();
  });
});
