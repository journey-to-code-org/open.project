// Pending drafts for multi-step Discord flows (for example, "Start a discussion" before the confirm button).
// In process, with a 10-minute default TTL. Single replica only (D27). A draft is single-use: take removes it.
import { randomBytes } from "node:crypto";

export interface DraftStore {
  put(value: unknown, ttlMs?: number): string;
  take<T>(id: string): T | null;
  /** Reads a draft without removing it, so a click by the wrong person does not destroy the owner's draft. */
  peek<T>(id: string): T | null;
}

export const DEFAULT_DRAFT_TTL_MS = 10 * 60 * 1000;

export function createDraftStore(now: () => number = Date.now): DraftStore {
  const entries = new Map<string, { value: unknown; expiresAt: number }>();

  function sweep(t: number) {
    for (const [id, e] of entries) if (e.expiresAt <= t) entries.delete(id);
  }

  return {
    put(value, ttlMs = DEFAULT_DRAFT_TTL_MS) {
      const t = now();
      sweep(t);
      const id = randomBytes(12).toString("base64url");
      entries.set(id, { value, expiresAt: t + ttlMs });
      return id;
    },
    take<T>(id: string): T | null {
      const t = now();
      const e = entries.get(id);
      entries.delete(id);
      if (!e || e.expiresAt <= t) return null;
      return e.value as T;
    },
    peek<T>(id: string): T | null {
      const e = entries.get(id);
      if (!e || e.expiresAt <= now()) return null;
      return e.value as T;
    },
  };
}
