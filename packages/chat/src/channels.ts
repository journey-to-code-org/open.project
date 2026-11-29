// Chat channel mappings: a Slack or Teams incoming webhook that hears about one project (DESIGN.md 3.10, 5.9).
// Every check reads GitHub as the person asking (ADR 0003), so GitHub decides who can see the project.
// The webhook URL is a secret: it is sealed before storage and never returned (DESIGN.md 2.10, rule 11).
import { createHash } from "node:crypto";
import { GitHubRequestError, NotFoundError, type ActingGateways } from "@open-project/core";
import type { ChatChannel, Store } from "@open-project/store";
import { validateWebhookUrl, type ChatPlatform } from "./url-check";

/** Maps to HTTP 403 through the server's statusCode branch (DESIGN.md 5.5). */
export class ChatAccessError extends Error {
  readonly statusCode = 403;
  constructor(message: string) {
    super(message);
    this.name = "ChatAccessError";
  }
}

/** Maps to HTTP 400. The message is fixed text and never repeats the URL. */
export class ChatInputError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = "ChatInputError";
  }
}

/** SHA-256 over projectNodeId, platform and URL, in hex (D43). Node ids and platforms contain no "|". */
export function chatChannelId(projectNodeId: string, platform: ChatPlatform, webhookUrl: string): string {
  return createHash("sha256").update(`${projectNodeId}|${platform}|${webhookUrl}`, "utf8").digest("hex");
}

/** True for the answers GitHub gives when the viewer cannot see something. Other errors propagate. */
export function isNoAccess(err: unknown): boolean {
  if (err instanceof NotFoundError) return true;
  return err instanceof GitHubRequestError && (err.status === 403 || err.status === 404);
}

/** The project's owner login as this person reads it, or null when they cannot read the project. */
export async function readProjectOwner(gateways: ActingGateways, projectNodeId: string): Promise<string | null> {
  try {
    return await gateways.projects.getProjectOwner(projectNodeId);
  } catch (err) {
    if (isNoAccess(err)) return null;
    throw err;
  }
}

/**
 * Whether this person can write to the project. Core has no project write check yet: when ProjectGateway
 * gains viewerCanUpdate (ProjectV2.viewerCanUpdate, schema:25451), it is used; until then the answer is
 * null ("cannot tell"). Callers fail closed on null.
 */
async function defaultCanWriteProject(gateways: ActingGateways, projectNodeId: string): Promise<boolean | null> {
  const check = (gateways.projects as unknown as { viewerCanUpdate?: (id: string) => Promise<boolean> }).viewerCanUpdate;
  if (typeof check !== "function") return null;
  try {
    return await check.call(gateways.projects, projectNodeId);
  } catch (err) {
    if (isNoAccess(err)) return false;
    throw err;
  }
}

export interface ChatChannelsDeps {
  store: Store;
  cipher: { seal(s: string): string; open(s: string): string };
  forUser(githubId: number): Promise<ActingGateways>;
  now: () => number;
  /** Optional: records the installation for the owner (not needed for sending, which reads as the linker). */
  installationIdForOwner?(owner: string): Promise<number | null>;
  /** Optional override of the project write check. Null means the check is not available. */
  canWriteProject?(gateways: ActingGateways, projectNodeId: string): Promise<boolean | null>;
}

export interface ChatChannelView {
  id: string;
  platform: ChatPlatform;
  createdAt: number;
}

export class ChatChannels {
  constructor(private readonly deps: ChatChannelsDeps) {}

  /**
   * Adds a mapping. The caller must be able to read the project, the URL must pass the platform allowlist,
   * and the URL is sealed before it is stored. The same project, platform and URL give the same id, so a
   * repeat is a no-op that keeps the first linker (the person whose reads decide what the channel hears).
   * `owner` is checked against GitHub's answer when given; an empty owner takes GitHub's.
   */
  async create(githubId: number, input: { platform: ChatPlatform; webhookUrl: string; projectNodeId: string; owner: string }): Promise<{ id: string }> {
    const url = validateWebhookUrl(input.platform, input.webhookUrl);
    if (!url.ok) throw new ChatInputError(url.reason);
    const gateways = await this.deps.forUser(githubId);
    const owner = await readProjectOwner(gateways, input.projectNodeId);
    if (owner === null) throw new ChatAccessError("You cannot read this project");
    if (input.owner && input.owner.toLowerCase() !== owner.toLowerCase()) throw new ChatInputError("The project belongs to a different owner");

    const id = chatChannelId(input.projectNodeId, input.platform, input.webhookUrl);
    if (await this.deps.store.getChatChannel(id)) return { id };
    const installationId = this.deps.installationIdForOwner ? await this.deps.installationIdForOwner(owner) : null;
    const channel: ChatChannel = {
      id,
      platform: input.platform,
      projectNodeId: input.projectNodeId,
      owner,
      installationId,
      webhookUrlSealed: this.deps.cipher.seal(input.webhookUrl),
      linkedBy: githubId,
      createdAt: this.deps.now(),
    };
    await this.deps.store.setChatChannel(channel);
    return { id };
  }

  /** The project's mappings, without URLs. The caller must be able to read the project. */
  async list(githubId: number, projectNodeId: string): Promise<ChatChannelView[]> {
    const gateways = await this.deps.forUser(githubId);
    if ((await readProjectOwner(gateways, projectNodeId)) === null) throw new ChatAccessError("You cannot read this project");
    const rows = await this.deps.store.chatChannelsForProject(projectNodeId);
    return rows.map((c) => ({ id: c.id, platform: c.platform, createdAt: c.createdAt }));
  }

  /**
   * Removes a mapping. The caller must be able to read and write the project; being the creator is not
   * required (DESIGN.md 3.10, critic 2 item 14). Until core can answer the write check, the creator who can
   * still read the project may remove their own mapping, and anyone else is refused (fail closed).
   * A mapping on a project the caller cannot read answers "not found", so its existence is not revealed.
   */
  async remove(githubId: number, id: string): Promise<void> {
    const channel = await this.deps.store.getChatChannel(id);
    if (!channel) throw new NotFoundError("Chat channel");
    const gateways = await this.deps.forUser(githubId);
    if ((await readProjectOwner(gateways, channel.projectNodeId)) === null) throw new NotFoundError("Chat channel");
    const canWrite = await (this.deps.canWriteProject ?? defaultCanWriteProject)(gateways, channel.projectNodeId);
    if (canWrite === false) throw new ChatAccessError("Removing a chat channel needs write access to the project");
    if (canWrite === null && channel.linkedBy !== githubId) {
      throw new ChatAccessError("Removing a chat channel needs write access to the project, which cannot be checked yet; ask the person who added it");
    }
    await this.deps.store.deleteChatChannel(id);
  }
}
