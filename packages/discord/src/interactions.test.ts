import { beforeEach, describe, expect, it } from "vitest";
import { resetChoiceCache } from "./handlers";
import { componentResponse, handleInteraction, requiresManageChannels, type Interaction, type Reply } from "./interactions";
import { button, customIds, gateways, memoryDeps, modal } from "./test-fixtures";
import { draftItem, fakeActing, fakeDeps, issueItem } from "./test-support";

type CommandInteraction = Extract<Interaction, { kind: "command" }>;

const cmd = (over: Partial<CommandInteraction> = {}): CommandInteraction => ({
  kind: "command",
  command: "project",
  subcommand: "show",
  options: {},
  channelId: "c1",
  guildId: "g1",
  userId: "d1",
  memberCanManageChannels: false,
  ...over,
});

beforeEach(() => resetChoiceCache());

describe("requiresManageChannels", () => {
  it("guards /project use and /project unuse only", () => {
    expect(requiresManageChannels("project", "use")).toBe(true);
    expect(requiresManageChannels("project", "unuse")).toBe(true);
    expect(requiresManageChannels("project", "show")).toBe(false);
    expect(requiresManageChannels("project", null)).toBe(false);
    expect(requiresManageChannels("draft", null)).toBe(false);
    expect(requiresManageChannels("link", null)).toBe(false);
    expect(requiresManageChannels("unlink", null)).toBe(false);
  });
});

describe("command routing", () => {
  it("/link answers privately with a single-use code URL", async () => {
    const { deps, store } = fakeDeps({ linked: false });
    const r = await handleInteraction(deps, cmd({ command: "link", subcommand: null }));
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    const code = decodeURIComponent(/link=([^\s]+)/.exec((r as { content: string }).content)![1]!);
    expect(await store.consumeLinkCode(code)).toBe("d1");
  });

  it("/link is refused while the Discord account is already linked", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ command: "link", subcommand: null }));
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("/unlink") });
  });

  it("/unlink removes the link and says what it changed", async () => {
    const { deps, store } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ command: "unlink", subcommand: null }));
    expect(store.unlinked).toEqual(["d1"]);
    expect(store.links.has("d1")).toBe(false);
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("Unlinked") });
  });

  it("/unlink says so when nothing is linked", async () => {
    const { deps, store } = fakeDeps({ linked: false });
    const r = await handleInteraction(deps, cmd({ command: "unlink", subcommand: null }));
    expect(store.unlinked).toEqual([]);
    expect(r).toMatchObject({ content: expect.stringContaining("isn't linked") });
  });

  it("/draft creates a draft in the channel's project", async () => {
    const { deps, gw } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ command: "draft", subcommand: null, options: { title: "New idea", body: "why" } }));
    expect(gw.projects.createDraft).toHaveBeenCalledWith("P1", "New idea", "why");
    expect(r).toMatchObject({ content: expect.stringContaining("New idea") });
  });

  it("/draft refuses a blank title without calling GitHub", async () => {
    const { deps, gw } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ command: "draft", subcommand: null, options: { title: "   " } }));
    expect(gw.projects.createDraft).not.toHaveBeenCalled();
    expect(r).toMatchObject({ content: "Give the draft a title." });
  });

  it("/project show reports the tracked project and its item count", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, cmd());
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("Roadmap") });
    expect((r as { content: string }).content).toContain("2 items");
  });

  it("/project show needs no Manage Channels permission", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ memberCanManageChannels: false }));
    expect(r).toMatchObject({ content: expect.stringContaining("Roadmap") });
  });

  it("/board groups items by status and shows the drafts", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ subcommand: null, command: "board" }));
    const content = (r as { content: string }).content;
    expect(content).toContain("__No status__ (2)");
    expect(content).toContain("__Todo__ (0)");
    expect(content).toContain("📝 Write docs");
  });

  it("an unknown command gets an ephemeral error", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ command: "nope", subcommand: null }));
    expect(r).toEqual({ type: "message", content: "Unknown command `nope`.", ephemeral: true });
  });

  it("commands need a linked GitHub account", async () => {
    const { deps } = fakeDeps({ linked: false });
    const r = await handleInteraction(deps, cmd({ command: "draft", subcommand: null, options: { title: "x" } }));
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("/link") });
  });

  it("commands need the channel to be mapped", async () => {
    const { deps } = fakeDeps({ mapped: false });
    const r = await handleInteraction(deps, cmd({ command: "board", subcommand: null }));
    expect((r as { content: string }).content).toMatch(/project use/);
  });

  it("a GitHub failure shows a generic message, not the raw error", async () => {
    const gw = fakeActing();
    gw.projects.getProject.mockRejectedValueOnce(new Error("secret upstream detail"));
    const { deps } = fakeDeps({ gw });
    const r = await handleInteraction(deps, cmd());
    expect((r as { content: string }).content).toMatch(/Something went wrong/);
    expect((r as { content: string }).content).not.toContain("secret upstream detail");
  });
});

describe("Manage Channels check", () => {
  it("/project use is refused without Manage Channels and writes nothing", async () => {
    const { deps, store, gw } = fakeDeps({ mapped: false });
    const r = await handleInteraction(deps, cmd({ subcommand: "use", options: { owner: "o", number: 1 }, memberCanManageChannels: false }));
    expect(r).toMatchObject({ ephemeral: true, content: expect.stringContaining("Manage Channels") });
    expect(gw.projects.findProjectId).not.toHaveBeenCalled();
    expect(await store.getChannelProject("c1")).toBeNull();
  });

  it("/project use with Manage Channels maps the channel after reading the project as the user", async () => {
    const { deps, store, gw } = fakeDeps({ mapped: false });
    const r = await handleInteraction(deps, cmd({ subcommand: "use", options: { owner: "o", number: 1 }, memberCanManageChannels: true }));
    expect(gw.projects.findProjectId).toHaveBeenCalledWith("o", 1);
    expect((r as { content: string }).content).toContain("Roadmap");
    expect(await store.getChannelProject("c1")).toMatchObject({ projectId: "P1", installationId: 99, linkedBy: 7 });
  });

  it("/project use outside a server is refused", async () => {
    const { deps, store } = fakeDeps({ mapped: false });
    const r = await handleInteraction(deps, cmd({ subcommand: "use", options: { owner: "o", number: 1 }, memberCanManageChannels: true, guildId: null }));
    expect((r as { content: string }).content).toMatch(/server channel/);
    expect(await store.getChannelProject("c1")).toBeNull();
  });

  it("/project unuse is refused without Manage Channels and keeps the mapping", async () => {
    const { deps, store } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ subcommand: "unuse", memberCanManageChannels: false }));
    expect(r).toMatchObject({ content: expect.stringContaining("Manage Channels") });
    expect(await store.getChannelProject("c1")).not.toBeNull();
  });

  it("/project unuse with Manage Channels clears the mapping", async () => {
    const { deps, store } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ subcommand: "unuse", memberCanManageChannels: true }));
    expect(await store.getChannelProject("c1")).toBeNull();
    expect((r as { content: string }).content).toContain("no longer tracks");
  });

  it("/project unuse on an unmapped channel says so", async () => {
    const { deps } = fakeDeps({ mapped: false });
    const r = await handleInteraction(deps, cmd({ subcommand: "unuse", memberCanManageChannels: true }));
    expect((r as { content: string }).content).toContain("isn't connected");
  });
});

describe("/promote autocomplete", () => {
  const promote = (focusedText: string): Extract<Interaction, { kind: "autocomplete" }> => ({
    kind: "autocomplete",
    command: "promote",
    focused: "item",
    options: { item: focusedText },
    channelId: "c1",
    userId: "d1",
  });

  it("answers with no choices when nothing is cached", async () => {
    const { deps } = fakeDeps();
    expect(await handleInteraction(deps, promote("ship"))).toEqual({ type: "choices", choices: [] });
  });

  it("uses the clicker's own board read, filtered by the typed text", async () => {
    const { deps, gw } = fakeDeps();
    await handleInteraction(deps, cmd({ command: "board", subcommand: null }));
    const r = await handleInteraction(deps, promote("ship"));
    expect(r).toEqual({ type: "choices", choices: [{ name: "Ship bot", value: "I2" }] });
    expect(gw.projects.getProject).toHaveBeenCalled();
  });

  it("drops the cache after 60 seconds", async () => {
    const { deps, clock } = fakeDeps();
    await handleInteraction(deps, cmd({ command: "board", subcommand: null }));
    clock.t += 60_001;
    expect(await handleInteraction(deps, promote(""))).toEqual({ type: "choices", choices: [] });
  });

  it("does not offer another person's cache", async () => {
    const { deps, store } = fakeDeps();
    await handleInteraction(deps, cmd({ command: "board", subcommand: null }));
    await store.linkDiscord("d2", 8);
    const r = await handleInteraction(deps, { ...promote(""), userId: "d2" });
    expect(r).toEqual({ type: "choices", choices: [] });
  });

  it("offers no choices for other commands or fields", async () => {
    const { deps } = fakeDeps();
    expect(await handleInteraction(deps, { ...promote(""), command: "draft" })).toEqual({ type: "choices", choices: [] });
  });
});

describe("/promote", () => {
  it("converts the draft into the named repository", async () => {
    const { deps, gw } = fakeDeps({ gw: fakeActing({ item: draftItem("I1", "Write docs"), visibility: "PRIVATE" }) });
    const r = await handleInteraction(deps, cmd({ command: "promote", subcommand: null, options: { item: "I1", repo: "o/r" } }));
    expect(gw.projects.promoteDraft).toHaveBeenCalledWith("I1", "o/r");
    expect((r as { content: string }).content).toContain("o/r#4");
  });

  it("a PUBLIC repository makes no write until the warning is confirmed, and the click re-checks", async () => {
    const { deps, gw } = fakeDeps({ gw: fakeActing({ item: draftItem("I1", "Write docs") }) });
    const r = await handleInteraction(deps, cmd({ command: "promote", subcommand: null, options: { item: "I1", repo: "o/r" } }));
    expect(gw.projects.promoteDraft).not.toHaveBeenCalled();
    expect((r as { content: string }).content).toContain("o/r is public");
    const [id] = customIds(r as never);
    expect(id).toMatch(/^ppc\|[^|]+\|P$/);
    expect(componentResponse(id!)).toBe("update");
    // A click by someone else, or a confirm whose warning was not shown, writes nothing.
    expect(await handleInteraction(deps, button(id!, "d2"))).toMatchObject({ content: expect.stringContaining("someone else") });
    const forged = await handleInteraction(deps, button(id!.replace(/\|P$/, "|N")));
    expect((forged as { content: string }).content).toContain("became public");
    expect(gw.projects.promoteDraft).not.toHaveBeenCalled();
  });

  it("refuses an item that is not on the channel's project", async () => {
    const { deps, gw } = fakeDeps({ gw: fakeActing({ item: draftItem("I1", "Write docs"), itemProjectId: "P_OTHER", visibility: "PRIVATE" }) });
    const r = await handleInteraction(deps, cmd({ command: "promote", subcommand: null, options: { item: "I1", repo: "o/r" } }));
    expect((r as { content: string }).content).toContain("isn't on this channel's project");
    expect(gw.projects.promoteDraft).not.toHaveBeenCalled();
  });
});

describe("/draft on a public project (D48)", () => {
  it("makes no write until the warning is confirmed", async () => {
    const { deps, gw } = fakeDeps({ gw: fakeActing({ publicProject: true }) });
    const r = await handleInteraction(deps, cmd({ command: "draft", subcommand: null, options: { title: "Secret plan", body: "why" } }));
    expect(gw.projects.createDraft).not.toHaveBeenCalled();
    expect((r as { content: string }).content).toContain("This project is public");
    const [id] = customIds(r as never);
    expect(id).toMatch(/^pdc\|[^|]+\|P$/);
    const done = await handleInteraction(deps, button(id!));
    expect(gw.projects.createDraft).toHaveBeenCalledWith("P1", "Secret plan", "why");
    expect(done).toMatchObject({ type: "update", content: expect.stringContaining("Secret plan") });
    // Single use: a second click writes nothing more.
    await handleInteraction(deps, button(id!));
    expect(gw.projects.createDraft).toHaveBeenCalledTimes(1);
  });

  it("refuses a repository that is not owner/name, before calling GitHub", async () => {
    const { deps, gw } = fakeDeps();
    const r = await handleInteraction(deps, cmd({ command: "promote", subcommand: null, options: { item: "I1", repo: "just-a-name" } }));
    expect(gw.projects.promoteDraft).not.toHaveBeenCalled();
    expect((r as { content: string }).content).toContain("owner/name");
  });
});

describe("components and other interaction kinds", () => {
  it("a button with an unknown operation gets an ephemeral error", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, { kind: "button", customId: "zz|1", channelId: "c1", messageId: "m1", userId: "d1" });
    expect(r).toEqual({ type: "message", content: "This button is no longer valid.", ephemeral: true });
  });

  // Wave 1 answered known operations with "isn't available yet". Wave 2 handles them, so a known operation with
  // missing parts (pv needs repository, number and option) is refused without calling GitHub.
  it("a button for a known operation with missing parts is refused without calling GitHub", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, { kind: "button", customId: "pv|P1|opt", channelId: "c1", messageId: "m1", userId: "d1" });
    expect(r).toMatchObject({ type: "message", ephemeral: true, content: "This button is no longer valid." });
    expect(deps.forUser).not.toHaveBeenCalled();
  });

  it("an empty custom id is refused", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, { kind: "modal", customId: "", fields: {}, channelId: "c1", userId: "d1" });
    expect(r).toMatchObject({ ephemeral: true, content: "This button is no longer valid." });
  });

  it("an unknown message menu command gets an ephemeral refusal", async () => {
    const { deps } = fakeDeps();
    const r = await handleInteraction(deps, {
      kind: "message_command",
      command: "Start a discussion",
      targetMessageId: "m",
      targetContent: "",
      targetUrl: "",
      channelId: "c1",
      guildId: "g1",
      userId: "d1",
    });
    expect(r).toMatchObject({ type: "message", ephemeral: true });
  });
});

describe("fixtures used above", () => {
  it("the draft and issue helpers build the shapes the handlers expect", () => {
    expect(draftItem("I9", "x").content.type).toBe("DRAFT_ISSUE");
    expect(issueItem("I9", "o/r", 2, "y").content).toMatchObject({ type: "ISSUE", repository: "o/r" });
  });
});

describe("Wave 2 routing", () => {
  const HEAD40 = "a".repeat(40);

  it("routes each button operation to its handler, as the clicking person", async () => {
    const expectations: [string, (r: Reply) => void][] = [
      [`pv|R_1|3|OPT_1`, (r) => expect(r).toMatchObject({ type: "message", content: expect.stringContaining("Vote") })],
      [`pvc|R_1|3|OPT_1|P`, (r) => expect(r).toMatchObject({ type: "update", content: expect.stringContaining("recorded") })],
      [`dv|R_1|3`, (r) => expect(r).toMatchObject({ type: "update" })],
      [`pa|PR_1|${HEAD40}`, (r) => expect(r).toMatchObject({ type: "message", content: expect.stringContaining("Approve") })],
      [`pac|PR_1|${HEAD40}|P`, (r) => expect(r).toMatchObject({ type: "update", content: expect.stringContaining("approved") })],
      [`prc|PR_1`, (r) => expect(r).toMatchObject({ type: "modal", customId: "prm|PR_1" })],
      [`pm|PR_1|${HEAD40}`, (r) => expect(r).toMatchObject({ type: "message", content: expect.stringContaining("Merge") })],
      [`pmc|PR_1|${HEAD40}|S|P`, (r) => expect(r).toMatchObject({ type: "update", content: expect.stringContaining("Merged") })],
      [`dcc|missing|q`, (r) => expect(r).toMatchObject({ type: "update", content: expect.stringContaining("expired") })],
      [`dcx|missing`, (r) => expect(r).toMatchObject({ type: "update", content: expect.stringContaining("expired") })],
    ];
    for (const [customId, check] of expectations) {
      const { deps } = await memoryDeps();
      check(await handleInteraction(deps, button(customId)));
    }
  });

  it("routes modal submits by operation and refuses unknown modal operations", async () => {
    const { deps, gw } = await memoryDeps();
    const confirm = await handleInteraction(deps, modal("prm|PR_1", { body: "Fix it" }));
    await handleInteraction(deps, button(customIds(confirm as never)[0]!));
    expect(gw.pulls.submitReview).toHaveBeenCalledWith("PR_1", { event: "REQUEST_CHANGES", body: "Fix it" });
    expect(await handleInteraction(deps, modal("pv|x", {}))).toMatchObject({ content: "This button is no longer valid." });
    expect(await handleInteraction(deps, modal("dcm|missing", { title: "t" }))).toMatchObject({ content: expect.stringContaining("expired") });
  });

  it("routes the message menu to the discussion flow", async () => {
    const { deps } = await memoryDeps();
    const r = await handleInteraction(deps, {
      kind: "message_command",
      command: "Start a discussion from this",
      targetMessageId: "m",
      targetContent: "Idea",
      targetUrl: "https://discord.com/channels/g/c1/m",
      channelId: "c1",
      guildId: "g1",
      userId: "d1",
      targetAuthorId: "d1",
    });
    expect(r).toMatchObject({ type: "modal" });
  });

  it("a button for another person's draft is refused", async () => {
    const { deps, store } = await memoryDeps();
    await store.linkDiscord("d2", 8);
    const id = deps.drafts.put({ stage: "confirm", userId: "d1" });
    const r = await handleInteraction(deps, button(`dcc|${id}|q`, "d2"));
    expect(r).toMatchObject({ type: "message", ephemeral: true, content: expect.stringContaining("someone else") });
    expect(deps.drafts.peek(id)).not.toBeNull();
  });

  it("a GitHub failure in a button shows fixed text, never the raw error", async () => {
    const { deps, gw } = await memoryDeps();
    gw.pulls.getByNodeId.mockRejectedValueOnce(new Error("token ghu_secret leaked"));
    const r = await handleInteraction(deps, button(`pa|PR_1|${HEAD40}`));
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    expect((r as { content: string }).content).not.toContain("ghu_secret");
  });

  it("says how each button is answered, so the adapter defers correctly", () => {
    expect(componentResponse("prc|PR_1")).toBe("modal");
    expect(componentResponse("pmc|x")).toBe("update");
    expect(componentResponse("dv|x|1")).toBe("update");
    expect(componentResponse("pa|x")).toBe("message");
    expect(componentResponse("pv|x")).toBe("message");
    expect(componentResponse("")).toBe("message");
  });

  it("/standup, /report and /repo use need Manage Channels; /repo list does not", async () => {
    expect(requiresManageChannels("standup", "on")).toBe(true);
    expect(requiresManageChannels("standup", "off")).toBe(true);
    expect(requiresManageChannels("report", "now")).toBe(true);
    expect(requiresManageChannels("repo", "use")).toBe(true);
    expect(requiresManageChannels("repo", "unuse")).toBe(true);
    expect(requiresManageChannels("repo", "list")).toBe(false);
    expect(requiresManageChannels("pr", "show")).toBe(false);
    const { deps, store } = await memoryDeps();
    const r = await handleInteraction(deps, cmd({ command: "standup", subcommand: "on", options: { time: "09:00", timezone: "UTC" } }));
    expect((r as { content: string }).content).toContain("Manage Channels");
    expect(await store.schedulesForChannel("c1")).toEqual([]);
  });
});

describe("Wave 2 commands", () => {
  const run = async (deps: Awaited<ReturnType<typeof memoryDeps>>["deps"], over: Partial<CommandInteraction>) =>
    handleInteraction(deps, cmd({ memberCanManageChannels: true, ...over }));
  const text = (r: Reply) => String((r as { content?: string }).content ?? "");

  it("/standup on stores one schedule per channel at the next local time, run as the person", async () => {
    const { deps, store } = await memoryDeps();
    await store.setChannelProject({ channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    const r = await run(deps, { command: "standup", subcommand: "on", options: { time: "13:30", timezone: "Europe/London" } });
    expect(text(r)).toContain("13:30 (Europe/London)");
    await run(deps, { command: "standup", subcommand: "on", options: { time: "14:00", timezone: "Europe/London" } });
    const schedules = await store.schedulesForChannel("c1");
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ kind: "standup", localTime: "14:00", createdBy: 7, enabled: true, nextRunAt: Date.UTC(2026, 10, 29, 14) });
  });

  it("/standup on refuses a bad time or zone, and /report on needs a project", async () => {
    const { deps, store } = await memoryDeps();
    expect(text(await run(deps, { command: "standup", subcommand: "on", options: { time: "9am", timezone: "UTC" } }))).toContain("HH:MM");
    expect(text(await run(deps, { command: "standup", subcommand: "on", options: { time: "09:00", timezone: "Nowhere/Land" } }))).toContain("IANA");
    expect(text(await run(deps, { command: "report", subcommand: "on", options: { time: "09:00", timezone: "UTC" } }))).toContain("need a project");
    expect(await store.schedulesForChannel("c1")).toEqual([]);
  });

  it("/standup off removes the channel's standup only", async () => {
    const { deps, store } = await memoryDeps();
    await store.setChannelProject({ channelId: "c1", guildId: "g1", projectId: "P1", owner: "o", installationId: 1, linkedBy: 7 });
    await run(deps, { command: "standup", subcommand: "on", options: { time: "09:00", timezone: "UTC" } });
    await run(deps, { command: "report", subcommand: "on", options: { time: "09:00", timezone: "UTC" } });
    await run(deps, { command: "standup", subcommand: "off" });
    expect((await store.schedulesForChannel("c1")).map((s) => s.kind)).toEqual(["report"]);
  });

  it("/repo use maps a repository after reading it as the person, and warns when it is not public", async () => {
    const { deps, store } = await memoryDeps({ mapRepo: false, gw: gateways({ repo: { visibility: "PRIVATE" } }) });
    const r = await run(deps, { command: "repo", subcommand: "use", options: { repo: "o/r" } });
    expect(text(r)).toContain("not public");
    expect(await store.reposForChannel("c1")).toEqual([{ channelId: "c1", repositoryFullName: "o/r", repositoryNodeId: "R_1", defaultCategoryId: null, linkedBy: 7 }]);
    await run(deps, { command: "repo", subcommand: "unuse", options: { repo: "O/R" } });
    expect(await store.reposForChannel("c1")).toEqual([]);
  });

  it("/pr show answers privately with the quick actions", async () => {
    const { deps } = await memoryDeps();
    const r = await run(deps, { command: "pr", subcommand: "show", options: { number: 5 } });
    expect(r).toMatchObject({ type: "message", ephemeral: true });
    expect((r as { components: { buttons: { customId?: string }[] }[] }).components[0]!.buttons.map((b) => b.customId)).toContain("prc|PR_1");
  });

  it("/repo list and the several-repositories error never name a repository the person cannot read", async () => {
    const { deps, store } = await memoryDeps();
    await store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/secret-repo", repositoryNodeId: "R_SECRET", defaultCategoryId: null, linkedBy: 7 });
    deps.viewerCanRead = async (_id, node) => node !== "R_SECRET";
    const listed = text(await run(deps, { command: "repo", subcommand: "list", memberCanManageChannels: false }));
    expect(listed).toContain("o/r");
    expect(listed).not.toContain("secret-repo");
    const unlinked = text(await run(deps, { command: "repo", subcommand: "list", userId: "stranger" }));
    expect(unlinked).toContain("/link");
    expect(unlinked).not.toContain("secret-repo");
    const several = text(await run(deps, { command: "pr", subcommand: "list", userId: "stranger" }));
    expect(several).toContain("several repositories");
    expect(several).not.toContain("secret-repo");
  });

  it("/pr list asks for a repository when the channel tracks several", async () => {
    const { deps, store } = await memoryDeps();
    await store.setChannelRepo({ channelId: "c1", repositoryFullName: "o/s", repositoryNodeId: "R_2", defaultCategoryId: null, linkedBy: 7 });
    expect(text(await run(deps, { command: "pr", subcommand: "list" }))).toContain("several repositories");
    expect(text(await run(deps, { command: "pr", subcommand: "list", options: { repo: "o/s" } }))).toContain("Open pull requests in o/s");
  });
});
