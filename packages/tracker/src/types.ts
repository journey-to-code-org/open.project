/**
 * The tracker contract (ADR 0012). Every tracker module imports its shared types from here, so the Jira, Linear,
 * sink and intake code agree on one shape. Change this file only in the integrator's pass; implementers read it.
 */
import type { ActingGateways, RepoGateConfig } from "@open-project/core";
import type { Store, TrackerProvider } from "@open-project/store";
import type { JobEvent, JobEventSink, Logger } from "@open-project/sync";

export type { TrackerAccount, TrackerLink, TrackerLinkCodeInfo, TrackerProvider } from "@open-project/store";

/**
 * What a ticket's status means to open.project. Jira's statusCategory keys (new, indeterminate, done) and Linear's
 * workflow state types map onto these three. GitHub Status option names map onto them by name (status.ts).
 */
export type StatusCategory = "todo" | "in_progress" | "done";

/** What a route creates on GitHub. */
export type GithubKind = "draft" | "issue" | "discussion";

/**
 * One line of TRACKER_ROUTES (ADR 0012, D57). Parsed and validated at boot by parseTrackerRoutes; a malformed route
 * throws, so no ticket is ever written through an unknown route (default-deny).
 */
export interface TrackerRoute {
  provider: TrackerProvider;
  /** Jira project key (for example "PHQ") or Linear team key (for example "ENG"). Upper case. */
  project: string;
  kind: GithubKind;
  /** "owner/name". Required for issue and discussion. Null for draft. */
  repository: string | null;
  /** The Projects V2 board. Required for draft. Optional for issue. Null for discussion (discussions cannot join boards). */
  githubProject: { owner: string; number: number } | null;
  /** The board's Status option name for a new item. Only with githubProject. Null keeps GitHub's default. */
  initialStatus: string | null;
  /** The discussion category name. Required for discussion. Null otherwise. */
  discussionCategory: string | null;
  /** Only tickets carrying this label become GitHub items. Compared case-insensitively. Null accepts every ticket. */
  requireLabel: string | null;
  /** Jira issue type names to accept, compared case-insensitively. Null accepts every type. Always null for linear. */
  issueTypes: string[] | null;
  /** Allows creating on a PUBLIC repository or project. Default false (D55). */
  allowPublic: boolean;
  /** A status change in the tracker is written to the board's Status field, as the linked person (D54). Default false. */
  syncStatus: boolean;
  /**
   * Comments are copied both ways between the GitHub issue or discussion and the ticket (D68). Default false. A GitHub
   * comment reaches the ticket through the integration account; a ticket comment reaches GitHub only as a linked person.
   */
  syncComments: boolean;
}

/** A ticket as an adapter reads it. Plain text only. Read with the integration's own tracker account. */
export interface ExternalTicket {
  /** Jira issue id (numeric string) or Linear issue uuid. */
  id: string;
  /** "PHQ-12" or "ENG-12". */
  key: string;
  /** A browse URL for people. */
  url: string;
  /** Jira project key or Linear team key, upper case. */
  projectKey: string;
  summary: string;
  /** Plain text. "" when there is no description. */
  description: string;
  /** Jira issue type name. Null for Linear. */
  issueType: string | null;
  labels: string[];
  statusName: string;
  category: StatusCategory;
  /** The account that created the ticket. Null when the tracker does not say. */
  creatorId: string | null;
  creatorName: string | null;
}

/** A ticket comment as an adapter reads it (D68). Plain text only. */
export interface ExternalComment {
  id: string;
  text: string;
  /** The tracker account that wrote it, or null when the tracker does not say. */
  authorId: string | null;
}

export type InboundKind = "created" | "status_changed" | "commented";

/**
 * A verified tracker webhook, reduced to what the job needs. It carries ids only: no titles, descriptions or
 * comments (ADR 0012, D51). The intake stores externalId, the actor id and eventKey in the outbox.
 */
export interface InboundEvent {
  provider: TrackerProvider;
  kind: InboundKind;
  /** The ticket's id in its tracker. */
  externalId: string;
  /** The tracker account that acted (Jira accountId, Linear actor id), or null when the payload names none. */
  actorId: string | null;
  /**
   * A key that is stable for one webhook: Jira uses the change id or timestamp with the body, Linear hashes the signed
   * raw body, and the bridge uses its eventId or a hash of the body. Created events are keyed again in intake.ts, so
   * their duplicates collapse whatever the provider sends.
   */
  eventKey: string;
  /** A "commented" event's comment id in the tracker (Jira comment id, Linear comment uuid). Ids only, never the text. */
  commentId?: string;
  /**
   * The ticket as the webhook carried it. Only the generic bridge sends one, and it is handled in the request and
   * never stored (ADR 0012, D-d). Jira and Linear leave it out: their jobs hold ids only and read the ticket back.
   */
  ticket?: ExternalTicket;
}

/** Why a ticket's category moved (B-g). "answered" is a discussion answered; "closed" and "merged" are the GitHub closings. */
export type TransitionReason = "status" | "closed" | "merged" | "reopened" | "answered";

/**
 * The GitHub side of a category change (B-g). Only the generic bridge sends it, so its receiver can say what changed.
 * Drafts have no number or URL. Jira and Linear ignore it.
 */
export interface TransitionContext {
  reason: TransitionReason;
  github: { kind: "draft" | "issue" | "pull_request" | "discussion"; number: number | null; url: string | null };
}

/**
 * What a tracker must do (ADR 0012). Jira and Linear implement it in packages/tracker/src/jira and .../linear.
 * Every method talks to the tracker as the integration account; none of them act as a GitHub user.
 */
export interface TrackerAdapter {
  readonly provider: TrackerProvider;
  /**
   * False when open.project cannot read a ticket back (the generic bridge). Then getTicket answers null, the sink
   * keeps the link's last category to decide what changed, and creation takes the ticket from the webhook.
   */
  readonly canRead: boolean;
  /**
   * True only when the request is authentic. Headers are lowercased by the caller. Compares secrets in constant time.
   * A missing or empty secret always fails.
   */
  verifyWebhook(headers: Record<string, string | undefined>, rawBody: string): boolean;
  /**
   * Turns a verified body into an inbound event, or null when it is not one open.project acts on. Throws nothing:
   * malformed JSON is the caller's problem and is checked before this is called.
   */
  parseWebhook(headers: Record<string, string | undefined>, rawBody: string): InboundEvent | null;
  /** The ticket, or null when it does not exist or the integration account cannot see it. */
  getTicket(externalId: string): Promise<ExternalTicket | null>;
  /**
   * Moves the ticket into a status category, through a transition (Jira) or a workflow state (Linear). "unchanged"
   * when it is already there, "missing" when the ticket no longer exists. Throws TrackerError when the tracker has
   * no transition or state for that category. The context describes the GitHub change; only the bridge sends it.
   */
  moveToCategory(
    externalId: string,
    category: StatusCategory,
    context?: TransitionContext,
  ): Promise<"changed" | "unchanged" | "missing">;
  /** Adds a plain-text comment. Throws TrackerError on refusal. */
  comment(externalId: string, text: string): Promise<void>;
  /**
   * One comment on a ticket, read with the integration account (D68): its plain text and its author. Null when it no
   * longer exists, or for a tracker that cannot be read back (the bridge).
   */
  getComment(externalId: string, commentId: string): Promise<ExternalComment | null>;
  /** Attaches a link to the ticket. The globalId makes Jira treat repeats as one link. */
  addRemoteLink(externalId: string, link: { globalId: string; url: string; title: string }): Promise<void>;
  /** The integration account's own id, so writes it makes are recognised and ignored. Null when unknown. */
  selfAccountId(): Promise<string | null>;
}

/**
 * A tracker call that failed. `status` is the HTTP status when there was one; the outbox records only "HTTP <status>"
 * and never the message, so messages may name the operation but must not carry titles, bodies or secrets.
 */
export class TrackerError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "TrackerError";
  }
}

/** What the intake answered for one webhook. */
/**
 * What the intake answered for one webhook. "queued": a tracker-inbound job was written. "processed": the webhook
 * was handled in the request (the generic bridge only). "invalid": the body is not a webhook we understand.
 */
export type IntakeResult = "queued" | "processed" | "duplicate" | "ignored" | "unauthorized" | "unconfigured" | "invalid";

/** Everything the tracker runtime needs from the server. Built once by main.ts. */
export interface TrackerDeps {
  store: Store;
  /** Acts as a GitHub person: every creation and status write goes through this (ADR 0003). */
  forUser(githubId: number): Promise<ActingGateways>;
  /** The configured adapters. A provider with no adapter answers "unconfigured" to its webhooks. */
  adapters: Partial<Record<TrackerProvider, TrackerAdapter>>;
  routes: TrackerRoute[];
  repoGates: RepoGateConfig[];
  /** The server's public URL, for link codes and OAuth start links (the login route lives here). */
  publicUrl: string;
  /**
   * How each tracker links a person to a GitHub account (ADR 0012, D52). "oauth": the person proves the tracker account
   * by signing in to it, in the same browser that is signed in to GitHub. "code": a one-time code in a comment, which is
   * visible to every reader of the ticket, so it is only for trackers with no identity provider (the bridge). A provider
   * absent from this map cannot link, and its creators are told so.
   */
  linking: Partial<Record<TrackerProvider, "oauth" | "code">>;
  now?: () => number;
  log?: Logger;
}

/** The tracker runtime. main.ts and the routes use only these members. */
export interface TrackerRuntime {
  /** The providers with an adapter, in a fixed order. */
  readonly providers: TrackerProvider[];
  /**
   * Verifies and parses one webhook. Jira and Linear: queued as a "tracker-inbound" outbox job, ids only, and the
   * route answers 202 before any GitHub or tracker call runs (ADR 0005). Bridge: handled in the request, because the
   * ticket is in the webhook and is never stored (ADR 0012, B-b); the answer is "processed" once handled, and a throw
   * means the sender should retry.
   */
  receive(provider: TrackerProvider, headers: Record<string, string | undefined>, rawBody: string): Promise<IntakeResult>;
  /** The sink for the "tracker-inbound" job name. main.ts adds it to the outbox worker's fixed sinks. */
  readonly inboundSink: JobEventSink;
  /** The sink for a concrete job name: "tracker:<linkId>" gives the outbound sink. Null for any other name. */
  sinkFor(name: string): JobEventSink | null;
  /** "tracker:<linkId>" for each link the event concerns. The server's SinkResolver calls it. */
  sinkNames(event: JobEvent): Promise<string[]>;
  /** The tracker and the person a live link code belongs to, without consuming it. */
  peekLink(code: string): Promise<{ provider: TrackerProvider; displayName: string } | null>;
  /**
   * Consumes a live link code, links the tracker account to githubId, and queues the tickets that person created
   * before linking (ADR 0012). Null when the code is dead. Throws TrackerError with status 409 when the tracker account
   * already belongs to a different GitHub account: a link is never moved silently.
   */
  confirmLink(githubId: number, code: string): Promise<{ provider: TrackerProvider; requeued: number } | null>;
  /**
   * Links a tracker account that the person proved by signing in to it (the OAuth flow, D52). Queues the tickets that
   * account created before linking, once each. Throws TrackerError with status 409 for an account linked to someone else.
   */
  linkWithIdentity(githubId: number, identity: { provider: TrackerProvider; externalAccountId: string }): Promise<{ provider: TrackerProvider; requeued: number }>;
  /** Spends a live link code without linking anything (the person pressed Cancel). A dead or unknown code is a no-op. */
  cancelLink(code: string): Promise<void>;
  /** The tracker accounts one GitHub person has linked. No external ids are returned. */
  accountsFor(githubId: number): Promise<{ provider: TrackerProvider; linkedAt: number }[]>;
  /** Removes one person's links to one tracker. Resolves how many were removed. */
  unlink(githubId: number, provider: TrackerProvider): Promise<number>;
}
