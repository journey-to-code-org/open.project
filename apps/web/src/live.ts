// Live invalidation client (WP-WEB-SHELL). The server sends invalidations only, never data. A page
// re-reads through GitHub as the signed-in person after it hears one.
//
// Wire format (section 5.9 and apps/server/src/live-feed.ts): each message is `data: {kind, nodeId, projectNodeId}`.
// The server should also send `event: status` with `data: {"installed": true|false}` once per connection
// (VERIFY: requested from WP-PLATFORM; until it lands the status reads "Connecting" even when the stream is open).

import { useEffect, useRef, useState } from "react";

export type LiveMessage =
  | { kind: string; nodeId: string | null; projectNodeId: string | null; repositoryNodeId: string | null }
  | { kind: "reconnect" };

export type LiveScope = { kind: "project"; projectId: string } | { kind: "repo"; owner: string; repo: string };

export type LiveStatus = "connecting" | "live" | "offline" | "not-installed";

const COALESCE_MS = 1000;
const BOARD_POLL_MS = 120_000;
const RETRY_MS = 30_000;

interface Subscriber {
  deliver(message: LiveMessage): void;
  changed(): void;
}

interface Channel {
  key: string;
  url: string;
  source: EventSource | null;
  retry: ReturnType<typeof setTimeout> | null;
  opened: boolean;
  open: boolean;
  failed: boolean;
  installed: boolean | null;
  subs: Set<Subscriber>;
}

// One stream per scope, shared by every hook that watches it. A board and its status bar share one connection.
const channels = new Map<string, Channel>();

function scopeKey(scope: LiveScope): string {
  return scope.kind === "project" ? `project:${scope.projectId}` : `repo:${scope.owner}/${scope.repo}`;
}

function scopeUrl(scope: LiveScope): string {
  return scope.kind === "project"
    ? `/api/events?projectId=${encodeURIComponent(scope.projectId)}`
    : `/api/events?repo=${encodeURIComponent(`${scope.owner}/${scope.repo}`)}`;
}

function statusOf(channel: Channel): LiveStatus {
  if (!channel.open) return channel.opened || channel.failed ? "offline" : "connecting";
  if (channel.installed === false) return "not-installed";
  if (channel.installed === true) return "live";
  return "connecting";
}

function acquire(scope: LiveScope): Channel {
  const key = scopeKey(scope);
  let channel = channels.get(key);
  if (!channel) {
    channel = {
      key,
      url: scopeUrl(scope),
      source: null,
      retry: null,
      opened: false,
      open: false,
      failed: false,
      installed: null,
      subs: new Set(),
    };
    channels.set(key, channel);
  }
  return channel;
}

function connect(channel: Channel): void {
  if (channel.source || typeof EventSource === "undefined") {
    if (typeof EventSource === "undefined") channel.failed = true;
    return;
  }
  const source = new EventSource(channel.url);
  channel.source = source;

  source.onopen = () => {
    const reconnecting = channel.opened;
    channel.opened = true;
    channel.open = true;
    channel.failed = false;
    if (reconnecting) {
      for (const sub of channel.subs) sub.deliver({ kind: "reconnect" });
    }
    notify(channel);
  };

  source.onerror = () => {
    channel.open = false;
    if (source.readyState === EventSource.CLOSED) {
      // The browser gives up on a non-200 response. Retry ourselves so a later server recovery is seen.
      channel.failed = true;
      channel.source = null;
      source.close();
      if (channel.retry === null && channel.subs.size > 0) {
        channel.retry = setTimeout(() => {
          channel.retry = null;
          if (channel.subs.size > 0) connect(channel);
        }, RETRY_MS);
      }
    }
    notify(channel);
  };

  source.onmessage = (event) => {
    const message = parseMessage(event.data);
    if (!message) return;
    for (const sub of channel.subs) sub.deliver(message);
  };

  source.addEventListener("status", (event) => {
    const installed = parseInstalled((event as MessageEvent<string>).data);
    if (installed === undefined) return;
    channel.installed = installed;
    notify(channel);
  });
}

function disconnect(channel: Channel): void {
  channel.source?.close();
  channel.source = null;
  if (channel.retry !== null) clearTimeout(channel.retry);
  channel.retry = null;
  channels.delete(channel.key);
}

function notify(channel: Channel): void {
  for (const sub of channel.subs) sub.changed();
}

function parseMessage(data: unknown): LiveMessage | null {
  if (typeof data !== "string") return null;
  try {
    const parsed = JSON.parse(data) as Record<string, unknown>;
    if (typeof parsed !== "object" || parsed === null || typeof parsed.kind !== "string") return null;
    return {
      kind: parsed.kind,
      nodeId: typeof parsed.nodeId === "string" ? parsed.nodeId : null,
      projectNodeId: typeof parsed.projectNodeId === "string" ? parsed.projectNodeId : null,
      repositoryNodeId: typeof parsed.repositoryNodeId === "string" ? parsed.repositoryNodeId : null,
    };
  } catch {
    return null;
  }
}

function parseInstalled(data: unknown): boolean | undefined {
  if (typeof data !== "string") return undefined;
  try {
    const parsed = JSON.parse(data) as { installed?: unknown };
    return typeof parsed.installed === "boolean" ? parsed.installed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Subscribes to invalidations for one project or repository and reports the stream status.
 * Status reads "live" only when the server reported installed and the stream is open.
 * Messages are coalesced for one second; duplicates within a window are delivered once.
 * A project board also gets a "poll" invalidation every 120 seconds while the page is visible (D32).
 * After a reconnect, onInvalidate is called with kind "reconnect".
 */
export function useLiveInvalidation(scope: LiveScope, onInvalidate: (m: LiveMessage) => void): { status: LiveStatus } {
  const key = scopeKey(scope);
  const callback = useRef(onInvalidate);
  callback.current = onInvalidate;
  const [status, setStatus] = useState<LiveStatus>("connecting");

  useEffect(() => {
    const channel = acquire(scope);
    let pending: LiveMessage[] = [];
    let timer: ReturnType<typeof setTimeout> | null = null;
    const projectId = scope.kind === "project" ? scope.projectId : null;

    const flush = () => {
      timer = null;
      const batch = pending;
      pending = [];
      const seen = new Set<string>();
      for (const message of batch) {
        const id = JSON.stringify(message);
        if (seen.has(id)) continue;
        seen.add(id);
        callback.current(message);
      }
    };

    const sub: Subscriber = {
      deliver(message) {
        pending.push(message);
        if (timer === null) timer = setTimeout(flush, COALESCE_MS);
      },
      changed() {
        setStatus(statusOf(channel));
      },
    };

    channel.subs.add(sub);
    connect(channel);
    setStatus(statusOf(channel));

    const poll =
      projectId === null
        ? null
        : setInterval(() => {
            if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
            sub.deliver({ kind: "poll", nodeId: null, projectNodeId: projectId, repositoryNodeId: null });
          }, BOARD_POLL_MS);

    return () => {
      if (poll !== null) clearInterval(poll);
      if (timer !== null) clearTimeout(timer);
      channel.subs.delete(sub);
      if (channel.subs.size === 0) disconnect(channel);
    };
    // The scope is identified by its key, so equal scopes do not reconnect.
  }, [key]);

  return { status };
}
