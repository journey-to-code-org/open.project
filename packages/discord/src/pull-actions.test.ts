// Pull request quick actions (DESIGN.md 3.9, rule 7, D38): approve with confirmation, request changes through a
// modal, merge with gates and a confirmation; main is refused; a moved head refuses and shows the current state.
import { HeadMovedError } from "@open-project/core";
import { describe, expect, it } from "vitest";
import { encodeCustomId } from "./custom-id";
import { componentResponse, handleInteraction } from "./interactions";
import { pullActionRows } from "./pull-actions";
import { button, customIds, gateConfig, gateways, HEAD, memoryDeps, modal, NEW_HEAD, pullDetail } from "./test-fixtures";

const content = (r: unknown) => String((r as { content?: string }).content ?? "");

describe("pullActionRows", () => {
  it("offers approve, request changes and merge for an open staging PR with a gate config", () => {
    const ids = customIds({ components: pullActionRows(pullDetail(), gateConfig()) });
    expect(ids).toEqual([`pa|PR_1|${HEAD}`, "prc|PR_1", `pm|PR_1|${HEAD}`]);
  });

  it("never offers merge into main (D38) or without a gate config", () => {
    expect(customIds({ components: pullActionRows(pullDetail({ baseRef: "main" }), gateConfig()) })).not.toContainEqual(expect.stringMatching(/^pm\|/));
    expect(customIds({ components: pullActionRows(pullDetail(), null) })).not.toContainEqual(expect.stringMatching(/^pm\|/));
  });

  it("offers only the GitHub link for drafts and closed PRs", () => {
    expect(customIds({ components: pullActionRows(pullDetail({ isDraft: true }), gateConfig()) })).toEqual([]);
    const rows = pullActionRows(pullDetail({ state: "MERGED" }), gateConfig());
    expect(rows[0]!.buttons).toEqual([{ url: "https://github.com/o/r/pull/5", label: "Open on GitHub", style: "link" }]);
  });
});

describe("approve", () => {
  it("pa shows a confirmation with the public warning and the head oid; nothing is written yet", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pa|PR_1|${HEAD}`));
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    expect(content(r)).toContain("o/r is public");
    expect(customIds(r as never)).toEqual([`pac|PR_1|${HEAD}|P`]);
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
    expect(deps.forUser).toHaveBeenCalledWith(7);
  });

  it("pac approves as the clicker and updates the confirmation", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pac|PR_1|${HEAD}|P`));
    expect(gw.pulls.submitReview).toHaveBeenCalledWith("PR_1", { event: "APPROVE", expectedHeadOid: HEAD });
    expect(r).toMatchObject({ type: "update", components: [] });
    expect(content(r)).toContain("approved");
  });

  it("a moved head refuses the approval and shows the current head", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ pr: pullDetail({ headOid: NEW_HEAD }) }) });
    const r = await handleInteraction(deps, button(`pac|PR_1|${HEAD}|P`));
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
    expect(r).toMatchObject({ type: "update" });
    expect(content(r)).toContain("new commits");
    expect(customIds(r as never)).toContain(`pa|PR_1|${NEW_HEAD}`);
  });

  it("refuses to approve the clicker's own pull request", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ pr: pullDetail({ author: "BOB" }) }) });
    const r = await handleInteraction(deps, button(`pa|PR_1|${HEAD}`));
    expect(content(r)).toContain("your own");
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
  });

  it("refuses a confirm whose warning was not shown when the repository is public", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pac|PR_1|${HEAD}|N`));
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
    expect(content(r)).toContain("became public");
  });

  it("needs a linked GitHub account", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pa|PR_1|${HEAD}`, "stranger"));
    expect(content(r)).toContain("/link");
    expect(gw.pulls.getByNodeId).not.toHaveBeenCalled();
  });

  it("refuses a head that is not 40 hex characters", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button("pa|PR_1|abc"));
    expect(content(r)).toBe("This button is no longer valid.");
    expect(gw.pulls.getByNodeId).not.toHaveBeenCalled();
  });
});

describe("request changes", () => {
  it("prc answers with a modal first, without a GitHub read", async () => {
    const { deps, gw } = await memoryDeps();
    expect(componentResponse("prc|PR_1")).toBe("modal");
    const r = await handleInteraction(deps, button("prc|PR_1"));
    expect(r).toMatchObject({ type: "modal", customId: "prm|PR_1", fields: [{ id: "body", required: true }] });
    expect(deps.forUser).not.toHaveBeenCalled();
    expect(gw.pulls.getByNodeId).not.toHaveBeenCalled();
  });

  it("prm needs a body", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, modal("prm|PR_1", { body: "   " }));
    expect(content(r)).toContain("needs a comment");
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
  });

  it("prm submits REQUEST_CHANGES with the body as the clicker", async () => {
    const { deps, gw } = await memoryDeps();
    const confirm = await handleInteraction(deps, modal("prm|PR_1", { body: "Please add tests" }));
    const r = await handleInteraction(deps, button(customIds(confirm as never)[0]!));
    expect(gw.pulls.submitReview).toHaveBeenCalledWith("PR_1", { event: "REQUEST_CHANGES", body: "Please add tests" });
    expect(content(r)).toContain("requested changes");
  });

  it("on a PUBLIC repository, prm writes nothing and shows the warning with a confirm that carries the flag", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, modal("prm|PR_1", { body: "Please add tests" }));
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
    expect(content(r)).toContain("o/r is public");
    const [id] = customIds(r as never);
    expect(id).toMatch(/^pcc\|[^|]+\|P$/);
    expect(componentResponse(id!)).toBe("update");
    // A confirm whose warning was not shown is refused, and so is someone else's click.
    expect(content(await handleInteraction(deps, button(id!, "stranger")))).toContain("someone else");
    expect(content(await handleInteraction(deps, button(id!.replace(/\|P$/, "|N"))))).toContain("became public");
    expect(gw.pulls.submitReview).not.toHaveBeenCalled();
  });

  it("on a private repository, prm submits without a public warning", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ repo: { visibility: "PRIVATE" } }) });
    const r = await handleInteraction(deps, modal("prm|PR_1", { body: "Please add tests" }));
    expect(gw.pulls.submitReview).toHaveBeenCalledWith("PR_1", { event: "REQUEST_CHANGES", body: "Please add tests" });
    expect(content(r)).not.toContain("is public");
  });
});

describe("merge", () => {
  it("pm shows the passing gates, the warning and one button per allowed method", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pm|PR_1|${HEAD}`));
    expect(content(r)).toContain("release gates pass");
    expect(content(r)).toContain("o/r is public");
    expect(customIds(r as never)).toEqual([`pmc|PR_1|${HEAD}|S|P`, `pmc|PR_1|${HEAD}|M|P`]);
    expect(gw.pulls.merge).not.toHaveBeenCalled();
  });

  it("a merge with a failing gate is refused and offers no merge button", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ files: ["src/x.ts"] }) });
    const r = await handleInteraction(deps, button(`pm|PR_1|${HEAD}`));
    expect(content(r)).toContain("cannot be merged");
    expect(content(r)).toContain("CHANGELOG.md");
    expect(customIds(r as never)).toEqual([]);
    expect(gw.pulls.merge).not.toHaveBeenCalled();
  });

  it("pmc re-runs the gates and refuses when one now fails", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ pr: pullDetail({ mergeStateStatus: "BLOCKED" }) }) });
    const r = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|S|P`));
    expect(gw.pulls.merge).not.toHaveBeenCalled();
    expect(content(r)).toContain("BLOCKED");
  });

  it("a merge into main is refused in Discord (D38), even with a forged confirm", async () => {
    const { deps, gw } = await memoryDeps({ gw: gateways({ pr: pullDetail({ baseRef: "main", headRef: "staging" }) }) });
    const start = await handleInteraction(deps, button(`pm|PR_1|${HEAD}`));
    expect(content(start)).toContain("web only");
    const confirm = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|M|P`));
    expect(content(confirm)).toContain("web only");
    expect(gw.pulls.merge).not.toHaveBeenCalled();
  });

  it("a repository without a REPO_GATES entry cannot be merged from Discord", async () => {
    const { deps, gw } = await memoryDeps({ repoGates: [] });
    const r = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|S|P`));
    expect(content(r)).toContain("release gate configuration");
    expect(gw.pulls.merge).not.toHaveBeenCalled();
  });

  it("pmc merges with the method and the head oid that was shown", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|S|P`));
    expect(gw.pulls.merge).toHaveBeenCalledWith("PR_1", { method: "SQUASH", expectedHeadOid: HEAD });
    expect(r).toMatchObject({ type: "update", components: [] });
    expect(content(r)).toContain("Merged");
  });

  it("a head that moves during the merge (409) updates the message with the current state", async () => {
    const gw = gateways();
    gw.pulls.merge.mockRejectedValueOnce(new HeadMovedError());
    const { deps } = await memoryDeps({ gw });
    const r = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|S|P`));
    expect(r).toMatchObject({ type: "update" });
    expect(content(r)).toContain("new commits");
  });

  it("refuses an unknown merge method code", async () => {
    const { deps, gw } = await memoryDeps();
    const r = await handleInteraction(deps, button(`pmc|PR_1|${HEAD}|X|P`));
    expect(content(r)).toBe("This button is no longer valid.");
    expect(gw.pulls.merge).not.toHaveBeenCalled();
  });

  it("custom ids with a 40-hex head stay inside Discord's 100 characters", () => {
    expect(encodeCustomId("pmc", "PR_kwDOAbCdEf5xYz12AbCdEf", HEAD, "S", "P").length).toBeLessThanOrEqual(100);
  });
});
