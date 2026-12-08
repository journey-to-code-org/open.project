import type { SetupStatus } from "../../api/setup";

/** Where a step's button goes: a page (href), or a panel further down Your settings (focus). */
export type StepAction = { kind: "link"; href: string; label: string; external?: boolean } | { kind: "focus"; target: string; label: string };

export interface SetupStep {
  id: "github-app" | "install" | "notifications" | "discord" | "chat" | "trackers";
  title: string;
  done: boolean;
  detail: string;
  action: StepAction | null;
}

/** Panel ids on Your settings that steps point to. */
export const PANELS = { notifications: "settings-notifications", chat: "pj-chat-commands", trackers: "pj-tracker-accounts" } as const;

const TRACKER_NAMES: Record<SetupStatus["trackers"][number]["provider"], string> = { jira: "Jira", linear: "Linear", bridge: "your tracker bridge" };

/**
 * The checklist, in the order a new person does it. Steps this server hasn't set up are left out, so everything
 * shown can be done here. `standalone` is whether the page runs as the installed app.
 */
export function setupSteps(s: SetupStatus, standalone: boolean): SetupStep[] {
  const steps: SetupStep[] = [];
  const installed = s.accounts.filter((a) => a.installed);
  const missing = s.accounts.filter((a) => !a.installed);
  steps.push({
    id: "github-app",
    title: "Install the GitHub App where your projects are",
    done: installed.length > 0,
    detail:
      installed.length > 0
        ? `Installed on ${installed.map((a) => a.login).join(", ")}.${missing.length ? ` Not on ${missing.map((a) => a.login).join(", ")}.` : ""}`
        : "open.project works on accounts where its GitHub App is installed: your own, or an organization you belong to.",
    action: s.appInstallUrl ? { kind: "link", href: s.appInstallUrl, label: installed.length ? "Install on another account" : "Install the GitHub App", external: true } : null,
  });
  steps.push({
    id: "install",
    title: "Install open.project as an app",
    done: standalone,
    detail: standalone
      ? "You're using the installed app."
      : "Its own window and icon. In Chrome or Edge, use the install button in the address bar; on a phone, Add to Home Screen.",
    action: null,
  });
  if (s.push.available) {
    steps.push({
      id: "notifications",
      title: "Turn on notifications",
      done: s.push.devices > 0,
      detail: s.push.devices > 0 ? `On for ${s.push.devices} device${s.push.devices === 1 ? "" : "s"}.` : "Hear about review requests, assignments and mentions on this device.",
      action: { kind: "focus", target: PANELS.notifications, label: "Notifications" },
    });
  }
  if (s.discord.available) {
    steps.push({
      id: "discord",
      title: "Link Discord",
      done: s.discord.linked,
      detail: s.discord.linked ? "Your Discord account acts as your GitHub account." : "In your Discord server, run /link and follow the link it sends you.",
      action: null,
    });
  }
  if (s.slack.available || s.teams.available) {
    const where = s.slack.available ? "Slack or Teams" : "Teams";
    const linked = (s.slack.available && s.slack.linked) || s.teams.linked;
    steps.push({
      id: "chat",
      title: `Link ${where}`,
      done: linked,
      detail: linked ? "Your chat account acts as your GitHub account." : `Make a link code below and send it from ${where}.`,
      action: { kind: "focus", target: PANELS.chat, label: "Chat commands" },
    });
  }
  if (s.trackers.length > 0) {
    const names = s.trackers.map((t) => TRACKER_NAMES[t.provider]);
    const done = s.trackers.every((t) => t.linked);
    steps.push({
      id: "trackers",
      title: `Link ${names.join(" and ")}`,
      done,
      detail: done ? "Tickets you create become GitHub items made by you." : "So tickets you create become GitHub items made by you.",
      action: { kind: "focus", target: PANELS.trackers, label: "Tracker accounts" },
    });
  }
  return steps;
}
