// discord.js wiring only. Every decision lives in interactions.ts (DESIGN.md 3.9). This file maps discord.js
// objects to the framework-free Interaction type and maps Reply back to discord.js payloads.
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  Client,
  EmbedBuilder,
  Events,
  GatewayIntentBits,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits,
  TextInputBuilder,
  TextInputStyle,
  type AutocompleteInteraction,
  type ButtonInteraction,
  type ChatInputCommandInteraction,
  type CommandInteractionOption,
  type Interaction as DjInteraction,
  type MessageContextMenuCommandInteraction,
  type ModalSubmitInteraction,
} from "discord.js";
import { componentResponse, handleInteraction, type ActionRow, type DiscordDeps, type Embed, type Interaction, type Reply } from "./interactions";

type OptionValues = Record<string, string | number | boolean | undefined>;

/** Flattens top-level options and the options of a subcommand into one record. */
export function flattenOptions(data: readonly CommandInteractionOption[]): OptionValues {
  const out: OptionValues = {};
  for (const o of data) {
    if (o.options?.length) {
      for (const n of o.options) if (n.value !== undefined) out[n.name] = n.value as string | number | boolean;
    } else if (o.value !== undefined) {
      out[o.name] = o.value as string | number | boolean;
    }
  }
  return out;
}

export function mapCommand(i: ChatInputCommandInteraction): Interaction {
  return {
    kind: "command",
    command: i.commandName,
    subcommand: i.options.getSubcommand(false),
    options: flattenOptions(i.options.data),
    channelId: i.channelId ?? "",
    guildId: i.guildId,
    userId: i.user.id,
    memberCanManageChannels: i.memberPermissions?.has(PermissionFlagsBits.ManageChannels) ?? false,
  };
}

export function mapAutocomplete(i: AutocompleteInteraction): Interaction {
  const focused = i.options.getFocused(true);
  return {
    kind: "autocomplete",
    command: i.commandName,
    focused: focused.name,
    options: flattenOptions(i.options.data),
    channelId: i.channelId ?? "",
    userId: i.user.id,
  };
}

export function mapButton(i: ButtonInteraction): Interaction {
  return { kind: "button", customId: i.customId, channelId: i.channelId ?? "", messageId: i.message?.id ?? null, userId: i.user.id };
}

export function mapModal(i: ModalSubmitInteraction): Interaction {
  const fields: Record<string, string> = {};
  for (const [customId, f] of i.fields.fields) {
    if ("value" in f && typeof f.value === "string") fields[customId] = f.value;
  }
  return { kind: "modal", customId: i.customId, fields, channelId: i.channelId ?? "", userId: i.user.id };
}

/** Discord-side allowed_mentions for every post: nothing pings (DESIGN.md 3.9, rule 24). */
const NO_MENTIONS = { parse: [] as never[] };

function toButtons(row: ActionRow) {
  const builder = new ActionRowBuilder<ButtonBuilder>();
  for (const b of row.buttons) {
    const button = new ButtonBuilder().setLabel(b.label).setDisabled(b.disabled ?? false);
    if (b.style === "link") {
      if (!b.url) throw new Error("link button needs a url");
      button.setStyle(ButtonStyle.Link).setURL(b.url);
    } else {
      if (!b.customId) throw new Error("button needs a customId");
      const style = { primary: ButtonStyle.Primary, secondary: ButtonStyle.Secondary, success: ButtonStyle.Success, danger: ButtonStyle.Danger }[b.style];
      button.setStyle(style).setCustomId(b.customId);
    }
    builder.addComponents(button);
  }
  return builder;
}

function toEmbed(e: Embed) {
  const embed = new EmbedBuilder();
  if (e.title) embed.setTitle(e.title);
  if (e.description) embed.setDescription(e.description);
  if (e.url) embed.setURL(e.url);
  if (e.fields?.length) embed.addFields(e.fields.map((f) => ({ name: f.name, value: f.value, inline: f.inline ?? false })));
  if (e.footer) embed.setFooter({ text: e.footer });
  return embed;
}

/** Maps a message or update reply to discord.js options. Exported for tests. */
export function replyPayload(r: { content?: string; components?: ActionRow[]; embeds?: Embed[] }) {
  return {
    ...(r.content !== undefined ? { content: r.content } : {}),
    components: (r.components ?? []).map(toButtons),
    embeds: (r.embeds ?? []).map(toEmbed),
    allowedMentions: NO_MENTIONS,
  };
}

export function toModal(r: Extract<Reply, { type: "modal" }>) {
  return new ModalBuilder()
    .setCustomId(r.customId)
    .setTitle(r.title)
    .addComponents(
      r.fields.map((f) => {
        const input = new TextInputBuilder()
          .setCustomId(f.id)
          .setLabel(f.label)
          .setStyle(f.style === "paragraph" ? TextInputStyle.Paragraph : TextInputStyle.Short)
          .setRequired(f.required)
          .setMaxLength(f.maxLength);
        if (f.value) input.setValue(f.value);
        return new ActionRowBuilder<TextInputBuilder>().addComponents(input);
      }),
    );
}

const UNEXPECTED = "Something went wrong. Try again in a moment.";

async function answerCommand(i: ChatInputCommandInteraction, r: Reply) {
  if (r.type !== "message") {
    await i.editReply({ content: UNEXPECTED });
    return;
  }
  if (r.ephemeral === false) {
    // A public reply: drop the private placeholder, then post where everyone can see it.
    await i.deleteReply();
    await i.followUp({ ...replyPayload(r) });
    return;
  }
  // The placeholder was deferred as ephemeral, and an edit keeps that visibility.
  await i.editReply({ ...replyPayload(r) });
}

/** A message-menu command: the target message's text, link and author (DESIGN.md 3.9, rule 26). */
export function mapMessageCommand(i: MessageContextMenuCommandInteraction): Interaction {
  const m = i.targetMessage;
  return {
    kind: "message_command",
    command: i.commandName,
    targetMessageId: m.id,
    targetContent: m.content ?? "",
    targetUrl: m.url,
    channelId: i.channelId ?? "",
    guildId: i.guildId,
    userId: i.user.id,
    targetAuthorId: m.author?.id ?? null,
  };
}

/**
 * Answers a button. A modal must be the first response, so those buttons are not deferred. Every other button is
 * deferred first (GitHub calls can pass Discord's 3-second window): "update" buttons edit the message they sit
 * on, and "message" buttons answer with a new ephemeral message.
 */
export async function answerButton(i: ButtonInteraction, run: () => Promise<Reply>): Promise<void> {
  const kind = componentResponse(i.customId);
  if (kind === "modal") {
    const r = await run();
    if (r.type === "modal") await i.showModal(toModal(r));
    else if (r.type === "message") await i.reply({ ...replyPayload(r), flags: MessageFlags.Ephemeral });
    else await i.reply({ content: UNEXPECTED, flags: MessageFlags.Ephemeral });
    return;
  }
  if (kind === "update") {
    await i.deferUpdate();
    const r = await run();
    if (r.type === "update") await i.editReply(replyPayload(r));
    else if (r.type === "message") await i.followUp({ ...replyPayload(r), flags: MessageFlags.Ephemeral });
    else if (r.type !== "defer_update") await i.followUp({ content: UNEXPECTED, flags: MessageFlags.Ephemeral });
    return;
  }
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const r = await run();
  if (r.type === "message" || r.type === "update") await i.editReply(replyPayload(r));
  else await i.editReply({ content: UNEXPECTED });
}

/** Modal submits are deferred as ephemeral, then answered by editing the placeholder. */
async function answerModal(i: ModalSubmitInteraction, run: () => Promise<Reply>) {
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const r = await run();
  if (r.type === "message" || r.type === "update") await i.editReply(replyPayload(r));
  else await i.editReply({ content: UNEXPECTED });
}

/** The message menu answers with a modal first, so it is never deferred (DESIGN.md 3.9, VERIFY). */
async function answerMessageCommand(i: MessageContextMenuCommandInteraction, r: Reply) {
  if (r.type === "modal") await i.showModal(toModal(r));
  else if (r.type === "message") await i.reply({ ...replyPayload(r), flags: MessageFlags.Ephemeral });
  else await i.reply({ content: UNEXPECTED, flags: MessageFlags.Ephemeral });
}

function failure(): Reply {
  return { type: "message", content: UNEXPECTED, ephemeral: true };
}

async function dispatch(deps: DiscordDeps, raw: DjInteraction) {
  if (raw.isAutocomplete()) {
    // Autocomplete must answer within Discord's window; a failure answers with no choices and is logged.
    const r = await handleInteraction(deps, mapAutocomplete(raw)).catch((err: unknown) => {
      console.error("discord autocomplete failed", err instanceof Error ? err.name : "Error");
      return { type: "choices" as const, choices: [] };
    });
    await raw.respond(r.type === "choices" ? r.choices : []);
    return;
  }
  if (raw.isChatInputCommand()) {
    // GitHub calls can exceed Discord's 3-second window, so the private placeholder goes out first.
    const mapped = mapCommand(raw);
    await raw.deferReply({ flags: MessageFlags.Ephemeral });
    const r = await handleInteraction(deps, mapped).catch((err: unknown) => {
      console.error("discord command failed", err instanceof Error ? err.name : "Error");
      return failure();
    });
    await answerCommand(raw, r);
    return;
  }
  if (raw.isMessageContextMenuCommand()) {
    const r = await handleInteraction(deps, mapMessageCommand(raw)).catch(() => failure());
    await answerMessageCommand(raw, r);
    return;
  }
  if (raw.isButton()) {
    await answerButton(raw, () => handleInteraction(deps, mapButton(raw)).catch(() => failure()));
    return;
  }
  if (raw.isModalSubmit()) {
    await answerModal(raw, () => handleInteraction(deps, mapModal(raw)).catch(() => failure()));
  }
}

/** An error carrying an HTTP-like status, so the notifier counts a channel that cannot take messages. */
function unsendable(channelId: string): Error & { status: number } {
  const err = new Error(`discord channel ${channelId} is not sendable`) as Error & { status: number };
  err.status = 403;
  return err;
}

/** Start the Discord bot. Slash commands, the message menu, buttons and modals only, so no privileged intents are needed. */
export async function startDiscordBot(token: string, deps: DiscordDeps) {
  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.on(Events.InteractionCreate, (raw) => {
    dispatch(deps, raw).catch((err: unknown) => {
      console.error("discord interaction failed", err instanceof Error ? err.name : "Error");
    });
  });

  await client.login(token);
  return {
    client,
    /**
     * Posts one message, with optional buttons, and never pings anyone. Throws when the channel cannot take a
     * message (status 403 or 404, which the notifier counts), so the caller's job fails and is logged.
     */
    async send(channelId: string, content: string, components?: ActionRow[]) {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.isSendable()) throw unsendable(channelId);
      await channel.send(replyPayload({ content, components }));
    },
    async stop() {
      await client.destroy();
    },
  };
}
