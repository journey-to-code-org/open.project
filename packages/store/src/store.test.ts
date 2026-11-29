import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { runStoreContract } from "./contract";
import { hashSecret, MemoryStore, TokenCipher } from "./index";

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
    const event = { deliveryId: "a", kind: "issue.closed", subject: "issue", action: "closed", installationId: null, owner: null, nodeId: null, projectNodeId: null, contentNodeId: null, repositoryNodeId: null, headSha: null };
    expect(await s.enqueueEvent({ deliveryId: "a", eventName: "issues", event, sinks: ["live-feed"], now: 0 })).toBe(true);
    expect(await s.enqueueEvent({ deliveryId: "a", eventName: "issues", event, sinks: ["live-feed"], now: 0 })).toBe(false);
    expect(await s.claimJobs({ limit: 10, now: 0, leaseMs: 1000 })).toHaveLength(1);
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

describe("TokenCipher versioning and rotation", () => {
  const A = "aa".repeat(32);
  const B = "bb".repeat(32);

  /** Builds a value in the pre-versioning format: base64(iv | tag | ciphertext), no prefix. */
  function legacySeal(hexKey: string, plain: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(hexKey, "hex"), iv);
    const ct = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
  }

  it("seals with a v1 prefix", () => {
    const sealed = new TokenCipher(A).seal("token");
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(new TokenCipher(A).open(sealed)).toBe("token");
  });

  it("opens a legacy unprefixed value with the current key", () => {
    expect(new TokenCipher(A).open(legacySeal(A, "old-token"))).toBe("old-token");
  });

  it("opens a value sealed with the previous key after rotation, and seals with the new key", () => {
    const before = new TokenCipher(A).seal("rotating");
    const rotated = new TokenCipher(B, A);
    expect(rotated.open(before)).toBe("rotating");
    const after = rotated.seal("rotating");
    expect(() => new TokenCipher(A).open(after)).toThrow();
    expect(new TokenCipher(B).open(after)).toBe("rotating");
  });

  it("refuses a value that neither key opens, and an unknown version", () => {
    const sealed = new TokenCipher(B).seal("x");
    expect(() => new TokenCipher(A).open(sealed)).toThrow(/cannot be opened/);
    expect(() => new TokenCipher(A).open("v9:AAAA")).toThrow(/unsupported version/);
  });

  it("rejects a short previous key by name", () => {
    expect(() => new TokenCipher(A, "abcd")).toThrow(/TOKEN_ENCRYPTION_KEY_PREVIOUS must be 32 bytes/);
  });
});

describe("hashSecret", () => {
  it("is SHA-256 hex of the value", () => {
    expect(hashSecret("abc")).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("MemoryStore internals", () => {
  it("stores sessions and link codes only as hashes", async () => {
    const s = new MemoryStore();
    const sid = await s.createSession(1, 60_000);
    const code = await s.createLinkCode("discord-1", 60_000);
    const sessions = [...(s as unknown as { sessions: Map<string, unknown> }).sessions.keys()];
    const codes = [...(s as unknown as { linkCodes: Map<string, unknown> }).linkCodes.keys()];
    expect(sessions).toEqual([hashSecret(sid)]);
    expect(codes).toEqual([hashSecret(code)]);
    expect(sessions).not.toContain(sid);
  });

  it("stores tracker link codes only as hashes (ADR 0012)", async () => {
    const s = new MemoryStore();
    const code = await s.createTrackerLinkCode({ provider: "jira", externalAccountId: "acct-1", displayName: "Test Person" }, 60_000);
    const codes = [...(s as unknown as { trackerLinkCodes: Map<string, unknown> }).trackerLinkCodes.keys()];
    expect(codes).toEqual([hashSecret(code)]);
    expect(codes).not.toContain(code);
  });

  it("unlinking removes the linker's Discord project mappings and their flags, and leaves other people's", async () => {
    // A kept mapping with titles off would come back at the next reconcile once the person's GitHub account can read
    // the project again, so the mapping is removed instead (ADR 0007).
    const s = new MemoryStore();
    await s.linkDiscord("d9", 7);
    await s.setChannelProject({ channelId: "mine", guildId: "g", projectId: "P", owner: "acme", installationId: null, linkedBy: 7 });
    await s.setChannelProject({ channelId: "theirs", guildId: "g", projectId: "P", owner: "acme", installationId: null, linkedBy: 8 });
    await s.setChannelFlags({ kind: "discord", id: "mine", titlesDisabled: false, failureCount: 2, ownerNoticePending: true });
    await s.unlinkDiscord("d9");
    expect(await s.getChannelProject("mine")).toBeNull();
    expect(await s.getChannelProject("theirs")).not.toBeNull();
    const flags = (s as unknown as { channelFlags: Map<string, { titlesDisabled: boolean; failureCount: number; ownerNoticePending: boolean }> }).channelFlags;
    expect(flags.get("mine")).toBeUndefined();
  });

  it("enqueue keeps one job per sink and ignores a repeated sink name", async () => {
    const s = new MemoryStore();
    const event = { deliveryId: "d1", kind: "project_item", subject: "project_item" as const, action: "edited", installationId: 1, owner: "acme", nodeId: "n", projectNodeId: "p", contentNodeId: null, repositoryNodeId: null, headSha: null };
    expect(await s.enqueueEvent({ deliveryId: "d1", eventName: "projects_v2_item", event, sinks: ["live-feed", "live-feed"], now: 0 })).toBe(true);
    const jobs = await s.claimJobs({ limit: 10, now: 0, leaseMs: 1000 });
    expect(jobs.map((j) => j.sink)).toEqual(["live-feed"]);
  });
});

runStoreContract("MemoryStore", async () => ({ store: new MemoryStore() }));
