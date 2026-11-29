// discord.js wiring with fake discord.js objects. No network, no client login.
import { ApplicationCommandType, ButtonStyle, PermissionFlagsBits, type RESTPostAPIChatInputApplicationCommandsJSONBody } from "discord.js";
import { describe, expect, it } from "vitest";
import { commandDefinitions } from "./commands";
import { answerButton, flattenOptions, mapAutocomplete, mapButton, mapCommand, mapMessageCommand, mapModal, replyPayload, toModal } from "./bot";

const perms = (has: boolean) => ({ has: (bit: bigint) => has && bit === PermissionFlagsBits.ManageChannels });

function fakeCommand(over: Record<string, unknown> = {}) {
  return {
    commandName: "project",
    channelId: "c1",
    guildId: "g1",
    user: { id: "d1" },
    memberPermissions: perms(true),
    options: {
      getSubcommand: () => "use",
      data: [
        { name: "use", type: 1, options: [{ name: "owner", type: 3, value: "o" }, { name: "number", type: 4, value: 1 }] },
      ],
    },
    ...over,
  } as unknown as Parameters<typeof mapCommand>[0];
}

describe("flattenOptions", () => {
  it("reads subcommand options and top-level options, and skips empty ones", () => {
    expect(flattenOptions([{ name: "use", type: 1, options: [{ name: "owner", type: 3, value: "o" }] } as never])).toEqual({ owner: "o" });
    expect(flattenOptions([{ name: "title", type: 3, value: "x" } as never, { name: "body", type: 3 } as never])).toEqual({ title: "x" });
  });
});

describe("interaction mapping", () => {
  it("maps a subcommand with its options and the Manage Channels bit", () => {
    expect(mapCommand(fakeCommand())).toEqual({
      kind: "command",
      command: "project",
      subcommand: "use",
      options: { owner: "o", number: 1 },
      channelId: "c1",
      guildId: "g1",
      userId: "d1",
      memberCanManageChannels: true,
    });
  });

  it("reports no Manage Channels permission when the member lacks it or the member is absent", () => {
    expect(mapCommand(fakeCommand({ memberPermissions: perms(false) }))).toMatchObject({ memberCanManageChannels: false });
    const dm = mapCommand(fakeCommand({ memberPermissions: null, guildId: null }));
    expect(dm).toMatchObject({ memberCanManageChannels: false, guildId: null });
  });

  it("maps buttons and the message they sit on", () => {
    const i = { customId: "pv|P1|opt", channelId: "c1", message: { id: "m9" }, user: { id: "d1" } } as never;
    expect(mapButton(i)).toEqual({ kind: "button", customId: "pv|P1|opt", channelId: "c1", messageId: "m9", userId: "d1" });
  });

  it("maps modal fields by their custom ids", () => {
    const fields = new Map([
      ["title", { customId: "title", value: "Idea" }],
      ["body", { customId: "body", value: "Why" }],
    ]);
    const i = { customId: "dcm|x", channelId: null, fields: { fields }, user: { id: "d1" } } as never;
    expect(mapModal(i)).toEqual({ kind: "modal", customId: "dcm|x", fields: { title: "Idea", body: "Why" }, channelId: "", userId: "d1" });
  });

  it("maps autocomplete with the focused option", () => {
    const i = {
      commandName: "promote",
      channelId: "c1",
      user: { id: "d1" },
      options: { getFocused: () => ({ name: "item", value: "sh" }), data: [{ name: "item", type: 3, value: "sh" }, { name: "repo", type: 3 }] },
    } as never;
    expect(mapAutocomplete(i)).toEqual({ kind: "autocomplete", command: "promote", focused: "item", options: { item: "sh" }, channelId: "c1", userId: "d1" });
  });
});

describe("reply mapping", () => {
  it("sets allowed_mentions to parse nothing on every post", () => {
    expect(replyPayload({ content: "hi" }).allowedMentions).toEqual({ parse: [] });
  });

  it("maps a link button to a link style with its url and no custom id", () => {
    const payload = replyPayload({ content: "x", components: [{ buttons: [{ label: "Open", style: "link", url: "https://github.com/o/r" }] }] });
    const button = payload.components[0]!.toJSON().components[0]!;
    expect(button).toMatchObject({ style: ButtonStyle.Link, label: "Open", url: "https://github.com/o/r" });
    expect(button).not.toHaveProperty("custom_id");
  });

  it("maps a custom button with its style and id", () => {
    const payload = replyPayload({ components: [{ buttons: [{ label: "Vote", style: "success", customId: "pv|P1|o" }] }] });
    expect(payload.components[0]!.toJSON().components[0]).toMatchObject({ style: ButtonStyle.Success, custom_id: "pv|P1|o" });
  });

  it("refuses a custom button with no id and a link with no url", () => {
    expect(() => replyPayload({ components: [{ buttons: [{ label: "x", style: "primary" }] }] })).toThrow(/customId/);
    expect(() => replyPayload({ components: [{ buttons: [{ label: "x", style: "link" }] }] })).toThrow(/url/);
  });

  it("maps an embed's title, url, fields and footer", () => {
    const payload = replyPayload({
      embeds: [{ title: "Board", url: "https://github.com/orgs/o/projects/1", fields: [{ name: "Todo", value: "2" }], footer: "open.project" }],
    });
    expect(payload.embeds[0]!.toJSON()).toMatchObject({
      title: "Board",
      url: "https://github.com/orgs/o/projects/1",
      fields: [{ name: "Todo", value: "2", inline: false }],
      footer: { text: "open.project" },
    });
  });
});

describe("commandDefinitions", () => {
  type SlashJson = RESTPostAPIChatInputApplicationCommandsJSONBody;
  const byName = (name: string) => commandDefinitions.find((c) => c.name === name) as SlashJson | undefined;

  it("registers every slash command and the message menu once each", () => {
    const names = commandDefinitions.map((c) => c.name);
    expect(names.sort()).toEqual(
      ["Start a discussion from this", "board", "discussion", "draft", "link", "pr", "project", "promote", "repo", "report", "standup", "unlink"].sort(),
    );
  });

  it("gives /project the use, unuse and show subcommands", () => {
    const subs = (byName("project")!.options ?? []).map((o) => o.name);
    expect(subs.sort()).toEqual(["show", "unuse", "use"]);
  });

  it("states the Manage Channels requirement in the descriptions of the mapping subcommands", () => {
    const project = byName("project")!;
    const sub = (name: string) => project.options!.find((o) => o.name === name)!;
    expect(sub("use").description).toContain("Manage Channels");
    expect(sub("unuse").description).toContain("Manage Channels");
    expect(sub("show").description).not.toContain("Manage Channels");
  });

  it("the command JSON carries default_member_permissions (Manage Channels) for /standup and /report", () => {
    const manage = PermissionFlagsBits.ManageChannels.toString();
    expect(byName("standup")!.default_member_permissions).toBe(manage);
    expect(byName("report")!.default_member_permissions).toBe(manage);
    // /project and /repo keep show and list open to everyone, so their use and unuse are checked on the interaction.
    expect(byName("project")!.default_member_permissions ?? null).toBeNull();
    expect(byName("repo")!.default_member_permissions ?? null).toBeNull();
  });

  it("registers the message menu as a MESSAGE context command within Discord's 32-character name limit", () => {
    const menu = commandDefinitions.find((c) => c.name === "Start a discussion from this")!;
    expect(menu.type).toBe(ApplicationCommandType.Message);
    expect(menu.name.length).toBeLessThanOrEqual(32);
  });

  it("gives /standup and /report their subcommands, and /pr list and show", () => {
    const subs = (name: string) => (byName(name)!.options ?? []).map((o) => o.name).sort();
    expect(subs("standup")).toEqual(["off", "on"]);
    expect(subs("report")).toEqual(["now", "off", "on"]);
    expect(subs("pr")).toEqual(["list", "show"]);
    expect(subs("repo")).toEqual(["list", "unuse", "use"]);
  });
});

describe("message menu and component answers", () => {
  it("maps the message menu with the target's text, link and author", () => {
    const i = {
      commandName: "Start a discussion from this",
      channelId: "c1",
      guildId: "g1",
      user: { id: "d1" },
      targetMessage: { id: "m9", content: "hello", url: "https://discord.com/channels/g1/c1/m9", author: { id: "d2" } },
    } as never;
    expect(mapMessageCommand(i)).toEqual({
      kind: "message_command",
      command: "Start a discussion from this",
      targetMessageId: "m9",
      targetContent: "hello",
      targetUrl: "https://discord.com/channels/g1/c1/m9",
      channelId: "c1",
      guildId: "g1",
      userId: "d1",
      targetAuthorId: "d2",
    });
  });

  function fakeButton(customId: string) {
    const calls: string[] = [];
    const rec = (name: string) => async (..._args: unknown[]) => {
      calls.push(name);
    };
    const i = { customId, showModal: rec("showModal"), deferUpdate: rec("deferUpdate"), deferReply: rec("deferReply"), editReply: rec("editReply"), followUp: rec("followUp"), reply: rec("reply") };
    return { i: i as never, calls };
  }

  it("answers a request-changes button with a modal and no deferral (a modal must be the first response)", async () => {
    const { i, calls } = fakeButton("prc|PR_1");
    await answerButton(i, async () => ({ type: "modal", customId: "prm|PR_1", title: "t", fields: [{ id: "body", label: "Body", style: "paragraph", required: true, maxLength: 10 }] }));
    expect(calls).toEqual(["showModal"]);
  });

  it("defers an update button, then edits the message it sits on", async () => {
    const { i, calls } = fakeButton(`pmc|PR_1|${"a".repeat(40)}|S|P`);
    await answerButton(i, async () => ({ type: "update", content: "done", components: [] }));
    expect(calls).toEqual(["deferUpdate", "editReply"]);
  });

  it("defers a message button as ephemeral, then edits the placeholder", async () => {
    const { i, calls } = fakeButton(`pa|PR_1|${"a".repeat(40)}`);
    await answerButton(i, async () => ({ type: "message", content: "confirm?", ephemeral: true }));
    expect(calls).toEqual(["deferReply", "editReply"]);
  });

  it("builds a modal with a prefilled value and skips empty prefills", () => {
    const m = toModal({
      type: "modal",
      customId: "dcm|x",
      title: "Start a public discussion",
      fields: [
        { id: "title", label: "Title", style: "short", value: "Hello", required: true, maxLength: 100 },
        { id: "note", label: "Note", style: "paragraph", value: "", required: false, maxLength: 1000 },
      ],
    }).toJSON();
    expect(m.custom_id).toBe("dcm|x");
    expect(JSON.stringify(m)).toContain('"value":"Hello"');
  });
});
