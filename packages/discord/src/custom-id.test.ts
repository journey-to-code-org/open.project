import { describe, expect, it } from "vitest";
import { decodeCustomId, encodeCustomId, MAX_CUSTOM_ID_LENGTH, OPS } from "./custom-id";

describe("custom id codec", () => {
  it("round-trips an operation and its parts", () => {
    const id = encodeCustomId(OPS.prMerge, "PR_kwDO123", "a".repeat(40));
    expect(id).toBe(`pm|PR_kwDO123|${"a".repeat(40)}`);
    expect(decodeCustomId(id)).toEqual({ op: "pm", parts: ["PR_kwDO123", "a".repeat(40)] });
  });

  it("decodes an operation with no parts", () => {
    expect(encodeCustomId("pv")).toBe("pv");
    expect(decodeCustomId("pv")).toEqual({ op: "pv", parts: [] });
  });

  it("accepts exactly 100 characters and throws at 101", () => {
    const op = "pv";
    const parts = ["x".repeat(MAX_CUSTOM_ID_LENGTH - op.length - 1)];
    const id = encodeCustomId(op, ...parts);
    expect(id.length).toBe(100);
    expect(() => encodeCustomId(op, "x".repeat(parts[0]!.length + 1))).toThrow(/101 characters/);
  });

  it("throws for a value above 100 characters that is built from several parts", () => {
    expect(() => encodeCustomId(OPS.pollVote, "a".repeat(60), "b".repeat(60))).toThrow(/characters/);
  });

  it("rejects the separator inside a part, including the operation", () => {
    expect(() => encodeCustomId("pv", "a|b")).toThrow(/may not contain/);
    expect(() => encodeCustomId("p|v")).toThrow(/may not contain/);
  });

  it("rejects an empty operation", () => {
    expect(() => encodeCustomId("")).toThrow(/operation/);
  });

  it("decodes nothing for an empty id or one without an operation", () => {
    expect(decodeCustomId("")).toBeNull();
    expect(decodeCustomId("|a")).toBeNull();
  });

  it("round-trips the Wave 2 ids with real-length node ids, a 40-hex head and flags", () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    for (const parts of [
      [OPS.prMergeConfirm, "PR_kwDOAbCdEf5xYz12AbCdEf", head, "S", "P"],
      [OPS.pollVoteConfirm, "R_kgDOAbCdEf12", "12345", "DPO_kwDOAbCdEf5xYz12AbCdEf", "P"],
      [OPS.discussionCreateConfirm, "aBcDeFgHiJkLmNoP", "a"],
    ]) {
      const id = encodeCustomId(parts[0]!, ...parts.slice(1));
      expect(id.length).toBeLessThanOrEqual(MAX_CUSTOM_ID_LENGTH);
      expect(decodeCustomId(id)).toEqual({ op: parts[0], parts: parts.slice(1) });
    }
  });

  it("keeps every operation code short and distinct", () => {
    const values = Object.values(OPS);
    expect(new Set(values).size).toBe(values.length);
    for (const v of values) expect(v.length).toBeLessThanOrEqual(3);
  });
});
