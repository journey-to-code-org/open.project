// Installation lifecycle (DESIGN.md 3.2). installation webhooks update the installations table. A deleted or
// suspended installation clears installation_id on its Discord and chat mappings and disables the owner's
// automation rules with a reason. A later unsuspend does not re-enable rules: their creators do that.
import type { Store } from "@open-project/store";
import type { JobEvent } from "@open-project/sync";

export const INSTALLATION_DELETED_REASON = "The GitHub App was uninstalled from this account";
export const INSTALLATION_SUSPENDED_REASON = "The GitHub App installation was suspended";

const ACTIVE_ACTIONS = new Set(["created", "unsuspend", "new_permissions_accepted"]);

export type LifecycleStore = Pick<Store, "upsertInstallation" | "clearInstallation" | "rulesForOwner" | "saveRule">;

/** The JobEventProcessor lifecycle hook. Only subject "installation" reaches it. */
export function installationLifecycle(store: LifecycleStore, now: () => number = Date.now) {
  return async (event: JobEvent): Promise<void> => {
    if (event.subject !== "installation" || event.installationId === null || !event.owner) return;
    const t = now();
    if (ACTIVE_ACTIONS.has(event.action)) {
      await store.upsertInstallation({ installationId: event.installationId, accountLogin: event.owner, status: "active", now: t });
      return;
    }
    const status = event.action === "deleted" ? "deleted" : event.action === "suspend" ? "suspended" : null;
    // installation_repositories (added, removed) changes no installation state.
    if (!status) return;
    await store.upsertInstallation({ installationId: event.installationId, accountLogin: event.owner, status, now: t });
    await store.clearInstallation(event.installationId);
    const reason = status === "deleted" ? INSTALLATION_DELETED_REASON : INSTALLATION_SUSPENDED_REASON;
    for (const rule of await store.rulesForOwner(event.owner)) {
      if (!rule.enabled) continue;
      await store.saveRule({ ...rule, enabled: false, disabledReason: reason, updatedAt: t });
    }
  };
}

export const SIGNED_OUT_REASON = "The creator signed out";

export type CreatorStore = Pick<Store, "rulesForCreator" | "saveRule" | "schedulesForCreator" | "upsertSchedule">;

/**
 * Logout (DESIGN.md 5.9, rule 30): the person's automation rules and Discord schedules stop acting as them.
 * Each is disabled with a reason; nothing re-enables it on the next sign-in.
 */
export async function disableCreatorWork(store: CreatorStore, githubId: number, reason: string, now: () => number = Date.now): Promise<{ rules: number; schedules: number }> {
  let rules = 0;
  let schedules = 0;
  const t = now();
  for (const rule of await store.rulesForCreator(githubId)) {
    if (!rule.enabled) continue;
    await store.saveRule({ ...rule, enabled: false, disabledReason: reason, updatedAt: t });
    rules++;
  }
  for (const s of await store.schedulesForCreator(githubId)) {
    if (!s.enabled) continue;
    await store.upsertSchedule({ ...s, enabled: false, disabledReason: reason });
    schedules++;
  }
  return { rules, schedules };
}
